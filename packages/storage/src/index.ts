import { constants, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DeliverySchedule, DeliveryScheduleRunRecord } from '../../domain/src/delivery-schedules';
import type { DiagnosticStageRun } from '../../domain/src/diagnostic-stages';
import type { TaskAuditAppend, TaskAuditSnapshot, TaskContract, TaskContractRecord, TaskEvidenceRecord, TaskLifecycleEvent, TaskLifecycleTransition, VerificationExecutionRecord } from '../../domain/src/engineering';
import type { EvidenceQuery, EvidenceRecord } from '../../domain/src/evidence';
import type { ExpertCase, ExpertComparison, ExpertProfile, ExpertRun, ExpertSelection, ExpertUsage } from '../../domain/src/expert';
import type { ExpertCollaborationPlan } from '../../domain/src/expert-collaboration';
import type { KnowledgePackPayload } from '../../domain/src/knowledge-pack';
import type { LearningCandidate, LearningFeedback } from '../../domain/src/learning';
import type { UsageDashboardQuery, UsageDashboardSummary, UsageEventPage, UsageEventsQuery, UsageRecord, UsageSettings } from '../../domain/src/usage';
import type { AntigravitySettings, CrossRuntimeReviewConfig, CrossRuntimeReviewRun } from '../../domain/src';
import type { AgentEvent, AgentRunCheckpoint, AgentRunEvent, AgentRunRecord, AgentTask, AgentTaskEvent, ClaudeRuntimeSettings, CodeIndexSymbol, DeliveryPackageRecord, DeliveryTaskProject, DiagnosticCase, DiagnosticEvent, DiagnosticEvidence, DiagnosticHypothesis, DiagnosticKnowledgeCase, DiagnosticLegacyIssue, DiagnosticLegacyProject, DiagnosticListInput, DiagnosticResolution, DiagnosticRun, DiagnosticStep, ImpactReport, JiraIssue, JiraSavedQuery, JiraSearchInput, JiraSearchPage, JiraSettings, JiraWritebackRecord, KnowledgeChunk, KnowledgeDocument, KnowledgeIndexJob, KnowledgeRelation, KnowledgeSource, LayoutPreferences, ManagedDocument, MappingJob, MappingRuleSet, MappingRun, MappingValidationIssue, Memory, MemorySettings, ModelRoutingPolicy, PluginAuditRecord, PluginMcpServerRecord, PluginRecord, PluginSkillRecord, PluginVersionRecord, Preferences, Project, ProjectContextSnapshot, ProjectDecision, ProjectFact, ProjectKnowledgeItem, ProjectResourceLink, ProjectWorkspaceContext, ProviderProfile, ProviderSettings, RequirementsSync, ReviewFinding, ReviewRun, RuntimeAccess, RuntimeCapabilityCertification, RuntimeKind, RuntimePluginBindingRecord, Session, SessionModelDefaults, SessionPluginSnapshot, SkillScopeRecord, SkillUsageEvent, TaskCheckpoint, TaskPlan, TaskPlanStep } from '../../domain/src/index';
import type { ManualChunk, ManualImportJob, ManualProductType, OperationManual } from '../../operation-manuals/src';
import type { PerformanceTrace } from '../../performance/src/types';
import type { WeComDeliveryRecord, WeComDeliveryStatus } from '../../wecom-notification/src/desktop-service';
import { Database, StorageDb } from './db';
import { backfillEvidence, listEvidence } from './evidence';
import { recoverOnStartup, runMigrations, SCHEMA_VERSION } from './migrations';
import { DeliveryRepository } from './repositories/delivery-repo';
import { FdeRepository } from './repositories/fde-repo';
import type { FdeEvidenceSnapshot } from '../../domain/src/fde';
import type { ProjectEnvironmentVault } from '../../domain/src/environment-vault';
import { DiagnosticsRepository } from './repositories/diagnostics-repo';
import { EngineeringRepository } from './repositories/engineering-repo';
import { IntelligenceRepository } from './repositories/intelligence-repo';
import { KnowledgeRepository } from './repositories/knowledge-repo';
import { PluginRepository } from './repositories/plugin-repo';
import { SessionRepository } from './repositories/session-repo';
import { SettingsRepository } from './repositories/settings-repo';

export { LEGACY_PROVIDER_ID, jiraSnapshot } from './validators';
export { StorageDb } from './db';
export { SCHEMA_VERSION } from './migrations';
export type { ContextFtsHit } from './context-fts';

/** SQLite 存储门面：聚合各领域 Repository 并共享同一连接与事务边界。 */
export class LocalStore {
  readonly db: StorageDb;
  private readonly sessions: SessionRepository;
  private readonly settings: SettingsRepository;
  private readonly plugins: PluginRepository;
  private readonly knowledge: KnowledgeRepository;
  private readonly diagnostics: DiagnosticsRepository;
  private readonly engineering: EngineeringRepository;
  private readonly delivery: DeliveryRepository;
  private readonly fde: FdeRepository;
  private readonly intelligence: IntelligenceRepository;

  private constructor(raw: Database, filePath: string) {
    this.db = new StorageDb(raw, filePath);
    this.sessions = new SessionRepository(this.db);
    this.settings = new SettingsRepository(this.db);
    this.plugins = new PluginRepository(this.db);
    this.knowledge = new KnowledgeRepository(this.db);
    this.diagnostics = new DiagnosticsRepository(this.db);
    this.engineering = new EngineeringRepository(this.db);
    this.delivery = new DeliveryRepository(this.db);
    this.fde = new FdeRepository(this.db);
    this.intelligence = new IntelligenceRepository(this.db);
  }

  static async open(path: string, _wasmPath?: string, options: { recoverUnfinished?: boolean; wal?: boolean } = {}): Promise<LocalStore> {
    const absolute = resolve(path);
    mkdirSync(dirname(absolute), { recursive: true });
    const existing = existsSync(absolute);
    if (existing) {
      const header = Buffer.alloc(16);
      const fd = openSync(absolute, 'r');
      try { readSync(fd, header, 0, header.length, 0); } finally { closeSync(fd); }
      if (header.toString('ascii') !== 'SQLite format 3\0') throw new Error('本地数据库文件损坏或格式不受支持；已保留原文件，请先备份后修复。');
    }
    let raw: Database | undefined;
    try {
      raw = new Database(absolute);
      if (raw.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new Error('本地数据库完整性检查失败；已保留原文件。');
      const version = Number(raw.prepare('PRAGMA user_version').get()?.user_version);
      if (version > SCHEMA_VERSION) throw new Error('数据库版本较新，请使用较新版本的精工 Agent；原文件未修改。');
      if (version === 0 && existing) throw new Error('数据库缺少受支持的版本信息；原文件未修改。');
      const store = new LocalStore(raw, absolute);
      if (existing && version < SCHEMA_VERSION) {
        // 迁移前保存逐字节副本，包括先前 WAL 中已提交的数据页。
        raw.exec('PRAGMA journal_mode = DELETE');
        store.db.transaction(() => copyFileSync(absolute, `${absolute}.pre-v${SCHEMA_VERSION}-from-v${version}-${Date.now()}-${randomUUID().slice(0, 8)}.bak`, constants.COPYFILE_EXCL));
      }
      if (options.wal) raw.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000');
      raw.run('PRAGMA foreign_keys = ON');
      runMigrations(store.db, version);
      recoverOnStartup(store.db, store.engineering, options.recoverUnfinished !== false);
      return store;
    } catch (error) {
      raw?.close();
      throw error;
    }
  }

  // 证据与生命周期
  listEvidence(input: EvidenceQuery = {}): EvidenceRecord[] { return listEvidence(this.db, input); }
  contextRevision(): string { return this.db.contextRevision(); }
  backfillEvidence(): Promise<void> { return backfillEvidence(this.db); }
  backup(destination: string): void { this.db.backup(destination); }
  close(): void { this.db.close(); }

  // 诊断领域
  listDiagnosticCases(): DiagnosticCase[] { return this.diagnostics.listDiagnosticCases(); }
  findDiagnosticCaseByDeliveryIssue(projectId: string, issueId: string): DiagnosticCase | undefined { return this.diagnostics.findDiagnosticCaseByDeliveryIssue(projectId, issueId); }
  queryDiagnosticCases(input: DiagnosticListInput): DiagnosticCase[] { return this.diagnostics.queryDiagnosticCases(input); }
  getDiagnosticCase(id: string): DiagnosticCase | undefined { return this.diagnostics.getDiagnosticCase(id); }
  listDiagnosticRuns(caseId: string): DiagnosticRun[] { return this.diagnostics.listDiagnosticRuns(caseId); }
  listDiagnosticStageRuns(caseId: string): DiagnosticStageRun[] { return this.diagnostics.listDiagnosticStageRuns(caseId); }
  recoverDiagnosticStageRuns(): void { this.diagnostics.recoverDiagnosticStageRuns(); }
  listDiagnosticSteps(caseId: string): DiagnosticStep[] { return this.diagnostics.listDiagnosticSteps(caseId); }
  listDiagnosticEvidence(caseId: string): DiagnosticEvidence[] { return this.diagnostics.listDiagnosticEvidence(caseId); }
  listDiagnosticHypotheses(caseId: string): DiagnosticHypothesis[] { return this.diagnostics.listDiagnosticHypotheses(caseId); }
  listDiagnosticResolutions(caseId: string): DiagnosticResolution[] { return this.diagnostics.listDiagnosticResolutions(caseId); }
  listDiagnosticKnowledgeCases(caseId: string): DiagnosticKnowledgeCase[] { return this.diagnostics.listDiagnosticKnowledgeCases(caseId); }
  listDiagnosticEvents(caseId: string): DiagnosticEvent[] { return this.diagnostics.listDiagnosticEvents(caseId); }
  countDiagnosticKnowledgeReview(): number { return this.diagnostics.countDiagnosticKnowledgeReview(); }
  searchDiagnosticKnowledgeCases(product: DiagnosticKnowledgeCase['product'], sharedOnly: boolean, deliveryProjectId?: string): DiagnosticKnowledgeCase[] { return this.diagnostics.searchDiagnosticKnowledgeCases(product, sharedOnly, deliveryProjectId); }
  saveDiagnosticBundle(input: Parameters<DiagnosticsRepository['saveDiagnosticBundle']>[0]): void { this.diagnostics.saveDiagnosticBundle(input); }
  getDiagnosticLegacyProject(id: string): DiagnosticLegacyProject | undefined { return this.diagnostics.getDiagnosticLegacyProject(id); }
  getDiagnosticLegacyIssue(projectId: string, issueId: string): DiagnosticLegacyIssue | undefined { return this.diagnostics.getDiagnosticLegacyIssue(projectId, issueId); }
  listDeliveryProjectArchiveRows(projectId: string) { return this.diagnostics.listDeliveryProjectArchiveRows(projectId); }

  // 专家、学习、用量与性能
  saveUsage(value: UsageRecord): void { this.intelligence.saveUsage(value); }
  saveUsageBatch(values: UsageRecord[]): void { this.intelligence.saveUsageBatch(values); }
  listUsage(): UsageRecord[] { return this.intelligence.listUsage(); }
  getUsageSettings(): UsageSettings { return this.intelligence.getUsageSettings(); }
  saveUsageSettings(value: UsageSettings): void { this.intelligence.saveUsageSettings(value); }
  getUsageDashboard(query: UsageDashboardQuery, now?: Date): UsageDashboardSummary { return this.intelligence.getUsageDashboard(query, now); }
  queryUsageEvents(query: UsageEventsQuery, now?: Date): UsageEventPage { return this.intelligence.queryUsageEvents(query, now); }
  pruneUsage(retainDays?: number, now?: Date): { deleted: number; remaining: number } { return this.intelligence.pruneUsage(retainDays, now); }
  readPerformanceState(): unknown { return this.intelligence.readPerformanceState(); }
  savePerformanceState(value: unknown, finished?: PerformanceTrace): void { this.intelligence.savePerformanceState(value, finished); }
  expertProfiles(): ExpertProfile[] { return this.intelligence.expertProfiles(); }
  saveExpertProfiles(items: ExpertProfile[], removeId?: string): void { this.intelligence.saveExpertProfiles(items, removeId); }
  expertSelection(id: string): ExpertSelection { return this.intelligence.expertSelection(id); }
  expertUsage(): ExpertUsage[] { return this.intelligence.expertUsage(); }
  selectExpert(id: string, selection: ExpertSelection): void { this.intelligence.selectExpert(id, selection); }
  expertRuns(sessionId: string): ExpertRun[] { return this.intelligence.expertRuns(sessionId); }
  expertRun(id: string): ExpertRun | undefined { return this.intelligence.expertRun(id); }
  saveExpertRun(item: ExpertRun): void { this.intelligence.saveExpertRun(item); }
  expertCases(): ExpertCase[] { return this.intelligence.expertCases(); }
  saveExpertCase(item: ExpertCase): void { this.intelligence.saveExpertCase(item); }
  deleteExpertCase(id: string): void { this.intelligence.deleteExpertCase(id); }
  expertComparisons(): ExpertComparison[] { return this.intelligence.expertComparisons(); }
  saveExpertComparison(item: ExpertComparison): void { this.intelligence.saveExpertComparison(item); }
  expertCollaborationPlans(sessionId?: string): ExpertCollaborationPlan[] { return this.intelligence.expertCollaborationPlans(sessionId); }
  expertCollaborationPlan(id: string): ExpertCollaborationPlan | undefined { return this.intelligence.expertCollaborationPlan(id); }
  saveExpertCollaborationPlan(item: ExpertCollaborationPlan): void { this.intelligence.saveExpertCollaborationPlan(item); }
  listSkillScopes(): SkillScopeRecord[] { return this.intelligence.listSkillScopes(); }
  getSkillScope(skillId: string): SkillScopeRecord | undefined { return this.intelligence.getSkillScope(skillId); }
  saveSkillScope(record: SkillScopeRecord): void { this.intelligence.saveSkillScope(record); }
  appendSkillUsageEvent(record: SkillUsageEvent): void { this.intelligence.appendSkillUsageEvent(record); }
  listSkillUsageEvents(limit = 100): SkillUsageEvent[] { return this.intelligence.listSkillUsageEvents(limit); }
  listLearningCandidates(sessionId?: string): LearningCandidate[] { return this.intelligence.listLearningCandidates(sessionId); }
  getLearningCandidate(id: string): LearningCandidate | undefined { return this.intelligence.getLearningCandidate(id); }
  saveLearningCandidate(candidate: LearningCandidate, expectedRevision?: number): void { this.intelligence.saveLearningCandidate(candidate, expectedRevision); }
  saveLearningFeedback(eventId: string, feedback: LearningFeedback, createdAt: string): void { this.intelligence.saveLearningFeedback(eventId, feedback, createdAt); }
  listLearningFeedbacks(): Array<{ eventId: string; feedback: LearningFeedback }> { return this.intelligence.listLearningFeedbacks(); }

  // 知识、文档与操作手册
  listDocuments(kind?: ManagedDocument['kind']): ManagedDocument[] { return this.knowledge.listDocuments(kind); }
  saveDocument(document: ManagedDocument): void { this.knowledge.saveDocument(document); }
  deleteDocument(id: string): void { this.knowledge.deleteDocument(id); }
  setDocumentEnabled(id: string, enabled: boolean): void { this.knowledge.setDocumentEnabled(id, enabled); }
  listKnowledgeSources(projectId?: string): KnowledgeSource[] { return this.knowledge.listKnowledgeSources(projectId); }
  saveKnowledgeSource(item: KnowledgeSource): void { this.knowledge.saveKnowledgeSource(item); }
  deleteKnowledgeSource(id: string): void { this.knowledge.deleteKnowledgeSource(id); }
  listKnowledgeDocuments(sourceId?: string, projectId?: string): KnowledgeDocument[] { return this.knowledge.listKnowledgeDocuments(sourceId, projectId); }
  saveKnowledgeDocuments(documents: KnowledgeDocument[]): void { this.knowledge.saveKnowledgeDocuments(documents); }
  replaceKnowledgeDocuments(sourceId: string, documents: KnowledgeDocument[]): void { this.knowledge.replaceKnowledgeDocuments(sourceId, documents); }
  replaceKnowledgeChunks(documentId: string, sourceId: string, projectId: string | undefined, chunks: KnowledgeChunk[]): void { this.knowledge.replaceKnowledgeChunks(documentId, sourceId, projectId, chunks); }
  listKnowledgeChunks(input: { sourceId?: string; projectId?: string; documentId?: string } = {}): KnowledgeChunk[] { return this.knowledge.listKnowledgeChunks(input); }
  replaceKnowledgeSymbols(projectId: string, sourceId: string, symbols: CodeIndexSymbol[]): void { this.knowledge.replaceKnowledgeSymbols(projectId, sourceId, symbols); }
  upsertFileKnowledge(input: Parameters<KnowledgeRepository['upsertFileKnowledge']>[0]): void { this.knowledge.upsertFileKnowledge(input); }
  deleteFileKnowledge(projectId: string, sourceId: string, filePath: string): void { this.knowledge.deleteFileKnowledge(projectId, sourceId, filePath); }
  searchContextFts(input: { query: string; kinds?: string[]; limit?: number }) { return this.knowledge.searchContextFts(input); }
  rebuildContextFts(): void { this.knowledge.rebuildContextFts(); }
  listKnowledgeSymbols(projectId?: string): CodeIndexSymbol[] { return this.knowledge.listKnowledgeSymbols(projectId); }
  saveKnowledgeRelations(items: KnowledgeRelation[]): void { this.knowledge.saveKnowledgeRelations(items); }
  listProjectKnowledge(projectId?: string): ProjectKnowledgeItem[] { return this.knowledge.listProjectKnowledge(projectId); }
  listKnowledgeRelations(): KnowledgeRelation[] { return this.knowledge.listKnowledgeRelations(); }
  listApprovedDiagnosticKnowledge(): DiagnosticKnowledgeCase[] { return this.knowledge.listApprovedDiagnosticKnowledge(); }
  listAllDiagnosticKnowledge(): DiagnosticKnowledgeCase[] { return this.knowledge.listAllDiagnosticKnowledge(); }
  importKnowledgePack(payload: KnowledgePackPayload): void { this.knowledge.importKnowledgePack(payload); }
  saveProjectKnowledge(item: ProjectKnowledgeItem): void { this.knowledge.saveProjectKnowledge(item); }
  saveKnowledgeIndexJob(item: KnowledgeIndexJob): void { this.knowledge.saveKnowledgeIndexJob(item); }
  listKnowledgeIndexJobs(sourceId?: string): KnowledgeIndexJob[] { return this.knowledge.listKnowledgeIndexJobs(sourceId); }
  listOperationManuals(): OperationManual[] { return this.knowledge.listOperationManuals(); }
  getOperationManual(id: string): OperationManual | undefined { return this.knowledge.getOperationManual(id); }
  findOperationManualByDigest(productType: ManualProductType, sha256: string): OperationManual | undefined { return this.knowledge.findOperationManualByDigest(productType, sha256); }
  saveOperationManual(manual: OperationManual): void { this.knowledge.saveOperationManual(manual); }
  copyManualIndex(manual: OperationManual, stagePath: string, generation: string, keepGoing: () => boolean): Promise<boolean> { return this.knowledge.copyManualIndex(manual, stagePath, generation, keepGoing); }
  publishOperationManualIndex(manual: OperationManual, job: ManualImportJob): void { this.knowledge.publishOperationManualIndex(manual, job); }
  cleanInactiveManualIndexes(stopped: () => boolean): Promise<void> { return this.knowledge.cleanInactiveManualIndexes(stopped); }
  deleteOperationManual(id: string): OperationManual | undefined { return this.knowledge.deleteOperationManual(id); }
  listOperationManualChunks(manualId: string, limit = -1): ManualChunk[] { return this.knowledge.listOperationManualChunks(manualId, limit); }
  replaceOperationManualChunks(manualId: string, chunks: ManualChunk[]): void { this.knowledge.replaceOperationManualChunks(manualId, chunks); }
  completeOperationManualIndex(manual: OperationManual, chunks: ManualChunk[]): void { this.knowledge.completeOperationManualIndex(manual, chunks); }
  searchOperationManualChunks(productTypes: ManualProductType[], terms: string[], limit = 20): Array<{ manual: OperationManual; chunk: ManualChunk; score: number }> { return this.knowledge.searchOperationManualChunks(productTypes, terms, limit); }
  listOperationManualJobs(manualId?: string): ManualImportJob[] { return this.knowledge.listOperationManualJobs(manualId); }
  getOperationManualJob(id: string): ManualImportJob | undefined { return this.knowledge.getOperationManualJob(id); }
  saveOperationManualJob(job: ManualImportJob): void { this.knowledge.saveOperationManualJob(job); }
  beginOperationManualReplacement(manual: OperationManual, job: ManualImportJob): void { this.knowledge.beginOperationManualReplacement(manual, job); }

  // 项目、会话、工作区与记忆
  listProjects(): Project[] { return this.sessions.listProjects(); }
  saveProject(project: Project): void { this.sessions.saveProject(project); }
  renameProject(id: string, name: string): Project { return this.sessions.renameProject(id, name); }
  setProjectCollapsed(id: string, collapsed: boolean): Project { return this.sessions.setProjectCollapsed(id, collapsed); }
  deleteProject(id: string): void { this.sessions.deleteProject(id); }
  listSessions(): Session[] { return this.sessions.listSessions(); }
  listSessionsByMode(mode: 'development' | 'delivery'): Session[] { return this.sessions.listSessionsByMode(mode); }
  listUntitledDevSessions(): Session[] { return this.sessions.listUntitledDevSessions(); }
  listSessionsByProject(projectId: string): Session[] { return this.sessions.listSessionsByProject(projectId); }
  listSessionsByDeliveryProject(deliveryProjectId: string): Session[] { return this.sessions.listSessionsByDeliveryProject(deliveryProjectId); }
  listSessionsByWorkspace(workspaceId: string): Session[] { return this.sessions.listSessionsByWorkspace(workspaceId); }
  listSessionsByJiraKey(jiraKey: string): Session[] { return this.sessions.listSessionsByJiraKey(jiraKey); }
  listSessionsWithoutModel(): Session[] { return this.sessions.listSessionsWithoutModel(); }
  getSession(id: string): Session | undefined { return this.sessions.getSession(id); }
  saveSession(session: Session, options: { rememberModelDefaults?: boolean } = {}): void { this.sessions.saveSession(session, options); }
  events(sessionId: string): AgentEvent[] { return this.sessions.events(sessionId); }
  firstUserPrompt(sessionId: string): string | undefined { return this.sessions.firstUserPrompt(sessionId); }
  lastEventByType(sessionId: string, type: AgentEvent['type']): AgentEvent | undefined { return this.sessions.lastEventByType(sessionId, type); }
  lastEventId(sessionId: string): string | undefined { return this.sessions.lastEventId(sessionId); }
  upsertSessionHistoryTurn(turn: import('./repositories/session-repo').SessionHistoryTurn): void { this.sessions.upsertSessionHistoryTurn(turn); }
  countSessionHistoryTurns(sessionId?: string): number { return this.sessions.countSessionHistoryTurns(sessionId); }
  searchSessionHistoryTurns(input: Parameters<SessionRepository['searchSessionHistoryTurns']>[0]) { return this.sessions.searchSessionHistoryTurns(input); }
  recentConversationEvents(sessionId: string): Array<Pick<AgentEvent, 'id' | 'type' | 'text' | 'createdAt' | 'requestId'>> { return this.sessions.recentConversationEvents(sessionId); }
  appendEvent(event: AgentEvent): void { this.sessions.appendEvent(event); }
  nameSessionFromContent(id: string, prompt: string): Session { return this.sessions.nameSessionFromContent(id, prompt); }
  renameSession(id: string, alias: string): Session { return this.sessions.renameSession(id, alias); }
  deleteSession(id: string): void { this.sessions.deleteSession(id); }
  markSessionRead(id: string, completionId: string): void { this.sessions.markSessionRead(id, completionId); }
  importSharedData(session: Session | undefined, events: AgentEvent[], memories: Memory[]): void { this.sessions.importSharedData(session, events, memories); }
  listWorkspaces<T>(): T[] { return this.sessions.listWorkspaces<T>(); }
  getWorkspace<T>(id: string): T | undefined { return this.sessions.getWorkspace<T>(id); }
  saveWorkspace<T extends { id: string }>(workspace: T): void { this.sessions.saveWorkspace(workspace); }
  deleteWorkspace(id: string): void { this.sessions.deleteWorkspace(id); }
  listMemories(): Memory[] { return this.sessions.listMemories(); }
  getMemorySettings(): Partial<MemorySettings> | undefined { return this.sessions.getMemorySettings(); }
  saveMemorySettings(settings: MemorySettings): void { this.sessions.saveMemorySettings(settings); }
  getAutoLearningState<T>(): T | undefined { return this.sessions.getAutoLearningState<T>(); }
  saveAutoLearningState<T>(state: T): void { this.sessions.saveAutoLearningState(state); }
  getCodexMemorySyncState<T>(): T | undefined { return this.sessions.getCodexMemorySyncState<T>(); }
  saveCodexMemorySyncState<T>(state: T): void { this.sessions.saveCodexMemorySyncState(state); }
  saveMemory(memory: Memory): void { this.sessions.saveMemory(memory); }
  deleteMemory(id: string): void { this.sessions.deleteMemory(id); }

  // 交付、项目工作台与字段映射
  listDeliveryTaskProjects(): DeliveryTaskProject[] { return this.delivery.listDeliveryTaskProjects(); }
  listDeliverySchedules(): DeliverySchedule[] { return this.delivery.listDeliverySchedules(); }
  saveDeliverySchedules(schedules: DeliverySchedule[]): void { this.delivery.saveDeliverySchedules(schedules); }
  listDeliveryScheduleRuns(): DeliveryScheduleRunRecord[] { return this.delivery.listDeliveryScheduleRuns(); }
  saveDeliveryScheduleRuns(runs: DeliveryScheduleRunRecord[]): void { this.delivery.saveDeliveryScheduleRuns(runs); }
  backfillLegacyScheduledSessions() { return this.delivery.backfillLegacyScheduledSessions(); }
  createDeliveryTaskProject(name: string): DeliveryTaskProject { return this.delivery.createDeliveryTaskProject(name); }
  setDeliveryTaskProjectCollapsed(id: string, collapsed: boolean): DeliveryTaskProject { return this.delivery.setDeliveryTaskProjectCollapsed(id, collapsed); }
  deleteDeliveryTaskProject(id: string): void { this.delivery.deleteDeliveryTaskProject(id); }
  listProjectWorkspaces(): ProjectWorkspaceContext[] { return this.delivery.listProjectWorkspaces(); }
  getProjectWorkspace(id: string): ProjectWorkspaceContext | undefined { return this.delivery.getProjectWorkspace(id); }
  saveProjectWorkspace(value: ProjectWorkspaceContext): void { this.delivery.saveProjectWorkspace(value); }
  listProjectResourceLinks(projectId?: string): ProjectResourceLink[] { return this.delivery.listProjectResourceLinks(projectId); }
  saveProjectResourceLink(value: ProjectResourceLink): void { this.delivery.saveProjectResourceLink(value); }
  listProjectFacts(projectId?: string): ProjectFact[] { return this.delivery.listProjectFacts(projectId); }
  saveProjectFact(value: ProjectFact): void { this.delivery.saveProjectFact(value); }
  listProjectDecisions(projectId?: string): ProjectDecision[] { return this.delivery.listProjectDecisions(projectId); }
  saveProjectDecision(value: ProjectDecision): void { this.delivery.saveProjectDecision(value); }
  listProjectContextSnapshots(projectId?: string): ProjectContextSnapshot[] { return this.delivery.listProjectContextSnapshots(projectId); }
  saveProjectContextSnapshot(value: ProjectContextSnapshot): void { this.delivery.saveProjectContextSnapshot(value); }
  listMappingJobs(projectId?: string): MappingJob[] { return this.delivery.listMappingJobs(projectId); }
  saveMappingJob(value: MappingJob): void { this.delivery.saveMappingJob(value); }
  saveMappingRuleSet(value: MappingRuleSet): void { this.delivery.saveMappingRuleSet(value); }
  getMappingRuleSet(id: string): MappingRuleSet | undefined { return this.delivery.getMappingRuleSet(id); }
  saveMappingRun(value: MappingRun): void { this.delivery.saveMappingRun(value); }
  listMappingRuns(jobId?: string): MappingRun[] { return this.delivery.listMappingRuns(jobId); }
  saveMappingValidationIssue(value: MappingValidationIssue): void { this.delivery.saveMappingValidationIssue(value); }
  listMappingValidationIssues(mappingRunId: string): MappingValidationIssue[] { return this.delivery.listMappingValidationIssues(mappingRunId); }
  listDeliveryPackages(taskId?: string): DeliveryPackageRecord[] { return this.delivery.listDeliveryPackages(taskId); }
  saveDeliveryPackage(value: DeliveryPackageRecord): void { this.delivery.saveDeliveryPackage(value); }
  listJiraWritebackRecords(jiraKey?: string): JiraWritebackRecord[] { return this.delivery.listJiraWritebackRecords(jiraKey); }
  saveJiraWritebackRecord(value: JiraWritebackRecord): void { this.delivery.saveJiraWritebackRecord(value); }

  // 工程任务、运行记录、计划与审查
  listAgentTasks(sessionId?: string, orchestrationId?: string): AgentTask[] { return this.engineering.listAgentTasks(sessionId, orchestrationId); }
  listRuntimeCapabilityCertifications(scope?: { runtimeKind?: RuntimeKind; providerId?: string; modelId?: string; wireApi?: string }): RuntimeCapabilityCertification[] { return this.engineering.listRuntimeCapabilityCertifications(scope); }
  saveRuntimeCapabilityCertification(certification: RuntimeCapabilityCertification): void { this.engineering.saveRuntimeCapabilityCertification(certification); }
  beginOrchestrationToolCall(input: { sessionId: string; orchestrationId: string; toolCallId: string; toolName: string; requestHash: string }): { state: 'started' | 'completed' | 'unknown_outcome'; result?: Record<string, unknown> } { return this.engineering.beginOrchestrationToolCall(input); }
  completeOrchestrationToolCall(input: { sessionId: string; orchestrationId: string; toolCallId: string; requestHash: string; result: Record<string, unknown> }): void { this.engineering.completeOrchestrationToolCall(input); }
  markOrchestrationToolCallUnknown(input: { sessionId: string; orchestrationId: string; toolCallId: string; requestHash: string }): void { this.engineering.markOrchestrationToolCallUnknown(input); }
  getAgentTaskContractVersions(sessionId: string, taskId: string): TaskContractRecord[] { return this.engineering.getAgentTaskContractVersions(sessionId, taskId); }
  listTaskLifecycleEvents(sessionId: string, taskId: string): TaskLifecycleEvent[] { return this.engineering.listTaskLifecycleEvents(sessionId, taskId); }
  listTaskEvidence(sessionId: string, taskId: string): TaskEvidenceRecord[] { return this.engineering.listTaskEvidence(sessionId, taskId); }
  getTaskAuditSnapshot(sessionId: string, taskId: string): TaskAuditSnapshot { return this.engineering.getTaskAuditSnapshot(sessionId, taskId); }
  appendTaskAuditEvent(sessionId: string, taskId: string, input: TaskAuditAppend): TaskLifecycleEvent { return this.engineering.appendTaskAuditEvent(sessionId, taskId, input); }
  registerVerificationExecution(record: VerificationExecutionRecord): VerificationExecutionRecord { return this.engineering.registerVerificationExecution(record); }
  getVerificationExecution(sessionId: string, runId: string): VerificationExecutionRecord | undefined { return this.engineering.getVerificationExecution(sessionId, runId); }
  saveAgentTaskContract(task: AgentTask, contractInput: TaskContract, expectedContractVersion: number, actor: string): TaskContractRecord { return this.engineering.saveAgentTaskContract(task, contractInput, expectedContractVersion, actor); }
  saveAgentTaskContracts(entries: Array<{ task: AgentTask; contract: TaskContract; expectedContractVersion: number }>, actor: string, plan?: ExpertCollaborationPlan): TaskContractRecord[] { return this.engineering.saveAgentTaskContracts(entries, actor, plan); }
  transitionTaskLifecycle(input: TaskLifecycleTransition): AgentTask { return this.engineering.transitionTaskLifecycle(input); }
  appendTaskEvidence(sessionId: string, taskId: string, recordInput: TaskEvidenceRecord): TaskEvidenceRecord { return this.engineering.appendTaskEvidence(sessionId, taskId, recordInput); }
  bindTaskWorkspace(sessionId: string, taskId: string, expectedStateVersion: number, workspacePath: string, mapping: Record<string, unknown>): AgentTask { return this.engineering.bindTaskWorkspace(sessionId, taskId, expectedStateVersion, workspacePath, mapping); }
  finalizeTaskVerification(input: TaskLifecycleTransition): AgentTask { return this.engineering.finalizeTaskVerification(input); }
  saveAgentTasksForSession(sessionId: string, tasks: AgentTask[]): void { this.engineering.saveAgentTasksForSession(sessionId, tasks); }
  listAgentTaskEvents(sessionId: string, taskId: string): AgentTaskEvent[] { return this.engineering.listAgentTaskEvents(sessionId, taskId); }
  appendAgentTaskEvent(event: AgentTaskEvent): void { this.engineering.appendAgentTaskEvent(event); }
  createAgentRun(run: AgentRunRecord): void { this.engineering.createAgentRun(run); }
  getAgentRun(id: string): AgentRunRecord | undefined { return this.engineering.getAgentRun(id); }
  listAgentRuns(sessionId?: string, limit = 100): AgentRunRecord[] { return this.engineering.listAgentRuns(sessionId, limit); }
  updateAgentRun(run: AgentRunRecord): void { this.engineering.updateAgentRun(run); }
  appendAgentRunEvent(event: AgentRunEvent): number { return this.engineering.appendAgentRunEvent(event); }
  listAgentRunEvents(runId: string): AgentRunEvent[] { return this.engineering.listAgentRunEvents(runId); }
  saveAgentRunCheckpoint(checkpoint: AgentRunCheckpoint): void { this.engineering.saveAgentRunCheckpoint(checkpoint); }
  listAgentRunCheckpoints(runId: string): AgentRunCheckpoint[] { return this.engineering.listAgentRunCheckpoints(runId); }
  recoverUnfinishedAgentRuns(): AgentRunRecord[] { return this.engineering.recoverUnfinishedAgentRuns(); }
  listTaskPlans(taskId?: string): TaskPlan[] { return this.engineering.listTaskPlans(taskId); }
  saveTaskPlan(value: TaskPlan): void { this.engineering.saveTaskPlan(value); }
  listTaskPlanSteps(planId: string): TaskPlanStep[] { return this.engineering.listTaskPlanSteps(planId); }
  saveTaskPlanStep(value: TaskPlanStep): void { this.engineering.saveTaskPlanStep(value); }
  listTaskCheckpoints(taskId: string): TaskCheckpoint[] { return this.engineering.listTaskCheckpoints(taskId); }
  getTaskCheckpoint(id: string): TaskCheckpoint | undefined { return this.engineering.getTaskCheckpoint(id); }
  saveTaskCheckpoint(value: TaskCheckpoint): void { this.engineering.saveTaskCheckpoint(value); }
  listImpactReports(taskId?: string): ImpactReport[] { return this.engineering.listImpactReports(taskId); }
  saveImpactReport(value: ImpactReport): void { this.engineering.saveImpactReport(value); }
  listReviewRuns(taskId?: string): ReviewRun[] { return this.engineering.listReviewRuns(taskId); }
  saveReviewRun(value: ReviewRun): void { this.engineering.saveReviewRun(value); }
  listReviewFindings(reviewRunId: string): ReviewFinding[] { return this.engineering.listReviewFindings(reviewRunId); }
  saveReviewFinding(value: ReviewFinding): void { this.engineering.saveReviewFinding(value); }

  // 设置、模型服务、Jira 与企业微信
  getSetting<T = unknown>(key: string): T | undefined { return this.settings.getSetting<T>(key); }
  setSetting(key: string, value: unknown): void { this.settings.setSetting(key, value); }
  getUpdateUrl(): string | undefined { return this.settings.getUpdateUrl(); }
  saveUpdateUrl(url: string): void { this.settings.saveUpdateUrl(url); }
  getRequirementsSync(): RequirementsSync { return this.settings.getRequirementsSync(); }
  saveRequirementsSync(value: RequirementsSync): void { this.settings.saveRequirementsSync(value); }
  applyRequirementUpdate(documents: ManagedDocument[], state: RequirementsSync): void { this.settings.applyRequirementUpdate(documents, state); }
  getProvider(): ProviderSettings { return this.settings.getProvider(); }
  saveProvider(provider: ProviderSettings): void { this.settings.saveProvider(provider); }
  getSessionModelDefaults(): SessionModelDefaults | undefined { return this.settings.getSessionModelDefaults(); }
  saveSessionModelDefaults(defaults?: SessionModelDefaults): SessionModelDefaults | undefined { return this.settings.saveSessionModelDefaults(defaults); }
  getRuntimeAccess(): RuntimeAccess { return this.settings.getRuntimeAccess(); }
  setRuntimeAccess(mode: RuntimeAccess): void { this.settings.setRuntimeAccess(mode); }
  isAntigravityToolAlwaysAllowed(workspacePath: string, toolName: string): boolean { return this.settings.isAntigravityToolAlwaysAllowed(workspacePath, toolName); }
  setAntigravityToolAlwaysAllowed(workspacePath: string, toolName: string, allowed: boolean): void { this.settings.setAntigravityToolAlwaysAllowed(workspacePath, toolName, allowed); }
  getRuntimeKind(): RuntimeKind { return this.settings.getRuntimeKind(); }
  saveRuntimeKind(kind: RuntimeKind): RuntimeKind { return this.settings.saveRuntimeKind(kind); }
  getAntigravitySettings(): AntigravitySettings { return this.settings.getAntigravitySettings(); }
  saveAntigravitySettings(value: AntigravitySettings): AntigravitySettings { return this.settings.saveAntigravitySettings(value); }
  getCrossRuntimeReviewConfig(): CrossRuntimeReviewConfig { return this.settings.getCrossRuntimeReviewConfig(); }
  saveCrossRuntimeReviewConfig(value: Partial<CrossRuntimeReviewConfig>): CrossRuntimeReviewConfig { return this.settings.saveCrossRuntimeReviewConfig(value); }
  getCrossRuntimeReviewRuns(sessionId: string): CrossRuntimeReviewRun[] { return this.settings.getCrossRuntimeReviewRuns(sessionId); }
  saveCrossRuntimeReviewRun(run: CrossRuntimeReviewRun): CrossRuntimeReviewRun { return this.settings.saveCrossRuntimeReviewRun(run); }
  getModelRouting(): ModelRoutingPolicy { return this.settings.getModelRouting(); }
  saveModelRouting(policy: ModelRoutingPolicy): ModelRoutingPolicy { return this.settings.saveModelRouting(policy); }
  getClaudeRuntime(): Pick<ClaudeRuntimeSettings, 'model' | 'baseUrl'> { return this.settings.getClaudeRuntime(); }
  saveClaudeRuntime(value: Pick<ClaudeRuntimeSettings, 'model' | 'baseUrl'>): void { this.settings.saveClaudeRuntime(value); }
  getPreferences(): Preferences { return this.settings.getPreferences(); }
  savePreferences(preferences: Preferences): void { this.settings.savePreferences(preferences); }
  getLayout(): LayoutPreferences { return this.settings.getLayout(); }
  saveLayout(layout: LayoutPreferences): void { this.settings.saveLayout(layout); }
  listProviders(): ProviderProfile[] { return this.settings.listProviders(); }
  saveModelProvider(provider: ProviderProfile): void { this.settings.saveModelProvider(provider); }
  deleteModelProvider(id: string): void { this.settings.deleteModelProvider(id); }
  getJira(): JiraSettings { return this.settings.getJira(); }
  saveJira(jira: JiraSettings): void { this.settings.saveJira(jira); }
  listJiraQueries(scope: string): JiraSavedQuery[] { return this.settings.listJiraQueries(scope); }
  saveJiraQuery(scope: string, input: JiraSearchInput, page: JiraSearchPage): JiraSavedQuery { return this.settings.saveJiraQuery(scope, input, page); }
  saveJiraIssue(scope: string, issue: JiraIssue): void { this.settings.saveJiraIssue(scope, issue); }
  getCachedJiraIssue(scope: string, key: string): JiraIssue | undefined { return this.settings.getCachedJiraIssue(scope, key); }
  listWeComTargets<T>(): T[] { return this.settings.listWeComTargets<T>(); }
  saveWeComTarget<T extends { id: string }>(target: T): void { this.settings.saveWeComTarget(target); }
  deleteWeComTarget(id: string): void { this.settings.deleteWeComTarget(id); }
  listWeComDeliveries(limit = 100): WeComDeliveryRecord[] { return this.settings.listWeComDeliveries(limit); }
  listWeComDeliveriesByStatus(status: WeComDeliveryStatus): WeComDeliveryRecord[] { return this.settings.listWeComDeliveriesByStatus(status); }
  deleteWeComDeliveriesBefore(cutoffIso: string): number { return this.settings.deleteWeComDeliveriesBefore(cutoffIso); }
  cleanupWeComDeliveries(retentionDays = 90, now = new Date()): number { return this.settings.cleanupWeComDeliveries(retentionDays, now); }
  findWeComDeliveryByIdempotencyKey(key: string): WeComDeliveryRecord | undefined { return this.settings.findWeComDeliveryByIdempotencyKey(key); }
  findWeComDeliveryById(id: string): WeComDeliveryRecord | undefined { return this.settings.findWeComDeliveryById(id); }
  insertWeComDeliveryIfAbsent(record: WeComDeliveryRecord): boolean { return this.settings.insertWeComDeliveryIfAbsent(record); }
  saveWeComDelivery(record: WeComDeliveryRecord): void { this.settings.saveWeComDelivery(record); }

  // 插件生态
  listPlugins(): PluginRecord[] { return this.plugins.listPlugins(); }
  getPlugin(id: string): PluginRecord | undefined { return this.plugins.getPlugin(id); }
  savePlugin(record: PluginRecord): void { this.plugins.savePlugin(record); }
  deletePlugin(id: string): void { this.plugins.deletePlugin(id); }
  listPluginVersions(pluginIdValue: string): PluginVersionRecord[] { return this.plugins.listPluginVersions(pluginIdValue); }
  savePluginVersion(record: PluginVersionRecord): void { this.plugins.savePluginVersion(record); }
  deletePluginVersion(id: string): void { this.plugins.deletePluginVersion(id); }
  listPluginSkills(pluginIdValue?: string): PluginSkillRecord[] { return this.plugins.listPluginSkills(pluginIdValue); }
  getPluginSkill(id: string): PluginSkillRecord | undefined { return this.plugins.getPluginSkill(id); }
  savePluginSkill(record: PluginSkillRecord): void { this.plugins.savePluginSkill(record); }
  deletePluginSkill(id: string): void { this.plugins.deletePluginSkill(id); }
  listPluginMcpServers(pluginIdValue?: string): PluginMcpServerRecord[] { return this.plugins.listPluginMcpServers(pluginIdValue); }
  getPluginMcpServer(id: string): PluginMcpServerRecord | undefined { return this.plugins.getPluginMcpServer(id); }
  savePluginMcpServer(record: PluginMcpServerRecord): void { this.plugins.savePluginMcpServer(record); }
  deletePluginMcpServer(id: string): void { this.plugins.deletePluginMcpServer(id); }
  listRuntimePluginBindings(pluginIdValue?: string): RuntimePluginBindingRecord[] { return this.plugins.listRuntimePluginBindings(pluginIdValue); }
  getRuntimePluginBinding(id: string): RuntimePluginBindingRecord | undefined { return this.plugins.getRuntimePluginBinding(id); }
  saveRuntimePluginBinding(record: RuntimePluginBindingRecord): void { this.plugins.saveRuntimePluginBinding(record); }
  deleteRuntimePluginBinding(id: string): void { this.plugins.deleteRuntimePluginBinding(id); }
  getSessionPluginSnapshot(sessionId: string): SessionPluginSnapshot | undefined { return this.plugins.getSessionPluginSnapshot(sessionId); }
  saveSessionPluginSnapshot(snapshot: SessionPluginSnapshot): void { this.plugins.saveSessionPluginSnapshot(snapshot); }
  deleteSessionPluginSnapshot(sessionId: string): void { this.plugins.deleteSessionPluginSnapshot(sessionId); }
  appendPluginAudit(record: PluginAuditRecord): void { this.plugins.appendPluginAudit(record); }
  listPluginAudits(options: { pluginId?: string; limit?: number } = {}): PluginAuditRecord[] { return this.plugins.listPluginAudits(options); }
  deletePluginAuditsBefore(cutoffIso: string): number { return this.plugins.deletePluginAuditsBefore(cutoffIso); }

  // FDE 四级证据与项目环境保险箱
  getFdeEvidence(sessionId: string): FdeEvidenceSnapshot | undefined { return this.fde.getFdeEvidence(sessionId); }
  saveFdeEvidence(snapshot: FdeEvidenceSnapshot): FdeEvidenceSnapshot { return this.fde.saveFdeEvidence(snapshot); }
  getEnvironmentVault(projectId: string): ProjectEnvironmentVault { return this.fde.getEnvironmentVault(projectId); }
  saveEnvironmentVault(vault: ProjectEnvironmentVault): ProjectEnvironmentVault { return this.fde.saveEnvironmentVault(vault); }
}
