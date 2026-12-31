import type { AgentEvent, AgentTask, RuntimeKind, Session, SessionStatus, TaskPlan, TaskPlanStep } from '../../../../packages/domain/src';
import type { PerformanceSpan, PerformanceStage, PerformanceTrace } from '../../../../packages/performance/src/types';
import { compactToolEvent, engineText, hidesRuntimeToolEvents, toolPlatformText } from './branding';

export type MonitorStepStatus = 'running' | 'completed' | 'failed' | 'pending';

export interface MonitorStepItem {
  id: string;
  title: string;
  detail?: string;
  status: MonitorStepStatus;
}

export interface MonitorToolCallItem {
  id: string;
  name: string;
  detail?: string;
  stage?: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  durationMs?: number;
  createdAt: string;
}

export interface MonitorBackgroundItem {
  id: string;
  kind: 'agent-task' | 'session';
  title: string;
  subtitle: string;
  status: string;
}

export interface MonitorRetryNotice {
  count: number;
  max?: number;
  text: string;
  severity: 'info' | 'warn';
}

export interface ExecutionMonitorViewModel {
  state: 'running' | 'waiting-approval' | 'completed' | 'failed' | 'interrupted' | 'idle';
  hasActivity: boolean;
  currentTitle: string;
  currentSubtitle: string;
  progressPercent: number;
  completedSteps: number;
  totalSteps: number;
  stepSource: 'plan' | 'stages';
  steps: MonitorStepItem[];
  toolCalls: MonitorToolCallItem[];
  toolCallCount: number;
  elapsedMs?: number;
  elapsedLive: boolean;
  backgroundTasks: MonitorBackgroundItem[];
  retryNotice?: MonitorRetryNotice;
}

export interface ExecutionMonitorInput {
  session?: Session;
  running: boolean;
  status: SessionStatus;
  runtimeKind: RuntimeKind;
  sessionEvents: readonly AgentEvent[];
  trace?: PerformanceTrace;
  plans?: ReadonlyArray<{ plan: TaskPlan; steps: TaskPlanStep[] }>;
  agentTasks?: readonly AgentTask[];
  runningSessionIds?: ReadonlySet<string>;
  allSessions?: readonly Session[];
  latestWorkingInfo?: string;
  nowMs?: number;
}

const STAGE_LABELS: Record<PerformanceStage, string> = {
  'runtime.spawn': '引擎进程启动',
  'runtime.initialize': '引擎初始化',
  'workspace.index_check': '索引检查',
  'workspace.index_update': '增量索引',
  search: '代码搜索',
  'file.read': '文件读取',
  'context.retrieve': '片段检索',
  'context.build': '上下文组装',
  'context.memory_retrieve': '记忆检索',
  'context.project_retrieve': '项目事实检索',
  'context.skill_retrieve': 'Skill 检索',
  'context.dictionary_retrieve': '字典检索',
  'context.manual_retrieve': '操作手册检索',
  'context.cache_lookup': '上下文缓存',
  'context.budget_allocate': '预算分配',
  'skill.match': 'Skill 匹配',
  'skill.load': 'Skill 加载',
  'skill.resource_read': 'Skill 资源读取',
  'model.queue': '模型排队',
  'model.first_token': '首个响应',
  'model.response': '模型响应',
  'tool.queue': '工具排队',
  'tool.execute': '工具执行',
  'command.execute': '命令执行',
  'test.execute': '构建 / 测试',
  retry: '重试',
  'task.finalize': '收尾',
};

const TOOL_SPANS = new Set<PerformanceStage>(['search', 'file.read', 'tool.execute', 'command.execute', 'test.execute']);

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'interrupted']);

function parseIsoMs(value?: string): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function formatElapsedClock(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '00:00';
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

export function formatCallDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 100) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.round((ms % 60000) / 1000);
  return `${minutes}m ${seconds}s`;
}

/** 为当前会话执行轮次生成稳定标识，同一轮内只自动弹出一次执行监控。 */
export function resolveExecutionMonitorRunKey(
  sessionId: string,
  running: boolean,
  sessionEvents: readonly AgentEvent[],
): string | undefined {
  if (!sessionId || !running) return undefined;
  for (let index = sessionEvents.length - 1; index >= 0; index -= 1) {
    const event = sessionEvents[index];
    if (event.type === 'user') return `${sessionId}:user:${event.id}`;
    if (event.type === 'status' && event.text === 'running') return `${sessionId}:run:${event.id}`;
  }
  return `${sessionId}:active`;
}

export function shouldAutoRevealExecutionMonitor(input: {
  sessionId: string;
  running: boolean;
  runKey?: string;
  lastRevealedRunKey?: string;
  browserOpen: boolean;
  showSettings: boolean;
}): boolean {
  if (!input.sessionId || !input.running || !input.runKey) return false;
  if (input.browserOpen || input.showSettings) return false;
  return input.runKey !== input.lastRevealedRunKey;
}

function currentTurnEvents(events: readonly AgentEvent[]): AgentEvent[] {
  let startIndex = 0;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index].type === 'user') {
      startIndex = index;
      break;
    }
  }
  return events.slice(startIndex);
}

function cleanToolTitle(raw: string): string {
  const text = toolPlatformText(compactToolEvent(raw) || raw).replace(/\s+/g, ' ').trim();
  const stripped = text
    .replace(/^(?:正在执行|执行命令|命令执行完成|已执行项目文件工具|已执行字典工具|Antigravity 工具|Antigravity 子 Agent)[:：]\s*/u, '')
    .trim();
  const candidate = stripped || text || '工具调用';
  return candidate.length > 56 ? `${candidate.slice(0, 55)}…` : candidate;
}

function mapSpanStatus(status: PerformanceSpan['status']): MonitorToolCallItem['status'] {
  if (status === 'running') return 'running';
  if (status === 'failed') return 'failed';
  if (status === 'interrupted' || status === 'cancelled') return 'interrupted';
  return 'completed';
}

function extractToolCalls(
  turnEvents: readonly AgentEvent[],
  trace: PerformanceTrace | undefined,
  runtimeKind: RuntimeKind,
  running: boolean,
): MonitorToolCallItem[] {
  const spanItems: MonitorToolCallItem[] = [];
  if (trace?.spans.length) {
    const relevantSpans = trace.spans.filter(span => TOOL_SPANS.has(span.stage));
    for (const span of relevantSpans) {
      const label = span.operation.trim() || STAGE_LABELS[span.stage] || span.stage;
      spanItems.push({
        id: `span:${span.id}`,
        name: label.length > 56 ? `${label.slice(0, 55)}…` : label,
        detail: span.operation !== label ? span.operation : STAGE_LABELS[span.stage],
        stage: STAGE_LABELS[span.stage] ?? span.stage,
        status: mapSpanStatus(span.status),
        durationMs: span.durationMs,
        createdAt: span.startedAt,
      });
    }
  }

  if (spanItems.length > 0) {
    return spanItems.reverse();
  }

  if (hidesRuntimeToolEvents(runtimeKind)) return [];

  const eventItems: MonitorToolCallItem[] = [];
  const toolEvents = turnEvents.filter(event => event.type === 'tool');
  for (let index = 0; index < toolEvents.length; index += 1) {
    const event = toolEvents[index];
    const nextEvent = toolEvents[index + 1];
    const isLatest = index === toolEvents.length - 1;
    const isRunningEvent = running && isLatest && /^执行命令|正在/.test(event.text.trim());
    const isFailedEvent = /失败|拒绝|错误|error|failed/i.test(event.text);
    const startMs = parseIsoMs(event.createdAt);
    const nextMs = nextEvent ? parseIsoMs(nextEvent.createdAt) : undefined;
    const approxDurationMs = !isRunningEvent && startMs !== undefined && nextMs !== undefined && nextMs >= startMs
      ? nextMs - startMs
      : undefined;
    eventItems.push({
      id: `event:${event.id}`,
      name: cleanToolTitle(event.text),
      detail: toolPlatformText(event.text),
      status: isRunningEvent ? 'running' : isFailedEvent ? 'failed' : 'completed',
      durationMs: approxDurationMs,
      createdAt: event.createdAt,
    });
  }
  return eventItems.reverse();
}

function mapPlanStepStatus(status: TaskPlanStep['status']): MonitorStepStatus {
  if (status === 'running') return 'running';
  if (status === 'succeeded' || status === 'skipped') return 'completed';
  if (status === 'failed' || status === 'blocked') return 'failed';
  return 'pending';
}

function buildStageSteps(
  turnEvents: readonly AgentEvent[],
  trace: PerformanceTrace | undefined,
  toolCalls: readonly MonitorToolCallItem[],
  running: boolean,
  state: ExecutionMonitorViewModel['state'],
): MonitorStepItem[] {
  const hasPrepSpan = Boolean(trace?.spans.some(span =>
    span.stage.startsWith('runtime.') || span.stage.startsWith('context.') || span.stage.startsWith('workspace.') || span.stage.startsWith('skill.')
  ));
  const prepRunning = Boolean(trace?.spans.some(span =>
    span.status === 'running' && (span.stage.startsWith('runtime.') || span.stage.startsWith('context.') || span.stage.startsWith('workspace.') || span.stage.startsWith('skill.'))
  ));
  const hasDeltaOrMessage = turnEvents.some(event => (event.type === 'delta' || event.type === 'message') && event.text.trim().length > 0);
  const hasTool = toolCalls.length > 0 || (trace?.toolEvents ?? 0) > 0;
  const hasRunningTool = toolCalls.some(item => item.status === 'running');
  const hasFailedTool = toolCalls.some(item => item.status === 'failed');
  const isDone = !running && state === 'completed';
  const isFailed = !running && (state === 'failed' || state === 'interrupted');

  const steps: MonitorStepItem[] = [];

  const prepStatus: MonitorStepStatus = isDone || hasTool || hasDeltaOrMessage
    ? 'completed'
    : prepRunning
      ? 'running'
      : hasPrepSpan
        ? 'completed'
        : running
          ? 'running'
          : isFailed
            ? 'completed'
            : 'pending';
  steps.push({
    id: 'stage-prep',
    title: '环境与上下文准备',
    detail: trace?.context ? `已组装约 ${trace.context.estimatedTokens} Token 上下文` : undefined,
    status: prepStatus,
  });

  const modelStatus: MonitorStepStatus = isDone
    ? 'completed'
    : hasDeltaOrMessage || hasTool
      ? (running && !hasRunningTool && !hasDeltaOrMessage ? 'running' : 'completed')
      : running && prepStatus === 'completed'
        ? 'running'
        : isFailed
          ? 'failed'
          : 'pending';
  steps.push({
    id: 'stage-reason',
    title: '模型分析与任务推理',
    detail: trace?.firstVisibleResponseMs !== undefined ? `首响 ${formatCallDuration(trace.firstVisibleResponseMs)}` : undefined,
    status: modelStatus,
  });

  if (hasTool) {
    const toolStatus: MonitorStepStatus = hasRunningTool
      ? 'running'
      : isDone
        ? (hasFailedTool ? 'failed' : 'completed')
        : isFailed && hasFailedTool
          ? 'failed'
          : 'completed';
    steps.push({
      id: 'stage-tools',
      title: `工具调用与工作区操作（${toolCalls.length || trace?.toolEvents || 0}）`,
      status: toolStatus,
    });
  }

  const outputStatus: MonitorStepStatus = isDone
    ? 'completed'
    : isFailed
      ? 'failed'
      : running && hasDeltaOrMessage && !hasRunningTool
        ? 'running'
        : 'pending';
  steps.push({
    id: 'stage-output',
    title: '生成回复与结果收尾',
    status: outputStatus,
  });

  return steps;
}

function buildBackgroundTasks(
  session: Session | undefined,
  agentTasks: readonly AgentTask[] | undefined,
): MonitorBackgroundItem[] {
  if (!session) return [];
  const items: MonitorBackgroundItem[] = [];
  const activeTaskStatuses = new Set(['RUNNING', 'PENDING', 'WAITING']);
  for (const task of agentTasks ?? []) {
    // 执行监控严格按当前会话隔离，不混入其他会话或其他项目的后台任务。
    if (task.sessionId !== session.id) continue;
    if (!activeTaskStatuses.has(task.status)) continue;
    items.push({
      id: `task:${task.id}`,
      kind: 'agent-task',
      title: task.name || task.description || '子 Agent 任务',
      subtitle: task.role ? `子 Agent · ${task.role}` : '子 Agent 任务',
      status: task.status === 'RUNNING' ? '执行中' : task.status === 'WAITING' ? '等待依赖' : '排队中',
    });
  }
  return items;
}

function resolveElapsedMs(
  turnEvents: readonly AgentEvent[],
  trace: PerformanceTrace | undefined,
  running: boolean,
  nowMs: number,
): { elapsedMs?: number; elapsedLive: boolean } {
  if (running) {
    const traceStart = parseIsoMs(trace?.startedAt);
    if (trace?.status === 'running' && traceStart !== undefined) {
      return { elapsedMs: Math.max(0, nowMs - traceStart), elapsedLive: true };
    }
    const turnStart = parseIsoMs(turnEvents[0]?.createdAt);
    if (turnStart !== undefined) {
      return { elapsedMs: Math.max(0, nowMs - turnStart), elapsedLive: true };
    }
    if (trace?.totalDurationMs !== undefined) {
      return { elapsedMs: trace.totalDurationMs, elapsedLive: true };
    }
    return { elapsedMs: 0, elapsedLive: true };
  }
  if (trace?.totalDurationMs !== undefined) {
    return { elapsedMs: trace.totalDurationMs, elapsedLive: false };
  }
  const start = parseIsoMs(trace?.startedAt ?? turnEvents[0]?.createdAt);
  const end = parseIsoMs(trace?.endedAt ?? turnEvents[turnEvents.length - 1]?.createdAt);
  if (start !== undefined && end !== undefined && end >= start) {
    return { elapsedMs: end - start, elapsedLive: false };
  }
  return { elapsedMs: undefined, elapsedLive: false };
}

function resolveRetryNotice(turnEvents: readonly AgentEvent[], running: boolean): MonitorRetryNotice | undefined {
  if (!running) return undefined;
  let lastRetryIndex = -1;
  let lastRetryEvent: AgentEvent | undefined;
  for (let index = turnEvents.length - 1; index >= 0; index -= 1) {
    const event = turnEvents[index];
    if ((event.type === 'delta' || event.type === 'message') && event.text.trim().length > 0) {
      break;
    }
    if (event.type === 'tool' && /模型连接暂时中断|正在自动重试|Reconnecting\.\.\./i.test(event.text)) {
      lastRetryIndex = index;
      lastRetryEvent = event;
      break;
    }
  }
  if (!lastRetryEvent || lastRetryIndex < 0) return undefined;
  // 若重试事件之后已经有正常工具调用发生，说明已恢复推进，不再挂起重试告警。
  for (let index = lastRetryIndex + 1; index < turnEvents.length; index += 1) {
    const event = turnEvents[index];
    if (event.type === 'tool' && !/模型连接暂时中断|正在自动重试|Reconnecting\.\.\./i.test(event.text)) {
      return undefined;
    }
  }
  const match = /[（(](\d+)\s*\/\s*(\d+)[）)]|(\d+)\s*\/\s*(\d+)/.exec(lastRetryEvent.text);
  const count = match ? Number(match[1] ?? match[3]) : 1;
  const max = match ? Number(match[2] ?? match[4]) : undefined;
  const severity: MonitorRetryNotice['severity'] = count >= 2 ? 'warn' : 'info';
  const text = count >= 2
    ? `上游响应流连续中断 ${count} 次${max ? `（${count}/${max}）` : ''}，若持续等待建议停止后新开会话或降低推理强度`
    : `上游连接暂时中断，正在自动重试${max ? `（${count}/${max}）` : ''}`;
  return { count, ...(max ? { max } : {}), text, severity };
}

export function buildExecutionMonitorModel(input: ExecutionMonitorInput): ExecutionMonitorViewModel {
  const nowMs = input.nowMs ?? Date.now();
  const turnEvents = currentTurnEvents(input.sessionEvents);
  const hasTurnData = turnEvents.length > 0 || Boolean(input.trace) || input.running;

  const state: ExecutionMonitorViewModel['state'] = input.running
    ? (input.status === 'waiting-approval' ? 'waiting-approval' : 'running')
    : input.trace?.status === 'failed' || input.status === 'failed'
      ? 'failed'
      : input.trace?.status === 'interrupted' || input.trace?.status === 'cancelled' || input.status === 'interrupted'
        ? 'interrupted'
        : (input.trace?.status === 'completed' || input.status === 'completed' || turnEvents.some(event => event.type === 'message'))
          ? 'completed'
          : 'idle';

  const toolCalls = extractToolCalls(turnEvents, input.trace, input.runtimeKind, input.running);
  const toolCallCount = Math.max(toolCalls.length, input.trace?.toolEvents ?? 0);

  const activePlan = input.plans?.find(entry => entry.steps.length > 0 && entry.plan.status !== 'superseded') ?? input.plans?.find(entry => entry.steps.length > 0);
  let steps: MonitorStepItem[];
  let stepSource: 'plan' | 'stages';

  if (activePlan) {
    stepSource = 'plan';
    steps = [...activePlan.steps]
      .sort((a, b) => a.order - b.order)
      .map(step => ({
        id: step.id,
        title: step.title,
        detail: step.outputSummary || step.description || undefined,
        status: mapPlanStepStatus(step.status),
      }));
  } else if (hasTurnData) {
    stepSource = 'stages';
    steps = buildStageSteps(turnEvents, input.trace, toolCalls, input.running, state);
  } else {
    stepSource = 'stages';
    steps = [];
  }

  const totalSteps = steps.length;
  const completedSteps = steps.filter(step => step.status === 'completed').length;
  const progressPercent = totalSteps > 0
    ? Math.min(100, Math.round((completedSteps / totalSteps) * 100))
    : state === 'completed' ? 100 : 0;

  const runningTool = toolCalls.find(item => item.status === 'running');
  const runningStep = steps.find(step => step.status === 'running');
  const latestError = [...turnEvents].reverse().find(event => event.type === 'error');
  const cleanWorking = input.latestWorkingInfo ? engineText(input.latestWorkingInfo).replace(/^正在执行[:：]\s*/u, '').trim() : '';

  let currentTitle = '等待任务执行';
  let currentSubtitle = '发送任务后将自动展开并实时监控步骤与工具耗时';

  const retryNotice = resolveRetryNotice(turnEvents, input.running);

  if (state === 'waiting-approval') {
    currentTitle = '等待您的确认或授权';
    currentSubtitle = cleanWorking || '请在对话区确认当前操作后继续执行';
  } else if (state === 'running') {
    if (retryNotice) {
      currentTitle = retryNotice.max
        ? `上游连接中断，自动重试中（${retryNotice.count}/${retryNotice.max}）`
        : `上游连接中断，自动重试中（第 ${retryNotice.count} 次）`;
      currentSubtitle = retryNotice.text;
    } else {
      currentTitle = runningTool?.name || runningStep?.title || cleanWorking || '正在处理当前任务';
      currentSubtitle = cleanWorking && cleanWorking !== currentTitle
        ? cleanWorking
        : runningTool?.detail || runningStep?.detail || '实时采集执行阶段与工具调用耗时…';
    }
  } else if (state === 'completed') {
    currentTitle = '本轮执行已完成';
    currentSubtitle = toolCallCount > 0
      ? `共记录 ${toolCallCount} 次工具调用，${completedSteps}/${totalSteps || 1} 阶段完成`
      : '已完成响应输出，可展开下方高级诊断查看详细指标';
  } else if (state === 'failed') {
    currentTitle = '本轮执行异常终止';
    currentSubtitle = latestError ? engineText(latestError.text).slice(0, 140) : '请查看对话错误提示或下方诊断详情';
  } else if (state === 'interrupted') {
    currentTitle = '本轮执行已中断';
    currentSubtitle = '任务已被手动停止或运行中断';
  }

  const { elapsedMs, elapsedLive } = resolveElapsedMs(turnEvents, input.trace, input.running, nowMs);
  const backgroundTasks = buildBackgroundTasks(input.session, input.agentTasks);

  return {
    state,
    hasActivity: hasTurnData,
    currentTitle,
    currentSubtitle,
    progressPercent,
    completedSteps,
    totalSteps,
    stepSource,
    steps,
    toolCalls,
    toolCallCount,
    elapsedMs,
    elapsedLive,
    backgroundTasks,
    ...(retryNotice ? { retryNotice } : {}),
  };
}
