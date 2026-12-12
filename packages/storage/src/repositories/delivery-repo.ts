import { randomUUID } from 'node:crypto';
import type { DeliverySchedule } from '../../../domain/src/delivery-schedules';
import type {
  DeliveryPackageRecord,
  DeliveryTaskProject,
  JiraWritebackRecord,
  MappingJob,
  MappingRuleSet,
  MappingRun,
  MappingValidationIssue,
  ProjectContextSnapshot,
  ProjectDecision,
  ProjectFact,
  ProjectResourceLink,
  ProjectWorkspaceContext,
  Session,
} from '../../../domain/src/index';
import type { StorageDb } from '../db';
import { iterationValue, normalizeSession } from '../validators';

export class DeliveryRepository {
  constructor(private readonly db: StorageDb) {}

  listDeliveryTaskProjects(): DeliveryTaskProject[] {
    return this.db.rows<DeliveryTaskProject>('SELECT value FROM work_delivery_projects ORDER BY rowid');
  }

  listDeliverySchedules(): DeliverySchedule[] {
    return this.db.rows<DeliverySchedule[]>('SELECT value FROM settings WHERE key = ?', ['delivery-schedules'])[0] ?? [];
  }

  saveDeliverySchedules(schedules: DeliverySchedule[]): void {
    this.db.transaction(() => this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['delivery-schedules', JSON.stringify(schedules)]));
  }

  createDeliveryTaskProject(name: string): DeliveryTaskProject {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 100 || /[\x00-\x1f\x7f]/.test(name)) throw new Error('交付项目名称必须为1至100字，且不能包含控制字符');
    const project: DeliveryTaskProject = { id: randomUUID(), name: name.trim(), collapsed: false };
    try {
      this.db.transaction(() => this.db.run('INSERT INTO work_delivery_projects(id, name, value) VALUES (?, ?, ?)', [project.id, project.name, JSON.stringify(project)]));
    } catch (error) {
      if (String(error).includes('UNIQUE constraint failed')) throw new Error('交付项目名称已存在');
      throw error;
    }
    return project;
  }

  setDeliveryTaskProjectCollapsed(id: string, collapsed: boolean): DeliveryTaskProject {
    const current = this.listDeliveryTaskProjects().find(item => item.id === id);
    if (!current) throw new Error('交付项目不存在');
    if (typeof collapsed !== 'boolean') throw new Error('项目收放状态无效');
    const next = { ...current, collapsed };
    this.db.transaction(() => this.db.run('UPDATE work_delivery_projects SET value = ? WHERE id = ?', [JSON.stringify(next), id]));
    return next;
  }

  deleteDeliveryTaskProject(id: string): void {
    if (!this.listDeliveryTaskProjects().some(item => item.id === id)) throw new Error('交付项目不存在');
    this.db.transaction(() => {
      const sessions = this.db.rows<Session>('SELECT value FROM sessions ORDER BY created_at DESC, rowid DESC').map(normalizeSession);
      for (const session of sessions.filter(item => item.deliveryProjectId === id)) {
        const unboundSession = { ...session };
        delete unboundSession.deliveryProjectId;
        this.db.run('UPDATE sessions SET value = ? WHERE id = ?', [JSON.stringify(unboundSession), session.id]);
      }
      this.db.run('DELETE FROM work_delivery_projects WHERE id = ?', [id]);
    });
  }

  listProjectWorkspaces(): ProjectWorkspaceContext[] {
    return this.db.rows<ProjectWorkspaceContext>('SELECT value FROM project_workspace_contexts ORDER BY updated_at DESC, rowid DESC');
  }

  getProjectWorkspace(id: string): ProjectWorkspaceContext | undefined {
    return this.db.rows<ProjectWorkspaceContext>('SELECT value FROM project_workspace_contexts WHERE id = ?', [id])[0];
  }

  saveProjectWorkspace(value: ProjectWorkspaceContext): void {
    const serialized = iterationValue(value);
    this.db.transaction(() => this.db.run('INSERT INTO project_workspace_contexts(id, status, updated_at, value) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at, value=excluded.value', [value.id, value.status, value.updatedAt, serialized]));
  }

  listProjectResourceLinks(projectId?: string): ProjectResourceLink[] {
    return projectId === undefined
      ? this.db.rows<ProjectResourceLink>('SELECT value FROM project_resource_links ORDER BY linked_at DESC, rowid DESC')
      : this.db.rows<ProjectResourceLink>('SELECT value FROM project_resource_links WHERE project_id = ? ORDER BY linked_at DESC, rowid DESC', [projectId]);
  }

  saveProjectResourceLink(value: ProjectResourceLink): void {
    const serialized = iterationValue(value);
    this.db.transaction(() => this.db.run('INSERT INTO project_resource_links(id, project_id, status, linked_at, value) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id, status=excluded.status, linked_at=excluded.linked_at, value=excluded.value', [value.id, value.projectId, value.status, value.linkedAt, serialized]));
  }

  listProjectFacts(projectId?: string): ProjectFact[] {
    return projectId === undefined
      ? this.db.rows<ProjectFact>('SELECT value FROM project_facts ORDER BY updated_at DESC, rowid DESC')
      : this.db.rows<ProjectFact>('SELECT value FROM project_facts WHERE project_id = ? ORDER BY updated_at DESC, rowid DESC', [projectId]);
  }

  saveProjectFact(value: ProjectFact): void {
    const serialized = iterationValue(value);
    this.db.transaction(() => this.db.run('INSERT INTO project_facts(id, project_id, status, updated_at, value) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id, status=excluded.status, updated_at=excluded.updated_at, value=excluded.value', [value.id, value.projectId, value.status, value.updatedAt, serialized]));
  }

  listProjectDecisions(projectId?: string): ProjectDecision[] {
    return projectId === undefined
      ? this.db.rows<ProjectDecision>('SELECT value FROM project_decisions ORDER BY updated_at DESC, rowid DESC')
      : this.db.rows<ProjectDecision>('SELECT value FROM project_decisions WHERE project_id = ? ORDER BY updated_at DESC, rowid DESC', [projectId]);
  }

  saveProjectDecision(value: ProjectDecision): void {
    const serialized = iterationValue(value);
    this.db.transaction(() => this.db.run('INSERT INTO project_decisions(id, project_id, status, updated_at, value) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id, status=excluded.status, updated_at=excluded.updated_at, value=excluded.value', [value.id, value.projectId, value.status, value.updatedAt, serialized]));
  }

  listProjectContextSnapshots(projectId?: string): ProjectContextSnapshot[] {
    return projectId === undefined
      ? this.db.rows<ProjectContextSnapshot>('SELECT value FROM project_context_snapshots ORDER BY created_at DESC, rowid DESC')
      : this.db.rows<ProjectContextSnapshot>('SELECT value FROM project_context_snapshots WHERE project_id = ? ORDER BY created_at DESC, rowid DESC', [projectId]);
  }

  saveProjectContextSnapshot(value: ProjectContextSnapshot): void {
    const serialized = iterationValue(value);
    this.db.transaction(() => this.db.run('INSERT INTO project_context_snapshots(id, project_id, created_at, value) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id, created_at=excluded.created_at, value=excluded.value', [value.id, value.projectId, value.createdAt, serialized]));
  }

  listMappingJobs(projectId?: string): MappingJob[] {
    return projectId === undefined
      ? this.db.rows<MappingJob>('SELECT value FROM mapping_jobs ORDER BY updated_at DESC, rowid DESC')
      : this.db.rows<MappingJob>('SELECT value FROM mapping_jobs WHERE project_id = ? ORDER BY updated_at DESC, rowid DESC', [projectId]);
  }

  saveMappingJob(value: MappingJob): void {
    const serialized = iterationValue(value);
    this.db.transaction(() => this.db.run('INSERT INTO mapping_jobs(id, project_id, status, updated_at, value) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id, status=excluded.status, updated_at=excluded.updated_at, value=excluded.value', [value.id, value.projectId ?? null, value.status, value.updatedAt, serialized]));
  }

  saveMappingRuleSet(value: MappingRuleSet): void {
    const serialized = iterationValue(value);
    this.db.transaction(() => this.db.run('INSERT INTO mapping_rule_sets(id, project_id, status, created_at, value) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id, status=excluded.status, created_at=excluded.created_at, value=excluded.value', [value.id, value.projectId ?? null, value.status, value.createdAt, serialized]));
  }

  getMappingRuleSet(id: string): MappingRuleSet | undefined {
    return this.db.rows<MappingRuleSet>('SELECT value FROM mapping_rule_sets WHERE id = ?', [id])[0];
  }

  saveMappingRun(value: MappingRun): void {
    const serialized = iterationValue(value);
    this.db.transaction(() => this.db.run('INSERT INTO mapping_runs(id, job_id, status, started_at, value) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, value=excluded.value', [value.id, value.jobId, value.status, value.startedAt, serialized]));
  }

  listMappingRuns(jobId?: string): MappingRun[] {
    return jobId === undefined
      ? this.db.rows<MappingRun>('SELECT value FROM mapping_runs ORDER BY started_at DESC, rowid DESC')
      : this.db.rows<MappingRun>('SELECT value FROM mapping_runs WHERE job_id = ? ORDER BY started_at DESC, rowid DESC', [jobId]);
  }

  saveMappingValidationIssue(value: MappingValidationIssue): void {
    const serialized = iterationValue(value);
    this.db.transaction(() => this.db.run('INSERT INTO mapping_validation_issues(id, mapping_run_id, severity, status, value) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET severity=excluded.severity, status=excluded.status, value=excluded.value', [value.id, value.mappingRunId, value.severity, value.status, serialized]));
  }

  listMappingValidationIssues(mappingRunId: string): MappingValidationIssue[] {
    return this.db.rows<MappingValidationIssue>('SELECT value FROM mapping_validation_issues WHERE mapping_run_id = ? ORDER BY rowid', [mappingRunId]);
  }

  listDeliveryPackages(taskId?: string): DeliveryPackageRecord[] {
    return taskId === undefined
      ? this.db.rows<DeliveryPackageRecord>('SELECT value FROM delivery_packages ORDER BY created_at DESC, rowid DESC')
      : this.db.rows<DeliveryPackageRecord>('SELECT value FROM delivery_packages WHERE task_id = ? ORDER BY created_at DESC, rowid DESC', [taskId]);
  }

  saveDeliveryPackage(value: DeliveryPackageRecord): void {
    const serialized = iterationValue(value);
    this.db.transaction(() => this.db.run('INSERT INTO delivery_packages(id, task_id, project_id, status, created_at, value) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, value=excluded.value', [value.id, value.taskId, value.projectId ?? null, value.status, value.createdAt, serialized]));
  }

  listJiraWritebackRecords(jiraKey?: string): JiraWritebackRecord[] {
    return jiraKey === undefined
      ? this.db.rows<JiraWritebackRecord>('SELECT value FROM jira_writeback_records ORDER BY created_at DESC, rowid DESC')
      : this.db.rows<JiraWritebackRecord>('SELECT value FROM jira_writeback_records WHERE jira_key = ? ORDER BY created_at DESC, rowid DESC', [jiraKey]);
  }

  saveJiraWritebackRecord(value: JiraWritebackRecord): void {
    const serialized = iterationValue(value);
    this.db.transaction(() => this.db.run('INSERT INTO jira_writeback_records(id, jira_key, operation, result_status, created_at, value) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET result_status=excluded.result_status, value=excluded.value', [value.id, value.jiraKey, value.operation, value.resultStatus, value.createdAt, serialized]));
  }
}
