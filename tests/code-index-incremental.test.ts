import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseCSharpFile, parseTypeScriptFile, scanCodeFile, scanCodeRepository } from '../packages/knowledge/src/engine';
import { LocalStore } from '../packages/storage/src';
import { ContextEngine } from '../packages/context-engine/src';
import { localContextAdapters } from '../packages/context-engine/src/adapters';

test('TS Compiler API 解析器提取类、接口、函数与 import 关系', () => {
  const code = [
    "import { helper } from './helper';",
    'export interface OrderPayload { id: string }',
    'export class OrderService { submit() { return helper(); } }',
    'export function createOrder() { return new OrderService(); }',
  ].join('\n');
  const parsed = parseTypeScriptFile({
    relativePath: 'src/order.ts',
    content: code,
    contentHash: 'h1',
    language: 'typescript',
    projectId: 'p1',
    sourceId: 'code:p1',
  });
  const names = new Set(parsed.symbols.map(s => s.name));
  assert.ok(names.has('OrderPayload'));
  assert.ok(names.has('OrderService'));
  assert.ok(names.has('submit'));
  assert.ok(names.has('createOrder'));
  assert.ok(parsed.relations.some(r => r.relation === 'references' && r.toId === 'module:./helper'));
});

test('C# 解析器提取 MES6 SugarTable/ClassCategory/ServiceTypeMap 并支持一跳召回', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'jg-cs-index-'));
  const store = await LocalStore.open(path.join(dir, 'local.db'));
  try {
    const csEntity = [
      '[SugarTable("SFCS_RUNCARD")]',
      'public class SfcsRuncardEntity { public string Sn { get; set; } }',
      '[ClassCategory(Module = "Production", Code = "PASS_STATION")]',
      'public class PassStationBizService { public void Execute() {} }',
    ].join('\n');
    const csMap = [
      'public static class ProductionServiceTypeMap {',
      '  public static readonly Dictionary<string, Type> Map = new() { ["PASS_STATION"] = typeof(PassStationBizService) };',
      '}',
    ].join('\n');

    const r1 = parseCSharpFile({ relativePath: 'Domain/SfcsRuncardEntity.cs', content: csEntity, contentHash: 'h1', projectId: 'p1', sourceId: 'code:p1' });
    const r2 = parseCSharpFile({ relativePath: 'Application/ProductionServiceTypeMap.cs', content: csMap, contentHash: 'h2', projectId: 'p1', sourceId: 'code:p1' });

    assert.ok(r1.symbols.some(s => s.kind === 'sql-table' && s.name === 'SFCS_RUNCARD'));
    assert.ok(r1.relations.some(r => r.relation === 'maps-to' && r.evidence?.includes('SFCS_RUNCARD')));
    assert.ok(r1.relations.some(r => r.relation === 'belongs-to' && r.evidence?.includes('Production:PASS_STATION')));
    assert.ok(r2.relations.some(r => r.relation === 'maps-to' && r.evidence?.includes('PassStationBizService')));

    // 写入 LocalStore 验证一跳关系召回
    const now = '2026-12-12T00:00:00.000Z';
    store.saveKnowledgeSource({ id: 'code:p1', kind: 'code_index', name: 'MES6', system: 'MES6', projectId: 'p1', status: 'active', trust: 'untrusted_project_data', createdAt: now, updatedAt: now });
    store.replaceKnowledgeSymbols('p1', 'code:p1', [...r1.symbols, ...r2.symbols]);
    store.saveKnowledgeRelations([...r1.relations, ...r2.relations]);

    const engine = new ContextEngine(localContextAdapters(store, () => false), () => store.contextRevision(), () => store.listKnowledgeRelations());
    const res = await engine.query({ text: 'SFCS_RUNCARD', system: 'MES6', projectId: 'p1', kinds: ['code_symbol'] });
    const hitTitles = new Set(res.hits.map(h => h.title));
    assert.ok(hitTitles.has('SFCS_RUNCARD'));
    assert.ok(hitTitles.has('SfcsRuncardEntity'), '应通过 knowledge_relations 一跳扩展召回映射实体类');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('单文件增量刷新与删除同步更新符号和 FTS5', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'jg-inc-'));
  const repo = path.join(dir, 'repo');
  mkdirSync(path.join(repo, 'src'), { recursive: true });
  const store = await LocalStore.open(path.join(dir, 'local.db'));
  try {
    writeFileSync(path.join(repo, 'src', 'a.ts'), 'export function alphaWorker() { return 1; }');
    const scan = await scanCodeRepository(repo, 'p1', 'code:p1');
    assert.ok(scan.symbols.some(s => s.name === 'alphaWorker'));

    // 修改单文件并增量解析
    writeFileSync(path.join(repo, 'src', 'a.ts'), 'export function betaWorker() { return 2; }');
    const single = await scanCodeFile(repo, 'src/a.ts', 'p1', 'code:p1');
    assert.ok(single.file);
    const now = new Date().toISOString();
    store.saveKnowledgeSource({ id: 'code:p1', kind: 'code_index', name: 'Demo', projectId: 'p1', status: 'active', trust: 'untrusted_project_data', createdAt: now, updatedAt: now });
    store.upsertFileKnowledge({
      projectId: 'p1',
      sourceId: 'code:p1',
      filePath: 'src/a.ts',
      document: { id: 'code:p1:src/a.ts', sourceId: 'code:p1', kind: 'code', title: 'src/a.ts', locator: 'src/a.ts', contentHash: single.file!.contentHash, projectId: 'p1', updatedAt: now },
      chunks: [],
      symbols: single.symbols,
      relations: single.relations,
    });
    assert.ok(store.searchContextFts({ query: 'betaWorker', kinds: ['code_symbol'] }).length > 0);

    store.deleteFileKnowledge('p1', 'code:p1', 'src/a.ts');
    assert.equal(store.searchContextFts({ query: 'betaWorker', kinds: ['code_symbol'] }).length, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
