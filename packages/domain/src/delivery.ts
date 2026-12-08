import type { AgentTask, DeliveryPackageRecord, ImpactReport, JiraIssue, JiraWritebackRecord, ReviewRun, TaskEvidenceRecord, TaskPlan, TaskPlanStep, VerificationRunSummary } from './index';
import type { EvidenceRecord, SourceRef } from './evidence';

export interface DeliveryGate {
  passed: boolean;
  reasons: string[];
  record?: { runId: string; type: string; status: string; exitCode: number | null; finishedAt: string; recordHash: string; manifestHash: string };
  gateOverridden?: boolean;
  overrideReason?: string;
}

export interface DeliveryRequest {
  projectId: string;
  sessionId?: string;
  taskId?: string;
  jiraKey?: string;
  implementationNotes?: string;
  remainingItems?: string;
  gateOverrideReason?: string;
}
export interface DeliverySnapshot {
  schemaVersion: 1;
  project: { id: string; name: string };
  taskId: string;
  sessionId?: string;
  goal: string;
  implementationNotes: string;
  remainingItems: string;
  jira?: JiraIssue;
  jiraWarning?: string;
  tasks: AgentTask[];
  plans: Array<{ plan: TaskPlan; steps: TaskPlanStep[] }>;
  git?: { workspacePath: string; branch: string; headSha: string; diffFingerprint: string; files: Array<{ path: string; status: string; layer?: string }>; truncated: boolean };
  gitWarning?: string;
  evidence: TaskEvidenceRecord[];
  verificationRuns: VerificationRunSummary[];
  impacts: ImpactReport[];
  reviews: ReviewRun[];
  capturedAt: string;
  gate?: DeliveryGate;
  evidenceRecords?: EvidenceRecord[];
  citations?: Array<{ messageId: string; refs: SourceRef[]; coverage: number; unverifiedParagraphs: number[] }>;
}
export interface DeliveryPreview { id: string; revision: number; snapshot: DeliverySnapshot; markdown: string; expiresAt: string; blocked?: boolean }
export interface DeliveryWritebackPreview { record: JiraWritebackRecord; issue: { key: string; summary: string; status: string; updated?: string }; expiresAt: string }
export interface DeliveryApi {
  exportProject(projectId: string): Promise<{ filePath: string; sha256: string } | null>;
  previewProjectImport(): Promise<{ projectName: string; exportedAt: string; counts: Record<string, number> } | null>;
  preview(input: DeliveryRequest): Promise<DeliveryPreview>;
  exportPackage(previewId: string): Promise<DeliveryPackageRecord | null>;
  listPackages(input: { projectId: string; taskId?: string }): Promise<DeliveryPackageRecord[]>;
  previewWriteback(input: { previewId: string; operation: 'comment' | 'attachment'; comment?: string; packageId?: string }): Promise<DeliveryWritebackPreview>;
  confirmWriteback(input: { recordId: string; requestHash: string; confirmed: true }): Promise<JiraWritebackRecord>;
  cancelWriteback(recordId: string): Promise<JiraWritebackRecord>;
  listWritebacks(jiraKey: string): Promise<JiraWritebackRecord[]>;
}
