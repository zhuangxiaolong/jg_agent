import type { FdeEvidenceItem } from '../../workspace/src/fde-guardrails';

export interface FdeEvidenceSnapshot {
  sessionId: string;
  projectId?: string;
  evidence: FdeEvidenceItem[];
  testReportSha256?: string;
  testReportValidated?: boolean;
  testReportSummary?: string;
  manualSqlScript?: string;
  updatedAt: string;
}
