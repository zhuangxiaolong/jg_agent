import { dialog } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { createAgentTask, createTaskContract } from '../../../../../packages/agent-orchestrator/src';
import { createClaudeAgentSdkRuntimeAdapter } from '../../../../../packages/agent-runtime/src';
import { AntigravityCliRuntimeAdapter } from '../../../../../packages/agent-runtime/src/antigravity-cli-adapter';
import { RUNTIME_KINDS } from '../../../../../packages/domain/src';
import { isAntigravityRuntime, resolveModelRuntime } from '../../../../../packages/domain/src/runtime-compatibility';
import { applicableDocuments } from '../../../../../packages/policy/src';
import { verifyAntigravityCli } from '../antigravity-cli';
import { idSchema, profileIdSchema } from '../security';
import { TaskEngineeringService } from '../task-engineering';
import { TaskWorkspaceService } from '../task-workspaces';
import type { MainIpcContext } from './context';

export function registerRuntimeIpc(ctx: MainIpcContext): void {
  const {
    handle, getWindow, dataRoot, claudeExecutable, store, settings, git, runs,
    runtimes, agentTaskRunner, liveApprovals, assertIdle, gitOperation,
    developmentSessionById, developmentSessionInput, checkRuntime,
    antigravityDisabledHealth, sessionDelegationMode, agentOrchestrationAvailability,
  } = ctx;

  const engineering = () => new TaskEngineeringService(store, path.join(dataRoot, 'verification'));
  const taskWorkspaces = () => new TaskWorkspaceService(store, git, text => settings.redactContent(text));

  handle('runtime:check', async (value: unknown) => checkRuntime(z.enum(RUNTIME_KINDS).parse(value)));
  handle('runtime:antigravity-settings', (value: unknown) => {
    assertIdle();
    const flags = z.object({ antigravity_sdk: z.boolean(), antigravity_cli: z.boolean().optional(), cliExecutablePath: z.string().optional() }).strict().parse(value);
    const current = store.getAntigravitySettings();
    return store.saveAntigravitySettings({ ...current, antigravity_sdk: flags.antigravity_sdk, antigravity_cli: flags.antigravity_cli ?? current.antigravity_cli, ...(flags.cliExecutablePath !== undefined ? { cliExecutablePath: flags.cliExecutablePath } : {}) });
  });
  handle('runtime:antigravity-cli-pick', async () => {
    assertIdle();
    const selection = await dialog.showOpenDialog(getWindow(), { title: '选择官方 Antigravity CLI', properties: ['openFile'], filters: [{ name: 'Windows 可执行文件', extensions: ['exe'] }] });
    if (selection.canceled || !selection.filePaths[0]) return undefined;
    const cliExecutablePath = await verifyAntigravityCli(dataRoot, selection.filePaths[0]);
    return store.saveAntigravitySettings({ ...store.getAntigravitySettings(), antigravity_cli: true, cliExecutablePath });
  });
  handle('runtime:antigravity-cli-test', async (value: unknown) => {
    const input = z.object({ providerId: profileIdSchema, model: z.string().trim().min(1).max(160) }).strict().parse(value);
    const disabled = antigravityDisabledHealth('antigravity_cli');
    if (disabled) throw new Error(disabled.detail);
    const provider = settings.profiles().find(item => item.id === input.providerId);
    if (!provider?.models.includes(input.model) || resolveModelRuntime(provider, input.model) !== 'antigravity_sdk') throw new Error('请选择已配置的 Gemini 中转站与模型');
    const started = Date.now();
    const home = path.join(dataRoot, 'runtime', 'homes', 'antigravity_cli', 'test', randomUUID());
    const adapter = new AntigravityCliRuntimeAdapter({
      model: input.model, baseUrl: provider.baseUrl, apiKey: settings.credential(provider.id).read(provider.baseUrl),
      home,
      verifyExecutable: () => verifyAntigravityCli(dataRoot, store.getAntigravitySettings().cliExecutablePath), timeoutMs: 60000,
    });
    let output = '';
    adapter.onEvent(event => { if (event.type === 'delta') output = (output + event.text).slice(0, 4096); });
    try {
      const thread = await adapter.startSession(dataRoot);
      await adapter.sendTurn(thread, 'Reply exactly AGY_PROXY_OK. Do not use tools.', dataRoot);
      if (output.trim() !== 'AGY_PROXY_OK') throw new Error('CLI 已收到模型响应，但未返回预期的连接测试文本');
      return { version: adapter.version, elapsedMs: Date.now() - started };
    } finally {
      await adapter.close();
      await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => undefined);
    }
  });
  handle('runtime:claude-test', async () => {
    const provider = settings.profiles()[0];
    if (!provider?.models[0]) throw new Error('请先在模型设置中配置默认中转站和模型');
    const apiKey = settings.credential(provider.id).read(provider.baseUrl);
    if (!apiKey) throw new Error('请先为默认中转站配置 API Key');
    const adapter = createClaudeAgentSdkRuntimeAdapter({ model: provider.models[0], relayBaseUrl: provider.baseUrl, apiKey, executablePath: claudeExecutable });
    const cwd = path.join(dataRoot, 'runtime', 'claude-connection-test');
    await mkdir(cwd, { recursive: true });
    try { return await adapter.testConnection(cwd); } finally { await adapter.close(); }
  });
  handle('runtime:approval', async (value: unknown) => {
    const input = z.object({ sessionId: idSchema, requestId: z.string().uuid(), decision: z.enum(['allow_once', 'allow_always', 'reject_once', 'full']) }).strict().parse(value);
    const ticket = runs.get(input.sessionId);
    const candidate = ticket && !ticket.cancelled ? runtimes.getForTicket(ticket) : undefined;
    if (!candidate?.respondApproval) throw new Error('该会话的审批已失效');
    if (input.decision === 'allow_always') {
      const session = store.getSession(input.sessionId);
      const approval = liveApprovals.get(input.sessionId)?.get(input.requestId);
      if (candidate.kind !== 'antigravity_sdk' || !session || !approval || approval.state !== 'pending' || !['write_project_file', 'delete_project_file'].includes(approval.toolName)) {
        throw new Error('该工作区工具不支持始终允许');
      }
      await candidate.respondApproval(input.requestId, 'allow_once');
      store.setAntigravityToolAlwaysAllowed(session.workspacePath, approval.toolName, true);
      return;
    }
    if (input.decision !== 'full') return candidate.respondApproval(input.requestId, input.decision);
    if (isAntigravityRuntime(candidate.kind)) throw new Error('Antigravity 不支持通过审批启用全局完全访问');
    const previousAccess = store.getRuntimeAccess();
    store.setRuntimeAccess('full');
    try { await candidate.respondApproval(input.requestId, 'allow_once'); }
    catch (error) {
      store.setRuntimeAccess(previousAccess);
      throw error;
    }
  });

  handle('agent-task:list', (value: unknown) => store.listAgentTasks(developmentSessionById(value).id));
  handle('agent-task:availability', (value: unknown) => agentOrchestrationAvailability(developmentSessionById(value)));
  handle('agent-task:events', (value: unknown, taskValue: unknown) => {
    const session = developmentSessionById(value);
    return store.listAgentTaskEvents(session.id, idSchema.parse(taskValue));
  });
  handle('agent-task:create', async (value: unknown) => {
    const input = z.object({
      sessionId: idSchema, name: z.string().trim().min(1).max(120), role: z.enum(['requirement', 'architecture', 'developer', 'review', 'testing', 'documentation', 'custom']),
      description: z.string().trim().min(1).max(20000), input: z.string().max(50000).optional(), dependencyIds: z.array(idSchema).max(100).optional(),
      outputExpectations: z.array(z.string().trim().min(1).max(4000)).min(1).max(100).optional(), acceptanceCriteria: z.array(z.string().trim().min(1).max(4000)).min(1).max(100).optional(),
      workspaceMode: z.enum(['read', 'worktree']).optional(),
      timeoutMs: z.number().int().min(1000).max(24 * 60 * 60 * 1000).optional(), maxAttempts: z.number().int().min(1).max(3).optional(),
    }).strict().parse(value);
    const session = developmentSessionById(input.sessionId);
    if (sessionDelegationMode(session) !== 'governed') throw new Error('当前会话未启用治理型子 Agent');
    if (!session.projectId) throw new Error('子 Agent 任务必须绑定一个项目，请先将会话关联到项目');
    if (runs.get(session.id)) throw new Error('当前会话主 Agent 正在运行，请等待本轮结束后再创建子 Agent');
    if (isAntigravityRuntime(session.runtimeKind)) throw new Error('Antigravity 实验 Runtime 暂不支持分析子 Agent');
    if (session.runtimeKind === 'claude_agent_sdk') throw new Error('Claude Agent SDK Runtime 暂不支持分析子 Agent');
    if (input.workspaceMode === 'worktree') throw new Error('精工Agent项目会话不支持隔离工作区；子 Agent 仅可只读分析当前项目目录');
    const task = createAgentTask({ id: randomUUID(), sessionId: session.id, projectId: session.projectId, name: input.name, role: input.role, description: input.description, input: input.input, dependencyIds: input.dependencyIds, maxAttempts: input.maxAttempts, timeoutMs: input.timeoutMs, model: session.model, runtimeKind: session.runtimeKind ?? 'codex', workspaceMode: input.workspaceMode ?? 'read' });
    const ruleRefs = applicableDocuments(store.listDocuments(), session).filter(document => document.kind === 'requirement').map(document => ({ type: 'document', ref: `${document.id}@${document.digest}` }));
    store.saveAgentTaskContract(task, createTaskContract(task, { inputRefs: ruleRefs, ...(input.outputExpectations ? { outputExpectations: input.outputExpectations } : {}), ...(input.acceptanceCriteria ? { acceptanceCriteria: input.acceptanceCriteria } : {}) }), 0, 'local-user');
    void agentTaskRunner?.startForSession(session.id);
    return store.listAgentTasks(session.id).find(item => item.id === task.id)!;
  });
  handle('agent-task:workspace', (sessionValue: unknown, taskValue: unknown) => taskWorkspaces().detail(developmentSessionById(sessionValue).id, idSchema.parse(taskValue)));
  handle('agent-task:workspace-create', (value: unknown) => { developmentSessionById(z.object({ sessionId: idSchema }).passthrough().parse(value).sessionId); return gitOperation(() => taskWorkspaces().create(value)); });
  handle('agent-task:integration-prepare', (value: unknown) => { developmentSessionById(z.object({ sessionId: idSchema }).passthrough().parse(value).sessionId); return gitOperation(() => taskWorkspaces().prepareIntegration(value)); });
  handle('agent-task:engineering-detail', (sessionValue: unknown, taskValue: unknown) => engineering().inspect(developmentSessionById(sessionValue).id, idSchema.parse(taskValue)));
  handle('agent-task:contract-revise', (value: unknown) => { assertIdle(); developmentSessionInput(value); return engineering().revise(value); });
  handle('agent-task:link-verification', (value: unknown) => { assertIdle(); developmentSessionInput(value); return engineering().linkVerification(value); });
  handle('agent-task:acceptance-submit', (value: unknown) => { assertIdle(); developmentSessionInput(value); return engineering().submitAcceptance(value); });
  handle('agent-task:acceptance-resolve', (value: unknown) => { assertIdle(); developmentSessionInput(value); return engineering().resolveAcceptance(value); });
  handle('agent-task:resume', (value: unknown) => {
    assertIdle();
    developmentSessionInput(value);
    const detail = engineering().resume(value);
    void agentTaskRunner?.startForSession(detail.task.sessionId);
    return detail;
  });
  handle('agent-task:cancel', async (value: unknown, taskValue: unknown) => {
    const session = developmentSessionById(value);
    await agentTaskRunner?.cancel(session.id, idSchema.parse(taskValue));
  });
  handle('agent-task:cancel-orchestration', async (value: unknown, orchestrationValue: unknown) => {
    const session = developmentSessionById(value);
    await agentTaskRunner?.cancelForOrchestration(session.id, idSchema.parse(orchestrationValue));
  });
}
