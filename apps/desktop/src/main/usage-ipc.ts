import { dialog, type BrowserWindow } from 'electron';
import { writeFile } from 'node:fs/promises';
import { z } from 'zod';
import type { LocalStore } from '../../../../packages/storage/src';
import type { UsageTracker } from './usage-tracker';

const amount = z.number().nonnegative().max(1_000_000).optional();
const tokenLimit = z.number().int().nonnegative().max(1_000_000_000_000).optional();
const currencySchema = z.enum(['CNY', 'USD']);
const vendorSchema = z.enum(['gpt', 'claude', 'gemini', 'grok', 'deepseek', 'other']);
const multiplierSchema = z.number().positive().max(100);
const rangeSchema = z.enum(['cycle', 'today', '7d', '30d', 'all']);
const runtimeKindSchema = z.enum(['codex', 'jinggong', 'claude_agent_sdk', 'antigravity_sdk', 'antigravity_cli', 'all']);
const statusSchema = z.enum(['completed', 'failed', 'interrupted', 'cancelled', 'all']);
const errorCodeSchema = z.enum(['rate_limit', 'timeout', 'auth', 'network', 'aborted', 'runtime_error', 'unknown', 'all']);

const settingsSchema = z.object({
  prices: z.record(
    z.string().min(1).max(180),
    z.object({
      inputPerMillion: amount,
      outputPerMillion: amount,
      cachedPerMillion: amount,
      currency: currencySchema.optional(),
      vendor: vendorSchema.optional(),
    }).strict(),
  ),
  vendorMultipliers: z.object({
    gpt: multiplierSchema.optional(),
    claude: multiplierSchema.optional(),
    gemini: multiplierSchema.optional(),
    grok: multiplierSchema.optional(),
    deepseek: multiplierSchema.optional(),
    other: multiplierSchema.optional(),
  }).strict().optional(),
  priceOrder: z.array(z.string().min(1).max(180)).max(300).optional(),
  dailyBudget: amount,
  weeklyBudget: amount,
  monthlyBudget: amount,
  dailyTokenLimit: tokenLimit,
  weeklyTokenLimit: tokenLimit,
  monthlyTokenLimit: tokenLimit,
  weekStartDay: z.number().int().min(0).max(6).optional(),
  warningThresholdPct: z.number().min(10).max(100).optional(),
  currency: currencySchema.optional(),
  usdToCnyRate: z.number().positive().max(100).optional(),
  enabled: z.boolean().optional(),
  retainDays: z.number().int().min(7).max(365).optional(),
}).strict().refine(item => Object.keys(item.prices).length <= 300, '模型价格最多配置 300 项');

const dashboardQuerySchema = z.object({
  range: rangeSchema,
  runtimeKind: runtimeKindSchema.optional(),
  model: z.string().max(180).optional(),
}).strict();

const eventsQuerySchema = z.object({
  range: rangeSchema.optional(),
  onlyErrors: z.boolean().optional(),
  status: statusSchema.optional(),
  errorCode: errorCodeSchema.optional(),
  runtimeKind: runtimeKindSchema.optional(),
  model: z.string().max(180).optional(),
  query: z.string().max(180).optional(),
  page: z.number().int().min(1).max(10_000).optional(),
  pageSize: z.number().int().min(10).max(200).optional(),
}).strict();

const exportSchema = z.object({
  format: z.enum(['csv', 'json']),
  query: eventsQuerySchema.optional(),
}).strict();

function csvCell(value: unknown): string {
  const text = value === undefined || value === null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function registerUsageIpc(
  store: LocalStore,
  handle: (channel: string, callback: (...args: any[]) => unknown) => void,
  options?: { tracker?: UsageTracker; getWindow?: () => BrowserWindow | undefined },
) {
  handle('usage:overview', () => {
    options?.tracker?.flush();
    return { records: store.listUsage(), settings: store.getUsageSettings() };
  });

  handle('usage:dashboard', (value: unknown) => {
    options?.tracker?.flush();
    const query = dashboardQuerySchema.parse(value ?? { range: '7d' });
    return store.getUsageDashboard(query);
  });

  handle('usage:events', (value: unknown) => {
    options?.tracker?.flush();
    const query = eventsQuerySchema.parse(value ?? {});
    return store.queryUsageEvents(query);
  });

  handle('usage:settings', (value: unknown) => {
    const input = settingsSchema.parse(value);
    store.saveUsageSettings(input);
    options?.tracker?.refreshSettings();
    return store.getUsageSettings();
  });

  handle('usage:prune', (retainDays?: unknown) => {
    options?.tracker?.flush();
    const days = retainDays === undefined ? undefined : z.number().int().min(7).max(365).parse(retainDays);
    return store.pruneUsage(days);
  });

  handle('usage:export', async (value: unknown) => {
    options?.tracker?.flush();
    const input = exportSchema.parse(value);
    const stamp = new Date().toISOString().slice(0, 10);
    const ext = input.format;
    const parent = options?.getWindow?.();
    const picked = await dialog.showSaveDialog(parent && !parent.isDestroyed() ? parent : undefined as never, {
      title: '导出用量明细',
      defaultPath: `jinggong-usage-${stamp}.${ext}`,
      filters: ext === 'csv' ? [{ name: 'CSV 文件', extensions: ['csv'] }] : [{ name: 'JSON 文件', extensions: ['json'] }],
    });
    if (picked.canceled || !picked.filePath) return { canceled: true, count: 0 };
    const page = store.queryUsageEvents({ ...(input.query ?? {}), page: 1, pageSize: 200 });
    const allItems = [...page.items];
    const maxPages = Math.min(50, Math.ceil(page.total / 200));
    for (let current = 2; current <= maxPages; current += 1) {
      allItems.push(...store.queryUsageEvents({ ...(input.query ?? {}), page: current, pageSize: 200 }).items);
    }
    if (ext === 'json') {
      await writeFile(picked.filePath, JSON.stringify({ exportedAt: new Date().toISOString(), total: allItems.length, items: allItems }, null, 2), 'utf8');
    } else {
      const header = ['时间', '来源', 'Runtime', '模型', '状态', '重试次数', '输入Token', '输出Token', '缓存Token', '估算费用', '币种', '首字耗时ms', '总耗时ms', '错误分类', '错误摘要', '会话ID'];
      const lines = [header.map(csvCell).join(',')];
      for (const item of allItems) {
        lines.push([
          item.createdAt,
          item.sourceKind ?? 'turn',
          item.runtimeKind,
          item.model,
          item.status ?? 'completed',
          item.retryCount ?? 0,
          item.inputTokens ?? '',
          item.outputTokens ?? '',
          item.cachedTokens ?? '',
          item.priced && item.cost !== undefined ? item.cost.toFixed(6) : '',
          item.currency,
          item.ttftMs ?? '',
          item.durationMs ?? '',
          item.errorCode ?? '',
          item.errorSummary ?? '',
          item.sessionId ?? '',
        ].map(csvCell).join(','));
      }
      await writeFile(picked.filePath, `\uFEFF${lines.join('\r\n')}`, 'utf8');
    }
    return { canceled: false, filePath: picked.filePath, count: allItems.length };
  });
}
