import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { enumerateRepositoryFiles } from '../packages/knowledge/src/file-scanner';
import { parseManualFile } from '../packages/operation-manuals/src/parser';
import {
  diffManifestWithRust,
  indexRepositoryWithRust,
  searchDictFileWithRust,
  searchTextWithRust,
  shutdownFastToolsWorker,
} from '../packages/rust-accel/src';

async function main() {
  const cwd = process.cwd();

  // 1. P1 repo scan baseline (TS vs Rust)
  process.env.JG_DISABLE_RUST = '1';
  let t0 = performance.now();
  const tsScan = await enumerateRepositoryFiles(cwd, { maxFiles: 3000 });
  const tsScanMs = performance.now() - t0;

  delete process.env.JG_DISABLE_RUST;
  t0 = performance.now();
  const rsScan = await enumerateRepositoryFiles(cwd, { maxFiles: 3000 });
  const rsScanMs = performance.now() - t0;

  // 2. Full-text search across repo (Node serial readFile vs Rust search-text)
  const pattern = 'enumerateRepositoryFiles';
  t0 = performance.now();
  let tsHits = 0;
  for (const f of tsScan.files) {
    const text = await readFile(f.absolutePath, 'utf8').catch(() => '');
    const lines = text.split('\n');
    for (const line of lines) {
      if (line.includes(pattern)) {
        tsHits += 1;
        break;
      }
    }
  }
  const tsSearchMs = performance.now() - t0;

  t0 = performance.now();
  const rsSearch = await searchTextWithRust({
    rootPath: cwd,
    pattern,
    maxFiles: 3000,
    maxFileBytes: 512 * 1024,
  });
  const rsSearchMs = performance.now() - t0;

  // 3. Full repo index (Node scan+read+sha256 vs Rust index-repo)
  t0 = performance.now();
  const nodeHashes: Record<string, string> = {};
  for (const f of tsScan.files) {
    const buf = await readFile(f.absolutePath).catch(() => null);
    if (buf) nodeHashes[f.relativePath] = createHash('sha256').update(buf).digest('hex');
  }
  const tsIndexMs = tsScanMs + (performance.now() - t0);

  t0 = performance.now();
  const rsIndex = await indexRepositoryWithRust({
    rootPath: cwd,
    projectId: 'bench',
    sourceId: 'bench',
    maxFiles: 3000,
    maxFileBytes: 512 * 1024,
  });
  const rsIndexMs = performance.now() - t0;

  // 4. Incremental diff-manifest (using computed hashes)
  t0 = performance.now();
  const rsDiff = await diffManifestWithRust({
    rootPath: cwd,
    baseline: nodeHashes,
    maxFiles: 3000,
    maxFileBytes: 512 * 1024,
  });
  const rsDiffMs = performance.now() - t0;

  // 5. Large dictionary file search (cold + cached) & manual file direct parse
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'jg-bench-v2-'));
  try {
    const bigDictPath = path.join(tempDir, 'big-dict.csv');
    const bigDict = Array.from(
      { length: 20_000 },
      (_, i) => `TBL_${i},COL_${i % 100},VARCHAR2(128),生产过站记录业务字段说明_${i}`,
    ).join('\n');
    await writeFile(bigDictPath, bigDict, 'utf8');

    const bigManualPath = path.join(tempDir, 'big-manual.md');
    const bigManual = Array.from(
      { length: 500 },
      (_, i) => `# 第${i + 1}章 流程说明\n这里是 MES6 过站与质量检验操作说明。\n- 步骤一：扫码进站\n- 步骤二：采集数据并上报\n`,
    ).join('\n');
    await writeFile(bigManualPath, bigManual, 'utf8');

    process.env.JG_DISABLE_RUST = '1';
    t0 = performance.now();
    await parseManualFile(bigManualPath);
    const tsManualMs = performance.now() - t0;

    delete process.env.JG_DISABLE_RUST;
    t0 = performance.now();
    await parseManualFile(bigManualPath);
    const rsManualMs = performance.now() - t0;

    t0 = performance.now();
    const dCold = await searchDictFileWithRust({ filePath: bigDictPath, query: 'TBL_12345 过站', limit: 10 });
    const rsDictColdMs = performance.now() - t0;

    t0 = performance.now();
    const dWarm = await searchDictFileWithRust({ filePath: bigDictPath, query: 'TBL_15678 过站', limit: 10 });
    const rsDictWarmMs = performance.now() - t0;

    console.log(JSON.stringify({
      v1_scan_only: {
        tsMs: +tsScanMs.toFixed(1),
        rustMs: +rsScanMs.toFixed(1),
        files: rsScan.files.length,
        speedup: `${(tsScanMs / rsScanMs).toFixed(2)}x`,
      },
      v2_1_search_text: {
        tsMs: +tsSearchMs.toFixed(1),
        tsMatchedFiles: tsHits,
        rustMs: +rsSearchMs.toFixed(1),
        rustHits: rsSearch.totalHits,
        speedup: `${(tsSearchMs / rsSearchMs).toFixed(2)}x`,
      },
      v2_2_index_repo_full: {
        tsMs: +tsIndexMs.toFixed(1),
        rustMs: +rsIndexMs.toFixed(1),
        files: rsIndex.totalFiles,
        speedup: `${(tsIndexMs / rsIndexMs).toFixed(2)}x`,
      },
      v2_3_manual_file_direct: {
        tsMs: +tsManualMs.toFixed(1),
        rustMs: +rsManualMs.toFixed(1),
        speedup: `${(tsManualMs / rsManualMs).toFixed(2)}x`,
      },
      v2_3_dict_file_cached: {
        coldMs: +rsDictColdMs.toFixed(1),
        coldCacheHit: dCold.cacheHit,
        warmMs: +rsDictWarmMs.toFixed(1),
        warmCacheHit: dWarm.cacheHit,
        matches: dWarm.totalMatches,
      },
      v2_4_diff_manifest: {
        rustMs: +rsDiffMs.toFixed(1),
        totalFiles: rsDiff.totalFiles,
        unchanged: rsDiff.unchangedCount,
        added: rsDiff.added.length,
        modified: rsDiff.modified.length,
        deleted: rsDiff.deleted.length,
      },
    }, null, 2));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
    shutdownFastToolsWorker();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
