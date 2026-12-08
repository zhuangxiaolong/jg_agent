import type { RuntimeKind } from './index';

export interface RuntimeUsage { inputTokens?: number; outputTokens?: number; cachedTokens?: number }
export interface UsageRecord extends RuntimeUsage {
  id: string; sessionId?: string; projectId?: string; runId?: string; runtimeKind: RuntimeKind; model: string; createdAt: string;
}
export interface UsagePricing { inputPerMillion?: number; outputPerMillion?: number; cachedPerMillion?: number }
export interface UsageSettings { prices: Record<string, UsagePricing>; dailyBudget?: number; monthlyBudget?: number }
export interface UsageApi {
  overview(): Promise<{ records: UsageRecord[]; settings: UsageSettings }>;
  saveSettings(value: UsageSettings): Promise<UsageSettings>;
}

export function normalizeRuntimeUsage(input: unknown, output: unknown, cached: unknown): RuntimeUsage | undefined {
  const token = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const usage = { inputTokens: token(input), outputTokens: token(output), cachedTokens: token(cached) };
  return Object.values(usage).some(value => value !== undefined) ? usage : undefined;
}
