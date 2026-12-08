export type SourceKind = 'code_symbol' | 'code_file' | 'business_dictionary' | 'operation_manual'
  | 'diagnostic_case' | 'project_knowledge' | 'memory' | 'verification' | 'evidence';

export interface SourceRef {
  id: string;
  kind: SourceKind;
  title: string;
  locator: string;
  trust: import('./knowledge').KnowledgeTrust;
  version?: string;
  contentHash?: string;
}

export type EvidenceKind = 'code_change' | 'build_log' | 'test_report' | 'api_call'
  | 'database_result' | 'runtime_output' | 'user_statement' | 'imported_document';

export interface EvidenceRecord {
  id: string;
  kind: EvidenceKind;
  origin: 'verification' | 'agent_task' | 'diagnostics' | 'performance' | 'manual';
  originId: string;
  sessionId?: string;
  projectId?: string;
  taskId?: string;
  caseId?: string;
  runId?: string;
  title: string;
  locator?: string;
  contentHash: string;
  createdAt: string;
}

export type EvidenceQuery = Partial<Pick<EvidenceRecord, 'sessionId' | 'projectId' | 'taskId' | 'caseId' | 'runId' | 'kind'>>
  & { from?: string; to?: string };

export type RunDomain = 'agent_task' | 'verification' | 'diagnostic' | 'delivery_package';
export interface UnifiedRunRef {
  id: string;
  domain: RunDomain;
  sessionId?: string;
  projectId?: string;
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'stale';
  startedAt: string;
  finishedAt?: string;
  evidenceIds: string[];
}

export interface PackageEnvelope<TPayload> {
  format: string;
  version: 1;
  exportedAt: string;
  producer: { app: 'jinggong-agent'; appVersion: string };
  payloadHash: string;
  payload: TPayload;
}
