import type { ExpertCase, ExpertComparison, ExpertProfile, ExpertRun, ExpertSelection, ExpertUsage } from '../../../domain/src/expert';
import type { ExpertCollaborationPlan } from '../../../domain/src/expert-collaboration';
import type { LearningCandidate, LearningFeedback } from '../../../domain/src/learning';
import { normalizeUsageSettings, type UsageDashboardQuery, type UsageDashboardSummary, type UsageEventPage, type UsageEventsQuery, type UsageRecord, type UsageSettings } from '../../../domain/src/usage';
import { buildUsageDashboard, insertUsageRecords, pruneUsageRecords, queryUsageEventPage } from '../usage-analytics';
import type { PluginSkillRecord, Project, Session, SkillScopeRecord, SkillUsageEvent } from '../../../domain/src/index';
import type { PerformanceTrace } from '../../../performance/src/types';
import type { StorageDb } from '../db';
import { indexPerformanceTrace } from '../evidence';
import { pluginId, safeSkillScope, safeSkillUsageEvent } from '../validators';

export class IntelligenceRepository {
  constructor(private readonly db: StorageDb) {}

  saveUsage(value: UsageRecord): void {
    insertUsageRecords(this.db, [value]);
  }

  saveUsageBatch(values: UsageRecord[]): void {
    insertUsageRecords(this.db, values);
  }

  listUsage(): UsageRecord[] {
    return this.db.rows('SELECT value FROM usage_records ORDER BY created_at DESC LIMIT 5000');
  }

  getUsageSettings(): UsageSettings {
    return normalizeUsageSettings(this.db.rows<UsageSettings>('SELECT value FROM settings WHERE key = ?', ['pricing'])[0]);
  }

  saveUsageSettings(value: UsageSettings): void {
    this.db.transaction(() => this.db.run('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      ['pricing', JSON.stringify(normalizeUsageSettings(value))]));
  }

  getUsageDashboard(query: UsageDashboardQuery, now?: Date): UsageDashboardSummary {
    return buildUsageDashboard(this.db, this.getUsageSettings(), query, now);
  }

  queryUsageEvents(query: UsageEventsQuery, now?: Date): UsageEventPage {
    return queryUsageEventPage(this.db, this.getUsageSettings(), query, now);
  }

  pruneUsage(retainDays?: number, now?: Date): { deleted: number; remaining: number } {
    const days = retainDays ?? this.getUsageSettings().retainDays ?? 90;
    return pruneUsageRecords(this.db, days, now);
  }

  /** 性能资料只存脱敏阶段元数据，沿用现有 SQLite 的原子提交和备份路径。 */
  readPerformanceState(): unknown {
    return this.db.rows<unknown>('SELECT value FROM settings WHERE key = ?', ['performance-v1'])[0];
  }

  savePerformanceState(value: unknown, finished?: PerformanceTrace): void {
    this.db.transaction(() => {
      this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['performance-v1', JSON.stringify(value)]);
      if (finished) indexPerformanceTrace(this.db, finished);
    });
  }

  expertProfiles(): ExpertProfile[] {
    return this.db.rows('SELECT value FROM expert_profiles ORDER BY rowid');
  }

  saveExpertProfiles(items: ExpertProfile[], removeId?: string): void {
    this.db.transaction(() => {
      for (const item of items) this.db.run('INSERT INTO expert_profiles VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value', [item.id, JSON.stringify(item)]);
      if (removeId) this.db.run('DELETE FROM expert_profiles WHERE id=?', [removeId]);
    });
  }

  expertSelection(id: string): ExpertSelection {
    return this.db.rows<ExpertSelection>('SELECT value FROM expert_bindings WHERE id=?', [id])[0] ?? { profileId: 'auto', scope: 'auto' };
  }

  expertUsage(): ExpertUsage[] {
    return this.db.records<{ profileId: string; usageCount: number; lastUsedAt: string }>(
      "SELECT json_extract(value, '$.profileId') AS profileId, COUNT(*) AS usageCount, MAX(json_extract(value, '$.createdAt')) AS lastUsedAt FROM expert_runs WHERE json_extract(value, '$.profileId') IS NOT NULL GROUP BY json_extract(value, '$.profileId') ORDER BY usageCount DESC, lastUsedAt DESC",
    );
  }

  selectExpert(id: string, selection: ExpertSelection): void {
    this.db.transaction(() => this.db.run('INSERT OR REPLACE INTO expert_bindings VALUES (?,?)', [id, JSON.stringify(selection)]));
  }

  expertRuns(sessionId: string): ExpertRun[] {
    return this.db.rows('SELECT value FROM expert_runs WHERE session_id=? ORDER BY rowid DESC LIMIT 100', [sessionId]);
  }

  expertRun(id: string): ExpertRun | undefined {
    return this.db.rows<ExpertRun>('SELECT value FROM expert_runs WHERE id=?', [id])[0];
  }

  saveExpertRun(item: ExpertRun): void {
    this.db.transaction(() => this.db.run('INSERT INTO expert_runs VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value', [item.id, item.sessionId, JSON.stringify(item)]));
  }

  expertCases(): ExpertCase[] {
    return this.db.rows('SELECT value FROM expert_eval_cases ORDER BY rowid');
  }

  saveExpertCase(item: ExpertCase): void {
    this.db.transaction(() => this.db.run('INSERT OR REPLACE INTO expert_eval_cases VALUES (?,?)', [item.id, JSON.stringify(item)]));
  }

  deleteExpertCase(id: string): void {
    this.db.transaction(() => this.db.run('DELETE FROM expert_eval_cases WHERE id=?', [id]));
  }

  expertComparisons(): ExpertComparison[] {
    return this.db.rows('SELECT value FROM expert_eval_runs ORDER BY rowid DESC');
  }

  saveExpertComparison(item: ExpertComparison): void {
    this.db.transaction(() => this.db.run('INSERT INTO expert_eval_runs VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value', [item.id, JSON.stringify(item)]));
  }

  expertCollaborationPlans(sessionId?: string): ExpertCollaborationPlan[] {
    return sessionId === undefined
      ? this.db.rows('SELECT value FROM expert_collaboration_plans ORDER BY updated_at DESC')
      : this.db.rows('SELECT value FROM expert_collaboration_plans WHERE session_id=? ORDER BY updated_at DESC', [sessionId]);
  }

  expertCollaborationPlan(id: string): ExpertCollaborationPlan | undefined {
    return this.db.rows<ExpertCollaborationPlan>('SELECT value FROM expert_collaboration_plans WHERE id=?', [id])[0];
  }

  saveExpertCollaborationPlan(item: ExpertCollaborationPlan): void {
    this.db.transaction(() => this.db.run(
      'INSERT INTO expert_collaboration_plans(id,session_id,project_id,status,created_at,updated_at,value) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET session_id=excluded.session_id,project_id=excluded.project_id,status=excluded.status,updated_at=excluded.updated_at,value=excluded.value',
      [item.id, item.sessionId, item.projectId ?? null, item.status, item.createdAt, item.updatedAt, JSON.stringify(item)],
    ));
  }

  listSkillScopes(): SkillScopeRecord[] {
    return this.db.rows<SkillScopeRecord>('SELECT value FROM skill_scopes ORDER BY updated_at DESC, skill_id');
  }

  getSkillScope(skillId: string): SkillScopeRecord | undefined {
    return this.db.rows<SkillScopeRecord>('SELECT value FROM skill_scopes WHERE skill_id = ?', [pluginId(skillId, 'Skill')])[0];
  }

  saveSkillScope(record: SkillScopeRecord): void {
    const value = safeSkillScope(record);
    if (!this.db.rows<PluginSkillRecord>('SELECT value FROM plugin_skills WHERE id = ?', [value.skillId]).length) throw new Error('Skill 不存在');
    if (value.projectId && !this.db.rows<Project>('SELECT value FROM projects WHERE id = ?', [value.projectId]).length) throw new Error('Skill 所属项目不存在');
    this.db.transaction(() => this.db.run('INSERT INTO skill_scopes(skill_id, scope, project_id, updated_at, value) VALUES (?, ?, ?, ?, ?) ON CONFLICT(skill_id) DO UPDATE SET scope=excluded.scope, project_id=excluded.project_id, updated_at=excluded.updated_at, value=excluded.value', [value.skillId, value.scope, value.projectId ?? null, value.updatedAt, JSON.stringify(value)]));
  }

  appendSkillUsageEvent(record: SkillUsageEvent): void {
    const value = safeSkillUsageEvent(record);
    if (!this.db.rows<Session>('SELECT value FROM sessions WHERE id = ?', [value.sessionId]).length) throw new Error('Skill 使用事件会话不存在');
    const skill = this.db.rows<PluginSkillRecord>('SELECT value FROM plugin_skills WHERE id = ?', [value.skillId])[0];
    if (!skill || skill.pluginId !== value.pluginId) throw new Error('Skill 使用事件关联无效');
    this.db.transaction(() => this.db.run('INSERT INTO skill_usage_events(id, session_id, turn_id, skill_id, plugin_id, event_type, created_at, value) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [value.id, value.sessionId, value.turnId, value.skillId, value.pluginId, value.eventType, value.createdAt, JSON.stringify(value)]));
  }

  listSkillUsageEvents(limit = 100): SkillUsageEvent[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('Skill 使用事件数量无效');
    return this.db.rows<SkillUsageEvent>('SELECT value FROM skill_usage_events ORDER BY created_at DESC, rowid DESC LIMIT ?', [limit]);
  }

  listLearningCandidates(sessionId?: string): LearningCandidate[] {
    const candidates = this.db.rows<LearningCandidate>('SELECT value FROM learning_candidates ORDER BY updated_at DESC, id');
    return sessionId === undefined ? candidates : candidates.filter(candidate => candidate.sessionId === sessionId);
  }

  getLearningCandidate(id: string): LearningCandidate | undefined {
    return this.db.rows<LearningCandidate>('SELECT value FROM learning_candidates WHERE id = ?', [pluginId(id, '学习候选')])[0];
  }

  saveLearningCandidate(candidate: LearningCandidate, expectedRevision?: number): void {
    if (!candidate || !/^[A-Za-z0-9_-]{1,128}$/.test(candidate.id) || !Number.isSafeInteger(candidate.revision) || candidate.revision < 1 || candidate.title.length > 200 || candidate.description.length > 4000 || candidate.draftSkillMarkdown.length > 100000 || candidate.evidence.length > 100 || candidate.safetyFindings.length > 100 || !['draft', 'needs_review', 'approved', 'published', 'rejected', 'superseded'].includes(candidate.status)) throw new Error('学习候选格式无效');
    this.db.transaction(() => {
      const current = this.getLearningCandidate(candidate.id);
      if (expectedRevision === undefined ? !!current : !current || current.revision !== expectedRevision) throw new Error('学习候选版本已变化，请刷新后重试');
      if (current && candidate.revision !== current.revision + 1 || !current && candidate.revision !== 1) throw new Error('学习候选 revision 无效');
      this.db.run('INSERT INTO learning_candidates(id, status, updated_at, value) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at, value=excluded.value', [candidate.id, candidate.status, candidate.updatedAt, JSON.stringify(candidate)]);
    });
  }

  saveLearningFeedback(eventId: string, feedback: LearningFeedback, createdAt: string): void {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(eventId) || !['helpful', 'not_helpful', 'incorrect'].includes(feedback) || !Number.isFinite(Date.parse(createdAt))) throw new Error('Skill 反馈格式无效');
    const event = this.db.rows<SkillUsageEvent>('SELECT value FROM skill_usage_events WHERE id = ?', [eventId])[0];
    if (!event) throw new Error('Skill 使用事件不存在');
    this.db.transaction(() => this.db.run('INSERT INTO learning_skill_feedback(event_id, feedback, created_at, value) VALUES (?, ?, ?, ?) ON CONFLICT(event_id) DO UPDATE SET feedback=excluded.feedback, created_at=excluded.created_at, value=excluded.value', [eventId, feedback, createdAt, JSON.stringify({ eventId, feedback, createdAt })]));
  }

  listLearningFeedbacks(): Array<{ eventId: string; feedback: LearningFeedback }> {
    return this.db.rows<{ eventId: string; feedback: LearningFeedback }>('SELECT value FROM learning_skill_feedback ORDER BY created_at DESC');
  }
}
