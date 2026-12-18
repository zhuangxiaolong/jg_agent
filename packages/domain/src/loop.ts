import type { AgentTaskRole, RuntimeKind, WorkMode } from './index';

export type LoopNodeKind = 'agent' | 'script' | 'human_gate' | 'sub_loop';
export type LoopCategory = 'bugfix' | 'feature' | 'delivery' | 'frontend' | 'custom';
export type LoopRunStatus = 'pending' | 'running' | 'waiting_gate' | 'paused' | 'completed' | 'failed' | 'cancelled';
export type LoopNodeRunStatus = 'pending' | 'running' | 'waiting_gate' | 'succeeded' | 'failed' | 'rejected' | 'skipped' | 'cancelled';

export interface LoopNodeDefinition {
  id: string;
  title: string;
  kind: LoopNodeKind;
  description?: string;
  /** Agent 节点绑定的专家档案 ID（与专家中心共用）。 */
  expertId?: string;
  role?: AgentTaskRole;
  /** 支持 {{goal}}、{{prev_output}}、{{rework_feedback}}、{{project_name}}、{{jira_key}} 占位符。 */
  promptTemplate?: string;
  workspaceMode?: 'read' | 'worktree';
  /** 可为节点单独覆盖执行器与模型，实现“实现者与评审者分离”。 */
  runtimeKind?: RuntimeKind;
  providerId?: string;
  model?: string;
  /** Script 节点执行的本地命令（支持 auto-verify 自动识别构建/测试）。 */
  scriptCommand?: string;
  scriptTimeoutSec?: number;
  /** 人工关口节点的核对清单。 */
  gateChecklist?: string[];
  /** 子 LOOP 节点引用的模板 ID。 */
  subLoopTemplateId?: string;
  /** 人工关口驳回时允许打回的前置节点 ID 列表（为空时默认允许打回任意前置节点）。 */
  rejectTargetNodeIds?: string[];
}

export interface LoopTemplate {
  id: string;
  name: string;
  category: LoopCategory;
  description: string;
  builtin: boolean;
  version: number;
  workModes: WorkMode[];
  maxReworkRounds: number;
  nodes: LoopNodeDefinition[];
  createdAt: string;
  updatedAt: string;
}

export interface LoopTemplateInput {
  id?: string;
  name: string;
  category: LoopCategory;
  description: string;
  workModes: WorkMode[];
  maxReworkRounds?: number;
  nodes: LoopNodeDefinition[];
}

export interface LoopNodeToolTrace {
  id: string;
  toolName: string;
  summary: string;
  status: 'running' | 'completed' | 'failed';
  timestamp: string;
}

export interface LoopNodeArtifact {
  id: string;
  name: string;
  kind: 'markdown' | 'log' | 'diff' | 'report';
  content: string;
  createdAt: string;
}

export interface LoopGateDecisionRecord {
  action: 'approve' | 'reject';
  comment: string;
  targetNodeId?: string;
  reviewer: string;
  decidedAt: string;
}

export interface LoopNodeRun {
  id: string;
  runId: string;
  nodeId: string;
  nodeTitle: string;
  kind: LoopNodeKind;
  order: number;
  status: LoopNodeRunStatus;
  attempt: number;
  expertId?: string;
  runtimeKind?: RuntimeKind;
  model?: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  exitCode?: number | null;
  outputSummary?: string;
  logs: string[];
  toolTraces: LoopNodeToolTrace[];
  artifacts: LoopNodeArtifact[];
  error?: string;
  gateDecision?: LoopGateDecisionRecord;
}

export interface LoopRun {
  id: string;
  templateId: string;
  templateName: string;
  templateVersion: number;
  title: string;
  goal: string;
  workMode: WorkMode;
  projectId?: string;
  deliveryProjectId?: string;
  sessionId?: string;
  jiraKey?: string;
  /** 运行级覆盖脚本命令（按 nodeId 映射，如覆盖 verify 节点命令）。 */
  scriptOverrides?: Record<string, string>;
  /** 运行级默认执行器与模型（当节点未单独指定时生效）。 */
  runtimeKind?: RuntimeKind;
  providerId?: string;
  model?: string;
  status: LoopRunStatus;
  currentNodeId?: string;
  reworkCount: number;
  maxReworkRounds: number;
  lastFeedback?: string;
  nodes: LoopNodeRun[];
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}

export interface StartLoopRunInput {
  templateId: string;
  title?: string;
  goal: string;
  workMode: WorkMode;
  projectId?: string;
  deliveryProjectId?: string;
  sessionId?: string;
  jiraKey?: string;
  runtimeKind?: RuntimeKind;
  providerId?: string;
  model?: string;
  scriptOverrides?: Record<string, string>;
}

export interface ResolveLoopGateInput {
  runId: string;
  nodeId: string;
  action: 'approve' | 'reject';
  comment?: string;
  targetNodeId?: string;
  reviewer?: string;
}

export interface LoopGateItem {
  runId: string;
  runTitle: string;
  templateName: string;
  workMode: WorkMode;
  projectId?: string;
  jiraKey?: string;
  nodeId: string;
  nodeTitle: string;
  nodeOrder: number;
  waitingSince: string;
  checklist: string[];
  previousOutputs: Array<{
    nodeId: string;
    nodeTitle: string;
    outputSummary?: string;
    artifacts: LoopNodeArtifact[];
  }>;
  rejectTargets: Array<{ nodeId: string; nodeTitle: string }>;
}

export type LoopRunEvent =
  | { type: 'run-updated'; run: LoopRun }
  | { type: 'templates-updated' };

export interface LoopRunListFilter {
  projectId?: string;
  status?: LoopRunStatus;
  workMode?: WorkMode;
}

export interface LoopApi {
  listTemplates(): Promise<LoopTemplate[]>;
  cloneTemplate(id: string, name?: string): Promise<LoopTemplate>;
  saveTemplate(input: LoopTemplateInput): Promise<LoopTemplate>;
  deleteTemplate(id: string): Promise<void>;
  listRuns(filter?: LoopRunListFilter): Promise<LoopRun[]>;
  getRun(runId: string): Promise<LoopRun>;
  listPendingGates(): Promise<LoopGateItem[]>;
  startRun(input: StartLoopRunInput): Promise<LoopRun>;
  pauseRun(runId: string): Promise<LoopRun>;
  resumeRun(runId: string): Promise<LoopRun>;
  cancelRun(runId: string): Promise<LoopRun>;
  retryNode(runId: string, nodeId: string): Promise<LoopRun>;
  resolveGate(input: ResolveLoopGateInput): Promise<LoopRun>;
  onEvent(listener: (event: LoopRunEvent) => void): () => void;
}
