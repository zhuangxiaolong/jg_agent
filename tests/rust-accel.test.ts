import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  callFastToolsAsync,
  contextTermsWithRust,
  extractExactSymbolsWithRust,
  parseManualBlocksWithRust,
  resolveFastToolsBinary,
  scanRepositoryWithRust,
  searchDictionaryWithRust,
  shutdownFastToolsWorker,
  tokenizeForFtsWithRust,
} from '../packages/rust-accel/src';

test.after(() => {
  shutdownFastToolsWorker();
});

test('jg-fast-tools binary is available and responds to ping', async () => {
  const binary = resolveFastToolsBinary();
  assert.ok(binary, 'Expected jg-fast-tools.exe to be built and discoverable');
  const pong = await callFastToolsAsync<{ version: string }>('ping', {});
  assert.equal(pong.version, '0.1.0');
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
