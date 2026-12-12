import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { buildFtsQuery, tokenizeForFts } from '../packages/context-engine/src/tokenizer';
import { LocalStore, SCHEMA_VERSION } from '../packages/storage/src';

test('CJK + 代码标识符预分词与 FTS5 特殊字符转义', () => {
  const tokens = tokenizeForFts('ProductOperation 过站报工 SFCS_RUNCARD');
  assert.ok(tokens.includes('productoperation'));
  assert.ok(tokens.includes('product'));
  assert.ok(tokens.includes('operation'));
  assert.ok(tokens.includes('sfcs_runcard'));
  assert.ok(tokens.includes('sfcs'));
  assert.ok(tokens.includes('过站'));
  assert.ok(tokens.includes('报工'));

  const query = buildFtsQuery('MES6 (过站)* "报错": -test ^abc');
  assert.ok(query.length > 0);
  assert.ok(!/[*+:^()-]/.test(query.replaceAll('"', '').replaceAll(' OR ', ' ')));
});

test('SQLite v31 -> v32 原地迁移自动建立 context_fts 并回填历史数据', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'jg-fts-mig-'));
  const dbPath = path.join(dir, 'legacy.db');
  try {
    // 先用当前 store 初始化并降级 user_version=31 + 删除 context_fts 模拟 v31 旧库
    const initStore = await LocalStore.open(dbPath);
    initStore.saveMemory({
      id: 'mem-legacy-1',
      title: '过站事务规范',
      content: 'MES6 过站主流程必须复用 SqlSugarUnitOfWorkFilter 事务',
      createdAt: '2026-12-01T00:00:00.000Z',
      status: 'active',
    });
    initStore.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec('DROP TABLE IF EXISTS context_fts; PRAGMA user_version = 31;');
    raw.close();

    // 重新打开应自动从 v31 迁移至 v32 并回填 context_fts
    const upgraded = await LocalStore.open(dbPath);
    try {
      assert.equal(SCHEMA_VERSION, 32);
      const hits = upgraded.searchContextFts({ query: '过站 SqlSugarUnitOfWorkFilter', kinds: ['memory'] });
      assert.ok(hits.some(hit => hit.itemKey === 'mem-legacy-1'));
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('10k 片段规模下 FTS5 检索 P95 延迟 < 120ms', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'jg-fts-perf-'));
  const store = await LocalStore.open(path.join(dir, 'perf.db'));
  try {
    const now = '2026-12-10T00:00:00.000Z';
    store.db.transaction(() => {
      const stmt = store.db.prepare(
        'INSERT INTO context_fts(item_key, kind, project_id, system, source_id, title_tokens, body_tokens, exact_symbols) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      );
      for (let i = 0; i < 10_000; i += 1) {
        const isTarget = i === 7777;
        stmt.run(
          `chunk-${i}`,
          'code_file',
          'proj-1',
          'MES6',
          'code:proj-1',
          isTarget ? 'productoperation 过站 站位 校验' : `module${i} 服务 模块 处理`,
          isTarget ? 'sfcs_runcard 过站校验 工单状态 批次检查' : `routine handler payload item ${i} ${now}`,
          isTarget ? 'sfcs_runcard productoperation' : `handler_${i}`,
        );
      }
    });

    const samples: number[] = [];
    for (let run = 0; run < 20; run += 1) {
      const t0 = performance.now();
      const hits = store.searchContextFts({ query: 'ProductOperation 过站校验 SFCS_RUNCARD', limit: 20 });
      samples.push(performance.now() - t0);
      assert.ok(hits.some(h => h.itemKey === 'chunk-7777'));
    }
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.floor(samples.length * 0.95)];
    assert.ok(p95 < 120, `预期 10k 片段 FTS5 P95 < 120ms，实际 ${p95.toFixed(2)}ms`);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
