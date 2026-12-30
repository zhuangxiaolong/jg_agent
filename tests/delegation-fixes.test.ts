import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { registerRuntimeIpc } from '../apps/desktop/src/main/ipc/runtime-ipc';
import type { MainIpcContext } from '../apps/desktop/src/main/ipc/context';
import { materializeReadOnlyExpertPlan } from '../apps/desktop/src/main/expert-collaboration';
import { SessionTurnService } from '../apps/desktop/src/main/session-turn-service';
import { createExpertCollaborationPlan, MAX_AGENT_TASKS_PER_SESSION } from '../packages/agent-orchestrator/src';
import { LocalStore } from '../packages/storage/src';
import type { RuntimeOptions } from '../packages/agent-runtime/src';
import type { AgentTask, Session } from '../packages/domain/src';

test('agent-task:create 允许 Claude 和 Antigravity SDK 受控只读子 Agent，并拒绝 worktree', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-runtime-ipc-delegation-'));
  const store = await LocalStore.open(path.join(root, 'agent.db'));
  try {
    store.saveProject({ id: 'proj-1', name: '项目', path: root, branch: 'main' });
    const claudeSessionId = '11111111-1111-4111-8111-111111111111';
    const agySessionId = '22222222-2222-4222-8222-222222222222';
    const offSessionId = '33333333-3333-4333-8333-333333333333';
    const sessions: Record<string, Session> = {
      [claudeSessionId]: { id: claudeSessionId, projectId: 'proj-1', title: 'Claude', workspacePath: root, status: 'idle', createdAt: '2026-12-30T00:00:00Z', model: 'claude-sonnet-4-5', runtimeKind: 'claude_agent_sdk', delegationMode: 'governed' },
      [agySessionId]: { id: agySessionId, projectId: 'proj-1', title: 'AGY', workspacePath: root, status: 'idle', createdAt: '2026-12-30T00:00:00Z', model: 'gemini-4-helium', runtimeKind: 'antigravity_sdk', delegationMode: 'governed' },
      [offSessionId]: { id: offSessionId, projectId: 'proj-1', title: 'Off', workspacePath: root, status: 'idle', createdAt: '2026-12-30T00:00:00Z', model: 'gpt-5.5', runtimeKind: 'codex', delegationMode: 'off' },
    };
    for (const s of Object.values(sessions)) store.saveSession(s);
    const handlers = new Map<string, (...args: any[]) => any>();
    const started: string[] = [];
    const ctx = {
      handle: (channel: string, fn: (...args: any[]) => any) => handlers.set(channel, fn),
      getWindow: () => ({ isDestroyed: () => true }),
      dataRoot: root,
      claudeExecutable: 'claude.exe',
      store,
      settings: { profiles: () => [], credential: () => ({ read: () => undefined }), redactContent: (v: string) => v },
      git: {},
      runs: { get: () => undefined },
      runtimes: {},
      agentTaskRunner: { startForSession: async (id: string) => { started.push(id); } },
      liveApprovals: new Map(),
      assertIdle: () => undefined,
      gitOperation: async (fn: () => Promise<unknown>) => fn(),
      developmentSessionById: (value: unknown) => sessions[String(value)],
      developmentSessionInput: () => { throw new Error('unused'); },
      checkRuntime: async () => { throw new Error('unused'); },
      antigravityDisabledHealth: () => undefined,
      sessionDelegationMode: (session: Session) => session.delegationMode ?? 'native',
      agentOrchestrationAvailability: () => ({ status: 'unsupported' }),
    } as unknown as MainIpcContext;
    registerRuntimeIpc(ctx);
    const createTask = handlers.get('agent-task:create')!;
    const claudeTask = await createTask({ sessionId: claudeSessionId, name: '分析 Claude', role: 'review', description: '检查代码风险' }) as AgentTask;
    assert.equal(claudeTask.runtimeKind, 'claude_agent_sdk');
    assert.equal(claudeTask.workspaceMode, 'read');
    assert.equal(claudeTask.contractVersion, 1);
    const agyTask = await createTask({ sessionId: agySessionId, name: '分析 AGY', role: 'review', description: '检查代码风险' }) as AgentTask;
    assert.equal(agyTask.runtimeKind, 'antigravity_sdk');
    assert.equal(agyTask.workspaceMode, 'read');
    assert.equal(agyTask.contractVersion, 1);
    assert.deepEqual(started, [claudeSessionId, agySessionId]);
    await assert.rejects(() => createTask({ sessionId: agySessionId, name: '写隔离', role: 'developer', description: '写入', workspaceMode: 'worktree' }), /不支持隔离工作区/);
    await assert.rejects(() => createTask({ sessionId: offSessionId, name: '未启用', role: 'review', description: '审查' }), /未启用治理型子 Agent/);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test('交付模式 prewarm 与 createAutomaticAgentTasks 保留会话 delegationMode 并自动物化只读计划', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-turn-delegation-'));
  const store = await LocalStore.open(path.join(root, 'agent.db'));
  try {
    store.saveProject({ id: 'proj-1', name: '项目', path: root, branch: 'main' });
    const deliverySession: Session = { id: 'delivery-1', workMode: 'delivery', title: '交付会话', workspacePath: root, status: 'idle', createdAt: '2026-12-30T00:00:00Z', model: 'gpt-5.5', providerId: 'p1', runtimeKind: 'codex', delegationMode: 'native' };
    const governedSession: Session = { id: 'gov-1', workMode: 'development', projectId: 'proj-1', title: '受控会话', workspacePath: root, status: 'idle', createdAt: '2026-12-30T00:00:01Z', model: 'gpt-5.5', providerId: 'p1', runtimeKind: 'codex', delegationMode: 'governed' };
    store.saveSession(deliverySession);
    store.saveSession(governedSession);
    const warmedOptions: RuntimeOptions[] = [];
    const emitted: string[] = [];
    const service = new SessionTurnService({
      dataRoot: root,
      executable: 'codex.exe',
      jinggongExecutable: 'jinggong.exe',
      claudeExecutable: 'claude.exe',
      antigravitySdkRoot: root,
      fetchForSession: fetch,
      getWindow: () => ({ isDestroyed: () => true }),
      getStore: () => store,
      getSettings: () => ({ profiles: () => [{ id: 'p1', baseUrl: 'https://example.invalid/v1', models: ['gpt-5.5'] }], credential: () => ({ read: () => 'synthetic-key' }) }),
      getGit: () => ({}),
      getSessionGit: () => ({}),
      getBrowsers: () => ({}),
      getComputer: () => ({}),
      getWorkspaceService: () => ({}),
      getPluginManager: () => ({}),
      getImages: () => ({}),
      getContextEngine: () => ({}),
      getOperationManualLibrary: () => undefined,
      getPerformanceService: () => undefined,
      getUsageTracker: () => undefined,
      getAgentTaskRunner: () => ({}),
      getCodexAppServerPrewarm: () => ({ selectSession: async () => undefined, warm: async (options: RuntimeOptions) => { warmedOptions.push(options); } }),
      getRuntimePrewarm: () => undefined,
      runs: {},
      runtimes: {},
      followups: {},
      attachments: {},
      verificationService: {},
      creating: new Set(),
      activeVerifications: new Map(),
      verificationStarting: new Map(),
      liveApprovals: new Map(),
      runtimeEventBuffers: new Map(),
      quickChatControllers: new Map(),
      terminalSessions: new Set(),
      terminalOutcomes: new Map(),
      isQuitting: () => false,
      isShutdownStarted: () => false,
      agentStartBlocked: () => false,
      clean: (text: string) => text,
      assertSessionIdle: () => undefined,
      sessionById: (id: unknown) => store.getSession(String(id))!,
      sessionWithWorkspace: async (id: unknown) => store.getSession(String(id))!,
      emit: (_sid: string, _type: string, text: string) => { emitted.push(text); },
      antigravityDisabledHealth: () => undefined,
    } as unknown as ConstructorParameters<typeof SessionTurnService>[0]);

    await service.prewarmCodexSession('delivery-1');
    assert.equal(warmedOptions.length, 1);
    assert.equal(warmedOptions[0].delegationMode, 'native', '交付模式预热不得强行关闭 native delegationMode');

    const automatic = (service as unknown as { createAutomaticAgentTasks(session: Session, prompt: string): { taskIds: string[]; planId?: string } }).createAutomaticAgentTasks(governedSession, '请先分析前端页面，再分析后端接口');
    assert.ok(automatic.planId);
    assert.ok(automatic.taskIds.length >= 2, '受控模式多工作面需求应自动物化为可执行任务');
    const plan = store.expertCollaborationPlan(automatic.planId!);
    assert.equal(plan?.status, 'executing');
    const tasks = store.listAgentTasks('gov-1');
    assert.equal(tasks.length, automatic.taskIds.length);
    assert.ok(tasks.every(task => task.workspaceMode === 'read' && task.contractVersion === 1 && task.expertPlanId === automatic.planId));
    assert.equal(tasks[1].dependencyIds[0], tasks[0].id, '顺序依赖应正确映射为实际任务 ID');
    assert.equal(emitted.length, 0);

    // 超过单会话任务上限时回退为 review 计划并提示。
    const overflowPlan = createExpertCollaborationPlan({
      sessionId: 'gov-1', projectId: 'proj-1', prompt: '请分析前端页面和后端接口',
      profiles: store.expertProfiles().map(p => ({ id: p.id, name: p.name, role: p.role, familyId: p.familyId, enabled: p.enabled })),
    });
    for (let i = 0; i < MAX_AGENT_TASKS_PER_SESSION - tasks.length; i += 1) {
      store.saveAgentTasksForSession('gov-1', [...store.listAgentTasks('gov-1'), { ...tasks[0], id: `overflow-${i}`, dependencyIds: [], status: 'COMPLETED', contractVersion: undefined }]);
    }
    assert.throws(() => materializeReadOnlyExpertPlan({ store, session: governedSession, plan: overflowPlan }), /单会话最多/);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});
