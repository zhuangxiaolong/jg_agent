import { taskContentHash } from '../../agent-orchestrator/src';
import type { TaskEvidenceRecord, VerificationExecutionRecord } from '../../domain/src/engineering';
import type { EvidenceQuery, EvidenceRecord } from '../../domain/src/evidence';
import type { DiagnosticCase, DiagnosticEvidence, Session } from '../../domain/src/index';
import type { PerformanceTrace } from '../../performance/src/types';
import type { StorageDb } from './db';

export function listEvidence(db: StorageDb, input: EvidenceQuery = {}): EvidenceRecord[] {
  const filters: Array<[string, string | undefined]> = [
    ['session_id = ?', input.sessionId], ['project_id = ?', input.projectId],
    ['task_id = ?', input.taskId], ['case_id = ?', input.caseId], ['run_id = ?', input.runId],
    ['kind = ?', input.kind], ['created_at >= ?', input.from], ['created_at <= ?', input.to],
  ].filter((entry): entry is [string, string] => entry[1] !== undefined);
  const where = filters.length ? `WHERE ${filters.map(([sql]) => sql).join(' AND ')}` : '';
  return db.rows(`SELECT value FROM evidence_records ${where} ORDER BY created_at DESC, id`, filters.map(([, value]) => value!));
}

export function writeEvidence(db: StorageDb, data: Omit<EvidenceRecord, 'id'>): void {
  const record: EvidenceRecord = { ...data, id: `${data.origin}:${data.originId}` };
  db.run(`INSERT INTO evidence_records VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, session_id=excluded.session_id,
    project_id=excluded.project_id, task_id=excluded.task_id, case_id=excluded.case_id,
    run_id=excluded.run_id, content_hash=excluded.content_hash, value=excluded.value`,
  [record.id, record.kind, record.origin, record.originId, record.sessionId ?? null,
    record.projectId ?? null, record.taskId ?? null, record.caseId ?? null, record.runId ?? null,
    record.createdAt, record.contentHash, JSON.stringify(record)]);
}

export function indexVerification(db: StorageDb, item: VerificationExecutionRecord): void {
  writeEvidence(db, { origin: 'verification', originId: item.runId, kind: item.kind ?? 'build_log',
    runId: item.runId, sessionId: item.sessionId, projectId: item.projectId, taskId: item.taskId,
    title: '验证执行记录', locator: `verification:${item.runId}`, contentHash: item.recordHash, createdAt: item.createdAt });
}

export function indexTaskEvidence(db: StorageDb, item: TaskEvidenceRecord): void {
  const kinds: Partial<Record<TaskEvidenceRecord['evidenceType'], EvidenceRecord['kind']>> = {
    build: 'build_log', test: 'test_report', typecheck: 'build_log', lint: 'build_log', git: 'code_change', manual: 'user_statement',
  };
  writeEvidence(db, { origin: 'agent_task', originId: item.id, kind: kinds[item.evidenceType] ?? 'runtime_output',
    sessionId: item.sessionId, projectId: item.projectId, taskId: item.taskId,
    title: `任务证据 · ${item.evidenceType}`, locator: `agent_task_evidence:${item.id}`,
    contentHash: item.contentHash, createdAt: item.createdAt });
}

export function indexDiagnosticEvidence(db: StorageDb, item: DiagnosticEvidence): void {
  const kinds: Partial<Record<DiagnosticEvidence['kind'], EvidenceRecord['kind']>> = {
    api_request: 'api_call', api_response: 'api_call', database_result: 'database_result',
    log: 'runtime_output', text: 'user_statement',
  };
  const diagCase = db.rows<DiagnosticCase>('SELECT value FROM diagnostic_cases WHERE id = ?', [item.caseId])[0];
  writeEvidence(db, { origin: 'diagnostics', originId: item.id, kind: kinds[item.kind] ?? 'imported_document',
    caseId: item.caseId, projectId: diagCase?.deliveryProjectId,
    title: item.originalName, locator: `diagnostic_evidence:${item.id}`, contentHash: item.sha256, createdAt: item.createdAt });
}

export function indexPerformanceTrace(db: StorageDb, item: PerformanceTrace): void {
  const session = db.rows<Session>('SELECT value FROM sessions WHERE id = ?', [item.sessionId])[0];
  writeEvidence(db, { origin: 'performance', originId: item.id, kind: 'runtime_output', runId: item.id,
    sessionId: item.sessionId, projectId: session?.projectId, taskId: item.taskId,
    title: '运行性能轨迹', locator: `performance:${item.id}`, contentHash: taskContentHash(item),
    createdAt: item.endedAt ?? item.startedAt });
}

export async function backfillEvidence(db: StorageDb): Promise<void> {
  if (db.rows('SELECT value FROM settings WHERE key = ?', ['evidence-backfill-v1']).length) return;
  const sources = [
    { table: 'verification_executions', origin: 'verification', key: 'run_id', index: (value: string) => indexVerification(db, JSON.parse(value)) },
    { table: 'agent_task_evidence', origin: 'agent_task', key: 'id', index: (value: string) => indexTaskEvidence(db, JSON.parse(value)) },
    { table: 'diagnostic_evidence', origin: 'diagnostics', key: 'id', index: (value: string) => indexDiagnosticEvidence(db, JSON.parse(value)) },
  ];
  for (const { table, origin, key, index } of sources) {
    for (;;) {
      const batch = db.records<{ value: string }>(`SELECT s.value FROM ${table} s
        WHERE NOT EXISTS (SELECT 1 FROM evidence_records e WHERE e.origin = ? AND e.origin_id = s.${key})
        ORDER BY s.rowid LIMIT 200`, [origin]);
      if (!batch.length) break;
      db.transaction(() => batch.forEach(row => index(row.value)));
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }
  const state = db.rows<unknown>('SELECT value FROM settings WHERE key = ?', ['performance-v1'])[0] as { traces?: PerformanceTrace[] } | undefined;
  db.transaction(() => {
    for (const trace of state?.traces ?? []) if (trace.status !== 'running') indexPerformanceTrace(db, trace);
    db.run('INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)', ['evidence-backfill-v1', 'true']);
  });
}
