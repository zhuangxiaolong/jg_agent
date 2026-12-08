import type { SourceRef } from './evidence';

export const diagnosticStages = ['intake', 'triage', 'plan', 'collect_evidence', 'verify_hypothesis', 'resolve', 'knowledge'] as const;
export type DiagnosticStage = typeof diagnosticStages[number];
export type DiagnosticStageStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'stale';
export interface DiagnosticStageRun {
  id: string;
  caseId: string;
  stage: DiagnosticStage;
  revision: number;
  status: DiagnosticStageStatus;
  inputSnapshotHash: string;
  outputHash?: string;
  outputJson?: string;
  sourceRefs: SourceRef[];
  executedBy: 'ai' | 'human';
  startedAt: string;
  finishedAt?: string;
  errorSummary?: string;
  skipReason?: string;
}
