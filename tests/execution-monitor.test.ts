import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentEvent, AgentTask, Session, TaskPlan, TaskPlanStep } from '../packages/domain/src';
import type { PerformanceTrace } from '../packages/performance/src/types';
import {
  buildExecutionMonitorModel,
  formatCallDuration,
  formatElapsedClock,
  resolveExecutionMonitorRunKey,
  shouldAutoRevealExecutionMonitor,
} from '../apps/desktop/src/renderer/execution-monitor-model';

const sampleSession: Session = {
  id: 'session-1',
  title: '排查监控面板',
  workspacePath: 'D:/repo',
  status: 'running',
  createdAt: '2026-12-21T06:00:00.000Z',
  model: 'gpt-5',
  runtimeKind: 'codex',
};

test('耗时与计时器格式化输出准确', () => {
  assert.equal(formatElapsedClock(0), '00:00');
  assert.equal(formatElapsedClock(65_000), '01:05');
  assert.equal(formatElapsedClock(8_330_000), '2:18:50');
  assert.equal(formatCallDuration(42), '42ms');
  assert.equal(formatCallDuration(120), '0.1s');
  assert.equal(formatCallDuration(1250), '1.3s');
  assert.equal(formatCallDuration(undefined), '—');
});

test('执行监控自动弹出按轮次边沿触发且不重复打扰', () => {
  const events1: AgentEvent[] = [
    { id: 'u1', sessionId: 'session-1', type: 'user', text: '第一轮问题', createdAt: '2026-12-21T06:00:00.000Z' },
  ];
  const runKey1 = resolveExecutionMonitorRunKey('session-1', true, events1);
  assert.equal(runKey1, 'session-1:user:u1');
  assert.equal(shouldAutoRevealExecutionMonitor({
    sessionId: 'session-1', running: true, runKey: runKey1, lastRevealedRunKey: undefined, browserOpen: false, showSettings: false,
  }), true);
  // 同一轮不再重复弹出
  assert.equal(shouldAutoRevealExecutionMonitor({
    sessionId: 'session-1', running: true, runKey: runKey1, lastRevealedRunKey: runKey1, browserOpen: false, showSettings: false,
  }), false);
  // 浏览器或设置页打开时不打扰
  assert.equal(shouldAutoRevealExecutionMonitor({
    sessionId: 'session-1', running: true, runKey: runKey1, lastRevealedRunKey: undefined, browserOpen: true, showSettings: false,
  }), false);
  // 新一轮发送后重新触发
  const events2: AgentEvent[] = [
    ...events1,
    { id: 'u2', sessionId: 'session-1', type: 'user', text: '第二轮问题', createdAt: '2026-12-21T06:01:00.000Z' },
  ];
  const runKey2 = resolveExecutionMonitorRunKey('session-1', true, events2);
  assert.equal(runKey2, 'session-1:user:u2');
  assert.equal(shouldAutoRevealExecutionMonitor({
    sessionId: 'session-1', running: true, runKey: runKey2, lastRevealedRunKey: runKey1, browserOpen: false, showSettings: false,
  }), true);
});

test('存在 TaskPlan 时优先展示真实计划步骤与工具调用倒序时间线', () => {
  const plan: TaskPlan = {
    id: 'plan-1', taskId: 'session-1', revision: 1, goal: '重构执行监控', assumptions: [], acceptanceCriteria: [], status: 'executing', createdAt: '2026-12-21T06:00:00.000Z',
  };
  const steps: TaskPlanStep[] = [
    { id: 's1', planId: 'plan-1', stepKey: 'k1', title: '排查耗时与状态', description: '', order: 1, dependsOn: [], status: 'succeeded', required: true, evidenceRefs: [] },
    { id: 's2', planId: 'plan-1', stepKey: 'k2', title: '重构监控组件', description: '', order: 2, dependsOn: ['k1'], status: 'running', required: true, evidenceRefs: [] },
    { id: 's3', planId: 'plan-1', stepKey: 'k3', title: '构建验收', description: '', order: 3, dependsOn: ['k2'], status: 'pending', required: true, evidenceRefs: [] },
  ];
  const trace: PerformanceTrace = {
    id: 'trace-1', sessionId: 'session-1', taskId: 'session-1', runtimeKind: 'codex', status: 'running',
    startedAt: '2026-12-21T06:00:00.000Z', toolEvents: 2, retryCount: 0,
    spans: [
      { id: 'sp1', traceId: 'trace-1', stage: 'search', operation: 'mcp_agy-fast_fast_batch_search', status: 'completed', startedAt: '2026-12-21T06:00:01.000Z', endedAt: '2026-12-21T06:00:01.100Z', durationMs: 100 },
      { id: 'sp2', traceId: 'trace-1', stage: 'command.execute', operation: 'Find weather query events', status: 'running', startedAt: '2026-12-21T06:00:02.000Z' },
    ],
  };
  const agentTasks: AgentTask[] = [
    {
      id: 'at-1', sessionId: 'session-1', name: '后台检索任务', role: 'developer', description: '检索', workspaceMode: 'read',
      dependencyIds: [], status: 'RUNNING', maxAttempts: 1, attempt: 1, createdAt: '2026-12-21T06:00:00.000Z', updatedAt: '2026-12-21T06:00:02.000Z',
    },
    {
      id: 'at-other', sessionId: 'session-2', name: '其他会话子任务', role: 'developer', description: '不应串入当前会话', workspaceMode: 'read',
      dependencyIds: [], status: 'RUNNING', maxAttempts: 1, attempt: 1, createdAt: '2026-12-21T06:00:00.000Z', updatedAt: '2026-12-21T06:00:02.000Z',
    },
  ];
  const otherSession: Session = { ...sampleSession, id: 'session-2', projectId: 'project-other', title: '另一运行中会话' };

  const model = buildExecutionMonitorModel({
    session: sampleSession,
    running: true,
    status: 'running',
    runtimeKind: 'codex',
    sessionEvents: [{ id: 'u1', sessionId: 'session-1', type: 'user', text: '重构监控', createdAt: '2026-12-21T06:00:00.000Z' }],
    trace,
    plans: [{ plan, steps }],
    agentTasks,
    runningSessionIds: new Set(['session-1', 'session-2']),
    allSessions: [sampleSession, otherSession],
    nowMs: Date.parse('2026-12-21T06:00:15.000Z'),
  });

  assert.equal(model.stepSource, 'plan');
  assert.equal(model.completedSteps, 1);
  assert.equal(model.totalSteps, 3);
  assert.equal(model.progressPercent, 33);
  assert.equal(model.currentTitle, 'Find weather query events');
  assert.equal(model.toolCalls.length, 2);
  assert.equal(model.toolCalls[0].status, 'running');
  assert.equal(model.toolCalls[1].durationMs, 100);
  assert.equal(model.elapsedMs, 15_000);
  assert.equal(model.elapsedLive, true);
  assert.equal(model.backgroundTasks.length, 1);
  assert.equal(model.backgroundTasks[0].id, 'task:at-1');
});

test('未选择会话时不泄露任何后台任务', () => {
  const model = buildExecutionMonitorModel({
    session: undefined,
    running: false,
    status: 'idle',
    runtimeKind: 'codex',
    sessionEvents: [],
    agentTasks: [{
      id: 'at-leak', sessionId: 'session-2', name: '跨会话任务', role: 'developer', description: '不应泄露', workspaceMode: 'read',
      dependencyIds: [], status: 'RUNNING', maxAttempts: 1, attempt: 1, createdAt: '2026-12-21T06:00:00.000Z', updatedAt: '2026-12-21T06:00:02.000Z',
    }],
    runningSessionIds: new Set(['session-2']),
    allSessions: [{ ...sampleSession, id: 'session-2', title: '运行中会话' }],
  });
  assert.deepEqual(model.backgroundTasks, []);
});

test('无 TaskPlan 时基于真实事件构建阶段进度并在完成后定格耗时', () => {
  const trace: PerformanceTrace = {
    id: 'trace-2', sessionId: 'session-1', taskId: 'session-1', runtimeKind: 'codex', status: 'completed',
    startedAt: '2026-12-21T06:00:00.000Z', endedAt: '2026-12-21T06:00:04.200Z', totalDurationMs: 4200, toolEvents: 1, retryCount: 0,
    spans: [
      { id: 'sp1', traceId: 'trace-2', stage: 'context.build', operation: '组装上下文', status: 'completed', startedAt: '2026-12-21T06:00:00.100Z', durationMs: 80 },
      { id: 'sp2', traceId: 'trace-2', stage: 'file.read', operation: 'branding.ts', status: 'completed', startedAt: '2026-12-21T06:00:01.000Z', durationMs: 120 },
    ],
  };
  const model = buildExecutionMonitorModel({
    session: { ...sampleSession, status: 'completed' },
    running: false,
    status: 'completed',
    runtimeKind: 'codex',
    sessionEvents: [
      { id: 'u1', sessionId: 'session-1', type: 'user', text: '查看文件', createdAt: '2026-12-21T06:00:00.000Z' },
      { id: 'm1', sessionId: 'session-1', type: 'message', text: '已查看完成', createdAt: '2026-12-21T06:00:04.200Z' },
    ],
    trace,
  });

  assert.equal(model.stepSource, 'stages');
  assert.equal(model.state, 'completed');
  assert.equal(model.progressPercent, 100);
  assert.equal(model.elapsedMs, 4200);
  assert.equal(model.elapsedLive, false);
  assert.equal(model.toolCalls[0].name, 'branding.ts');
});

test('上游流中断重试时会把重试状态提升到执行监控卡片，输出恢复后自动清除', () => {
  const retryingModel = buildExecutionMonitorModel({
    session: sampleSession,
    running: true,
    status: 'running',
    runtimeKind: 'codex',
    sessionEvents: [
      { id: 'u1', sessionId: 'session-1', type: 'user', text: '深入调研中转站', createdAt: '2026-12-31T01:08:44.000Z' },
      { id: 't1', sessionId: 'session-1', type: 'tool', text: '模型连接暂时中断，正在自动重试（1/3）：Reconnecting... 1/3', createdAt: '2026-12-31T01:11:20.000Z' },
      { id: 't2', sessionId: 'session-1', type: 'tool', text: '模型连接暂时中断，正在自动重试（2/3）：Reconnecting... 2/3；上游响应流已连续中断 2 次', createdAt: '2026-12-31T01:13:21.000Z' },
    ],
  });
  assert.equal(retryingModel.retryNotice?.count, 2);
  assert.equal(retryingModel.retryNotice?.max, 3);
  assert.equal(retryingModel.retryNotice?.severity, 'warn');
  assert.match(retryingModel.currentTitle, /自动重试中（2\/3）/);
  assert.match(retryingModel.currentSubtitle, /新开会话或降低推理强度/);

  const recoveredModel = buildExecutionMonitorModel({
    session: sampleSession,
    running: true,
    status: 'running',
    runtimeKind: 'codex',
    sessionEvents: [
      { id: 'u1', sessionId: 'session-1', type: 'user', text: '深入调研中转站', createdAt: '2026-12-31T01:08:44.000Z' },
      { id: 't2', sessionId: 'session-1', type: 'tool', text: '模型连接暂时中断，正在自动重试（2/3）：Reconnecting... 2/3', createdAt: '2026-12-31T01:13:21.000Z' },
      { id: 'd1', sessionId: 'session-1', type: 'delta', text: '以下是对比结果', createdAt: '2026-12-31T01:13:40.000Z' },
    ],
  });
  assert.equal(recoveredModel.retryNotice, undefined);
});
