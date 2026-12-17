import type { RuntimeKind } from './index';

export type UsageSourceKind = 'turn' | 'quick_chat' | 'agent_task';
export type UsageStatus = 'completed' | 'failed' | 'interrupted' | 'cancelled';
export type UsageErrorCode = 'rate_limit' | 'timeout' | 'auth' | 'network' | 'aborted' | 'runtime_error' | 'unknown';
export type UsageCurrency = 'CNY' | 'USD';
export type UsageTimeRange = 'cycle' | 'today' | '7d' | '30d' | 'all';
export type UsageDashboardRuntimeKind = 'antigravity_sdk' | 'claude_agent_sdk' | 'codex';
export type UsageModelVendor = 'gpt' | 'claude' | 'gemini' | 'grok' | 'deepseek' | 'other';

export const USAGE_MODEL_VENDORS: ReadonlyArray<{ id: UsageModelVendor; label: string; shortLabel: string }> = [
  { id: 'gpt', label: 'GPT (OpenAI)', shortLabel: 'GPT' },
  { id: 'claude', label: 'Claude (Anthropic)', shortLabel: 'Claude' },
  { id: 'gemini', label: 'Gemini (Google)', shortLabel: 'Gemini' },
  { id: 'grok', label: 'Grok (xAI)', shortLabel: 'Grok' },
  { id: 'deepseek', label: 'DeepSeek', shortLabel: 'DeepSeek' },
  { id: 'other', label: '其他厂商', shortLabel: '其他' },
];

const VALID_VENDORS = new Set<UsageModelVendor>(USAGE_MODEL_VENDORS.map(item => item.id));

export const USAGE_DASHBOARD_RUNTIMES: ReadonlyArray<{ kind: UsageDashboardRuntimeKind; label: string }> = [
  { kind: 'antigravity_sdk', label: 'Antigravity' },
  { kind: 'claude_agent_sdk', label: 'Claude' },
  { kind: 'codex', label: 'Codex' },
];

export function formatUsageRuntimeLabel(runtimeKind: RuntimeKind): string {
  const matched = USAGE_DASHBOARD_RUNTIMES.find(item => item.kind === runtimeKind);
  return matched ? matched.label : runtimeKind;
}

export interface RuntimeUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
}

export interface UsageRecord extends RuntimeUsage {
  id: string;
  sessionId?: string;
  projectId?: string;
  runId?: string;
  runtimeKind: RuntimeKind;
  model: string;
  createdAt: string;
  sourceKind?: UsageSourceKind;
  status?: UsageStatus;
  retryCount?: number;
  durationMs?: number;
  ttftMs?: number;
  errorCode?: UsageErrorCode;
  errorSummary?: string;
  hasUsage?: boolean;
}

export interface UsagePricing {
  inputPerMillion?: number;
  outputPerMillion?: number;
  cachedPerMillion?: number;
  currency?: UsageCurrency;
  vendor?: UsageModelVendor;
}

export type UsageVendorMultipliers = Partial<Record<UsageModelVendor, number>>;

export interface UsageSettings {
  prices: Record<string, UsagePricing>;
  vendorMultipliers?: UsageVendorMultipliers;
  priceOrder?: string[];
  dailyBudget?: number;
  weeklyBudget?: number;
  monthlyBudget?: number;
  dailyTokenLimit?: number;
  weeklyTokenLimit?: number;
  monthlyTokenLimit?: number;
  weekStartDay?: number;
  warningThresholdPct?: number;
  currency?: UsageCurrency;
  usdToCnyRate?: number;
  enabled?: boolean;
  retainDays?: number;
}

export interface UsageDashboardQuery {
  range: UsageTimeRange;
  runtimeKind?: RuntimeKind | 'all';
  model?: string;
}

export interface UsageTrendPoint {
  bucket: string;
  label: string;
  requests: number;
  successCount: number;
  errorCount: number;
  retryCount: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cost: number;
}

export interface UsageHeatmapCell {
  date: string;
  hour: number;
  requests: number;
  tokens: number;
  cost: number;
}

export interface UsageHealthBucket {
  bucket: string;
  label: string;
  total: number;
  success: number;
  failed: number;
  interrupted: number;
  retries: number;
  state: 'empty' | 'healthy' | 'degraded' | 'error';
}

export interface UsageModelHealthRow {
  model: string;
  total: number;
  success: number;
  successRate: number;
  buckets: UsageHealthBucket[];
}

export interface UsageModelDistributionItem {
  model: string;
  runtimeKind: RuntimeKind;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  tokenShare: number;
  cost: number;
  costShare: number;
  pricedRequests: number;
}

export interface UsageQuotaPeriodStatus {
  period: 'daily' | 'weekly' | 'monthly';
  label: string;
  startAt: string;
  endAt: string;
  usedCost: number;
  budgetLimit?: number;
  costPct?: number;
  usedTokens: number;
  tokenLimit?: number;
  tokenPct?: number;
  requests: number;
  status: 'ok' | 'warning' | 'exceeded' | 'unconfigured';
  estimatedDaysRemaining?: number;
}

export interface UsageRuntimeSummary {
  runtimeKind: UsageDashboardRuntimeKind;
  label: string;
  requests: number;
  successRequests: number;
  failedRequests: number;
  interruptedRequests: number;
  recordedUsageRequests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  tokenShare: number;
  cost: number;
  pricedRequests: number;
  avgDurationMs?: number;
}

export interface UsageDashboardSummary {
  range: UsageTimeRange;
  periodLabel: string;
  currency: UsageCurrency;
  generatedAt: string;
  availableModels: string[];
  availableRuntimes: UsageDashboardRuntimeKind[];
  runtimeSummaries: UsageRuntimeSummary[];
  kpi: {
    totalRequests: number;
    successRequests: number;
    failedRequests: number;
    interruptedRequests: number;
    recordedUsageRequests: number;
    totalRetries: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    totalTokens: number;
    cacheHitRate: number;
    totalCost: number;
    avgCostPerRequest: number;
    pricedRequests: number;
    avgDurationMs?: number;
    avgTtftMs?: number;
  };
  sparkline: UsageTrendPoint[];
  heatmapDates: string[];
  heatmap: UsageHeatmapCell[];
  healthTimeline: {
    overallSuccessRate: number;
    buckets: Array<{ bucket: string; label: string }>;
    models: UsageModelHealthRow[];
  };
  distribution: UsageModelDistributionItem[];
  quotas: UsageQuotaPeriodStatus[];
  settings: UsageSettings;
}

export interface UsageEventsQuery {
  range?: UsageTimeRange;
  onlyErrors?: boolean;
  status?: UsageStatus | 'all';
  errorCode?: UsageErrorCode | 'all';
  runtimeKind?: RuntimeKind | 'all';
  model?: string;
  query?: string;
  page?: number;
  pageSize?: number;
}

export interface UsageEventItem extends UsageRecord {
  cost?: number;
  priced: boolean;
  currency: UsageCurrency;
}

export interface UsageEventPage {
  items: UsageEventItem[];
  total: number;
  page: number;
  pageSize: number;
  errorCounts: Record<UsageErrorCode, number>;
}

export interface UsageApi {
  overview(): Promise<{ records: UsageRecord[]; settings: UsageSettings }>;
  dashboard(query: UsageDashboardQuery): Promise<UsageDashboardSummary>;
  events(query: UsageEventsQuery): Promise<UsageEventPage>;
  saveSettings(value: UsageSettings): Promise<UsageSettings>;
  prune(retainDays?: number): Promise<{ deleted: number; remaining: number }>;
  exportData(input: { format: 'csv' | 'json'; query?: UsageEventsQuery }): Promise<{ canceled: boolean; filePath?: string; count: number }>;
}

export const DEFAULT_USD_TO_CNY_RATE = 7.2;
export const DEFAULT_USAGE_RETAIN_DAYS = 90;
export const DEFAULT_WARNING_THRESHOLD_PCT = 80;
export const DEFAULT_VENDOR_MULTIPLIER = 1;

export function defaultVendorMultipliers(): Record<UsageModelVendor, number> {
  return {
    gpt: DEFAULT_VENDOR_MULTIPLIER,
    claude: DEFAULT_VENDOR_MULTIPLIER,
    gemini: DEFAULT_VENDOR_MULTIPLIER,
    grok: DEFAULT_VENDOR_MULTIPLIER,
    deepseek: DEFAULT_VENDOR_MULTIPLIER,
    other: DEFAULT_VENDOR_MULTIPLIER,
  };
}

/** 根据模型名称自动归类所属厂商（若显式配置了 vendor 则优先使用）。 */
export function inferModelVendor(model: string, explicitVendor?: UsageModelVendor): UsageModelVendor {
  if (explicitVendor && VALID_VENDORS.has(explicitVendor)) return explicitVendor;
  const lower = model.trim().toLowerCase();
  if (!lower) return 'other';
  if (/(^|[\/_:-])(claude|anthropic)([\/_:.-]|$)/.test(lower) || lower.startsWith('claude')) return 'claude';
  if (/(^|[\/_:-])(gemini|google)([\/_:.-]|$)/.test(lower) || lower.startsWith('gemini')) return 'gemini';
  if (/(^|[\/_:-])(grok|xai)([\/_:.-]|$)/.test(lower) || lower.startsWith('grok')) return 'grok';
  if (/(^|[\/_:-])deepseek([\/_:.-]|$)/.test(lower) || lower.startsWith('deepseek')) return 'deepseek';
  if (/(^|[\/_:-])(gpt|openai|chatgpt|codex|o[134])([\/_:.-]|$)/.test(lower) || lower.startsWith('gpt') || /^o[134]([-.]|$)/.test(lower)) return 'gpt';
  return 'other';
}

export function resolveVendorMultiplier(
  model: string,
  settings?: Pick<UsageSettings, 'vendorMultipliers'> | null,
  explicitVendor?: UsageModelVendor,
): number {
  const vendor = inferModelVendor(model, explicitVendor);
  const raw = settings?.vendorMultipliers?.[vendor];
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 && raw <= 100 ? raw : DEFAULT_VENDOR_MULTIPLIER;
}

export function calculateRelayUnitPrice(
  officialUnitPrice: number | undefined,
  priceCurrency: UsageCurrency,
  targetCurrency: UsageCurrency,
  multiplier: number,
  usdToCnyRate = DEFAULT_USD_TO_CNY_RATE,
): number | undefined {
  if (officialUnitPrice === undefined || !Number.isFinite(officialUnitPrice)) return undefined;
  const safeMultiplier = Number.isFinite(multiplier) && multiplier > 0 ? multiplier : DEFAULT_VENDOR_MULTIPLIER;
  return convertCurrencyAmount(officialUnitPrice, priceCurrency, targetCurrency, usdToCnyRate) * safeMultiplier;
}

/** 常见主流模型官方参考价（USD / 百万 Token），用户可一键载入或自定义覆盖。 */
export const BUILTIN_USAGE_PRICE_PRESETS: Record<string, UsagePricing> = {
  'gpt-6.3-astra': { inputPerMillion: 2.5, outputPerMillion: 15, cachedPerMillion: 0.25, currency: 'USD', vendor: 'gpt' },
  'gpt-6.2-sol': { inputPerMillion: 2, outputPerMillion: 12, cachedPerMillion: 0.2, currency: 'USD', vendor: 'gpt' },
  'gpt-5.4': { inputPerMillion: 2.5, outputPerMillion: 10, cachedPerMillion: 0.625, currency: 'USD', vendor: 'gpt' },
  'gpt-5.3-codex': { inputPerMillion: 1.5, outputPerMillion: 6, cachedPerMillion: 0.375, currency: 'USD', vendor: 'gpt' },
  'gpt-5': { inputPerMillion: 1.25, outputPerMillion: 10, cachedPerMillion: 0.125, currency: 'USD', vendor: 'gpt' },
  'gpt-4.1': { inputPerMillion: 2, outputPerMillion: 8, cachedPerMillion: 0.5, currency: 'USD', vendor: 'gpt' },
  'gpt-4o': { inputPerMillion: 2.5, outputPerMillion: 10, cachedPerMillion: 1.25, currency: 'USD', vendor: 'gpt' },
  'claude-opus-5-5': { inputPerMillion: 5, outputPerMillion: 25, cachedPerMillion: 0.5, currency: 'USD', vendor: 'claude' },
  'claude-opus-5': { inputPerMillion: 5, outputPerMillion: 25, cachedPerMillion: 0.5, currency: 'USD', vendor: 'claude' },
  'claude-sonnet-5-5': { inputPerMillion: 3, outputPerMillion: 15, cachedPerMillion: 0.3, currency: 'USD', vendor: 'claude' },
  'claude-opus-4-6': { inputPerMillion: 15, outputPerMillion: 75, cachedPerMillion: 1.5, currency: 'USD', vendor: 'claude' },
  'claude-sonnet-4-6': { inputPerMillion: 3, outputPerMillion: 15, cachedPerMillion: 0.3, currency: 'USD', vendor: 'claude' },
  'claude-sonnet-4-5': { inputPerMillion: 3, outputPerMillion: 15, cachedPerMillion: 0.3, currency: 'USD', vendor: 'claude' },
  'claude-haiku-4-5': { inputPerMillion: 0.8, outputPerMillion: 4, cachedPerMillion: 0.08, currency: 'USD', vendor: 'claude' },
  'gemini-4-neon': { inputPerMillion: 2, outputPerMillion: 12, cachedPerMillion: 0.2, currency: 'USD', vendor: 'gemini' },
  'gemini-4-hydrogen': { inputPerMillion: 1.25, outputPerMillion: 10, cachedPerMillion: 0.125, currency: 'USD', vendor: 'gemini' },
  'gemini-4-carbon': { inputPerMillion: 0.3, outputPerMillion: 2.5, cachedPerMillion: 0.075, currency: 'USD', vendor: 'gemini' },
  'gemini-3.1-pro': { inputPerMillion: 2, outputPerMillion: 12, cachedPerMillion: 0.2, currency: 'USD', vendor: 'gemini' },
  'gemini-3-flash': { inputPerMillion: 0.3, outputPerMillion: 2.5, cachedPerMillion: 0.075, currency: 'USD', vendor: 'gemini' },
  'gemini-3.1-flash-lite': { inputPerMillion: 0.1, outputPerMillion: 0.4, cachedPerMillion: 0.025, currency: 'USD', vendor: 'gemini' },
  'gemini-2.5-pro': { inputPerMillion: 1.25, outputPerMillion: 10, cachedPerMillion: 0.31, currency: 'USD', vendor: 'gemini' },
  'gemini-2.5-flash': { inputPerMillion: 0.3, outputPerMillion: 2.5, cachedPerMillion: 0.075, currency: 'USD', vendor: 'gemini' },
  'grok-4': { inputPerMillion: 3, outputPerMillion: 15, cachedPerMillion: 0.75, currency: 'USD', vendor: 'grok' },
  'grok-3': { inputPerMillion: 3, outputPerMillion: 15, cachedPerMillion: 0.75, currency: 'USD', vendor: 'grok' },
  'grok-3-mini': { inputPerMillion: 0.3, outputPerMillion: 0.5, cachedPerMillion: 0.075, currency: 'USD', vendor: 'grok' },
  'deepseek-chat': { inputPerMillion: 0.27, outputPerMillion: 1.1, cachedPerMillion: 0.07, currency: 'USD', vendor: 'deepseek' },
  'deepseek-reasoner': { inputPerMillion: 0.55, outputPerMillion: 2.19, cachedPerMillion: 0.14, currency: 'USD', vendor: 'deepseek' },
};

export function defaultUsageSettings(): UsageSettings {
  return {
    prices: {},
    vendorMultipliers: defaultVendorMultipliers(),
    priceOrder: [],
    weekStartDay: 1,
    warningThresholdPct: DEFAULT_WARNING_THRESHOLD_PCT,
    currency: 'CNY',
    usdToCnyRate: DEFAULT_USD_TO_CNY_RATE,
    enabled: true,
    retainDays: DEFAULT_USAGE_RETAIN_DAYS,
  };
}

export function normalizeUsageSettings(value?: Partial<UsageSettings> | null): UsageSettings {
  const defaults = defaultUsageSettings();
  const raw = value && typeof value === 'object' ? value : {};
  const currency: UsageCurrency = raw.currency === 'USD' ? 'USD' : 'CNY';
  const usdToCnyRate = typeof raw.usdToCnyRate === 'number' && Number.isFinite(raw.usdToCnyRate) && raw.usdToCnyRate > 0 && raw.usdToCnyRate <= 100
    ? raw.usdToCnyRate
    : defaults.usdToCnyRate!;
  const weekStartDay = typeof raw.weekStartDay === 'number' && Number.isInteger(raw.weekStartDay) && raw.weekStartDay >= 0 && raw.weekStartDay <= 6
    ? raw.weekStartDay
    : defaults.weekStartDay!;
  const warningThresholdPct = typeof raw.warningThresholdPct === 'number' && Number.isFinite(raw.warningThresholdPct) && raw.warningThresholdPct >= 10 && raw.warningThresholdPct <= 100
    ? Math.round(raw.warningThresholdPct)
    : defaults.warningThresholdPct!;
  const retainDays = typeof raw.retainDays === 'number' && Number.isInteger(raw.retainDays) && raw.retainDays >= 7 && raw.retainDays <= 365
    ? raw.retainDays
    : defaults.retainDays!;
  const positive = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined);
  const prices: Record<string, UsagePricing> = {};
  if (raw.prices && typeof raw.prices === 'object') {
    for (const [key, item] of Object.entries(raw.prices)) {
      if (!key.trim() || !item || typeof item !== 'object') continue;
      prices[key.trim()] = {
        ...(positive(item.inputPerMillion) !== undefined ? { inputPerMillion: positive(item.inputPerMillion) } : {}),
        ...(positive(item.outputPerMillion) !== undefined ? { outputPerMillion: positive(item.outputPerMillion) } : {}),
        ...(positive(item.cachedPerMillion) !== undefined ? { cachedPerMillion: positive(item.cachedPerMillion) } : {}),
        ...(item.currency === 'USD' || item.currency === 'CNY' ? { currency: item.currency } : {}),
        ...(item.vendor && VALID_VENDORS.has(item.vendor) ? { vendor: item.vendor } : {}),
      };
    }
  }
  const vendorMultipliers = defaultVendorMultipliers();
  if (raw.vendorMultipliers && typeof raw.vendorMultipliers === 'object') {
    for (const vendor of USAGE_MODEL_VENDORS) {
      const candidate = raw.vendorMultipliers[vendor.id];
      if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0 && candidate <= 100) {
        vendorMultipliers[vendor.id] = candidate;
      }
    }
  }
  const priceOrder: string[] = [];
  if (Array.isArray(raw.priceOrder)) {
    const seen = new Set<string>();
    for (const item of raw.priceOrder) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed || !prices[trimmed] || seen.has(trimmed)) continue;
      seen.add(trimmed);
      priceOrder.push(trimmed);
    }
  }
  return {
    prices,
    vendorMultipliers,
    priceOrder,
    ...(positive(raw.dailyBudget) !== undefined ? { dailyBudget: positive(raw.dailyBudget) } : {}),
    ...(positive(raw.weeklyBudget) !== undefined ? { weeklyBudget: positive(raw.weeklyBudget) } : {}),
    ...(positive(raw.monthlyBudget) !== undefined ? { monthlyBudget: positive(raw.monthlyBudget) } : {}),
    ...(positive(raw.dailyTokenLimit) !== undefined ? { dailyTokenLimit: Math.round(positive(raw.dailyTokenLimit)!) } : {}),
    ...(positive(raw.weeklyTokenLimit) !== undefined ? { weeklyTokenLimit: Math.round(positive(raw.weeklyTokenLimit)!) } : {}),
    ...(positive(raw.monthlyTokenLimit) !== undefined ? { monthlyTokenLimit: Math.round(positive(raw.monthlyTokenLimit)!) } : {}),
    weekStartDay,
    warningThresholdPct,
    currency,
    usdToCnyRate,
    enabled: raw.enabled !== false,
    retainDays,
  };
}

export function normalizeRuntimeUsage(input: unknown, output: unknown, cached: unknown): RuntimeUsage | undefined {
  const token = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const usage = { inputTokens: token(input), outputTokens: token(output), cachedTokens: token(cached) };
  return Object.values(usage).some(value => value !== undefined) ? usage : undefined;
}

/** 精确匹配优先，其次支持前缀通配（例如 claude-sonnet-4-* 或 claude-sonnet-4）。 */
export function resolveModelPricing(model: string, prices: Record<string, UsagePricing>): UsagePricing | undefined {
  const trimmed = model.trim();
  if (!trimmed) return undefined;
  if (prices[trimmed]) return prices[trimmed];
  const lower = trimmed.toLowerCase();
  let bestMatch: { length: number; pricing: UsagePricing } | undefined;
  for (const [pattern, pricing] of Object.entries(prices)) {
    const key = pattern.trim().toLowerCase();
    if (!key) continue;
    if (key === lower) return pricing;
    if (key.endsWith('*')) {
      const prefix = key.slice(0, -1);
      if (prefix && lower.startsWith(prefix) && (!bestMatch || prefix.length > bestMatch.length)) {
        bestMatch = { length: prefix.length, pricing };
      }
    } else if (lower.startsWith(`${key}-`) || lower.startsWith(`${key}.`)) {
      if (!bestMatch || key.length > bestMatch.length) {
        bestMatch = { length: key.length, pricing };
      }
    }
  }
  return bestMatch?.pricing;
}

export function convertCurrencyAmount(amount: number, from: UsageCurrency, to: UsageCurrency, usdToCnyRate = DEFAULT_USD_TO_CNY_RATE): number {
  if (from === to) return amount;
  const rate = Number.isFinite(usdToCnyRate) && usdToCnyRate > 0 ? usdToCnyRate : DEFAULT_USD_TO_CNY_RATE;
  return from === 'USD' ? amount * rate : amount / rate;
}

export function calculateUsageCost(
  usage: Pick<UsageRecord, 'model' | 'inputTokens' | 'outputTokens' | 'cachedTokens'>,
  settings: UsageSettings,
): { cost?: number; priced: boolean; currency: UsageCurrency } {
  const targetCurrency: UsageCurrency = settings.currency === 'USD' ? 'USD' : 'CNY';
  const hasTokens = usage.inputTokens !== undefined || usage.outputTokens !== undefined || usage.cachedTokens !== undefined;
  if (!hasTokens) return { priced: false, currency: targetCurrency };
  const pricing = resolveModelPricing(usage.model, settings.prices);
  if (!pricing) return { priced: false, currency: targetCurrency };
  const inputTokens = usage.inputTokens ?? 0;
  const outputTokens = usage.outputTokens ?? 0;
  const cachedTokens = usage.cachedTokens ?? 0;
  // 当配置了缓存单价且缓存量小于等于输入量时，按非缓存输入 + 缓存读取分别计费，避免重复计费。
  const billableInput = pricing.cachedPerMillion !== undefined && cachedTokens > 0 && cachedTokens <= inputTokens
    ? inputTokens - cachedTokens
    : inputTokens;
  const rawCost = (
    billableInput * (pricing.inputPerMillion ?? 0)
    + outputTokens * (pricing.outputPerMillion ?? 0)
    + cachedTokens * (pricing.cachedPerMillion ?? 0)
  ) / 1_000_000;
  const priceCurrency: UsageCurrency = pricing.currency ?? 'CNY';
  const multiplier = resolveVendorMultiplier(usage.model, settings, pricing.vendor);
  return {
    cost: convertCurrencyAmount(rawCost * multiplier, priceCurrency, targetCurrency, settings.usdToCnyRate),
    priced: true,
    currency: targetCurrency,
  };
}

export function classifyUsageError(text?: string, status?: UsageStatus): UsageErrorCode | undefined {
  if (status === 'completed') return undefined;
  if (status === 'cancelled' || status === 'interrupted') return 'aborted';
  const value = (text ?? '').trim();
  if (!value) return status === 'failed' ? 'runtime_error' : undefined;
  if (/\b429\b|rate[_\s-]?limit|too many requests|quota|限流|频控|配额/i.test(value)) return 'rate_limit';
  if (/timeout|timed out|etimedout|deadline|超时/i.test(value)) return 'timeout';
  if (/\b401\b|\b403\b|unauthoriz|forbidden|invalid[_\s-]?api[_\s-]?key|api key|鉴权|认证|凭据|密钥/i.test(value)) return 'auth';
  if (/econnreset|econnrefused|enotfound|fetch failed|network|socket|dns|连接失败|网络/i.test(value)) return 'network';
  if (/abort|cancel|interrupt|已停止|已取消|已中断/i.test(value)) return 'aborted';
  return 'runtime_error';
}
