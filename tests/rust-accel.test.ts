import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildFtsQuery,
  contextTerms,
  extractExactSymbols,
  tokenizeForFts,
} from '../packages/context-engine/src/tokenizer';
import { DictionaryBroker } from '../packages/dictionary-context/src';
import { enumerateRepositoryFiles } from '../packages/knowledge/src/file-scanner';
import { parseCSharpFile } from '../packages/knowledge/src/parsers/csharp-parser';
import {
  buildFtsQueryWithRust,
  buildInvertedIndexWithRust,
  callFastToolsAsync,
  contextTermsWithRust,
  diffManifestWithRust,
  extractExactSymbolsWithRust,
  indexRepositoryWithRust,
  parseManualBlocksWithRust,
  parseManualFileWithRust,
  parseOfficeStreamWithRust,
  queryInvertedIndexWithRust,
  resolveFastToolsBinary,
  scanRepositoryWithRust,
  searchDictFileWithRust,
  searchDictionaryWithRust,
  searchLogMmapWithRust,
  searchTextWithRust,
  shutdownFastToolsWorker,
  tokenizeForFtsWithRust,
  type JgFastNapiAddon,
} from '../packages/rust-accel/src';

test.after(() => {
  shutdownFastToolsWorker();
});

test('jg-fast-tools binary is available and responds to ping', async () => {
  const binary = resolveFastToolsBinary();
  assert.ok(binary, 'Expected jg-fast-tools.exe to be built and discoverable');
  const pong = await callFastToolsAsync<{ version: string }>('ping', {});
  assert.equal(pong.version, '0.3.0');
});

test('P1: Rust repository scanner matches safety rules and skips sensitive files', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'jg-rust-scan-'));
  try {
    await mkdir(path.join(tempRoot, 'src'), { recursive: true });
    await mkdir(path.join(tempRoot, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(path.join(tempRoot, 'src', 'Service.cs'), 'public class OrderService {}', 'utf8');
    await writeFile(path.join(tempRoot, 'src', 'app.ts'), 'export const ok = true;', 'utf8');
    await writeFile(path.join(tempRoot, 'appsettings.json'), '{"DbOpion":"secret"}', 'utf8');
    await writeFile(path.join(tempRoot, 'secret-key.pem'), 'PRIVATE KEY', 'utf8');
    await writeFile(path.join(tempRoot, 'node_modules', 'pkg', 'index.js'), 'module.exports = {};', 'utf8');

    const rustResult = await scanRepositoryWithRust({ rootPath: tempRoot, maxFiles: 100 });
    const rustFiles = rustResult.files.map(f => f.relativePath).sort();
    assert.deepEqual(rustFiles, ['src/Service.cs', 'src/app.ts']);

    const viaScanner = await enumerateRepositoryFiles(tempRoot, { maxFiles: 100 });
    assert.deepEqual(viaScanner.files.map(f => f.relativePath).sort(), ['src/Service.cs', 'src/app.ts']);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('P1: Rust C# parser extracts classes, tables, ClassCategory, and ServiceTypeMap', async () => {
  const cs = `
[SugarTable("SFCS_RUNCARD")]
[ClassCategory(Module = "Production", Code = "PASS")]
public class ProductOperationService {
  public async Task<bool> PassStation(string sn) {
    if (string.IsNullOrEmpty(sn)) return false;
    return true;
  }
}
`;
  const tsParsed = parseCSharpFile({
    relativePath: 'ProductOperationService.cs',
    content: cs,
    contentHash: 'hash1',
    projectId: 'p1',
    sourceId: 's1',
  });
  const now = tsParsed.relations[0]?.createdAt ?? new Date().toISOString();
  const rustParsed = await callFastToolsAsync<typeof tsParsed>('parse-csharp', {
    relativePath: 'ProductOperationService.cs',
    content: cs,
    contentHash: 'hash1',
    projectId: 'p1',
    sourceId: 's1',
    now,
  });

  const tsSymKeys = tsParsed.symbols.map(s => `${s.kind}:${s.name}:${s.line}`).sort();
  const rustSymKeys = rustParsed.symbols.map(s => `${s.kind}:${s.name}:${s.line}`).sort();
  assert.deepEqual(rustSymKeys, tsSymKeys);

  const tsRelKeys = tsParsed.relations.map(r => `${r.relation}:${r.evidence}`).sort();
  const rustRelKeys = rustParsed.relations.map(r => `${r.relation}:${r.evidence}`).sort();
  assert.deepEqual(rustRelKeys, tsRelKeys);
});

test('P2: Rust tokenizer matches TS semantics for mixed CJK and identifiers', async () => {
  const sample = '请问 ProductOperation 过站报废补投时 SFCS_RUNCARD 表 HTTPServer 怎么处理？';
  const [rustTokens, rustSymbols, rustTerms, rustQuery] = await Promise.all([
    tokenizeForFtsWithRust(sample, 1200),
    extractExactSymbolsWithRust(sample, 128),
    contextTermsWithRust(sample),
    buildFtsQueryWithRust(sample, 16),
  ]);

  assert.deepEqual(new Set(rustTokens.split(' ')), new Set(tokenizeForFts(sample, 1200).split(' ')));
  assert.deepEqual(new Set(rustSymbols.split(' ')), new Set(extractExactSymbols(sample, 128).split(' ')));
  assert.deepEqual(new Set(rustTerms), new Set(contextTerms(sample)));
  assert.ok(rustQuery.includes(' OR '));
  assert.equal(rustQuery.split(' OR ').length, buildFtsQuery(sample, 16).split(' OR ').length);
});

test('P3: Rust manual parser and dictionary search match expected structure', async () => {
  const md = [
    '# 第一章 系统概述',
    '这里是 MES6 过站流程说明。',
    '- 步骤一：扫码进站',
    '- 步骤二：采集数据',
    '[工作表：工艺路线]',
    'A1 工序编码 B1 工序名称',
    'A2 OP01 B2 装配',
  ].join('\n');

  const parsed = await parseManualBlocksWithRust({ content: md, extension: '.md' });
  assert.equal(parsed.sheetCount, 1);
  assert.ok(parsed.blocks.some(b => b.type === 'heading' && b.text === '第一章 系统概述'));
  assert.ok(parsed.blocks.some(b => b.type === 'list'));
  assert.ok(parsed.blocks.some(b => b.type === 'table' && b.locator.kind === 'xlsx'));

  const dictDoc = {
    id: 'dict-1',
    name: 'MES5数据字典',
    system: 'mes5' as const,
    kind: 'dictionary' as const,
    enabled: true,
    digest: 'd1',
    content: Array.from({ length: 50 }, (_, i) => `TABLE_${i},FIELD_${i},VARCHAR2(64),过站记录字段${i}`).join('\n'),
    sourcePath: 'dict.csv',
    importedAt: new Date().toISOString(),
  };
  const rustDict = await searchDictionaryWithRust({
    query: 'TABLE_12 过站',
    offset: 0,
    limit: 5,
    documents: [{ id: dictDoc.id, name: dictDoc.name, system: dictDoc.system, digest: dictDoc.digest, content: dictDoc.content }],
  });
  assert.ok(rustDict.totalMatches >= 1);
  assert.equal(rustDict.matches[0]?.line, 13);

  const broker = new DictionaryBroker([dictDoc as never]);
  const res = await broker.call('search_dictionary', { query: 'TABLE_12 过站', limit: 5 });
  assert.equal(res.totalMatches, rustDict.totalMatches);
});

test('v2: search-text, index-repo, parse-manual-file, search-dict-file cache, and diff-manifest', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'jg-rust-v2-'));
  try {
    await mkdir(path.join(tempRoot, 'src'), { recursive: true });
    const csPath = path.join(tempRoot, 'src', 'OrderService.cs');
    await writeFile(
      csPath,
      '[SugarTable("SFCS_ORDER")]\npublic class OrderService {\n  public void PassOrder(string sn) {}\n}\n',
      'utf8',
    );
    const mdPath = path.join(tempRoot, 'manual.md');
    await writeFile(
      mdPath,
      '# 第一章 概述\n这里是 MES 过站操作说明。\n- 步骤一：扫码\n- 步骤二：确认\n',
      'utf8',
    );
    const dictPath = path.join(tempRoot, 'dict.csv');
    await writeFile(
      dictPath,
      Array.from({ length: 200 }, (_, i) => `TBL_${i},COL_${i},VARCHAR2(64),过站字段说明_${i}`).join('\n'),
      'utf8',
    );

    // 1. search-text
    const searchRes = await searchTextWithRust({
      rootPath: tempRoot,
      pattern: 'PassOrder',
      extensions: ['.cs'],
    });
    assert.equal(searchRes.totalHits, 1);
    assert.equal(searchRes.hits[0]?.file, 'src/OrderService.cs');
    assert.equal(searchRes.hits[0]?.line, 3);

    // 2. index-repo (initial + incremental)
    const idx1 = await indexRepositoryWithRust({
      rootPath: tempRoot,
      projectId: 'p1',
      sourceId: 's1',
    });
    assert.ok(idx1.changedFiles >= 2);
    const csEntry = idx1.files.find(f => f.relativePath === 'src/OrderService.cs');
    assert.ok(csEntry, 'Expected OrderService.cs in index-repo result');
    assert.ok(csEntry.symbols.some(s => s.kind === 'sql-table' && s.name === 'SFCS_ORDER'));

    const knownHashes = Object.fromEntries(idx1.files.map(f => [f.relativePath, f.contentHash]));
    const idx2 = await indexRepositoryWithRust({
      rootPath: tempRoot,
      projectId: 'p1',
      sourceId: 's1',
      knownHashes,
    });
    assert.equal(idx2.changedFiles, 0);
    assert.equal(idx2.unchangedFiles, idx1.changedFiles);

    // 3. parse-manual-file + search-dict-file (cold then cached)
    const manualRes = await parseManualFileWithRust({ filePath: mdPath });
    assert.ok(manualRes.extractedChars > 0);
    assert.ok(manualRes.blocks.some(b => b.type === 'heading' && b.text === '第一章 概述'));

    const dict1 = await searchDictFileWithRust({ filePath: dictPath, query: 'TBL_123 过站', limit: 5 });
    assert.equal(dict1.cacheHit, false);
    assert.equal(dict1.matches[0]?.line, 124);

    const dict2 = await searchDictFileWithRust({ filePath: dictPath, query: 'TBL_150 过站', limit: 5 });
    assert.equal(dict2.cacheHit, true);
    assert.equal(dict2.matches[0]?.line, 151);

    // 4. diff-manifest
    const diff1 = await diffManifestWithRust({ rootPath: tempRoot, baseline: knownHashes });
    assert.equal(diff1.added.length, 0);
    assert.equal(diff1.modified.length, 0);
    assert.equal(diff1.deleted.length, 0);

    await writeFile(csPath, '// modified\n' + '[SugarTable("SFCS_ORDER")]\npublic class OrderService {}\n', 'utf8');
    await writeFile(path.join(tempRoot, 'src', 'NewFile.ts'), 'export const v = 2;\n', 'utf8');
    const diff2 = await diffManifestWithRust({
      rootPath: tempRoot,
      baseline: { ...knownHashes, 'src/Removed.cs': 'deadbeef' },
    });
    assert.deepEqual(diff2.added.map(a => a.path), ['src/NewFile.ts']);
    assert.deepEqual(diff2.modified.map(m => m.path), ['src/OrderService.cs']);
    assert.deepEqual(diff2.deleted, ['src/Removed.cs']);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('v3: N-API zero-copy addon, mmap log search, streaming Office, and persistent inverted index', async () => {
  // 1. N-API native addon (in-process, zero JSON serialization)
  const req = createRequire(import.meta.url);
  const napiPath = path.resolve('apps/desktop/resources/runtime/jg-fast-tools/jg_fast_napi.node');
  const addon = req(napiPath) as JgFastNapiAddon;
  assert.equal(addon.version(), '0.1.0');
  const sample = '请问 ProductOperation 过站报废补投时 SFCS_RUNCARD 表 HTTPServer 怎么处理？';
  assert.deepEqual(new Set(addon.tokenizeForFts(sample, 1200).split(' ')), new Set(tokenizeForFts(sample, 1200).split(' ')));
  assert.deepEqual(new Set(addon.extractExactSymbols(sample, 128).split(' ')), new Set(extractExactSymbols(sample, 128).split(' ')));
  assert.deepEqual(new Set(addon.contextTerms(sample)), new Set(contextTerms(sample)));
  assert.ok(addon.buildFtsQuery(sample, 16).includes(' OR '));

  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'jg-rust-v3-'));
  try {
    // 2. mmap log search
    const logPath = path.join(tempRoot, 'mes.log');
    await writeFile(
      logPath,
      Array.from({ length: 500 }, (_, i) =>
        i === 123
          ? `2026-12-31 11:00:00 ERROR [PassStation] SFCS_RUNCARD timeout sn=SN${i}`
          : `2026-12-31 11:00:00 INFO [Heartbeat] ok seq=${i}`,
      ).join('\n'),
      'utf8',
    );
    const logRes = await searchLogMmapWithRust({ filePath: logPath, pattern: 'ERROR.*SFCS_RUNCARD', isRegex: true });
    assert.equal(logRes.totalLines, 500);
    assert.equal(logRes.totalHits, 1);
    assert.equal(logRes.hits[0]?.line, 124);

    // 3. streaming Office (.xlsx via fflate zip helper)
    const { zipSync, strToU8 } = await import('fflate');
    const xlsxPath = path.join(tempRoot, 'demo.xlsx');
    const xlsxBytes = zipSync({
      'xl/sharedStrings.xml': strToU8('<sst><si><t>工单号</t></si><si><t>WO-2026-001</t></si></sst>'),
      'xl/worksheets/sheet1.xml': strToU8('<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row></sheetData></worksheet>'),
    });
    await writeFile(xlsxPath, xlsxBytes);
    const officeRes = await parseOfficeStreamWithRust({ filePath: xlsxPath });
    assert.equal(officeRes.kind, 'xlsx');
    assert.equal(officeRes.sections, 1);
    assert.ok(officeRes.text.includes('工单号'));
    assert.ok(officeRes.text.includes('WO-2026-001'));

    // 4. persistent inverted index (build + query)
    const repoDir = path.join(tempRoot, 'repo');
    await mkdir(repoDir, { recursive: true });
    await writeFile(path.join(repoDir, 'OrderService.cs'), 'public class OrderService { void PassOrderStation() {} }', 'utf8');
    await writeFile(path.join(repoDir, 'InventoryService.cs'), 'public class InventoryService { void AllocateStock() {} }', 'utf8');
    const idxPath = path.join(tempRoot, 'repo.jgidx');
    const built = await buildInvertedIndexWithRust({ rootPath: repoDir, indexPath: idxPath });
    assert.equal(built.docCount, 2);
    assert.ok(built.indexBytes > 0);

    const qRes = await queryInvertedIndexWithRust({ indexPath: idxPath, query: 'PassOrderStation' });
    assert.ok(qRes.totalHits >= 1);
    assert.equal(qRes.hits[0]?.path, 'OrderService.cs');
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Fallback works cleanly when JG_DISABLE_RUST=1', async () => {
  const prev = process.env.JG_DISABLE_RUST;
  process.env.JG_DISABLE_RUST = '1';
  try {
    assert.equal(resolveFastToolsBinary(), undefined);
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'jg-fallback-'));
    try {
      await writeFile(path.join(tempRoot, 'demo.ts'), 'export const x = 1;', 'utf8');
      const res = await enumerateRepositoryFiles(tempRoot, { maxFiles: 10 });
      assert.deepEqual(res.files.map(f => f.relativePath), ['demo.ts']);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  } finally {
    if (prev === undefined) delete process.env.JG_DISABLE_RUST;
    else process.env.JG_DISABLE_RUST = prev;
  }
});
