import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { tokenizeForFts } from '../packages/context-engine/src/tokenizer';
import {
  buildInvertedIndexWithRust,
  queryInvertedIndexWithRust,
  searchLogMmapWithRust,
  shutdownFastToolsWorker,
  tokenizeForFtsWithRust,
  type JgFastNapiAddon,
} from '../packages/rust-accel/src';

async function main() {
  const req = createRequire(import.meta.url);
  const addon = req(path.resolve('apps/desktop/resources/runtime/jg-fast-tools/jg_fast_napi.node')) as JgFastNapiAddon;

  // 1. P2 tokenize 200KB x 20: TS vs Sidecar vs N-API
  const bigText = 'ProductOperationService SFCS_RUNCARD 过站报废补投异常检查 HTTPServer_Timeout_500 '.repeat(3000);
  let t0 = performance.now();
  for (let i = 0; i < 20; i += 1) tokenizeForFts(bigText, 1200);
  const tsTokMs = performance.now() - t0;

  t0 = performance.now();
  for (let i = 0; i < 20; i += 1) await tokenizeForFtsWithRust(bigText, 1200);
  const sidecarTokMs = performance.now() - t0;

  t0 = performance.now();
  for (let i = 0; i < 20; i += 1) addon.tokenizeForFts(bigText, 1200);
  const napiTokMs = performance.now() - t0;

  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'jg-bench-v3-'));
  try {
    // 2. mmap log search (~15MB log)
    const logPath = path.join(tempDir, 'big-mes.log');
    const lines = Array.from({ length: 200_000 }, (_, i) =>
      i % 50_000 === 1234
        ? `2026-12-31 11:30:00 ERROR [PassStation] SFCS_RUNCARD deadlock sn=SN${i}`
        : `2026-12-31 11:30:00 INFO [Heartbeat] line=${i} ok=true status=200`,
    );
    await writeFile(logPath, lines.join('\n'), 'utf8');
    t0 = performance.now();
    const logRes = await searchLogMmapWithRust({
      filePath: logPath,
      pattern: 'ERROR [PassStation]',
    });
    const mmapMs = performance.now() - t0;

    // 3. persistent inverted index on d:\jinggong-agent
    const idxPath = path.join(tempDir, 'repo.jgidx');
    t0 = performance.now();
    const built = await buildInvertedIndexWithRust({
      rootPath: process.cwd(),
      indexPath: idxPath,
      maxFiles: 3000,
    });
    const idxBuildMs = performance.now() - t0;

    t0 = performance.now();
    const qRes = await queryInvertedIndexWithRust({
      indexPath: idxPath,
      query: 'enumerateRepositoryFiles 过站',
      limit: 10,
    });
    const idxQueryMs = performance.now() - t0;

    console.log(JSON.stringify({
      v3_1_tokenize_20x_200kb: {
        tsMs: +tsTokMs.toFixed(1),
        sidecarJsonlMs: +sidecarTokMs.toFixed(1),
        napiMs: +napiTokMs.toFixed(1),
        napiVsTsSpeedup: `${(tsTokMs / napiTokMs).toFixed(2)}x`,
        napiVsSidecarSpeedup: `${(sidecarTokMs / napiTokMs).toFixed(2)}x`,
      },
      v3_2_mmap_log_200k_lines: {
        fileMB: +(logRes.fileSize / 1024 / 1024).toFixed(2),
        ms: +mmapMs.toFixed(1),
        hits: logRes.totalHits,
      },
      v3_3_inverted_index: {
        docCount: built.docCount,
        termCount: built.termCount,
        indexKB: +(built.indexBytes / 1024).toFixed(1),
        buildMs: +idxBuildMs.toFixed(1),
        queryMs: +idxQueryMs.toFixed(1),
        hits: qRes.totalHits,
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
