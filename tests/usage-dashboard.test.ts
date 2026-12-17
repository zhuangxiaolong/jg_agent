import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LocalStore, SCHEMA_VERSION } from '../packages/storage/src';
import { BUILTIN_USAGE_PRICE_PRESETS, calculateRelayUnitPrice, calculateUsageCost, classifyUsageError, inferModelVendor, normalizeUsageSettings, resolveModelPricing } from '../packages/domain/src/usage';
import { UsageTracker } from '../apps/desktop/src/main/usage-tracker';

test('v32 旧库升级到 v33 保留历史用量记录并补齐默认列', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'jg-usage-mig-'));
  const dbPath = path.join(dir, 'legacy.db');
  try {
    const initStore = await LocalStore.open(dbPath);
    initStore.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DROP TABLE usage_records;
      CREATE TABLE usage_records (
        id TEXT PRIMARY KEY, session_id TEXT, project_id TEXT, run_id TEXT, runtime_kind TEXT NOT NULL,
        model TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER, cached_tokens INTEGER, created_at TEXT NOT NULL, value TEXT NOT NULL
      );
      INSERT INTO usage_records VALUES (
        'legacy-1', 'sess-1', NULL, 'run-1', 'codex', 'gpt-5', 1000, 200, 300, '2026-12-10T08:00:00.000Z',
        '{"id":"legacy-1","runtimeKind":"codex","model":"gpt-5","inputTokens":1000,"outputTokens":200,"cachedTokens":300,"createdAt":"2026-12-10T08:00:00.000Z"}'
      );
      PRAGMA user_version = 32;
    `);
    raw.close();

    const upgraded = await LocalStore.open(dbPath);
    try {
      assert.equal(SCHEMA_VERSION, 33);
      const page = upgraded.queryUsageEvents({ range: 'all' });
      assert.equal(page.total, 1);
      assert.equal(page.items[0].id, 'legacy-1');
      assert.equal(page.items[0].status, 'completed');
      assert.equal(page.items[0].sourceKind, 'turn');
      assert.equal(page.items[0].hasUsage, true);
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('UsageTracker 异步防抖批量写入、错误脱敏与总开关关闭生效', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'jg-usage-tracker-'));
  const store = await LocalStore.open(path.join(dir, 'tracker.db'));
  try {
    const tracker = new UsageTracker(store, text => text.replace(/secret-token-xyz/g, '[已脱敏]'), { flushIntervalMs: 5000, maxBatchSize: 50 });
    tracker.enqueue({
      id: 'rec-1',
      runtimeKind: 'claude_agent_sdk',
      model: 'claude-sonnet-4-6',
      inputTokens: 10_000,
      outputTokens: 2_000,
      cachedTokens: 2_500,
      createdAt: '2026-12-14T02:00:00.000Z',
      sourceKind: 'turn',
      status: 'completed',
      retryCount: 0,
      durationMs: 1800,
      ttftMs: 420,
      hasUsage: true,
    });
    tracker.enqueue({
      id: 'rec-2',
      runtimeKind: 'antigravity_sdk',
      model: 'gemini-3-flash',
      createdAt: '2026-12-14T02:05:00.000Z',
      sourceKind: 'quick_chat',
      status: 'failed',
      retryCount: 2,
      errorSummary: 'HTTP 429 rate limit with Bearer secret-token-xyz and sk-1234567890abcdef',
      hasUsage: false,
    });
    // 防抖期间尚未刷盘，不阻塞主链路
    assert.equal(store.listUsage().length, 0);
    tracker.flush();
    assert.equal(store.listUsage().length, 2);

    const errors = store.queryUsageEvents({ onlyErrors: true, range: 'all' });
    assert.equal(errors.total, 1);
    assert.equal(errors.items[0].errorCode, 'rate_limit');
    assert.doesNotMatch(errors.items[0].errorSummary ?? '', /secret-token-xyz|sk-1234567890abcdef/);

    // 关闭采集开关后不写入新记录
    store.saveUsageSettings({ ...store.getUsageSettings(), enabled: false });
    tracker.refreshSettings();
    tracker.enqueue({
      id: 'rec-3',
      runtimeKind: 'codex',
      model: 'gpt-5',
      createdAt: '2026-12-14T02:10:00.000Z',
      status: 'completed',
      hasUsage: false,
    });
    tracker.flush();
    assert.equal(store.listUsage().length, 2);
    tracker.close();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('用量看板 SQL 聚合、多币种计价、健康时间线、额度与过期清理', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'jg-usage-dash-'));
  const store = await LocalStore.open(path.join(dir, 'dash.db'));
  try {
    const now = new Date('2026-12-14T10:30:00+08:00');
    store.saveUsageSettings({
      prices: {
        'claude-sonnet-4-*': { inputPerMillion: 3, outputPerMillion: 15, cachedPerMillion: 0.3, currency: 'USD' },
        'gemini-3-flash': BUILTIN_USAGE_PRICE_PRESETS['gemini-3-flash'],
      },
      currency: 'USD',
      usdToCnyRate: 7.2,
      dailyBudget: 1,
      weeklyBudget: 10,
      monthlyBudget: 50,
      warningThresholdPct: 80,
      retainDays: 30,
      enabled: true,
    });

    store.saveUsageBatch([
      {
        id: 'u1',
        runtimeKind: 'claude_agent_sdk',
        model: 'claude-sonnet-4-6',
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cachedTokens: 500_000,
        createdAt: '2026-12-14T01:30:00.000Z',
        sourceKind: 'turn',
        status: 'completed',
        retryCount: 0,
        durationMs: 2000,
        ttftMs: 500,
        hasUsage: true,
      },
      {
        id: 'u2',
        runtimeKind: 'antigravity_sdk',
        model: 'gemini-3-flash',
        inputTokens: 500_000,
        outputTokens: 50_000,
        cachedTokens: 0,
        createdAt: '2026-12-14T02:00:00.000Z',
        sourceKind: 'agent_task',
        status: 'failed',
        retryCount: 1,
        errorCode: 'timeout',
        errorSummary: '请求超时',
        hasUsage: true,
      },
      {
        id: 'u3-old',
        runtimeKind: 'codex',
        model: 'unpriced-model',
        inputTokens: 1000,
        outputTokens: 100,
        createdAt: '2026-10-01T00:00:00.000Z',
        sourceKind: 'turn',
        status: 'completed',
        hasUsage: true,
      },
    ]);

    const summary = store.getUsageDashboard({ range: '7d' }, now);
    assert.equal(summary.currency, 'USD');
    assert.equal(summary.kpi.totalRequests, 2);
    assert.equal(summary.kpi.successRequests, 1);
    assert.equal(summary.kpi.failedRequests, 1);
    assert.equal(summary.kpi.totalRetries, 1);
    assert.equal(summary.kpi.inputTokens, 1_500_000);
    assert.equal(summary.kpi.outputTokens, 150_000);
    assert.equal(summary.kpi.cachedTokens, 500_000);
    assert.equal(summary.kpi.totalTokens, 1_650_000);
    // 500k / 1500k = 33.3%
    assert.equal(summary.kpi.cacheHitRate, 33.3);
    // claude: (0.5M*3 + 0.1M*15 + 0.5M*0.3) = 1.5 + 1.5 + 0.15 = 3.15 USD
    // gemini: (0.5M*0.3 + 0.05M*2.5) = 0.15 + 0.125 = 0.275 USD -> total 3.425 USD
    assert.ok(Math.abs(summary.kpi.totalCost - 3.425) < 0.0001);
    assert.equal(summary.kpi.pricedRequests, 2);
    assert.equal(summary.healthTimeline.overallSuccessRate, 50);
    assert.equal(summary.distribution.length, 2);
    assert.equal(summary.quotas.find(q => q.period === 'daily')?.status, 'exceeded');

    // 清理 30 天前数据应删除 u3-old
    const pruned = store.pruneUsage(30, now);
    assert.equal(pruned.deleted, 1);
    assert.equal(pruned.remaining, 2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('价格前缀匹配、多币种换算与错误分类辅助函数', () => {
  const pricing = resolveModelPricing('claude-sonnet-4-6-20261201', { 'claude-sonnet-4-*': { inputPerMillion: 3, outputPerMillion: 15, currency: 'USD' } });
  assert.equal(pricing?.inputPerMillion, 3);
  const calc = calculateUsageCost(
    { model: 'claude-sonnet-4-6-20261201', inputTokens: 1_000_000, outputTokens: 0 },
    { prices: { 'claude-sonnet-4-*': { inputPerMillion: 3, outputPerMillion: 15, currency: 'USD' } }, currency: 'CNY', usdToCnyRate: 7.2 },
  );
  assert.equal(calc.priced, true);
  assert.equal(calc.currency, 'CNY');
  assert.ok(Math.abs((calc.cost ?? 0) - 21.6) < 0.0001);
  assert.equal(classifyUsageError('HTTP 429 Too Many Requests', 'failed'), 'rate_limit');
  assert.equal(classifyUsageError('Invalid API key 401', 'failed'), 'auth');
  assert.equal(classifyUsageError('socket ECONNRESET', 'failed'), 'network');
  assert.equal(classifyUsageError('anything', 'interrupted'), 'aborted');
});

test('用量看板排除 antigravity_cli 并固定返回三大 Runtime 汇总', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'jg-usage-rt-'));
  const store = await LocalStore.open(path.join(dir, 'rt.db'));
  try {
    const now = new Date('2026-12-14T12:00:00+08:00');
    store.saveUsageBatch([
      {
        id: 'rt-ag-cli',
        runtimeKind: 'antigravity_cli',
        model: 'gemini-cli-test',
        inputTokens: 999_000,
        outputTokens: 1_000,
        createdAt: '2026-12-14T02:00:00.000Z',
        status: 'completed',
        hasUsage: true,
      },
      {
        id: 'rt-ag-sdk',
        runtimeKind: 'antigravity_sdk',
        model: 'gemini-4-neon',
        inputTokens: 600_000,
        outputTokens: 100_000,
        createdAt: '2026-12-14T02:10:00.000Z',
        status: 'completed',
        hasUsage: true,
      },
      {
        id: 'rt-claude',
        runtimeKind: 'claude_agent_sdk',
        model: 'claude-sonnet-4-6',
        inputTokens: 200_000,
        outputTokens: 100_000,
        createdAt: '2026-12-14T02:20:00.000Z',
        status: 'failed',
        hasUsage: true,
      },
    ]);

    const summary = store.getUsageDashboard({ range: '7d' }, now);
    assert.deepEqual(summary.availableRuntimes, ['antigravity_sdk', 'claude_agent_sdk', 'codex']);
    assert.equal(summary.availableModels.includes('gemini-cli-test'), false);
    assert.equal(summary.kpi.totalRequests, 2);
    assert.equal(summary.kpi.totalTokens, 1_000_000);

    assert.equal(summary.runtimeSummaries.length, 3);
    assert.deepEqual(summary.runtimeSummaries.map(r => r.label), ['Antigravity', 'Claude', 'Codex']);
    assert.equal(summary.runtimeSummaries[0].requests, 1);
    assert.equal(summary.runtimeSummaries[0].totalTokens, 700_000);
    assert.equal(summary.runtimeSummaries[0].tokenShare, 70);
    assert.equal(summary.runtimeSummaries[1].requests, 1);
    assert.equal(summary.runtimeSummaries[1].failedRequests, 1);
    assert.equal(summary.runtimeSummaries[1].tokenShare, 30);
    assert.equal(summary.runtimeSummaries[2].requests, 0);
    assert.equal(summary.runtimeSummaries[2].totalTokens, 0);

    // 单选某个 Runtime 时，KPI 按选中过滤，但三大 Runtime 汇总卡仍完整保留便于对比
    const filtered = store.getUsageDashboard({ range: '7d', runtimeKind: 'claude_agent_sdk' }, now);
    assert.equal(filtered.kpi.totalRequests, 1);
    assert.equal(filtered.runtimeSummaries.length, 3);
    assert.equal(filtered.runtimeSummaries[0].requests, 1);

    // 事件列表同样排除 antigravity_cli
    const events = store.queryUsageEvents({ range: '7d' }, now);
    assert.equal(events.total, 2);
    assert.equal(events.items.some(item => item.runtimeKind === 'antigravity_cli'), false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('厂商中转站倍率计价、最新主流参考价(含 gpt-6.3-astra)与自定义顺序持久化', async () => {
  assert.ok(BUILTIN_USAGE_PRICE_PRESETS['gpt-6.3-astra']);
  assert.ok(BUILTIN_USAGE_PRICE_PRESETS['claude-opus-5-5']);
  assert.ok(BUILTIN_USAGE_PRICE_PRESETS['gemini-4-neon']);
  assert.ok(BUILTIN_USAGE_PRICE_PRESETS['grok-4']);

  assert.equal(inferModelVendor('gpt-6.3-astra'), 'gpt');
  assert.equal(inferModelVendor('claude-opus-5-5'), 'claude');
  assert.equal(inferModelVendor('gemini-4-neon'), 'gemini');
  assert.equal(inferModelVendor('grok-4'), 'grok');
  assert.equal(inferModelVendor('deepseek-reasoner'), 'deepseek');
  assert.equal(inferModelVendor('custom-alias', 'claude'), 'claude');

  // 原厂价 USD 2.5 / 15，汇率 7，GPT 中转站倍率 0.2 -> 中转输入 ¥3.5 / 1M，中转输出 ¥21 / 1M
  const relayIn = calculateRelayUnitPrice(2.5, 'USD', 'CNY', 0.2, 7);
  const relayOut = calculateRelayUnitPrice(15, 'USD', 'CNY', 0.2, 7);
  assert.ok(Math.abs((relayIn ?? 0) - 3.5) < 0.0001);
  assert.ok(Math.abs((relayOut ?? 0) - 21) < 0.0001);

  const settings = normalizeUsageSettings({
    prices: {
      'gpt-6.3-astra': BUILTIN_USAGE_PRICE_PRESETS['gpt-6.3-astra'],
      'claude-opus-5-5': BUILTIN_USAGE_PRICE_PRESETS['claude-opus-5-5'],
    },
    vendorMultipliers: { gpt: 0.2, claude: 0.5 },
    priceOrder: ['claude-opus-5-5', 'gpt-6.3-astra', 'non-existent'],
    currency: 'CNY',
    usdToCnyRate: 7,
  });
  assert.deepEqual(settings.priceOrder, ['claude-opus-5-5', 'gpt-6.3-astra']);
  assert.equal(settings.vendorMultipliers?.gpt, 0.2);
  assert.equal(settings.vendorMultipliers?.claude, 0.5);
  assert.equal(settings.vendorMultipliers?.gemini, 1);

  // 1M input + 100k output on gpt-6.3-astra: 1*3.5 + 0.1*21 = ¥5.6
  const gptCost = calculateUsageCost(
    { model: 'gpt-6.3-astra', inputTokens: 1_000_000, outputTokens: 100_000 },
    settings,
  );
  assert.equal(gptCost.priced, true);
  assert.equal(gptCost.currency, 'CNY');
  assert.ok(Math.abs((gptCost.cost ?? 0) - 5.6) < 0.0001);
});
