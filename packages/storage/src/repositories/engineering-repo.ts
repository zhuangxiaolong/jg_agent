import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  applyTaskLifecycleTransition,
  assertTaskGraph,
  assertTaskSafeMetadata,
  executionStatusOf,
  legacyTaskStatus,
  taskContentHash,
  taskDependenciesSatisfied,
  validateTaskContract,
  validateTaskEvidence,
  verifyTaskLifecycleEventChain,
} from '../../../agent-orchestrator/src';
import type {
  TaskAuditAppend,
  TaskAuditSnapshot,
  TaskContract,
  TaskContractRecord,
  TaskEvidenceRecord,
  TaskLifecycleEvent,
  TaskLifecycleTransition,
  VerificationExecutionRecord,
} from '../../../domain/src/engineering';
import type { ExpertCollaborationPlan } from '../../../domain/src/expert-collaboration';
import type {
  AgentRunCheckpoint,
  AgentRunEvent,
  AgentRunRecord,
  AgentRunStatus,
  AgentTask,
  AgentTaskEvent,
  ImpactReport,
  ReviewFinding,
  ReviewRun,
  RuntimeCapabilityCertification,
  RuntimeKind,
  Session,
  TaskCheckpoint,
  TaskPlan,
  TaskPlanStep,
} from '../../../domain/src/index';
import type { StorageDb } from '../db';
import { indexTaskEvidence, indexVerification } from '../evidence';
import { EMPTY_TASK_EVENT_HASH, iterationValue, normalizeSession } from '../validators';

export class EngineeringRepository {
  constructor(private readonly db: StorageDb) {}

  private getSession(id: string): Session | undefined {
    const session = this.db.rows<Session>('SELECT value FROM sessions WHERE id = ?', [id])[0];
    return session ? normalizeSession(session) : undefined;
  }

  listAgentTasks(sessionId?: string, orchestrationId?: string): AgentTask[] {
    if (sessionId === undefined && orchestrationId !== undefined) throw new Error('按运行分组查询任务时必须指定会话');
    if (orchestrationId !== undefined) return this.db.rows<AgentTask>('SELECT value FROM agent_tasks WHERE session_id = ? AND orchestration_id = ? ORDER BY created_at, id', [sessionId!, orchestrationId]);
    return sessionId === undefined
      ? this.db.rows<AgentTask>('SELECT value FROM agent_tasks ORDER BY created_at, id')
      : this.db.rows<AgentTask>('SELECT value FROM agent_tasks WHERE session_id = ? ORDER BY created_at, id', [sessionId]);
  }

  writeAgentTask(task: AgentTask): void {
    this.db.run(`INSERT INTO agent_tasks(id, session_id, project_id, status, created_at, orchestration_id, value)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, status = excluded.status, orchestration_id = excluded.orchestration_id, value = excluded.value`,
      [task.id, task.sessionId, task.projectId ?? null, task.status, task.createdAt, task.orchestrationId ?? null, JSON.stringify(task)]);
  }

  listRuntimeCapabilityCertifications(scope?: { runtimeKind?: RuntimeKind; providerId?: string; modelId?: string; wireApi?: string }): RuntimeCapabilityCertification[] {
    const rows = this.db.rows<RuntimeCapabilityCertification>('SELECT value FROM runtime_capability_certifications ORDER BY tested_at DESC');
    return rows.filter(item => (!scope?.runtimeKind || item.runtimeKind === scope.runtimeKind) && (!scope?.providerId || item.providerId === scope.providerId) && (!scope?.modelId || item.modelId === scope.modelId) && (!scope?.wireApi || item.wireApi === scope.wireApi));
  }

  saveRuntimeCapabilityCertification(certification: RuntimeCapabilityCertification): void {
    const capabilities = ['tool_permission_interception', 'model_request_interception', 'independent_agent_context', 'event_stream'];
    const statuses = ['passed', 'failed', 'not_run', 'unsupported', 'unknown'];
    if (!['codex', 'jinggong'].includes(certification.runtimeKind) || !certification.runtimeVersion || certification.runtimeVersion.length > 120 || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(certification.providerId) || !/^[A-Za-z0-9._:/-]{1,160}$/.test(certification.modelId) || !/^[a-z0-9_:-]{1,80}$/.test(certification.wireApi) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(certification.testSuiteVersion) || !capabilities.includes(certification.capability) || !statuses.includes(certification.testStatus) || !/^[A-Za-z0-9_-]{1,128}$/.test(certification.testRunId) || Number.isNaN(Date.parse(certification.testedAt)) || !certification.evidenceRef?.trim() || certification.evidenceRef.length > 500 || (certification.notes?.length ?? 0) > 2000) throw new Error('Runtime 能力认证记录无效');
    const id = createHash('sha256').update([certification.runtimeKind, certification.runtimeVersion, certification.providerId, certification.modelId, certification.wireApi, certification.capability].join('\0')).digest('hex');
    this.db.transaction(() => this.db.run(`INSERT INTO runtime_capability_certifications(id, runtime_kind, provider_id, model_id, wire_api, capability, tested_at, value)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET tested_at = excluded.tested_at, value = excluded.value`, [id, certification.runtimeKind, certification.providerId, certification.modelId, certification.wireApi, certification.capability, certification.testedAt, JSON.stringify(certification)]));
  }

  beginOrchestrationToolCall(input: { sessionId: string; orchestrationId: string; toolCallId: string; toolName: string; requestHash: string }): { state: 'started' | 'completed' | 'unknown_outcome'; result?: Record<string, unknown> } {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(input.sessionId) || !/^[A-Za-z0-9_-]{1,128}$/.test(input.orchestrationId) || !input.toolCallId || input.toolCallId.length > 128 || !/^platform_[a-z0-9_]{1,60}$/.test(input.toolName) || !/^[a-f0-9]{64}$/i.test(input.requestHash)) throw new Error('编排工具调用标识无效');
    let outcome: { state: 'started' | 'completed' | 'unknown_outcome'; result?: Record<string, unknown> } = { state: 'started' };
    this.db.transaction(() => {
      const row = this.db.records<{ tool_name: string; request_hash: string; state: string; result_json?: string }>('SELECT tool_name, request_hash, state, result_json FROM orchestration_tool_calls WHERE session_id = ? AND orchestration_id = ? AND tool_call_id = ?', [input.sessionId, input.orchestrationId, input.toolCallId])[0];
      const now = new Date().toISOString();
      if (!row) {
        this.db.run('INSERT INTO orchestration_tool_calls(session_id, orchestration_id, tool_call_id, tool_name, request_hash, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [input.sessionId, input.orchestrationId, input.toolCallId, input.toolName, input.requestHash.toLowerCase(), 'started', now, now]);
        return;
      }
      if (row.tool_name !== input.toolName || row.request_hash !== input.requestHash.toLowerCase()) throw new Error('工具调用 ID 已被不同请求占用');
      if (row.state === 'completed' && row.result_json) {
        const parsed: unknown = JSON.parse(row.result_json);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('工具调用缓存结果损坏');
        outcome = { state: 'completed', result: parsed as Record<string, unknown> };
        return;
      }
      if (row.state === 'started') this.db.run("UPDATE orchestration_tool_calls SET state = 'unknown_outcome', updated_at = ? WHERE session_id = ? AND orchestration_id = ? AND tool_call_id = ?", [now, input.sessionId, input.orchestrationId, input.toolCallId]);
      outcome = { state: 'unknown_outcome' };
    });
    return outcome;
  }

  completeOrchestrationToolCall(input: { sessionId: string; orchestrationId: string; toolCallId: string; requestHash: string; result: Record<string, unknown> }): void {
    const serialized = JSON.stringify(input.result);
    if (serialized.length > 262144) throw new Error('编排工具结果超出持久化限制');
    this.db.transaction(() => {
      this.db.run("UPDATE orchestration_tool_calls SET state = 'completed', result_json = ?, updated_at = ? WHERE session_id = ? AND orchestration_id = ? AND tool_call_id = ? AND request_hash = ? AND state = 'started'", [serialized, new Date().toISOString(), input.sessionId, input.orchestrationId, input.toolCallId, input.requestHash.toLowerCase()]);
      const row = this.db.records<{ state: string }>('SELECT state FROM orchestration_tool_calls WHERE session_id = ? AND orchestration_id = ? AND tool_call_id = ? AND request_hash = ?', [input.sessionId, input.orchestrationId, input.toolCallId, input.requestHash.toLowerCase()])[0];
      if (row?.state !== 'completed') throw new Error('工具调用状态已变化，结果标记为未知');
    });
  }

  markOrchestrationToolCallUnknown(input: { sessionId: string; orchestrationId: string; toolCallId: string; requestHash: string }): void {
    this.db.transaction(() => this.db.run("UPDATE orchestration_tool_calls SET state = 'unknown_outcome', updated_at = ? WHERE session_id = ? AND orchestration_id = ? AND tool_call_id = ? AND request_hash = ? AND state = 'started'", [new Date().toISOString(), input.sessionId, input.orchestrationId, input.toolCallId, input.requestHash.toLowerCase()]));
  }

  appendTaskLifecycleEvent(task: AgentTask, eventType: string, actor: string, inputPayload: Record<string, unknown>, correlationId: string = randomUUID()): TaskLifecycleEvent {
    const payload = { ...inputPayload, ...(task.contractVersion ? { contractVersion: task.contractVersion } : {}) };
    assertTaskSafeMetadata(payload);
    const previous = this.db.rows<TaskLifecycleEvent>('SELECT value FROM agent_task_lifecycle_events WHERE session_id = ? AND task_id = ? ORDER BY seq DESC LIMIT 1', [task.sessionId, task.id])[0];
    const unsigned = {
      id: randomUUID(), taskId: task.id, sessionId: task.sessionId, projectId: task.projectId, runtimeKind: task.runtimeKind,
      eventType, aggregateVersion: task.stateVersion ?? 0, actor, createdAt: new Date().toISOString(), correlationId, payload,
      previousHash: previous?.contentHash ?? EMPTY_TASK_EVENT_HASH,
    };
    const event: TaskLifecycleEvent = { ...unsigned, contentHash: taskContentHash(unsigned) };
    this.db.run('INSERT INTO agent_task_lifecycle_events(id, task_id, session_id, aggregate_version, previous_hash, content_hash, created_at, value) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [event.id, event.taskId, event.sessionId, event.aggregateVersion, event.previousHash, event.contentHash, event.createdAt, JSON.stringify(event)]);
    return event;
  }

  getAgentTaskContractVersions(sessionId: string, taskId: string): TaskContractRecord[] {
    return this.db.rows<TaskContractRecord>('SELECT value FROM agent_task_contracts WHERE session_id = ? AND task_id = ? ORDER BY version', [sessionId, taskId]);
  }

  listTaskLifecycleEvents(sessionId: string, taskId: string): TaskLifecycleEvent[] {
    const events = this.db.rows<TaskLifecycleEvent>('SELECT value FROM agent_task_lifecycle_events WHERE session_id = ? AND task_id = ? ORDER BY seq', [sessionId, taskId]);
    if (!verifyTaskLifecycleEventChain(events)) throw new Error('任务生命周期审计链校验失败，请保留数据库并检查备份');
    return events;
  }

  listTaskEvidence(sessionId: string, taskId: string): TaskEvidenceRecord[] {
    return this.db.rows<TaskEvidenceRecord>('SELECT value FROM agent_task_evidence WHERE session_id = ? AND task_id = ? ORDER BY created_at, id', [sessionId, taskId]);
  }

  getTaskAuditSnapshot(sessionId: string, taskId: string): TaskAuditSnapshot {
    const task = this.listAgentTasks(sessionId).find(item => item.id === taskId);
    if (!task?.contractVersion) throw new Error('审计快照需要已有任务契约');
    const events = this.listTaskLifecycleEvents(sessionId, taskId);
    const toolEvents = events.filter(event => event.eventType.startsWith('tool.'));
    const pending = new Map<string, TaskLifecycleEvent>();
    const final = new Set(['tool.completed', 'tool.succeeded', 'tool.failed', 'tool.denied', 'tool.cancelled', 'tool.unknown_outcome']);
    for (const event of toolEvents) {
      const key = String(event.payload.callId ?? event.payload.toolCallId ?? event.correlationId);
      if (event.eventType === 'tool.started') pending.set(key, event);
      else if (final.has(event.eventType)) pending.delete(key);
    }
    const active = events.filter(event => event.payload.contractVersion === task.contractVersion);
    return { taskId, sessionId, contractVersion: task.contractVersion, stateVersion: task.stateVersion ?? 0, events, toolEvents, pendingToolCalls: [...pending.values()], approvals: active.filter(event => event.eventType.startsWith('approval.')), budgetEvents: events.filter(event => event.eventType.startsWith('budget.') || event.eventType.startsWith('model.')) };
  }

  appendTaskAuditEvent(sessionId: string, taskId: string, input: TaskAuditAppend): TaskLifecycleEvent {
    const task = this.listAgentTasks(sessionId).find(item => item.id === taskId);
    if (!task?.contractVersion) throw new Error('追加工程审计需要已有任务契约');
    if (!input || !/^(?:tool|approval|budget|model|runtime|context|governance|workspace)\.[a-z][a-z0-9_]{0,63}$/.test(input.eventType) || typeof input.actor !== 'string' || !input.actor.trim() || input.actor.length > 128 || /[\x00-\x1f\x7f]/.test(input.actor) || !input.payload || typeof input.payload !== 'object' || Array.isArray(input.payload)) throw new Error('工程审计元数据无效');
    const correlationId = input.correlationId ?? String(input.payload.callId ?? input.payload.toolCallId ?? randomUUID());
    if (!/^[A-Za-z0-9._:-]{1,160}$/.test(correlationId) || input.payload.contractVersion !== undefined && input.payload.contractVersion !== task.contractVersion) throw new Error('审计关联标识或契约版本无效');
    if (input.eventType.startsWith('tool.')) {
      const allowed = new Set(['callId', 'toolCallId', 'toolName', 'tool', 'argumentsHash', 'argsHash', 'resultHash', 'idempotencyKeyHash', 'outcome', 'reason', 'reasonCode', 'status', 'durationMs', 'exitCode', 'approvalId', 'budgetReservationId', 'contractVersion', 'startedEventId', 'startedContractVersion', 'effect', 'requestId']);
      if (Object.entries(input.payload).some(([key, value]) => !allowed.has(key) || value !== null && !['string', 'number', 'boolean', 'undefined'].includes(typeof value) || typeof value === 'string' && value.length > 4000)) throw new Error('工具审计只能写摘要与Hash，不能持久化原始参数或结果');
      for (const key of ['argumentsHash', 'argsHash', 'resultHash', 'idempotencyKeyHash']) if (input.payload[key] !== undefined && !/^[a-f0-9]{64}$/i.test(String(input.payload[key]))) throw new Error('工具审计 Hash 无效');
      if (input.eventType === 'tool.started' && (typeof (input.payload.toolName ?? input.payload.tool) !== 'string' || !String(input.payload.toolName ?? input.payload.tool).trim() || !/^[a-f0-9]{64}$/i.test(String(input.payload.argumentsHash ?? input.payload.argsHash ?? '')))) throw new Error('工具开始审计必须包含工具名称和参数Hash');
      if (input.eventType === 'tool.started' && this.getTaskAuditSnapshot(sessionId, taskId).toolEvents.some(event => event.eventType === 'tool.started' && String(event.payload.callId ?? event.payload.toolCallId ?? event.correlationId) === String(input.payload.callId ?? input.payload.toolCallId ?? correlationId))) throw new Error('工具调用标识已经开始执行，不能重复登记或重放');
    }
    assertTaskSafeMetadata(input);
    const next = { ...task, stateVersion: (task.stateVersion ?? 0) + 1, updatedAt: new Date().toISOString() };
    let event: TaskLifecycleEvent | undefined;
    this.db.transaction(() => {
      this.writeAgentTask(next);
      event = this.appendTaskLifecycleEvent(next, input.eventType, input.actor, input.payload, correlationId);
    });
    return event!;
  }

  registerVerificationExecution(record: VerificationExecutionRecord): VerificationExecutionRecord {
    const session = this.getSession(record.sessionId);
    if (!session || session.projectId !== record.projectId || !/^[A-Za-z0-9_-]{1,128}$/.test(record.runId) || !/^[a-f0-9]{64}$/i.test(record.recordHash) || !/^[a-f0-9]{64}$/i.test(record.manifestHash) || Number.isNaN(Date.parse(record.createdAt))) throw new Error('真实验证执行索引无效或会话项目不一致');
    assertTaskSafeMetadata(record);
    const existing = this.db.rows<VerificationExecutionRecord>('SELECT value FROM verification_executions WHERE run_id = ?', [record.runId])[0];
    if (existing) {
      if (taskContentHash(existing) !== taskContentHash(record)) throw new Error('验证执行索引已登记且内容不同，不能覆盖');
      return existing;
    }
    const value = JSON.parse(JSON.stringify(record)) as VerificationExecutionRecord;
    this.db.transaction(() => {
      this.db.run('INSERT INTO verification_executions(run_id, session_id, project_id, record_hash, manifest_hash, created_at, value) VALUES (?, ?, ?, ?, ?, ?, ?)', [value.runId, value.sessionId, value.projectId ?? null, value.recordHash, value.manifestHash, value.createdAt, JSON.stringify(value)]);
      indexVerification(this.db, value);
    });
    return value;
  }

  getVerificationExecution(sessionId: string, runId: string): VerificationExecutionRecord | undefined {
    return this.db.rows<VerificationExecutionRecord>('SELECT value FROM verification_executions WHERE session_id = ? AND run_id = ?', [sessionId, runId])[0];
  }

  saveAgentTaskContract(task: AgentTask, contractInput: TaskContract, expectedContractVersion: number, actor: string): TaskContractRecord {
    const contract = validateTaskContract(contractInput);
    const session = this.getSession(task.sessionId);
    const current = this.listAgentTasks().find(item => item.id === task.id);
    const versions = this.getAgentTaskContractVersions(task.sessionId, task.id);
    const latest = versions.at(-1);
    if (!current && this.db.rows<TaskLifecycleEvent>('SELECT value FROM agent_task_lifecycle_events WHERE task_id = ? LIMIT 1', [task.id]).length) throw new Error('历史任务 ID 不可重用，请创建新任务');
    if (!session || task.projectId !== session.projectId || current && current.sessionId !== task.sessionId) throw new Error('任务契约必须绑定当前会话和项目');
    if (!Number.isSafeInteger(expectedContractVersion) || expectedContractVersion < 0 || (latest?.version ?? 0) !== expectedContractVersion || contract.contractVersion !== expectedContractVersion + 1) throw new Error('任务契约版本已变化，请刷新后重试');
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 128 || contract.createdBy !== actor) throw new Error('契约创建者必须与操作者一致');
    if (contract.taskId !== task.id || contract.sessionId !== task.sessionId || contract.projectId !== task.projectId || contract.runtimeKind !== (task.runtimeKind ?? 'codex') || contract.parentTaskId !== task.parentTaskId || contract.title !== task.name || contract.description !== task.description) throw new Error('任务契约与任务快照不一致');
    if (taskContentHash(contract.dependencies.map(item => item.taskId).sort()) !== taskContentHash([...task.dependencyIds].sort())) throw new Error('契约依赖与任务图不一致');
    if ((contract.workspacePolicy === 'isolated_worktree') !== (task.workspaceMode === 'worktree')) throw new Error('任务契约与工作区模式不一致');
    if (executionStatusOf(current ?? task) === 'RUNNING') throw new Error('运行中的任务不能修改契约');
    if (current && (task.stateVersion ?? 0) !== (current.stateVersion ?? 0)) throw new Error('任务状态版本已变化，请刷新后重试');
    const executionStatus = executionStatusOf(current ?? task);
    const next: AgentTask = {
      ...(current ?? task), name: task.name, description: task.description, dependencyIds: [...task.dependencyIds], contractVersion: contract.contractVersion,
      executionStatus, status: legacyTaskStatus(executionStatus), verificationStatus: 'NOT_STARTED', acceptanceStatus: 'NOT_SUBMITTED', evidenceIds: [], acceptance: undefined,
      verificationReason: undefined, acceptanceReason: undefined, stateVersion: (current?.stateVersion ?? 0) + 1, updatedAt: new Date().toISOString(),
      dependencyConditions: Object.fromEntries(contract.dependencies.map(item => [item.taskId, item.condition])),
      maxAttempts: contract.budgetPolicy.maxRetriesPerTask + 1, timeoutMs: contract.budgetPolicy.maxRuntimeMinutes * 60000,
    };
    const graph = this.listAgentTasks(task.sessionId).filter(item => item.id !== task.id).concat(next);
    assertTaskGraph(graph);
    const record: TaskContractRecord = { taskId: task.id, sessionId: task.sessionId, version: contract.contractVersion, contract, contentHash: taskContentHash(contract), createdBy: actor, createdAt: contract.createdAt };
    this.db.transaction(() => {
      this.writeAgentTask(next);
      this.db.run('INSERT INTO agent_task_contracts(task_id, session_id, version, content_hash, created_at, value) VALUES (?, ?, ?, ?, ?, ?)', [record.taskId, record.sessionId, record.version, record.contentHash, record.createdAt, JSON.stringify(record)]);
      this.appendTaskLifecycleEvent(next, latest ? 'contract.revised' : 'contract.created', actor, { contractVersion: record.version, contractHash: record.contentHash, previousContractHash: latest?.contentHash });
    });
    return record;
  }

  saveAgentTaskContracts(entries: Array<{ task: AgentTask; contract: TaskContract; expectedContractVersion: number }>, actor: string, plan?: ExpertCollaborationPlan): TaskContractRecord[] {
    if (!entries.length) return [];
    const ids = new Set<string>();
    const prepared = entries.map(({ task, contract: contractInput, expectedContractVersion }) => {
      if (ids.has(task.id)) throw new Error('专家计划包含重复任务 ID');
      ids.add(task.id);
      const contract = validateTaskContract(contractInput);
      const session = this.getSession(task.sessionId);
      const current = this.listAgentTasks().find(item => item.id === task.id);
      const latest = this.getAgentTaskContractVersions(task.sessionId, task.id).at(-1);
      if (!session || task.projectId !== session.projectId || current || latest || !Number.isSafeInteger(expectedContractVersion) || expectedContractVersion !== 0 || contract.contractVersion !== 1) throw new Error('专家任务创建状态已变化，请重新加载计划');
      if (actor !== contract.createdBy || contract.taskId !== task.id || contract.sessionId !== task.sessionId || contract.projectId !== task.projectId || contract.runtimeKind !== (task.runtimeKind ?? 'codex') || contract.title !== task.name || contract.description !== task.description) throw new Error('专家任务契约与任务快照不一致');
      if (taskContentHash(contract.dependencies.map(item => item.taskId).sort()) !== taskContentHash([...task.dependencyIds].sort()) || (contract.workspacePolicy === 'isolated_worktree') !== (task.workspaceMode === 'worktree')) throw new Error('专家任务契约与任务依赖或工作区模式不一致');
      const next: AgentTask = { ...task, contractVersion: 1, executionStatus: executionStatusOf(task), verificationStatus: 'NOT_STARTED', acceptanceStatus: 'NOT_SUBMITTED', evidenceIds: [], stateVersion: 1, updatedAt: new Date().toISOString(), dependencyConditions: Object.fromEntries(contract.dependencies.map(item => [item.taskId, item.condition])), maxAttempts: contract.budgetPolicy.maxRetriesPerTask + 1, timeoutMs: contract.budgetPolicy.maxRuntimeMinutes * 60000 };
      const record: TaskContractRecord = { taskId: task.id, sessionId: task.sessionId, version: 1, contract, contentHash: taskContentHash(contract), createdBy: actor, createdAt: contract.createdAt };
      return { next, record };
    });
    const sessionIds = new Set(prepared.map(item => item.next.sessionId));
    for (const sessionId of sessionIds) assertTaskGraph(this.listAgentTasks(sessionId).concat(prepared.filter(item => item.next.sessionId === sessionId).map(item => item.next)));
    if (plan && (plan.status !== 'executing' || plan.tasks.length !== prepared.length || plan.tasks.some(spec => !spec.agentTaskId || !prepared.some(item => item.next.id === spec.agentTaskId && item.next.expertPlanId === plan.id && item.next.sessionId === plan.sessionId)))) throw new Error('专家协作计划与待创建的任务组不一致');
    this.db.transaction(() => {
      for (const { next, record } of prepared) {
        this.writeAgentTask(next);
        this.db.run('INSERT INTO agent_task_contracts(task_id, session_id, version, content_hash, created_at, value) VALUES (?, ?, ?, ?, ?, ?)', [record.taskId, record.sessionId, record.version, record.contentHash, record.createdAt, JSON.stringify(record)]);
        this.appendTaskLifecycleEvent(next, 'contract.created', actor, { contractVersion: record.version, contractHash: record.contentHash });
      }
      if (plan) this.db.run('INSERT INTO expert_collaboration_plans(id,session_id,project_id,status,created_at,updated_at,value) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at,value=excluded.value', [plan.id, plan.sessionId, plan.projectId ?? null, plan.status, plan.createdAt, plan.updatedAt, JSON.stringify(plan)]);
    });
    return prepared.map(item => item.record);
  }

  transitionTaskLifecycle(input: TaskLifecycleTransition): AgentTask {
    const current = this.listAgentTasks(input.sessionId).find(item => item.id === input.taskId);
    if (!current) throw new Error('子 Agent 任务不存在');
    const next = applyTaskLifecycleTransition(current, input, this.listTaskEvidence(input.sessionId, input.taskId));
    if (input.dimension === 'execution' && ['READY', 'RUNNING'].includes(input.to) && !taskDependenciesSatisfied(next, this.listAgentTasks(input.sessionId))) throw new Error('任务的完成、验证或验收依赖尚未满足');
    this.db.transaction(() => {
      this.writeAgentTask(next);
      this.appendTaskLifecycleEvent(next, `${input.dimension}.${input.to.toLowerCase()}`, input.actor, { from: input.dimension === 'execution' ? executionStatusOf(current) : input.dimension === 'verification' ? current.verificationStatus : current.acceptanceStatus, to: input.to, reason: input.reason, evidenceIds: input.evidenceIds, acceptance: input.acceptance });
    });
    return next;
  }

  appendTaskEvidence(sessionId: string, taskId: string, recordInput: TaskEvidenceRecord): TaskEvidenceRecord {
    const task = this.listAgentTasks(sessionId).find(item => item.id === taskId);
    const record = validateTaskEvidence({ ...recordInput, contractVersion: recordInput.contractVersion ?? task?.contractVersion });
    if (!task?.contractVersion || record.sessionId !== sessionId || record.taskId !== taskId || record.projectId !== task.projectId) throw new Error('证据必须绑定已有契约的当前任务、会话和项目');
    if (record.contractVersion !== task.contractVersion) throw new Error('证据契约版本已变化，请重新验证当前契约');
    const existing = this.db.rows<TaskEvidenceRecord>('SELECT value FROM agent_task_evidence WHERE id = ?', [record.id])[0];
    if (existing) {
      if (taskContentHash(existing) !== taskContentHash(record)) throw new Error('证据 ID 已存在且内容不一致，不能覆盖');
      return existing;
    }
    const next: AgentTask = { ...task, stateVersion: (task.stateVersion ?? 0) + 1, updatedAt: new Date().toISOString() };
    this.db.transaction(() => {
      this.db.run('INSERT INTO agent_task_evidence(id, task_id, session_id, content_hash, created_at, value) VALUES (?, ?, ?, ?, ?, ?)', [record.id, taskId, sessionId, taskContentHash(record), record.createdAt, JSON.stringify(record)]);
      indexTaskEvidence(this.db, record);
      this.writeAgentTask(next);
      this.appendTaskLifecycleEvent(next, 'evidence.collected', 'platform', { evidenceId: record.id, contentHash: record.contentHash, evidenceType: record.evidenceType, source: record.source, status: record.status });
    });
    return record;
  }

  bindTaskWorkspace(sessionId: string, taskId: string, expectedStateVersion: number, workspacePath: string, mapping: Record<string, unknown>): AgentTask {
    const task = this.listAgentTasks(sessionId).find(item => item.id === taskId);
    const contract = this.getAgentTaskContractVersions(sessionId, taskId).at(-1)?.contract;
    if (!task?.contractVersion || task.workspaceMode !== 'worktree' || !contract || contract.contractVersion !== task.contractVersion || contract.workspacePolicy !== 'isolated_worktree') throw new Error('工作区只能绑定已有隔离开发契约的任务');
    if (typeof workspacePath !== 'string' || !isAbsolute(workspacePath) || workspacePath.length > 4000 || workspacePath.includes('\0') || !mapping || typeof mapping !== 'object' || Array.isArray(mapping) || mapping.taskId !== taskId || mapping.sessionId !== sessionId || mapping.projectId !== task.projectId || mapping.path !== workspacePath) throw new Error('工作区映射必须与当前任务、会话、项目和绝对路径一致');
    assertTaskSafeMetadata(mapping);
    if (executionStatusOf(task) === 'RUNNING') throw new Error('运行中的任务不能重新绑定工作区');
    if (task.workspacePath && task.workspacePath !== workspacePath) throw new Error('任务已经绑定其他工作区，不能覆盖');
    const existing = this.listTaskLifecycleEvents(sessionId, taskId).find(event => event.eventType === 'workspace.created')?.payload.workspace;
    if (existing !== undefined) {
      if (taskContentHash(existing) !== taskContentHash(mapping) || task.workspacePath !== workspacePath) throw new Error('任务已有不可变工作区映射，不能覆盖');
      return task;
    }
    if (!Number.isSafeInteger(expectedStateVersion) || (task.stateVersion ?? 0) !== expectedStateVersion) throw new Error('任务状态版本已变化，请刷新后重试');
    const next: AgentTask = { ...task, workspacePath, stateVersion: (task.stateVersion ?? 0) + 1, updatedAt: new Date().toISOString() };
    this.db.transaction(() => {
      this.writeAgentTask(next);
      this.appendTaskLifecycleEvent(next, 'workspace.created', 'platform', { workspace: mapping });
    });
    return next;
  }

  finalizeTaskVerification(input: TaskLifecycleTransition): AgentTask {
    if (input.dimension !== 'verification' || !['PASSED', 'FAILED', 'PARTIAL', 'INCONCLUSIVE'].includes(input.to)) throw new Error('验证完成接口只接受真实验证终态');
    const current = this.listAgentTasks(input.sessionId).find(task => task.id === input.taskId);
    if (!current || (current.stateVersion ?? 0) !== input.expectedStateVersion) throw new Error('任务状态版本已变化，请刷新后重试');
    const evidence = this.listTaskEvidence(input.sessionId, input.taskId);
    const running = current.verificationStatus === 'RUNNING' ? current : applyTaskLifecycleTransition(current, { ...input, to: 'RUNNING', evidenceIds: undefined, reason: '平台开始复核真实验证证据' }, evidence);
    const completed = applyTaskLifecycleTransition(running, { ...input, expectedStateVersion: running.stateVersion ?? 0 }, evidence);
    this.db.transaction(() => {
      this.writeAgentTask(completed);
      if (running !== current) this.appendTaskLifecycleEvent(running, 'verification.running', input.actor, { from: current.verificationStatus ?? 'NOT_STARTED', to: 'RUNNING', reason: '平台开始复核真实验证证据' });
      this.appendTaskLifecycleEvent(completed, `verification.${input.to.toLowerCase()}`, input.actor, { from: 'RUNNING', to: input.to, evidenceIds: completed.evidenceIds, reason: input.reason });
    });
    return completed;
  }

  saveAgentTasksForSession(sessionId: string, tasks: AgentTask[]): void {
    const session = this.getSession(sessionId);
    if (!session) throw new Error('子 Agent 任务绑定的会话不存在');
    if (tasks.length > 100) throw new Error('单会话最多保存 100 个子 Agent 任务');
    const ids = new Set<string>();
    for (const task of tasks) {
      if (!task || task.sessionId !== sessionId || task.projectId !== session.projectId) throw new Error('子 Agent 任务必须绑定当前会话和项目');
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(task.id) || ids.has(task.id)) throw new Error('子 Agent 任务 ID 无效或重复');
      ids.add(task.id);
      if (!['PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED', 'WAITING', 'BLOCKED'].includes(task.status)) throw new Error('子 Agent 任务状态无效');
      if (!Array.isArray(task.dependencyIds) || task.dependencyIds.length > 100 || !task.dependencyIds.every(id => typeof id === 'string' && id !== task.id)) throw new Error('子 Agent 任务依赖无效');
    }
    assertTaskGraph(tasks);
    this.db.transaction(() => {
      const current = this.listAgentTasks(sessionId);
      const nextIds = new Set(tasks.map(task => task.id));
      for (const task of tasks) {
        const previous = current.find(item => item.id === task.id);
        const bound = this.listAgentTasks().find(item => item.id === task.id);
        if (bound && bound.sessionId !== sessionId) throw new Error('任务 ID 已绑定其他会话');
        if (!bound && this.db.rows<TaskLifecycleEvent>('SELECT value FROM agent_task_lifecycle_events WHERE task_id = ? LIMIT 1', [task.id]).length) throw new Error('历史任务 ID 不可重用，请创建新任务');
        if (task.contractVersion && !previous?.contractVersion) throw new Error('请通过任务契约接口创建工程任务');
        if (!previous?.contractVersion && (task.verificationStatus && task.verificationStatus !== 'NOT_STARTED' || task.acceptanceStatus && task.acceptanceStatus !== 'NOT_SUBMITTED' || task.evidenceIds?.length || task.acceptance)) throw new Error('历史任务没有任务契约，不能补造验证或验收结果');
        if (previous?.contractVersion) {
          const protectedKeys = ['contractVersion', 'verificationStatus', 'acceptanceStatus', 'evidenceIds', 'acceptance', 'verificationReason', 'acceptanceReason', 'dependencyConditions', 'orchestrationId', 'name', 'description', 'input', 'model', 'parentTaskId', 'dependencyIds', 'runtimeKind', 'workspaceMode', 'workspacePath', 'maxAttempts', 'timeoutMs'] as const;
          for (const key of protectedKeys) if (taskContentHash({ value: task[key] }) !== taskContentHash({ value: previous[key] })) throw new Error(`工程任务 ${key} 必须通过契约或状态接口修改`);
          if ((task.stateVersion ?? 0) !== (previous.stateVersion ?? 0)) throw new Error('任务状态版本已变化，请刷新后重试');
          if (task.status !== legacyTaskStatus(executionStatusOf(task))) throw new Error('任务兼容状态与执行状态不一致');
          if (executionStatusOf(task) !== executionStatusOf(previous)) {
            const next = applyTaskLifecycleTransition(previous, { sessionId, taskId: task.id, dimension: 'execution', to: executionStatusOf(task), expectedStateVersion: previous.stateVersion ?? 0, actor: 'platform', reason: task.error }, this.listTaskEvidence(sessionId, task.id));
            if (['READY', 'RUNNING'].includes(next.executionStatus!) && !taskDependenciesSatisfied(next, tasks)) throw new Error('任务的完成、验证或验收依赖尚未满足');
            this.writeAgentTask({ ...task, ...next, result: task.result, workspacePath: task.workspacePath });
            this.appendTaskLifecycleEvent(next, `execution.${next.executionStatus!.toLowerCase()}`, 'platform', { from: executionStatusOf(previous), to: next.executionStatus, reason: task.error });
          } else {
            if (task.attempt !== previous.attempt) throw new Error('任务尝试次数只能随执行状态迁移变更');
            this.writeAgentTask(task);
          }
        } else this.writeAgentTask(task);
      }
      for (const task of current) if (!nextIds.has(task.id)) this.db.run('DELETE FROM agent_tasks WHERE id = ? AND session_id = ?', [task.id, sessionId]);
    });
  }

  listAgentTaskEvents(sessionId: string, taskId: string): AgentTaskEvent[] {
    if (!this.listAgentTasks(sessionId).some(task => task.id === taskId)) throw new Error('子 Agent 任务不存在');
    return this.db.rows<AgentTaskEvent>('SELECT value FROM agent_task_events WHERE session_id = ? AND task_id = ? ORDER BY seq', [sessionId, taskId]);
  }

  appendAgentTaskEvent(event: AgentTaskEvent): void {
    if (!this.listAgentTasks(event.sessionId).some(task => task.id === event.taskId)) throw new Error('子 Agent 任务不存在');
    if (!event.id || !event.sessionId || !event.taskId || !['user', 'delta', 'message', 'tool', 'status', 'error', 'approval'].includes(event.type) || typeof event.text !== 'string' || event.text.length > 32000 || Number.isNaN(Date.parse(event.createdAt))) throw new Error('子 Agent 事件无效');
    this.db.transaction(() => {
      this.db.run('INSERT INTO agent_task_events(id, task_id, session_id, created_at, value) VALUES (?, ?, ?, ?, ?)', [event.id, event.taskId, event.sessionId, event.createdAt, JSON.stringify(event)]);
      this.db.run('DELETE FROM agent_task_events WHERE task_id = ? AND seq NOT IN (SELECT seq FROM agent_task_events WHERE task_id = ? ORDER BY seq DESC LIMIT 5000)', [event.taskId, event.taskId]);
    });
  }

  createAgentRun(run: AgentRunRecord): void {
    if (!this.getSession(run.sessionId)) throw new Error('运行记录绑定的会话不存在');
    if (!run.id || !run.sessionId || !run.workspacePath || !run.createdAt || !run.updatedAt) throw new Error('运行记录字段不完整');
    if (!['queued', 'preparing', 'running', 'waiting_tool', 'stopping', 'completed', 'failed', 'cancelled', 'interrupted', 'recovery_required'].includes(run.status)) throw new Error('运行记录状态无效');
    this.db.transaction(() => this.db.run('INSERT INTO agent_runs(id, session_id, project_id, status, created_at, updated_at, value) VALUES (?, ?, ?, ?, ?, ?, ?)', [run.id, run.sessionId, run.projectId ?? null, run.status, run.createdAt, run.updatedAt, JSON.stringify(run)]));
  }

  getAgentRun(id: string): AgentRunRecord | undefined {
    return this.db.rows<AgentRunRecord>('SELECT value FROM agent_runs WHERE id = ?', [id])[0];
  }

  listAgentRuns(sessionId?: string, limit = 100): AgentRunRecord[] {
    const bounded = Math.max(1, Math.min(500, Math.trunc(limit)));
    return sessionId
      ? this.db.rows<AgentRunRecord>('SELECT value FROM agent_runs WHERE session_id = ? ORDER BY created_at DESC LIMIT ?', [sessionId, bounded])
      : this.db.rows<AgentRunRecord>('SELECT value FROM agent_runs ORDER BY created_at DESC LIMIT ?', [bounded]);
  }

  updateAgentRun(run: AgentRunRecord): void {
    const current = this.getAgentRun(run.id);
    if (!current) throw new Error('运行记录不存在');
    if (current.sessionId !== run.sessionId) throw new Error('运行记录不能更换会话');
    if (!run.updatedAt || !['queued', 'preparing', 'running', 'waiting_tool', 'stopping', 'completed', 'failed', 'cancelled', 'interrupted', 'recovery_required'].includes(run.status)) throw new Error('运行记录状态无效');
    this.db.transaction(() => this.db.run('UPDATE agent_runs SET project_id = ?, status = ?, updated_at = ?, value = ? WHERE id = ?', [run.projectId ?? null, run.status, run.updatedAt, JSON.stringify(run), run.id]));
  }

  appendAgentRunEvent(event: AgentRunEvent): number {
    const run = this.getAgentRun(event.runId);
    if (!run || run.sessionId !== event.sessionId) throw new Error('运行事件绑定的运行记录不存在');
    if (!event.id || !event.summary || event.summary.length > 1000 || event.data && JSON.stringify(event.data).length > 12000) throw new Error('运行事件内容无效');
    this.db.transaction(() => this.db.run('INSERT OR IGNORE INTO agent_run_events(id, run_id, session_id, event_type, created_at, value) VALUES (?, ?, ?, ?, ?, ?)', [event.id, event.runId, event.sessionId, event.type, event.createdAt, JSON.stringify(event)]));
    const row = this.db.prepare('SELECT seq FROM agent_run_events WHERE id = ?').get(event.id) as { seq?: number } | undefined;
    return Number(row?.seq ?? 0);
  }

  listAgentRunEvents(runId: string): AgentRunEvent[] {
    return this.db.records<{ seq: number; value: string }>('SELECT seq, value FROM agent_run_events WHERE run_id = ? ORDER BY seq', [runId]).map(row => ({ ...JSON.parse(row.value) as AgentRunEvent, seq: Number(row.seq) }));
  }

  saveAgentRunCheckpoint(checkpoint: AgentRunCheckpoint): void {
    const run = this.getAgentRun(checkpoint.runId);
    if (!run || run.sessionId !== checkpoint.sessionId) throw new Error('运行检查点绑定的运行记录不存在');
    if (checkpoint.schemaVersion !== 1 || checkpoint.runId === '' || checkpoint.sessionId === '' || checkpoint.goal.length > 4000 || checkpoint.plan.length > 100 || checkpoint.completed.length > 100 || checkpoint.pending.length > 100 || checkpoint.validation.length > 100 || checkpoint.knownRisks.length > 100) throw new Error('运行检查点内容无效');
    this.db.transaction(() => this.db.run('INSERT INTO agent_run_checkpoints(id, run_id, session_id, created_at, value) VALUES (?, ?, ?, ?, ?)', [checkpoint.id, checkpoint.runId, checkpoint.sessionId, checkpoint.createdAt, JSON.stringify(checkpoint)]));
  }

  listAgentRunCheckpoints(runId: string): AgentRunCheckpoint[] {
    return this.db.rows<AgentRunCheckpoint>('SELECT value FROM agent_run_checkpoints WHERE run_id = ? ORDER BY created_at DESC', [runId]);
  }

  recoverUnfinishedAgentRuns(): AgentRunRecord[] {
    const active = this.db.rows<AgentRunRecord>("SELECT value FROM agent_runs WHERE status IN ('queued', 'preparing', 'running', 'waiting_tool', 'stopping')");
    if (!active.length) return [];
    const now = new Date().toISOString();
    const recovered = active.map(run => ({ ...run, status: 'interrupted' as AgentRunStatus, endedAt: now, heartbeatAt: now, updatedAt: now, recoveryReason: '应用退出时运行尚未结束，Runtime 存活状态未能确认，未自动重放。', failure: { class: 'unknown' as const, message: '应用退出时运行尚未结束，未自动重放。', recoverable: true, retryCount: run.retryCount, maxRetries: run.maxRetries } }));
    this.db.transaction(() => {
      for (const run of recovered) {
        this.db.run('UPDATE agent_runs SET status = ?, updated_at = ?, value = ? WHERE id = ?', [run.status, run.updatedAt, JSON.stringify(run), run.id]);
        const event: AgentRunEvent = { id: randomUUID(), runId: run.id, sessionId: run.sessionId, type: 'interrupted', status: run.status, createdAt: now, summary: run.recoveryReason! };
        this.db.run('INSERT INTO agent_run_events(id, run_id, session_id, event_type, created_at, value) VALUES (?, ?, ?, ?, ?, ?)', [event.id, event.runId, event.sessionId, event.type, event.createdAt, JSON.stringify(event)]);
      }
    });
    return recovered;
  }

  listTaskPlans(taskId?: string): TaskPlan[] {
    return taskId === undefined
      ? this.db.rows<TaskPlan>('SELECT value FROM task_plans ORDER BY created_at DESC, rowid DESC')
      : this.db.rows<TaskPlan>('SELECT value FROM task_plans WHERE task_id = ? ORDER BY revision DESC, created_at DESC', [taskId]);
  }

  saveTaskPlan(value: TaskPlan): void {
    const serialized = iterationValue(value);
    this.db.transaction(() => this.db.run('INSERT INTO task_plans(id, task_id, project_id, revision, status, created_at, value) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, value=excluded.value', [value.id, value.taskId, value.projectId ?? null, value.revision, value.status, value.createdAt, serialized]));
  }

  listTaskPlanSteps(planId: string): TaskPlanStep[] {
    return this.db.rows<TaskPlanStep>('SELECT value FROM task_plan_steps WHERE plan_id = ? ORDER BY step_order, id', [planId]);
  }

  saveTaskPlanStep(value: TaskPlanStep): void {
    const serialized = iterationValue(value);
    this.db.transaction(() => this.db.run('INSERT INTO task_plan_steps(id, plan_id, step_order, status, value) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET step_order=excluded.step_order, status=excluded.status, value=excluded.value', [value.id, value.planId, value.order, value.status, serialized]));
  }

  listTaskCheckpoints(taskId: string): TaskCheckpoint[] {
    return this.db.rows<TaskCheckpoint>('SELECT value FROM task_checkpoints WHERE task_id = ? ORDER BY created_at DESC, rowid DESC', [taskId]);
  }

  getTaskCheckpoint(id: string): TaskCheckpoint | undefined {
    return this.db.rows<TaskCheckpoint>('SELECT value FROM task_checkpoints WHERE id = ?', [id])[0];
  }

  saveTaskCheckpoint(value: TaskCheckpoint): void {
    const serialized = iterationValue(value);
    this.db.transaction(() => this.db.run('INSERT INTO task_checkpoints(id, task_id, plan_id, created_at, recovery_status, value) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET recovery_status=excluded.recovery_status, value=excluded.value', [value.id, value.taskId, value.planId, value.createdAt, value.recoveryStatus, serialized]));
  }

  listImpactReports(taskId?: string): ImpactReport[] {
    return taskId === undefined
      ? this.db.rows<ImpactReport>('SELECT value FROM impact_reports ORDER BY created_at DESC, rowid DESC')
      : this.db.rows<ImpactReport>('SELECT value FROM impact_reports WHERE task_id = ? ORDER BY created_at DESC, rowid DESC', [taskId]);
  }

  saveImpactReport(value: ImpactReport): void {
    const serialized = iterationValue(value);
    this.db.transaction(() => this.db.run('INSERT INTO impact_reports(id, task_id, project_id, status, created_at, value) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, value=excluded.value', [value.id, value.taskId, value.projectId ?? null, value.status, value.createdAt, serialized]));
  }

  listReviewRuns(taskId?: string): ReviewRun[] {
    return taskId === undefined
      ? this.db.rows<ReviewRun>('SELECT value FROM review_runs ORDER BY created_at DESC, rowid DESC')
      : this.db.rows<ReviewRun>('SELECT value FROM review_runs WHERE task_id = ? ORDER BY created_at DESC, rowid DESC', [taskId]);
  }

  saveReviewRun(value: ReviewRun): void {
    const serialized = iterationValue(value);
    this.db.transaction(() => this.db.run('INSERT INTO review_runs(id, task_id, project_id, diff_fingerprint, status, created_at, value) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, value=excluded.value', [value.id, value.taskId, value.projectId ?? null, value.diffFingerprint, value.status, value.createdAt, serialized]));
  }

  listReviewFindings(reviewRunId: string): ReviewFinding[] {
    return this.db.rows<ReviewFinding>('SELECT value FROM review_findings WHERE review_run_id = ? ORDER BY severity, rowid', [reviewRunId]);
  }

  saveReviewFinding(value: ReviewFinding): void {
    const serialized = iterationValue(value);
    this.db.transaction(() => this.db.run('INSERT INTO review_findings(id, review_run_id, fingerprint, severity, status, value) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, value=excluded.value', [value.id, value.reviewRunId, value.fingerprint, value.severity, value.status, serialized]));
  }
}
