import type { RuntimeKind } from './index';

/** 支持作为独立审查方的 Runtime 类型。 */
export type CrossRuntimeReviewRuntime = 'codex' | 'claude_agent_sdk' | 'antigravity_sdk';

export const CROSS_RUNTIME_REVIEW_RUNTIMES: readonly CrossRuntimeReviewRuntime[] = [
  'codex',
  'claude_agent_sdk',
  'antigravity_sdk',
];

export type ReviewFindingSeverity = 'info' | 'low' | 'medium' | 'high' | 'critical';
export type ReviewOutcome = 'completed' | 'partial' | 'blocked' | 'failed';
export type ReviewRunStatus = 'running' | 'completed' | 'partial' | 'blocked' | 'failed' | 'stale' | 'cancelled' | 'skipped';

export interface CrossRuntimeReviewConfig {
  /** 是否启用独立只读审查 */
  enabled: boolean;
  /** 审查中转站 ID，允许与开发会话不同 */
  providerId: string;
  /** 显式指定审查 Runtime；留空则按 model 兼容规则自动推断 */
  runtimeKind?: CrossRuntimeReviewRuntime;
  /** 审查模型 ID，必须属于所选 providerId 的模型列表 */
  model: string;
  /** P1 自动修复开关（P0 仅保存配置，不自动执行修复） */
  autoRepair: boolean;
  /** 最大自动修复轮次（0–5） */
  maxRepairRounds: number;
  /** 允许自动修复的最高问题等级 */
  autoRepairMaxSeverity: 'low' | 'medium' | 'high';
  /** 审查未完成或失败时的交付策略 */
  onReviewIncomplete: 'block_verified' | 'warn_only';
}

export interface ReviewCoverageEntry {
  path: string;
  sha256: string;
  lineStart?: number;
  lineEnd?: number;
}

export interface ReviewEvidenceEntry {
  path: string;
  sha256: string;
  lineStart?: number;
  lineEnd?: number;
  excerptHash?: string;
}

export interface ReviewFindingV2 {
  id: string;
  title: string;
  severity: ReviewFindingSeverity;
  category?: string;
  detail: string;
  impact?: string;
  evidence: ReviewEvidenceEntry[];
  suggestion?: string;
  verification?: string;
}

export interface ReviewCoverageSummary {
  expectedCount: number;
  coveredCount: number;
  missingFiles: string[];
  unreadableFiles: string[];
}

export interface ReviewResultV2 {
  schemaVersion: 2;
  outcome: ReviewOutcome;
  summary: string;
  coverage: ReviewCoverageEntry[];
  coverageSummary?: ReviewCoverageSummary;
  findings: ReviewFindingV2[];
  unresolved: string[];
}

export interface ReviewSnapshotFile {
  path: string;
  status: string;
  sha256?: string;
  beforeSha256?: string;
  error?: string;
  truncated?: boolean;
}

export type ReviewSnapshotScope = 'turn_tree' | 'workspace';

export interface CrossRuntimeReviewSnapshot {
  id: string;
  sessionId: string;
  projectId?: string;
  workspacePath: string;
  fingerprint: string;
  scope?: ReviewSnapshotScope;
  beforeRef?: string;
  afterRef?: string;
  totalChangedCount?: number;
  truncated?: boolean;
  changedFiles: ReviewSnapshotFile[];
  capturedAt: string;
}

export interface CrossRuntimeReviewRun {
  id: string;
  sessionId: string;
  projectId?: string;
  status: ReviewRunStatus;
  providerId: string;
  runtimeKind: CrossRuntimeReviewRuntime;
  model: string;
  /** 是否与当前开发会话使用同一 Runtime + 模型（非异构跨模型审查） */
  sameAsDeveloper: boolean;
  snapshot: CrossRuntimeReviewSnapshot;
  result?: ReviewResultV2;
  agentTaskId?: string;
  error?: string;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
}

export function defaultCrossRuntimeReviewConfig(): CrossRuntimeReviewConfig {
  return {
    enabled: false,
    providerId: '',
    model: '',
    autoRepair: false,
    maxRepairRounds: 2,
    autoRepairMaxSeverity: 'medium',
    onReviewIncomplete: 'block_verified',
  };
}

export function normalizeCrossRuntimeReviewConfig(
  input?: Partial<CrossRuntimeReviewConfig> | null,
): CrossRuntimeReviewConfig {
  const defaults = defaultCrossRuntimeReviewConfig();
  if (!input || typeof input !== 'object') return defaults;
  const runtimeKind = typeof input.runtimeKind === 'string' && CROSS_RUNTIME_REVIEW_RUNTIMES.includes(input.runtimeKind as CrossRuntimeReviewRuntime)
    ? input.runtimeKind as CrossRuntimeReviewRuntime
    : undefined;
  const rawRounds = typeof input.maxRepairRounds === 'number' && Number.isFinite(input.maxRepairRounds)
    ? Math.trunc(input.maxRepairRounds)
    : defaults.maxRepairRounds;
  const maxRepairRounds = Math.min(5, Math.max(0, rawRounds));
  const autoRepairMaxSeverity = input.autoRepairMaxSeverity === 'low' || input.autoRepairMaxSeverity === 'medium' || input.autoRepairMaxSeverity === 'high'
    ? input.autoRepairMaxSeverity
    : defaults.autoRepairMaxSeverity;
  const onReviewIncomplete = input.onReviewIncomplete === 'warn_only' ? 'warn_only' : 'block_verified';
  return {
    enabled: input.enabled === true,
    providerId: typeof input.providerId === 'string' ? input.providerId.trim().slice(0, 128) : '',
    ...(runtimeKind ? { runtimeKind } : {}),
    model: typeof input.model === 'string' ? input.model.trim().slice(0, 160) : '',
    autoRepair: input.autoRepair === true,
    maxRepairRounds,
    autoRepairMaxSeverity,
    onReviewIncomplete,
  };
}

export function isSameRuntimeAndModel(
  developer: { runtimeKind?: RuntimeKind; model?: string; providerId?: string },
  reviewer: { runtimeKind: CrossRuntimeReviewRuntime; model: string },
): boolean {
  const devRuntime = developer.runtimeKind ?? 'codex';
  return devRuntime === reviewer.runtimeKind && (developer.model ?? '').trim() === reviewer.model.trim();
}
