import type { DiagnosticStageRun } from '../../../domain/src/diagnostic-stages';
import type {
  DiagnosticCase,
  DiagnosticEvent,
  DiagnosticEvidence,
  DiagnosticHypothesis,
  DiagnosticKnowledgeCase,
  DiagnosticLegacyIssue,
  DiagnosticLegacyProject,
  DiagnosticListInput,
  DiagnosticResolution,
  DiagnosticRun,
  DiagnosticStep,
} from '../../../domain/src/index';
import type { SqlValue, StorageDb } from '../db';
import { deleteContextFtsByKey, upsertContextFts } from '../context-fts';
import { indexDiagnosticEvidence } from '../evidence';

export class DiagnosticsRepository {
  constructor(private readonly db: StorageDb) {}

  listDiagnosticCases(): DiagnosticCase[] {
    return this.db.rows('SELECT value FROM diagnostic_cases ORDER BY updated_at DESC, rowid DESC');
  }

  findDiagnosticCaseByDeliveryIssue(projectId: string, issueId: string): DiagnosticCase | undefined {
    return this.db.rows<DiagnosticCase>("SELECT value FROM diagnostic_cases WHERE delivery_project_id = ? AND json_extract(value, '$.deliveryIssueId') = ? LIMIT 1", [projectId, issueId])[0];
  }

  queryDiagnosticCases(input: DiagnosticListInput): DiagnosticCase[] {
    const where: string[] = [];
    const params: SqlValue[] = [];
    if (input.status && input.status !== 'all') { where.push('status = ?'); params.push(input.status); }
    if (input.product && input.product !== 'all') { where.push('product = ?'); params.push(input.product); }
    if (input.priority && input.priority !== 'all') { where.push('priority = ?'); params.push(input.priority); }
    if (input.issueCategory && input.issueCategory !== 'all') { where.push("json_extract(value, '$.issueCategory') = ?"); params.push(input.issueCategory); }
    if (input.deliveryProjectId) { where.push('delivery_project_id = ?'); params.push(input.deliveryProjectId); }
    if (input.module?.trim()) { where.push("json_extract(value, '$.module') LIKE ?"); params.push(`%${input.module.trim()}%`); }
    if (input.assigneeLabel?.trim()) { where.push("json_extract(value, '$.assigneeLabel') LIKE ?"); params.push(`%${input.assigneeLabel.trim()}%`); }
    if (input.reporterLabel?.trim()) { where.push("json_extract(value, '$.reporterLabel') LIKE ?"); params.push(`%${input.reporterLabel.trim()}%`); }
    if (input.query?.trim()) { where.push("(code LIKE ? OR json_extract(value, '$.title') LIKE ? OR json_extract(value, '$.symptom') LIKE ?)"); const query = `%${input.query.trim()}%`; params.push(query, query, query); }
    const ordering = input.sortBy === 'priority'
      ? "CASE priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END ASC, updated_at DESC, rowid DESC"
      : 'updated_at DESC, rowid DESC';
    return this.db.rows(`SELECT value FROM diagnostic_cases ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${ordering} LIMIT ? OFFSET ?`, [...params, input.limit ?? 100, input.offset ?? 0]);
  }

  getDiagnosticCase(id: string): DiagnosticCase | undefined {
    return this.db.rows<DiagnosticCase>('SELECT value FROM diagnostic_cases WHERE id = ?', [id])[0];
  }

  listDiagnosticRuns(caseId: string): DiagnosticRun[] {
    return this.db.rows('SELECT value FROM diagnostic_runs WHERE case_id = ? ORDER BY revision DESC', [caseId]);
  }

  listDiagnosticStageRuns(caseId: string): DiagnosticStageRun[] {
    return this.db.rows('SELECT value FROM diagnostic_stage_runs WHERE case_id = ? ORDER BY revision DESC, started_at DESC', [caseId]);
  }

  recoverDiagnosticStageRuns(): void {
    const pending = this.db.rows<DiagnosticStageRun>("SELECT value FROM diagnostic_stage_runs WHERE status = 'running'");
    if (!pending.length) return;
    this.saveDiagnosticBundle({
      stageRuns: pending.map(run => ({
        ...run,
        status: 'cancelled',
        finishedAt: new Date().toISOString(),
        errorSummary: '上一次应用退出，等待从本阶段继续',
      })),
    });
  }

  listDiagnosticSteps(caseId: string): DiagnosticStep[] {
    return this.db.rows('SELECT value FROM diagnostic_steps WHERE case_id = ? ORDER BY plan_revision, step_order', [caseId]);
  }

  listDiagnosticEvidence(caseId: string): DiagnosticEvidence[] {
    return this.db.rows('SELECT value FROM diagnostic_evidence WHERE case_id = ? ORDER BY created_at DESC', [caseId]);
  }

  listDiagnosticHypotheses(caseId: string): DiagnosticHypothesis[] {
    return this.db.rows('SELECT value FROM diagnostic_hypotheses WHERE case_id = ? ORDER BY rowid', [caseId]);
  }

  listDiagnosticResolutions(caseId: string): DiagnosticResolution[] {
    return this.db.rows('SELECT value FROM diagnostic_resolutions WHERE case_id = ? ORDER BY created_at DESC', [caseId]);
  }

  listDiagnosticKnowledgeCases(caseId: string): DiagnosticKnowledgeCase[] {
    return this.db.rows('SELECT value FROM diagnostic_knowledge_cases WHERE source_case_id = ? ORDER BY updated_at DESC', [caseId]);
  }

  listDiagnosticEvents(caseId: string): DiagnosticEvent[] {
    return this.db.rows('SELECT value FROM diagnostic_events WHERE case_id = ? ORDER BY seq', [caseId]);
  }

  countDiagnosticKnowledgeReview(): number {
    return Number(this.db.records<{ count: number }>('SELECT COUNT(*) AS count FROM diagnostic_knowledge_cases WHERE status = ?', ['pending_review'])[0]?.count ?? 0);
  }

  searchDiagnosticKnowledgeCases(product: DiagnosticKnowledgeCase['product'], sharedOnly: boolean, deliveryProjectId?: string): DiagnosticKnowledgeCase[] {
    return this.db.rows<DiagnosticKnowledgeCase>(
      `SELECT k.value FROM diagnostic_knowledge_cases k LEFT JOIN diagnostic_cases c ON c.id = k.source_case_id WHERE k.product = ? AND k.status = 'approved' AND (k.shared_across_projects = 1 OR (? = 0 AND c.delivery_project_id = ?)) ORDER BY k.updated_at DESC`,
      [product, sharedOnly ? 1 : 0, deliveryProjectId ?? ''],
    );
  }

  saveDiagnosticBundle(input: {
    cases?: DiagnosticCase[]; runs?: DiagnosticRun[]; steps?: DiagnosticStep[]; evidence?: DiagnosticEvidence[];
    hypotheses?: DiagnosticHypothesis[]; resolutions?: DiagnosticResolution[]; knowledgeCases?: DiagnosticKnowledgeCase[]; events?: DiagnosticEvent[];
    stageRuns?: DiagnosticStageRun[];
  }): void {
    this.db.transaction(() => {
      for (const item of input.cases ?? []) this.db.run(
        'INSERT INTO diagnostic_cases(id, code, status, product, priority, delivery_project_id, updated_at, value) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, product=excluded.product, priority=excluded.priority, updated_at=excluded.updated_at, value=excluded.value',
        [item.id, item.code, item.status, item.product, item.priority, item.deliveryProjectId ?? null, item.updatedAt, JSON.stringify(item)],
      );
      for (const item of input.runs ?? []) this.db.run(
        'INSERT INTO diagnostic_runs(id, case_id, revision, status, value) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, value=excluded.value',
        [item.id, item.caseId, item.revision, item.status, JSON.stringify(item)],
      );
      for (const item of input.stageRuns ?? []) this.db.run(
        `INSERT INTO diagnostic_stage_runs(id,case_id,stage,revision,status,started_at,finished_at,value) VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET status=excluded.status,finished_at=excluded.finished_at,value=excluded.value`,
        [item.id, item.caseId, item.stage, item.revision, item.status, item.startedAt, item.finishedAt ?? null, JSON.stringify(item)],
      );
      for (const item of input.steps ?? []) this.db.run(
        'INSERT INTO diagnostic_steps(id, case_id, run_id, plan_revision, step_order, status, updated_at, value) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at, value=excluded.value',
        [item.id, item.caseId, item.runId, item.planRevision, item.order, item.status, item.updatedAt, JSON.stringify(item)],
      );
      for (const item of input.evidence ?? []) this.db.run(
        'INSERT INTO diagnostic_evidence(id, case_id, kind, status, sha256, created_at, value) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, value=excluded.value',
        [item.id, item.caseId, item.kind, item.status, item.sha256, item.createdAt, JSON.stringify(item)],
      );
      for (const item of input.hypotheses ?? []) this.db.run(
        'INSERT INTO diagnostic_hypotheses(id, case_id, run_id, status, value) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, value=excluded.value',
        [item.id, item.caseId, item.runId, item.status, JSON.stringify(item)],
      );
      for (const item of input.evidence ?? []) indexDiagnosticEvidence(this.db, item);
      for (const item of input.resolutions ?? []) this.db.run(
        'INSERT INTO diagnostic_resolutions(id, case_id, created_at, value) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET value=excluded.value',
        [item.id, item.caseId, item.createdAt, JSON.stringify(item)],
      );
      for (const item of input.knowledgeCases ?? []) {
        this.db.run(
          'INSERT INTO diagnostic_knowledge_cases(id, source_case_id, status, shared_across_projects, product, updated_at, value) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, shared_across_projects=excluded.shared_across_projects, product=excluded.product, updated_at=excluded.updated_at, value=excluded.value',
          [item.id, item.sourceCaseId, item.status, item.sharedAcrossProjects ? 1 : 0, item.product, item.updatedAt, JSON.stringify(item)],
        );
        if (item.status === 'approved') {
          upsertContextFts(this.db, {
            itemKey: item.id,
            kind: 'diagnostic_case',
            system: item.product === 'OTHER' ? '通用' : item.product,
            sourceId: item.id,
            title: item.title,
            body: [item.symptom, item.diagnosisPath, item.rootCause, item.resolution, item.verification].join('\n'),
          });
        } else {
          deleteContextFtsByKey(this.db, item.id, 'diagnostic_case');
        }
      }
      for (const item of input.events ?? []) this.db.run(
        'INSERT INTO diagnostic_events(id, case_id, event_type, created_at, value) VALUES (?, ?, ?, ?, ?)',
        [item.id, item.caseId, item.eventType, item.createdAt, JSON.stringify(item)],
      );
    });
  }

  getDiagnosticLegacyProject(id: string): DiagnosticLegacyProject | undefined {
    return this.db.rows<DiagnosticLegacyProject>('SELECT value FROM delivery_projects WHERE id = ?', [id])[0];
  }

  getDiagnosticLegacyIssue(projectId: string, issueId: string): DiagnosticLegacyIssue | undefined {
    return this.db.rows<DiagnosticLegacyIssue>('SELECT value FROM delivery_issues WHERE delivery_project_id = ? AND id = ?', [projectId, issueId])[0];
  }

  listDeliveryProjectArchiveRows(projectId: string) {
    const read = (table: string) => this.db.rows<Record<string, unknown>>('SELECT value FROM ' + table + ' WHERE delivery_project_id = ? ORDER BY id', [projectId]);
    return {
      tasks: read('delivery_tasks'), milestones: read('delivery_milestones'), issues: read('delivery_issues'),
      meetings: read('delivery_meetings'), documents: read('delivery_documents'),
    };
  }
}
