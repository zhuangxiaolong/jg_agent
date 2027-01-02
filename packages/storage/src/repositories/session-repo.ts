import { RUNTIME_KINDS } from '../../../domain/src';
import type { AgentEvent, AgentTask, DeliveryTaskProject, Memory, MemorySettings, Project, Session } from '../../../domain/src/index';
import { contentTitledSession } from '../../../domain/src/session-title';
import type { StorageDb } from '../db';
import { deleteContextFtsByKey, deleteContextFtsBySource, searchContextFts, upsertContextFts } from '../context-fts';
import { jiraSnapshot, normalizeSession, safeRuntimeApproval } from '../validators';

export interface SessionHistoryTurn {
  id: string;
  sessionId: string;
  workMode: 'development' | 'delivery';
  projectId: string;
  deliveryProjectId: string;
  workspaceId: string;
  title: string;
  question: string;
  answer: string;
  topic: string;
  createdAt: string;
}

export class SessionRepository {
  private memoriesCache: Memory[] | null = null;
  constructor(private readonly db: StorageDb) {}

  listProjects(): Project[] {
    return this.db.rows<Project>('SELECT value FROM projects ORDER BY rowid');
  }

  saveProject(project: Project): void {
    const value: Project = { id: project.id, name: project.name, path: project.path, branch: project.branch };
    if (typeof project.collapsed === 'boolean') value.collapsed = project.collapsed;
    this.db.transaction(() => this.db.run('INSERT INTO projects(id, path, value) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET path=excluded.path, value=excluded.value', [value.id, value.path, JSON.stringify(value)]));
  }

  renameProject(id: string, name: string): Project {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 100 || /[\x00-\x1f\x7f]/.test(name)) throw new Error('项目显示名称必须为1至100字，且不能包含控制字符');
    const current = this.listProjects().find(item => item.id === id);
    if (!current) throw new Error('本地项目不存在');
    const updated = { ...current, name: name.trim() };
    this.db.transaction(() => {
      this.db.run('UPDATE projects SET value = ? WHERE id = ?', [JSON.stringify(updated), id]);
      for (const session of this.listSessionsByProject(id)) {
        const prefix = `${session.jiraIssue ? session.jiraIssue.key + ' · ' : ''}${current.name} · `;
        const suffix = session.title.startsWith(prefix) ? session.title.slice(prefix.length) : '';
        if (session.titleSource !== 'content' && (suffix === '会话' || /^会话 \d{4}\/\d{2}\/\d{2} \d{2}:\d{2}$/.test(suffix))) {
          this.db.run('UPDATE sessions SET value = ? WHERE id = ?', [JSON.stringify({ ...session, title: `${session.jiraIssue ? session.jiraIssue.key + ' · ' : ''}${updated.name} · ${suffix}` }), session.id]);
        }
      }
    });
    return updated;
  }

  setProjectCollapsed(id: string, collapsed: boolean): Project {
    const current = this.listProjects().find(item => item.id === id);
    if (!current) throw new Error('本地项目不存在');
    if (typeof collapsed !== 'boolean') throw new Error('项目收放状态无效');
    const next = { ...current, collapsed };
    this.saveProject(next);
    return next;
  }

  deleteProject(id: string): void {
    if (!this.listProjects().some(item => item.id === id)) throw new Error('本地项目不存在');
    this.db.transaction(() => {
      for (const session of this.listSessionsByProject(id)) {
        const unboundSession = { ...session };
        delete unboundSession.projectId;
        this.db.run('UPDATE sessions SET project_id = NULL, value = ? WHERE id = ?', [JSON.stringify(unboundSession), session.id]);
      }
      this.db.run('DELETE FROM projects WHERE id = ?', [id]);
    });
  }

  listSessions(): Session[] {
    return this.db.rows<Session>('SELECT value FROM sessions ORDER BY created_at DESC, rowid DESC').map(normalizeSession);
  }

  listSessionsByMode(mode: 'development' | 'delivery'): Session[] {
    return this.db.rows<Session>(
      "SELECT value FROM sessions WHERE COALESCE(json_extract(value, '$.workMode'), 'development') = ? ORDER BY created_at DESC, rowid DESC",
      [mode],
    ).map(normalizeSession);
  }

  listUntitledDevSessions(): Session[] {
    return this.db.rows<Session>(`
      SELECT value FROM sessions
      WHERE COALESCE(json_extract(value, '$.workMode'), 'development') = 'development'
        AND COALESCE(json_extract(value, '$.titleSource'), '') != 'content'
      ORDER BY created_at DESC, rowid DESC
    `).map(normalizeSession);
  }

  listSessionsByProject(projectId: string): Session[] {
    return this.db.rows<Session>('SELECT value FROM sessions WHERE project_id = ? ORDER BY created_at DESC, rowid DESC', [projectId]).map(normalizeSession);
  }

  listSessionsByDeliveryProject(deliveryProjectId: string): Session[] {
    return this.db.rows<Session>("SELECT value FROM sessions WHERE json_extract(value, '$.deliveryProjectId') = ? ORDER BY created_at DESC, rowid DESC", [deliveryProjectId]).map(normalizeSession);
  }

  listSessionsByWorkspace(workspaceId: string): Session[] {
    return this.db.rows<Session>("SELECT value FROM sessions WHERE json_extract(value, '$.workspaceId') = ? ORDER BY created_at DESC, rowid DESC", [workspaceId]).map(normalizeSession);
  }

  listSessionsByJiraKey(jiraKey: string): Session[] {
    return this.db.rows<Session>("SELECT value FROM sessions WHERE json_extract(value, '$.jiraIssue.key') = ? ORDER BY created_at DESC, rowid DESC", [jiraKey]).map(normalizeSession);
  }

  listSessionsWithoutModel(): Session[] {
    return this.db.rows<Session>("SELECT value FROM sessions WHERE COALESCE(json_extract(value, '$.providerId'), '') = '' AND COALESCE(json_extract(value, '$.model'), '') = '' ORDER BY created_at DESC, rowid DESC").map(normalizeSession);
  }

  getSession(id: string): Session | undefined {
    const session = this.db.rows<Session>('SELECT value FROM sessions WHERE id = ?', [id])[0];
    return session ? normalizeSession(session) : undefined;
  }

  saveSession(session: Session, options: { rememberModelDefaults?: boolean } = {}): void {
    const current = this.getSession(session.id);
    if (current && current.projectId !== session.projectId && this.db.rows<AgentTask>('SELECT value FROM agent_tasks WHERE session_id = ? LIMIT 1', [session.id]).length) throw new Error('会话已有子 Agent 任务，不能更改项目绑定');
    const workMode = session.workMode ?? current?.workMode ?? 'development';
    if (workMode !== 'development' && workMode !== 'delivery') throw new Error('会话工作模式无效');
    if (current && workMode !== (current.workMode ?? 'development')) throw new Error('会话工作模式创建后不能变更');
    if (workMode === 'delivery' && session.projectId) throw new Error('交付会话不能绑定 Git 项目');
    if (workMode === 'development' && session.deliveryProjectId) throw new Error('开发会话不能绑定交付项目');
    if (session.deliveryProjectId && !this.db.rows<DeliveryTaskProject>('SELECT value FROM work_delivery_projects WHERE id = ?', [session.deliveryProjectId]).length) throw new Error('会话关联的交付项目不存在');
    const nextRuntime = session.runtimeKind ?? current?.runtimeKind ?? 'codex';
    if (!RUNTIME_KINDS.includes(nextRuntime)) throw new Error('会话 Runtime 类型无效');
    const value: Session = { id: session.id, workMode, projectId: session.projectId, deliveryProjectId: session.deliveryProjectId, title: normalizeSession(session).title, workspacePath: session.workspacePath, branch: session.branch, status: session.status, createdAt: session.createdAt, model: session.model };
    if (session.titleSource === 'content') value.titleSource = session.titleSource;
    if (session.workspaceId !== undefined) {
      if (!this.getWorkspace(session.workspaceId)) throw new Error('会话关联的工作区不存在');
      value.workspaceId = session.workspaceId;
    }
    if (session.baseBranch !== undefined) value.baseBranch = session.baseBranch;
    if (session.alias !== undefined) {
      if (typeof session.alias !== 'string' || !session.alias.trim() || session.alias.trim().length > 100 || /[\x00-\x1f\x7f]/.test(session.alias)) throw new Error('会话别名必须为1至100字，且不能包含控制字符');
      value.alias = session.alias.trim();
    }
    if (session.reasoningEffort !== undefined) {
      if (!['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(session.reasoningEffort)) throw new Error('无效模型推理强度');
      value.reasoningEffort = session.reasoningEffort;
    }
    if (session.runtimeThreadId !== undefined) value.runtimeThreadId = session.runtimeThreadId;
    if (session.runtimeNativeSessionId !== undefined) value.runtimeNativeSessionId = session.runtimeNativeSessionId;
    if (session.runtimeCapabilitiesVersion !== undefined) value.runtimeCapabilitiesVersion = session.runtimeCapabilitiesVersion;
    if (session.runtimeExecutionRulesVersion !== undefined) {
      if (!Number.isSafeInteger(session.runtimeExecutionRulesVersion) || session.runtimeExecutionRulesVersion < 0) throw new Error('会话执行指引版本无效');
      value.runtimeExecutionRulesVersion = session.runtimeExecutionRulesVersion;
    }
    value.runtimeKind = nextRuntime;
    const supportsMultiAgent = nextRuntime === 'codex' || nextRuntime === 'claude_agent_sdk' || nextRuntime === 'antigravity_sdk';
    const currentSupportsMultiAgent = current?.runtimeKind === 'codex' || current?.runtimeKind === 'claude_agent_sdk' || current?.runtimeKind === 'antigravity_sdk';
    const inheritedMode = !supportsMultiAgent && currentSupportsMultiAgent && session.delegationMode === current?.delegationMode;
    const delegationMode = session.delegationMode === undefined || inheritedMode
      ? (supportsMultiAgent ? current?.delegationMode ?? 'native' : nextRuntime === 'jinggong' ? 'governed' : 'off')
      : session.delegationMode;
    if (!['native', 'governed', 'off'].includes(delegationMode) || !supportsMultiAgent && delegationMode === 'native') throw new Error('会话委派模式无效');
    value.delegationMode = supportsMultiAgent ? delegationMode : 'off';
    if (session.runtimeVersion !== undefined) value.runtimeVersion = session.runtimeVersion;
    if (session.providerId !== undefined) value.providerId = session.providerId;
    if (session.routingMode === 'auto' || session.routingMode === 'manual') value.routingMode = session.routingMode;
    if (session.sourceDiagnosticCaseId !== undefined) value.sourceDiagnosticCaseId = session.sourceDiagnosticCaseId;
    if (session.system !== undefined) value.system = session.system;
    if (session.manualKnowledgeScope !== undefined) {
      if (!['auto', 'MES5', 'MES6', 'WMS', 'SRM', 'JMOM', 'PDA', 'off'].includes(session.manualKnowledgeScope)) throw new Error('手册知识范围设置无效');
      value.manualKnowledgeScope = session.manualKnowledgeScope;
    }
    if (session.jiraProjectKey !== undefined) value.jiraProjectKey = session.jiraProjectKey;
    if (session.jiraIssue !== undefined) value.jiraIssue = jiraSnapshot(session.jiraIssue);
    if (session.requirementAdmission !== undefined) value.requirementAdmission = session.requirementAdmission;
    if (session.requirementAdmissionHistory !== undefined) value.requirementAdmissionHistory = session.requirementAdmissionHistory;
    if (session.unreadCompletionId !== undefined) value.unreadCompletionId = session.unreadCompletionId;
    if (session.deliveryScheduleId !== undefined) value.deliveryScheduleId = session.deliveryScheduleId;
    if (session.deliveryScheduleNotificationMode !== undefined) {
      if (session.deliveryScheduleNotificationMode !== 'error_only' && session.deliveryScheduleNotificationMode !== 'always') throw new Error('定时任务消息提示模式无效');
      value.deliveryScheduleNotificationMode = session.deliveryScheduleNotificationMode;
    }
    if (session.imported) value.imported = true;
    if (session.readAccess !== undefined) {
      const access = session.readAccess;
      if (!access || !['full', 'restricted'].includes(access.mode) || !Array.isArray(access.directories) || access.directories.length > 256) throw new Error('会话只读目录策略无效');
      const directories = access.directories.map(directory => {
        if (!directory || typeof directory.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(directory.id) || typeof directory.path !== 'string' || !directory.path.trim() || /[\x00-\x1f]/.test(directory.path)) throw new Error('会话只读目录授权记录无效');
        return { id: directory.id, path: directory.path };
      });
      if (new Set(directories.map(directory => directory.id)).size !== directories.length) throw new Error('会话只读目录授权 ID 重复');
      value.readAccess = { mode: access.mode, directories };
    }
    if (options.rememberModelDefaults && (!value.providerId || !/^[a-zA-Z0-9._:/-]{1,160}$/.test(value.model))) throw new Error('新会话默认模型配置无效');
    this.db.transaction(() => {
      this.db.run('INSERT INTO sessions(id, project_id, created_at, value) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id, created_at=excluded.created_at, value=excluded.value', [value.id, value.projectId ?? null, value.createdAt, JSON.stringify(value)]);
      // 只在会话设置成功保存时同步新会话默认值，不跟随运行状态或 Runtime 切换改写。
      if (options.rememberModelDefaults) this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['session-model-defaults', JSON.stringify({ providerId: value.providerId, model: value.model, ...(value.reasoningEffort !== undefined ? { reasoningEffort: value.reasoningEffort } : {}) })]);
    });
  }

  events(sessionId: string): AgentEvent[] {
    return this.db.rows<AgentEvent>('SELECT value FROM events WHERE session_id = ? ORDER BY seq', [sessionId]);
  }

  firstUserPrompt(sessionId: string): string | undefined {
    const row = this.db.rows<Pick<AgentEvent, 'text'>>(
      "SELECT json_object('text', json_extract(value, '$.text')) AS value FROM events WHERE session_id = ? AND json_extract(value, '$.type') = 'user' ORDER BY seq ASC LIMIT 1",
      [sessionId],
    )[0];
    return row?.text;
  }

  lastEventByType(sessionId: string, type: AgentEvent['type']): AgentEvent | undefined {
    return this.db.rows<AgentEvent>(
      "SELECT value FROM events WHERE session_id = ? AND json_extract(value, '$.type') = ? ORDER BY seq DESC LIMIT 1",
      [sessionId, type],
    )[0];
  }

  lastEventId(sessionId: string): string | undefined {
    const row = this.db.records<{ id: string }>('SELECT id FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT 1', [sessionId])[0];
    return row?.id;
  }

  upsertSessionHistoryTurn(turn: SessionHistoryTurn): void {
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO session_history_turns(
          id, session_id, work_mode, project_id, delivery_project_id, workspace_id, title, question, answer, topic, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title=excluded.title, question=excluded.question, answer=excluded.answer, topic=excluded.topic, created_at=excluded.created_at`,
        [turn.id, turn.sessionId, turn.workMode, turn.projectId, turn.deliveryProjectId, turn.workspaceId, turn.title, turn.question, turn.answer, turn.topic, turn.createdAt],
      );
      upsertContextFts(this.db, {
        itemKey: turn.id,
        kind: 'session_history',
        projectId: turn.projectId || turn.deliveryProjectId || turn.workspaceId,
        sourceId: turn.sessionId,
        title: turn.title,
        body: `${turn.topic}\n${turn.question}\n${turn.answer}`,
      });
    });
  }

  countSessionHistoryTurns(sessionId?: string): number {
    const row = sessionId
      ? this.db.records<{ cnt: number }>('SELECT COUNT(1) AS cnt FROM session_history_turns WHERE session_id = ?', [sessionId])[0]
      : this.db.records<{ cnt: number }>('SELECT COUNT(1) AS cnt FROM session_history_turns')[0];
    return Number(row?.cnt ?? 0);
  }

  searchSessionHistoryTurns(input: {
    query: string;
    excludeSessionId: string;
    projectId?: string;
    deliveryProjectId?: string;
    workspaceId?: string;
    limit?: number;
  }): Array<SessionHistoryTurn & { score: number }> {
    const ftsLimit = Math.max(8, Math.min(60, (input.limit ?? 2) * 12));
    const hits = searchContextFts(this.db, { query: input.query, kinds: ['session_history'], limit: ftsLimit });
    if (!hits.length) return [];
    const scoreById = new Map(hits.map(hit => [hit.itemKey, hit.bm25Score]));
    const ids = hits.map(hit => hit.itemKey);
    const placeholders = ids.map(() => '?').join(', ');
    const rows = this.db.records<{
      rowid: number; id: string; session_id: string; work_mode: string; project_id: string; delivery_project_id: string;
      workspace_id: string; title: string; question: string; answer: string; topic: string; created_at: string;
    }>(
      `SELECT rowid, id, session_id, work_mode, project_id, delivery_project_id, workspace_id, title, question, answer, topic, created_at
       FROM session_history_turns
       WHERE id IN (${placeholders})
         AND session_id != ?
         AND project_id = ?
         AND delivery_project_id = ?
         AND workspace_id = ?`,
      [...ids, input.excludeSessionId, input.projectId ?? '', input.deliveryProjectId ?? '', input.workspaceId ?? ''],
    );
    return rows
      .map(row => ({
        rowid: Number(row.rowid),
        id: row.id,
        sessionId: row.session_id,
        workMode: (row.work_mode === 'delivery' ? 'delivery' : 'development') as 'development' | 'delivery',
        projectId: row.project_id,
        deliveryProjectId: row.delivery_project_id,
        workspaceId: row.workspace_id,
        title: row.title,
        question: row.question,
        answer: row.answer,
        topic: row.topic,
        createdAt: row.created_at,
        score: scoreById.get(row.id) ?? 0,
      }))
      .sort((a, b) => a.sessionId === b.sessionId
        ? (b.createdAt.localeCompare(a.createdAt) || b.rowid - a.rowid)
        : (a.score - b.score || b.createdAt.localeCompare(a.createdAt) || b.rowid - a.rowid))
      .slice(0, input.limit ?? 2);
  }

  recentConversationEvents(sessionId: string): Array<Pick<AgentEvent, 'id' | 'type' | 'text' | 'createdAt' | 'requestId'>> {
    return this.db.rows(`
      SELECT value FROM (
        SELECT seq, json_remove(value, '$.attachments', '$.approval', '$.activity') AS value
        FROM events WHERE session_id = ? AND json_extract(value, '$.type') IN ('user', 'message', 'delta', 'status')
        ORDER BY seq DESC LIMIT 1200
      ) ORDER BY seq
    `, [sessionId]);
  }

  appendEvent(event: AgentEvent): void {
    const value: AgentEvent = { id: event.id, sessionId: event.sessionId, type: event.type, text: event.text, createdAt: event.createdAt };
    if (event.requestId !== undefined) value.requestId = event.requestId;
    if (event.approval !== undefined) value.approval = safeRuntimeApproval(event.approval);
    if (event.activity !== undefined) value.activity = event.activity;
    if (event.expert && (event.type === 'message' || event.type === 'delta')) value.expert = { id: event.expert.id, name: event.expert.name };
    if (event.citations && event.type === 'message') value.citations = event.citations;
    if (event.attachments !== undefined) value.attachments = event.attachments.map(item => ({ id: item.id, name: item.name, mimeType: item.mimeType, size: item.size, kind: item.kind }));
    this.db.transaction(() => this.db.run('INSERT INTO events(id, session_id, value) VALUES (?, ?, ?)', [value.id, value.sessionId, JSON.stringify(value)]));
  }

  nameSessionFromContent(id: string, prompt: string): Session {
    const current = this.getSession(id);
    if (!current) throw new Error('会话不存在');
    const project = current.projectId ? this.listProjects().find(item => item.id === current.projectId) : undefined;
    const updated = contentTitledSession(current, prompt, project?.name);
    if (updated !== current) this.saveSession(updated);
    return updated;
  }

  renameSession(id: string, alias: string): Session {
    if (typeof alias !== 'string' || alias.trim().length > 100 || /[\x00-\x1f\x7f]/.test(alias)) throw new Error('会话别名最多100字，且不能包含控制字符');
    const current = this.getSession(id);
    if (!current) throw new Error('会话不存在');
    const value = { ...current, alias: alias.trim() || undefined };
    this.saveSession(value);
    return value;
  }

  deleteSession(id: string): void {
    if (!this.getSession(id)) throw new Error('会话不存在');
    this.db.transaction(() => {
      this.db.run('DELETE FROM events WHERE session_id = ?', [id]);
      this.db.run('DELETE FROM agent_tasks WHERE session_id = ?', [id]);
      this.db.run('DELETE FROM session_history_turns WHERE session_id = ?', [id]);
      deleteContextFtsBySource(this.db, id, 'session_history');
      this.db.run('DELETE FROM sessions WHERE id = ?', [id]);
    });
  }

  markSessionRead(id: string, completionId: string): void {
    const current = this.getSession(id);
    if (current?.unreadCompletionId === completionId) this.saveSession({ ...current, unreadCompletionId: undefined });
  }

  importSharedData(session: Session | undefined, events: AgentEvent[], memories: Memory[]): void {
    this.db.transaction(() => {
      if (session) this.db.run('INSERT INTO sessions(id,project_id,created_at,value) VALUES (?,?,?,?)', [session.id, session.projectId ?? null, session.createdAt, JSON.stringify(normalizeSession(session))]);
      for (const event of events) this.db.run('INSERT INTO events(id,session_id,value) VALUES (?,?,?)', [event.id, event.sessionId, JSON.stringify(event)]);
      for (const memory of memories) this.db.run('INSERT INTO memories(id,created_at,value) VALUES (?,?,?)', [memory.id, memory.createdAt, JSON.stringify(memory)]);
      if (memories.length) this.memoriesCache = null;
    });
  }

  listWorkspaces<T>(): T[] {
    return this.db.rows<T>('SELECT value FROM workspaces ORDER BY rowid');
  }

  getWorkspace<T>(id: string): T | undefined {
    if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Workspace 标识无效');
    return this.db.rows<T>('SELECT value FROM workspaces WHERE id = ?', [id])[0];
  }

  saveWorkspace<T extends { id: string }>(workspace: T): void {
    if (!workspace || typeof workspace.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(workspace.id)) throw new Error('Workspace 标识无效');
    const value = JSON.stringify(workspace);
    if (Buffer.byteLength(value, 'utf8') > 1024 * 1024) throw new Error('Workspace 本地元数据不能超过 1 MiB');
    this.db.transaction(() => this.db.run('INSERT INTO workspaces(id, value) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET value=excluded.value', [workspace.id, value]));
  }

  deleteWorkspace(id: string): void {
    if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Workspace 标识无效');
    const sessions = this.listSessionsByWorkspace(id);
    this.db.transaction(() => {
      for (const session of sessions) {
        const detached = { ...session };
        delete detached.workspaceId;
        this.db.run('UPDATE sessions SET value = ? WHERE id = ?', [JSON.stringify(detached), detached.id]);
      }
      this.db.run('DELETE FROM workspaces WHERE id = ?', [id]);
    });
  }

  listMemories(): Memory[] {
    if (!this.memoriesCache) {
      this.memoriesCache = this.db.rows<Memory>('SELECT value FROM memories ORDER BY created_at DESC, rowid DESC');
    }
    return this.memoriesCache;
  }

  getMemorySettings(): Partial<MemorySettings> | undefined {
    return this.db.rows<Partial<MemorySettings>>('SELECT value FROM settings WHERE key = ?', ['memory-settings-v1'])[0];
  }

  saveMemorySettings(settings: MemorySettings): void {
    this.db.transaction(() => this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['memory-settings-v1', JSON.stringify(settings)]));
  }

  getAutoLearningState<T>(): T | undefined {
    return this.db.rows<T>('SELECT value FROM settings WHERE key = ?', ['auto-learning-state-v1'])[0];
  }

  saveAutoLearningState<T>(state: T): void {
    this.db.transaction(() => this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['auto-learning-state-v1', JSON.stringify(state)]));
  }

  getCodexMemorySyncState<T>(): T | undefined {
    return this.db.rows<T>('SELECT value FROM settings WHERE key = ?', ['codex-memory-sync-state-v1'])[0];
  }

  saveCodexMemorySyncState<T>(state: T): void {
    this.db.transaction(() => this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['codex-memory-sync-state-v1', JSON.stringify(state)]));
  }

  saveMemory(memory: Memory): void {
    const value: Memory = { id: memory.id, title: memory.title, content: memory.content, createdAt: memory.createdAt };
    if (memory.source === 'session') value.source = 'session';
    if (memory.sessionId) value.sessionId = memory.sessionId;
    if (memory.projectId) value.projectId = memory.projectId;
    if (memory.sourceEventId) value.sourceEventId = memory.sourceEventId;
    if (memory.scope) value.scope = memory.scope;
    if (memory.category) value.category = memory.category;
    if (memory.status) value.status = memory.status;
    if (memory.memorySource) value.memorySource = memory.memorySource;
    if (memory.confidence !== undefined) value.confidence = memory.confidence;
    if (memory.tags) value.tags = memory.tags.slice(0, 20);
    if (memory.evidence) value.evidence = memory.evidence.slice(-10);
    if (memory.updatedAt) value.updatedAt = memory.updatedAt;
    if (memory.supersedesMemoryId) value.supersedesMemoryId = memory.supersedesMemoryId;
    if (memory.reviewReason) value.reviewReason = memory.reviewReason;
    this.db.transaction(() => {
      this.db.run('INSERT INTO memories(id, created_at, value) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at, value=excluded.value', [value.id, value.createdAt, JSON.stringify(value)]);
      if (!value.status || value.status === 'active') {
        upsertContextFts(this.db, { itemKey: value.id, kind: 'memory', projectId: value.projectId, sourceId: value.id, title: value.title, body: value.content });
      } else {
        deleteContextFtsByKey(this.db, value.id, 'memory');
      }
    });
    this.memoriesCache = null;
  }

  deleteMemory(id: string): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM memories WHERE id = ?', [id]);
      deleteContextFtsByKey(this.db, id, 'memory');
    });
    this.memoriesCache = null;
  }
}
