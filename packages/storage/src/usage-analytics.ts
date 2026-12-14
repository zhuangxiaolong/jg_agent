import type { RuntimeKind } from '../../domain/src/index';
import {
  USAGE_DASHBOARD_RUNTIMES,
  calculateUsageCost,
  normalizeUsageSettings,
  type UsageDashboardQuery,
  type UsageDashboardRuntimeKind,
  type UsageDashboardSummary,
  type UsageErrorCode,
  type UsageEventItem,
  type UsageEventPage,
  type UsageEventsQuery,
  type UsageHealthBucket,
  type UsageHeatmapCell,
  type UsageModelDistributionItem,
  type UsageModelHealthRow,
  type UsageQuotaPeriodStatus,
  type UsageRecord,
  type UsageRuntimeSummary,
  type UsageSettings,
  type UsageSourceKind,
  type UsageStatus,
  type UsageTimeRange,
  type UsageTrendPoint,
} from '../../domain/src/usage';
import type { SqlValue, StorageDb } from './db';

const ERROR_CODES: UsageErrorCode[] = ['rate_limit', 'timeout', 'auth', 'network', 'aborted', 'runtime_error', 'unknown'];

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatLocalDate(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function formatShortDate(dateStr: string): string {
  return dateStr.slice(5).replace('-', '/');
}

function startOfLocalDay(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
}

function startOfLocalWeek(now: Date, weekStartDay: number): Date {
  const base = startOfLocalDay(now);
  const diff = (base.getDay() - weekStartDay + 7) % 7;
  base.setDate(base.getDate() - diff);
  return base;
}

function startOfLocalMonth(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
}

function addDays(date: Date, days: number): Date {
  const next = new Date(date.getTime());
  next.setDate(next.getDate() + days);
  return next;
}

function resolveRangeWindow(range: UsageTimeRange, settings: UsageSettings, now: Date): { startIso?: string; label: string; days: number } {
  const todayStart = startOfLocalDay(now);
  if (range === 'today') {
    return { startIso: todayStart.toISOString(), label: '今日（00:00 至今）', days: 1 };
  }
  if (range === 'cycle') {
    const weekStart = startOfLocalWeek(now, settings.weekStartDay ?? 1);
    return { startIso: weekStart.toISOString(), label: `本周期（${formatShortDate(formatLocalDate(weekStart))} 至今）`, days: 7 };
  }
  if (range === '7d') {
    const start = addDays(todayStart, -6);
    return { startIso: start.toISOString(), label: '最近 7 天', days: 7 };
  }
  if (range === '30d') {
    const start = addDays(todayStart, -29);
    return { startIso: start.toISOString(), label: '最近 30 天', days: 30 };
  }
  return { startIso: undefined, label: '全部历史记录', days: 30 };
}

export function normalizeUsageRecordForWrite(value: UsageRecord): Required<Pick<UsageRecord, 'sourceKind' | 'status' | 'retryCount' | 'hasUsage'>> & UsageRecord {
  const hasUsage = value.hasUsage ?? (value.inputTokens !== undefined || value.outputTokens !== undefined || value.cachedTokens !== undefined);
  const status: UsageStatus = value.status ?? 'completed';
  const sourceKind: UsageSourceKind = value.sourceKind ?? 'turn';
  const retryCount = typeof value.retryCount === 'number' && Number.isInteger(value.retryCount) && value.retryCount >= 0 ? value.retryCount : 0;
  const durationMs = typeof value.durationMs === 'number' && Number.isFinite(value.durationMs) && value.durationMs >= 0 ? Math.round(value.durationMs) : undefined;
  const ttftMs = typeof value.ttftMs === 'number' && Number.isFinite(value.ttftMs) && value.ttftMs >= 0 ? Math.round(value.ttftMs) : undefined;
  const errorSummary = value.errorSummary ? value.errorSummary.slice(0, 300) : undefined;
  return {
    ...value,
    sourceKind,
    status,
    retryCount,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(errorSummary ? { errorSummary } : {}),
    hasUsage,
  };
}

export function insertUsageRecords(db: StorageDb, records: UsageRecord[]): void {
  if (!records.length) return;
  db.transaction(() => {
    const stmt = db.prepare(`
      INSERT OR IGNORE INTO usage_records (
        id, session_id, project_id, run_id, runtime_kind, model,
        input_tokens, output_tokens, cached_tokens, created_at, value,
        source_kind, status, retry_count, duration_ms, ttft_ms, error_code, error_summary, has_usage
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    for (const raw of records) {
      const item = normalizeUsageRecordForWrite(raw);
      stmt.run(
        item.id,
        item.sessionId ?? null,
        item.projectId ?? null,
        item.runId ?? null,
        item.runtimeKind,
        item.model,
        item.inputTokens ?? null,
        item.outputTokens ?? null,
        item.cachedTokens ?? null,
        item.createdAt,
        JSON.stringify(item),
        item.sourceKind,
        item.status,
        item.retryCount,
        item.durationMs ?? null,
        item.ttftMs ?? null,
        item.errorCode ?? null,
        item.errorSummary ?? null,
        item.hasUsage ? 1 : 0,
      );
    }
  });
}

function buildCommonFilters(input: { startIso?: string; runtimeKind?: RuntimeKind | 'all'; model?: string }): { whereSql: string; params: SqlValue[] } {
  const clauses: string[] = ["runtime_kind != 'antigravity_cli'"];
  const params: SqlValue[] = [];
  if (input.startIso) {
    clauses.push('created_at >= ?');
    params.push(input.startIso);
  }
  if (input.runtimeKind && input.runtimeKind !== 'all') {
    clauses.push('runtime_kind = ?');
    params.push(input.runtimeKind);
  }
  if (input.model && input.model.trim() && input.model !== 'all') {
    clauses.push('model = ?');
    params.push(input.model.trim());
  }
  return { whereSql: `WHERE ${clauses.join(' AND ')}`, params };
}

interface ModelGroupRow extends Record<string, unknown> {
  model: string;
  runtime_kind: RuntimeKind;
  requests: number;
  success_requests: number;
  failed_requests: number;
  interrupted_requests: number;
  recorded_usage_requests: number;
  total_retries: number;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  sum_duration_ms: number;
  count_duration_ms: number;
  sum_ttft_ms: number;
  count_ttft_ms: number;
}

interface TimeModelRow extends Record<string, unknown> {
  bucket: string;
  model: string;
  requests: number;
  success_requests: number;
  failed_requests: number;
  interrupted_requests: number;
  total_retries: number;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
}

interface HeatmapRow extends Record<string, unknown> {
  day: string;
  hour: number;
  model: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
}

function buildQuotaPeriod(
  db: StorageDb,
  settings: UsageSettings,
  period: 'daily' | 'weekly' | 'monthly',
  label: string,
  start: Date,
  end: Date,
  now: Date,
  budgetLimit?: number,
  tokenLimit?: number,
): UsageQuotaPeriodStatus {
  const rows = db.records<{ model: string; requests: number; input_tokens: number; output_tokens: number; cached_tokens: number; has_usage_count: number }>(
    `SELECT model, COUNT(*) AS requests, SUM(COALESCE(input_tokens, 0)) AS input_tokens, SUM(COALESCE(output_tokens, 0)) AS output_tokens, SUM(COALESCE(cached_tokens, 0)) AS cached_tokens, SUM(CASE WHEN has_usage = 1 THEN 1 ELSE 0 END) AS has_usage_count FROM usage_records WHERE runtime_kind != 'antigravity_cli' AND created_at >= ? GROUP BY model`,
    [start.toISOString()],
  );
  let usedCost = 0;
  let usedTokens = 0;
  let requests = 0;
  for (const row of rows) {
    requests += Number(row.requests) || 0;
    const inputTokens = Number(row.input_tokens) || 0;
    const outputTokens = Number(row.output_tokens) || 0;
    const cachedTokens = Number(row.cached_tokens) || 0;
    usedTokens += inputTokens + outputTokens;
    if ((Number(row.has_usage_count) || 0) > 0) {
      const calc = calculateUsageCost({ model: row.model, inputTokens, outputTokens, cachedTokens }, settings);
      if (calc.priced && calc.cost !== undefined) usedCost += calc.cost;
    }
  }
  const costPct = budgetLimit && budgetLimit > 0 ? Number(((usedCost / budgetLimit) * 100).toFixed(1)) : undefined;
  const tokenPct = tokenLimit && tokenLimit > 0 ? Number(((usedTokens / tokenLimit) * 100).toFixed(1)) : undefined;
  const maxPct = Math.max(costPct ?? -1, tokenPct ?? -1);
  const warningPct = settings.warningThresholdPct ?? 80;
  const status: UsageQuotaPeriodStatus['status'] = maxPct < 0
    ? 'unconfigured'
    : maxPct >= 100
      ? 'exceeded'
      : maxPct >= warningPct
        ? 'warning'
        : 'ok';
  let estimatedDaysRemaining: number | undefined;
  const elapsedDays = Math.max(0.05, (now.getTime() - start.getTime()) / 86_400_000);
  if (budgetLimit && budgetLimit > 0 && usedCost > 0) {
    const dailyBurn = usedCost / elapsedDays;
    estimatedDaysRemaining = Math.max(0, Number(((budgetLimit - usedCost) / dailyBurn).toFixed(1)));
  } else if (tokenLimit && tokenLimit > 0 && usedTokens > 0) {
    const dailyBurn = usedTokens / elapsedDays;
    estimatedDaysRemaining = Math.max(0, Number(((tokenLimit - usedTokens) / dailyBurn).toFixed(1)));
  }
  return {
    period,
    label,
    startAt: start.toISOString(),
    endAt: end.toISOString(),
    usedCost,
    ...(budgetLimit !== undefined ? { budgetLimit } : {}),
    ...(costPct !== undefined ? { costPct } : {}),
    usedTokens,
    ...(tokenLimit !== undefined ? { tokenLimit } : {}),
    ...(tokenPct !== undefined ? { tokenPct } : {}),
    requests,
    status,
    ...(estimatedDaysRemaining !== undefined ? { estimatedDaysRemaining } : {}),
  };
}

export function buildUsageDashboard(db: StorageDb, rawSettings: UsageSettings, query: UsageDashboardQuery, now = new Date()): UsageDashboardSummary {
  const settings = normalizeUsageSettings(rawSettings);
  const currency = settings.currency ?? 'CNY';
  const windowInfo = resolveRangeWindow(query.range, settings, now);
  const { whereSql, params } = buildCommonFilters({ startIso: windowInfo.startIso, runtimeKind: query.runtimeKind, model: query.model });

  const availableModels = db.records<{ model: string }>("SELECT DISTINCT model FROM usage_records WHERE runtime_kind != 'antigravity_cli' AND model != '' ORDER BY model ASC").map(row => row.model);
  const availableRuntimes: UsageDashboardRuntimeKind[] = USAGE_DASHBOARD_RUNTIMES.map(item => item.kind);

  // 0. 三大 Runtime（Antigravity / Claude / Codex）概览汇总（不受单选 runtimeKind 过滤影响，便于一眼对比）
  const runtimeSummaryFilter = buildCommonFilters({ startIso: windowInfo.startIso, model: query.model });
  const runtimeGroupRows = db.records<ModelGroupRow>(`
    SELECT
      model,
      runtime_kind,
      COUNT(*) AS requests,
      SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS success_requests,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_requests,
      SUM(CASE WHEN status IN ('interrupted', 'cancelled') THEN 1 ELSE 0 END) AS interrupted_requests,
      SUM(CASE WHEN has_usage = 1 THEN 1 ELSE 0 END) AS recorded_usage_requests,
      SUM(COALESCE(retry_count, 0)) AS total_retries,
      SUM(COALESCE(input_tokens, 0)) AS input_tokens,
      SUM(COALESCE(output_tokens, 0)) AS output_tokens,
      SUM(COALESCE(cached_tokens, 0)) AS cached_tokens,
      SUM(COALESCE(duration_ms, 0)) AS sum_duration_ms,
      COUNT(duration_ms) AS count_duration_ms,
      SUM(COALESCE(ttft_ms, 0)) AS sum_ttft_ms,
      COUNT(ttft_ms) AS count_ttft_ms
    FROM usage_records
    ${runtimeSummaryFilter.whereSql}
    GROUP BY model, runtime_kind
  `, runtimeSummaryFilter.params);

  const runtimeAccMap = new Map<UsageDashboardRuntimeKind, {
    requests: number;
    successRequests: number;
    failedRequests: number;
    interruptedRequests: number;
    recordedUsageRequests: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    cost: number;
    pricedRequests: number;
    sumDurationMs: number;
    countDurationMs: number;
  }>();
  for (const item of USAGE_DASHBOARD_RUNTIMES) {
    runtimeAccMap.set(item.kind, {
      requests: 0,
      successRequests: 0,
      failedRequests: 0,
      interruptedRequests: 0,
      recordedUsageRequests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      cost: 0,
      pricedRequests: 0,
      sumDurationMs: 0,
      countDurationMs: 0,
    });
  }
  for (const row of runtimeGroupRows) {
    const acc = runtimeAccMap.get(row.runtime_kind as UsageDashboardRuntimeKind);
    if (!acc) continue;
    const reqs = Number(row.requests) || 0;
    const recUsage = Number(row.recorded_usage_requests) || 0;
    const inp = Number(row.input_tokens) || 0;
    const out = Number(row.output_tokens) || 0;
    const cached = Number(row.cached_tokens) || 0;
    const calc = recUsage > 0 ? calculateUsageCost({ model: row.model, inputTokens: inp, outputTokens: out, cachedTokens: cached }, settings) : { priced: false, cost: 0, currency };
    acc.requests += reqs;
    acc.successRequests += Number(row.success_requests) || 0;
    acc.failedRequests += Number(row.failed_requests) || 0;
    acc.interruptedRequests += Number(row.interrupted_requests) || 0;
    acc.recordedUsageRequests += recUsage;
    acc.inputTokens += inp;
    acc.outputTokens += out;
    acc.cachedTokens += cached;
    if (calc.priced && calc.cost !== undefined) {
      acc.cost += calc.cost;
      acc.pricedRequests += recUsage;
    }
    acc.sumDurationMs += Number(row.sum_duration_ms) || 0;
    acc.countDurationMs += Number(row.count_duration_ms) || 0;
  }
  const allRuntimeTokens = [...runtimeAccMap.values()].reduce((sum, item) => sum + item.inputTokens + item.outputTokens, 0);
  const runtimeSummaries: UsageRuntimeSummary[] = USAGE_DASHBOARD_RUNTIMES.map(({ kind, label }) => {
    const acc = runtimeAccMap.get(kind)!;
    const rtTotalTokens = acc.inputTokens + acc.outputTokens;
    return {
      runtimeKind: kind,
      label,
      requests: acc.requests,
      successRequests: acc.successRequests,
      failedRequests: acc.failedRequests,
      interruptedRequests: acc.interruptedRequests,
      recordedUsageRequests: acc.recordedUsageRequests,
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      cachedTokens: acc.cachedTokens,
      totalTokens: rtTotalTokens,
      tokenShare: allRuntimeTokens > 0 ? Number(((rtTotalTokens / allRuntimeTokens) * 100).toFixed(1)) : 0,
      cost: acc.cost,
      pricedRequests: acc.pricedRequests,
      ...(acc.countDurationMs > 0 ? { avgDurationMs: Math.round(acc.sumDurationMs / acc.countDurationMs) } : {}),
    };
  });

  // 1. KPI 与模型分布（按 model + runtime_kind 一次 SQL 聚合）
  const groupRows = db.records<ModelGroupRow>(`
    SELECT
      model,
      runtime_kind,
      COUNT(*) AS requests,
      SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS success_requests,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_requests,
      SUM(CASE WHEN status IN ('interrupted', 'cancelled') THEN 1 ELSE 0 END) AS interrupted_requests,
      SUM(CASE WHEN has_usage = 1 THEN 1 ELSE 0 END) AS recorded_usage_requests,
      SUM(COALESCE(retry_count, 0)) AS total_retries,
      SUM(COALESCE(input_tokens, 0)) AS input_tokens,
      SUM(COALESCE(output_tokens, 0)) AS output_tokens,
      SUM(COALESCE(cached_tokens, 0)) AS cached_tokens,
      SUM(COALESCE(duration_ms, 0)) AS sum_duration_ms,
      COUNT(duration_ms) AS count_duration_ms,
      SUM(COALESCE(ttft_ms, 0)) AS sum_ttft_ms,
      COUNT(ttft_ms) AS count_ttft_ms
    FROM usage_records
    ${whereSql}
    GROUP BY model, runtime_kind
    ORDER BY (SUM(COALESCE(input_tokens, 0)) + SUM(COALESCE(output_tokens, 0))) DESC, requests DESC
  `, params);

  let totalRequests = 0;
  let successRequests = 0;
  let failedRequests = 0;
  let interruptedRequests = 0;
  let recordedUsageRequests = 0;
  let totalRetries = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let totalCost = 0;
  let pricedRequests = 0;
  let sumDurationMs = 0;
  let countDurationMs = 0;
  let sumTtftMs = 0;
  let countTtftMs = 0;

  const rawDist: Array<Omit<UsageModelDistributionItem, 'tokenShare' | 'costShare'>> = [];
  for (const row of groupRows) {
    const reqs = Number(row.requests) || 0;
    const succ = Number(row.success_requests) || 0;
    const fail = Number(row.failed_requests) || 0;
    const intr = Number(row.interrupted_requests) || 0;
    const recUsage = Number(row.recorded_usage_requests) || 0;
    const retries = Number(row.total_retries) || 0;
    const inp = Number(row.input_tokens) || 0;
    const out = Number(row.output_tokens) || 0;
    const cached = Number(row.cached_tokens) || 0;
    const tot = inp + out;
    const calc = recUsage > 0 ? calculateUsageCost({ model: row.model, inputTokens: inp, outputTokens: out, cachedTokens: cached }, settings) : { priced: false, cost: 0, currency };
    const cost = calc.priced && calc.cost !== undefined ? calc.cost : 0;
    const rowPricedReqs = calc.priced ? recUsage : 0;

    totalRequests += reqs;
    successRequests += succ;
    failedRequests += fail;
    interruptedRequests += intr;
    recordedUsageRequests += recUsage;
    totalRetries += retries;
    inputTokens += inp;
    outputTokens += out;
    cachedTokens += cached;
    totalCost += cost;
    pricedRequests += rowPricedReqs;
    sumDurationMs += Number(row.sum_duration_ms) || 0;
    countDurationMs += Number(row.count_duration_ms) || 0;
    sumTtftMs += Number(row.sum_ttft_ms) || 0;
    countTtftMs += Number(row.count_ttft_ms) || 0;

    rawDist.push({
      model: row.model || '未命名模型',
      runtimeKind: row.runtime_kind,
      requests: reqs,
      inputTokens: inp,
      outputTokens: out,
      cachedTokens: cached,
      totalTokens: tot,
      cost,
      pricedRequests: rowPricedReqs,
    });
  }

  const totalTokens = inputTokens + outputTokens;
  const cacheHitRate = inputTokens > 0 ? Number(Math.min(100, (cachedTokens / inputTokens) * 100).toFixed(1)) : 0;
  const avgCostPerRequest = pricedRequests > 0 ? totalCost / pricedRequests : 0;

  const distribution: UsageModelDistributionItem[] = rawDist.map(item => ({
    ...item,
    tokenShare: totalTokens > 0 ? Number(((item.totalTokens / totalTokens) * 100).toFixed(1)) : 0,
    costShare: totalCost > 0 ? Number(((item.cost / totalCost) * 100).toFixed(1)) : 0,
  }));

  // 2. 趋势 Sparkline 与模型健康时间线（按时间桶 + model SQL 聚合）
  const useHourlyBuckets = query.range === 'today';
  const useSixHourBuckets = query.range === '7d' || query.range === 'cycle';
  const bucketSpecs: Array<{ bucket: string; label: string }> = [];
  const todayStart = startOfLocalDay(now);
  if (useHourlyBuckets) {
    const dayStr = formatLocalDate(todayStart);
    for (let hour = 0; hour < 24; hour += 1) {
      bucketSpecs.push({ bucket: `${dayStr} ${pad2(hour)}`, label: `${pad2(hour)}:00` });
    }
  } else if (useSixHourBuckets) {
    const start = query.range === 'cycle' ? startOfLocalWeek(now, settings.weekStartDay ?? 1) : addDays(todayStart, -6);
    for (let d = 0; d < 7; d += 1) {
      const dayStr = formatLocalDate(addDays(start, d));
      for (let slot = 0; slot < 4; slot += 1) {
        const hour = slot * 6;
        bucketSpecs.push({ bucket: `${dayStr} ${slot}`, label: `${formatShortDate(dayStr)} ${pad2(hour)}:00` });
      }
    }
  } else {
    for (let d = 29; d >= 0; d -= 1) {
      const dayStr = formatLocalDate(addDays(todayStart, -d));
      bucketSpecs.push({ bucket: dayStr, label: formatShortDate(dayStr) });
    }
  }

  const bucketExpr = useHourlyBuckets
    ? "strftime('%Y-%m-%d %H', created_at, 'localtime')"
    : useSixHourBuckets
      ? "strftime('%Y-%m-%d', created_at, 'localtime') || ' ' || CAST(CAST(strftime('%H', created_at, 'localtime') AS INTEGER) / 6 AS TEXT)"
      : "strftime('%Y-%m-%d', created_at, 'localtime')";

  const timeRows = db.records<TimeModelRow>(`
    SELECT
      ${bucketExpr} AS bucket,
      model,
      COUNT(*) AS requests,
      SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS success_requests,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_requests,
      SUM(CASE WHEN status IN ('interrupted', 'cancelled') THEN 1 ELSE 0 END) AS interrupted_requests,
      SUM(COALESCE(retry_count, 0)) AS total_retries,
      SUM(COALESCE(input_tokens, 0)) AS input_tokens,
      SUM(COALESCE(output_tokens, 0)) AS output_tokens,
      SUM(COALESCE(cached_tokens, 0)) AS cached_tokens
    FROM usage_records
    ${whereSql}
    GROUP BY bucket, model
  `, params);

  const sparkMap = new Map<string, UsageTrendPoint>();
  for (const spec of bucketSpecs) {
    sparkMap.set(spec.bucket, {
      bucket: spec.bucket,
      label: spec.label,
      requests: 0,
      successCount: 0,
      errorCount: 0,
      retryCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      cost: 0,
    });
  }
  const modelHealthMap = new Map<string, { total: number; success: number; buckets: Map<string, UsageHealthBucket> }>();

  for (const row of timeRows) {
    const reqs = Number(row.requests) || 0;
    const succ = Number(row.success_requests) || 0;
    const fail = Number(row.failed_requests) || 0;
    const intr = Number(row.interrupted_requests) || 0;
    const retries = Number(row.total_retries) || 0;
    const inp = Number(row.input_tokens) || 0;
    const out = Number(row.output_tokens) || 0;
    const cached = Number(row.cached_tokens) || 0;
    const calc = calculateUsageCost({ model: row.model, inputTokens: inp, outputTokens: out, cachedTokens: cached }, settings);
    const cost = calc.priced && calc.cost !== undefined ? calc.cost : 0;

    const point = sparkMap.get(row.bucket);
    if (point) {
      point.requests += reqs;
      point.successCount += succ;
      point.errorCount += fail;
      point.retryCount += retries;
      point.inputTokens += inp;
      point.outputTokens += out;
      point.cachedTokens += cached;
      point.totalTokens += inp + out;
      point.cost += cost;
    }

    const modelName = row.model || '未命名模型';
    let entry = modelHealthMap.get(modelName);
    if (!entry) {
      entry = { total: 0, success: 0, buckets: new Map() };
      modelHealthMap.set(modelName, entry);
    }
    entry.total += reqs;
    entry.success += succ;
    const spec = sparkMap.get(row.bucket);
    if (spec) {
      const existing = entry.buckets.get(row.bucket) ?? {
        bucket: row.bucket,
        label: spec.label,
        total: 0,
        success: 0,
        failed: 0,
        interrupted: 0,
        retries: 0,
        state: 'empty' as const,
      };
      existing.total += reqs;
      existing.success += succ;
      existing.failed += fail;
      existing.interrupted += intr;
      existing.retries += retries;
      existing.state = existing.total === 0
        ? 'empty'
        : existing.failed > 0 && existing.failed >= existing.success
          ? 'error'
          : existing.failed > 0 || existing.interrupted > 0 || existing.retries > 0
            ? 'degraded'
            : 'healthy';
      entry.buckets.set(row.bucket, existing);
    }
  }

  const healthModels: UsageModelHealthRow[] = [...modelHealthMap.entries()]
    .sort(([, a], [, b]) => b.total - a.total)
    .slice(0, 8)
    .map(([model, entry]) => ({
      model,
      total: entry.total,
      success: entry.success,
      successRate: entry.total > 0 ? Math.round((entry.success / entry.total) * 100) : 100,
      buckets: bucketSpecs.map(spec => entry.buckets.get(spec.bucket) ?? {
        bucket: spec.bucket,
        label: spec.label,
        total: 0,
        success: 0,
        failed: 0,
        interrupted: 0,
        retries: 0,
        state: 'empty',
      }),
    }));

  // 3. 热力图（最近 7 天 × 24 小时，或在 30d/all 下展示最近 14 天 × 24 小时）
  const heatmapDayCount = query.range === '30d' || query.range === 'all' ? 14 : 7;
  const heatmapStart = addDays(todayStart, -(heatmapDayCount - 1));
  const heatmapDates: string[] = [];
  for (let i = 0; i < heatmapDayCount; i += 1) heatmapDates.push(formatLocalDate(addDays(heatmapStart, i)));
  const heatmapFilter = buildCommonFilters({
    startIso: windowInfo.startIso && windowInfo.startIso > heatmapStart.toISOString() ? windowInfo.startIso : heatmapStart.toISOString(),
    runtimeKind: query.runtimeKind,
    model: query.model,
  });
  const heatRows = db.records<HeatmapRow>(`
    SELECT
      strftime('%Y-%m-%d', created_at, 'localtime') AS day,
      CAST(strftime('%H', created_at, 'localtime') AS INTEGER) AS hour,
      model,
      COUNT(*) AS requests,
      SUM(COALESCE(input_tokens, 0)) AS input_tokens,
      SUM(COALESCE(output_tokens, 0)) AS output_tokens,
      SUM(COALESCE(cached_tokens, 0)) AS cached_tokens
    FROM usage_records
    ${heatmapFilter.whereSql}
    GROUP BY day, hour, model
  `, heatmapFilter.params);

  const heatMap = new Map<string, UsageHeatmapCell>();
  for (const row of heatRows) {
    const key = `${row.day}:${row.hour}`;
    const cell = heatMap.get(key) ?? { date: row.day, hour: Number(row.hour) || 0, requests: 0, tokens: 0, cost: 0 };
    const inp = Number(row.input_tokens) || 0;
    const out = Number(row.output_tokens) || 0;
    const cached = Number(row.cached_tokens) || 0;
    const calc = calculateUsageCost({ model: row.model, inputTokens: inp, outputTokens: out, cachedTokens: cached }, settings);
    cell.requests += Number(row.requests) || 0;
    cell.tokens += inp + out;
    cell.cost += calc.priced && calc.cost !== undefined ? calc.cost : 0;
    heatMap.set(key, cell);
  }
  const heatmap: UsageHeatmapCell[] = [];
  for (const date of heatmapDates) {
    for (let hour = 0; hour < 24; hour += 1) {
      heatmap.push(heatMap.get(`${date}:${hour}`) ?? { date, hour, requests: 0, tokens: 0, cost: 0 });
    }
  }

  // 4. 日 / 周 / 月本地配额周期核算
  const dayStart = startOfLocalDay(now);
  const weekStart = startOfLocalWeek(now, settings.weekStartDay ?? 1);
  const monthStart = startOfLocalMonth(now);
  const nextMonthStart = new Date(now.getFullYear(), now.getMonth() + 1, 1, 0, 0, 0, 0);
  const quotas: UsageQuotaPeriodStatus[] = [
    buildQuotaPeriod(db, settings, 'daily', '今日额度', dayStart, addDays(dayStart, 1), now, settings.dailyBudget, settings.dailyTokenLimit),
    buildQuotaPeriod(db, settings, 'weekly', '本周额度', weekStart, addDays(weekStart, 7), now, settings.weeklyBudget, settings.weeklyTokenLimit),
    buildQuotaPeriod(db, settings, 'monthly', '本月额度', monthStart, nextMonthStart, now, settings.monthlyBudget, settings.monthlyTokenLimit),
  ];

  return {
    range: query.range,
    periodLabel: windowInfo.label,
    currency,
    generatedAt: now.toISOString(),
    availableModels,
    availableRuntimes,
    runtimeSummaries,
    kpi: {
      totalRequests,
      successRequests,
      failedRequests,
      interruptedRequests,
      recordedUsageRequests,
      totalRetries,
      inputTokens,
      outputTokens,
      cachedTokens,
      totalTokens,
      cacheHitRate,
      totalCost,
      avgCostPerRequest,
      pricedRequests,
      ...(countDurationMs > 0 ? { avgDurationMs: Math.round(sumDurationMs / countDurationMs) } : {}),
      ...(countTtftMs > 0 ? { avgTtftMs: Math.round(sumTtftMs / countTtftMs) } : {}),
    },
    sparkline: bucketSpecs.map(spec => sparkMap.get(spec.bucket)!),
    heatmapDates,
    heatmap,
    healthTimeline: {
      overallSuccessRate: totalRequests > 0 ? Math.round((successRequests / totalRequests) * 100) : 100,
      buckets: bucketSpecs,
      models: healthModels,
    },
    distribution,
    quotas,
    settings,
  };
}

export function queryUsageEventPage(db: StorageDb, rawSettings: UsageSettings, query: UsageEventsQuery, now = new Date()): UsageEventPage {
  const settings = normalizeUsageSettings(rawSettings);
  const page = Math.max(1, Math.floor(query.page ?? 1));
  const pageSize = Math.min(200, Math.max(10, Math.floor(query.pageSize ?? 50)));
  const clauses: string[] = ["runtime_kind != 'antigravity_cli'"];
  const params: SqlValue[] = [];

  if (query.range && query.range !== 'all') {
    const windowInfo = resolveRangeWindow(query.range, settings, now);
    if (windowInfo.startIso) {
      clauses.push('created_at >= ?');
      params.push(windowInfo.startIso);
    }
  }
  if (query.onlyErrors) {
    clauses.push("(status IN ('failed', 'interrupted', 'cancelled') OR retry_count > 0)");
  }
  if (query.status && query.status !== 'all') {
    clauses.push('status = ?');
    params.push(query.status);
  }
  if (query.errorCode && query.errorCode !== 'all') {
    clauses.push('error_code = ?');
    params.push(query.errorCode);
  }
  if (query.runtimeKind && query.runtimeKind !== 'all') {
    clauses.push('runtime_kind = ?');
    params.push(query.runtimeKind);
  }
  if (query.model && query.model.trim() && query.model !== 'all') {
    clauses.push('model = ?');
    params.push(query.model.trim());
  }
  if (query.query?.trim()) {
    const like = `%${query.query.trim()}%`;
    clauses.push('(model LIKE ? OR error_summary LIKE ? OR session_id LIKE ? OR runtime_kind LIKE ?)');
    params.push(like, like, like, like);
  }

  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = Number(db.records<{ count: number }>(`SELECT COUNT(*) AS count FROM usage_records ${whereSql}`, params)[0]?.count ?? 0);
  const rows = db.records<{
    id: string; session_id: string | null; project_id: string | null; run_id: string | null;
    runtime_kind: RuntimeKind; model: string; input_tokens: number | null; output_tokens: number | null;
    cached_tokens: number | null; created_at: string; source_kind: UsageSourceKind; status: UsageStatus;
    retry_count: number; duration_ms: number | null; ttft_ms: number | null; error_code: UsageErrorCode | null;
    error_summary: string | null; has_usage: number;
  }>(`
    SELECT
      id, session_id, project_id, run_id, runtime_kind, model,
      input_tokens, output_tokens, cached_tokens, created_at,
      source_kind, status, retry_count, duration_ms, ttft_ms, error_code, error_summary, has_usage
    FROM usage_records
    ${whereSql}
    ORDER BY created_at DESC, rowid DESC
    LIMIT ? OFFSET ?
  `, [...params, pageSize, (page - 1) * pageSize]);

  const items: UsageEventItem[] = rows.map(row => {
    const record: UsageRecord = {
      id: row.id,
      ...(row.session_id ? { sessionId: row.session_id } : {}),
      ...(row.project_id ? { projectId: row.project_id } : {}),
      ...(row.run_id ? { runId: row.run_id } : {}),
      runtimeKind: row.runtime_kind,
      model: row.model,
      ...(row.input_tokens !== null ? { inputTokens: Number(row.input_tokens) } : {}),
      ...(row.output_tokens !== null ? { outputTokens: Number(row.output_tokens) } : {}),
      ...(row.cached_tokens !== null ? { cachedTokens: Number(row.cached_tokens) } : {}),
      createdAt: row.created_at,
      sourceKind: row.source_kind ?? 'turn',
      status: row.status ?? 'completed',
      retryCount: Number(row.retry_count) || 0,
      ...(row.duration_ms !== null ? { durationMs: Number(row.duration_ms) } : {}),
      ...(row.ttft_ms !== null ? { ttftMs: Number(row.ttft_ms) } : {}),
      ...(row.error_code ? { errorCode: row.error_code } : {}),
      ...(row.error_summary ? { errorSummary: row.error_summary } : {}),
      hasUsage: row.has_usage !== 0,
    };
    const calc = calculateUsageCost(record, settings);
    return { ...record, ...(calc.cost !== undefined ? { cost: calc.cost } : {}), priced: calc.priced, currency: calc.currency };
  });

  const errorCounts = Object.fromEntries(ERROR_CODES.map(code => [code, 0])) as Record<UsageErrorCode, number>;
  const errorRows = db.records<{ error_code: UsageErrorCode | null; count: number }>(
    `SELECT error_code, COUNT(*) AS count FROM usage_records ${whereSql ? `${whereSql} AND` : 'WHERE'} error_code IS NOT NULL GROUP BY error_code`,
    params,
  );
  for (const row of errorRows) {
    if (row.error_code && row.error_code in errorCounts) {
      errorCounts[row.error_code] = Number(row.count) || 0;
    }
  }

  return { items, total, page, pageSize, errorCounts };
}

export function pruneUsageRecords(db: StorageDb, retainDays: number, now = new Date()): { deleted: number; remaining: number } {
  const clamped = Math.min(365, Math.max(7, Math.floor(retainDays)));
  const cutoff = new Date(now.getTime() - clamped * 86_400_000).toISOString();
  let deleted = 0;
  db.transaction(() => {
    db.run('DELETE FROM usage_records WHERE created_at < ?', [cutoff]);
    deleted = db.getRowsModified();
  });
  const remaining = Number(db.records<{ count: number }>('SELECT COUNT(*) AS count FROM usage_records')[0]?.count ?? 0);
  return { deleted, remaining };
}
