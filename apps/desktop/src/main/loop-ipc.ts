import { z } from 'zod';
import { buildCustomLoopTemplate, cloneLoopTemplate } from '../../../../packages/agent-orchestrator/src';
import type { LoopNodeDefinition, LoopRunListFilter, LoopTemplateInput, ResolveLoopGateInput, StartLoopRunInput } from '../../../../packages/domain/src';
import type { MainIpcContext } from './ipc/context';
import { LoopRunner } from './loop-runner';

const idSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);

const nodeSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  title: z.string().trim().min(1).max(100),
  kind: z.enum(['agent', 'script', 'human_gate', 'sub_loop']),
  description: z.string().trim().max(2000).optional(),
  expertId: idSchema.optional(),
  role: z.enum(['requirement', 'architecture', 'developer', 'review', 'testing', 'documentation', 'custom']).optional(),
  promptTemplate: z.string().trim().max(20000).optional(),
  workspaceMode: z.enum(['read', 'worktree']).optional(),
  runtimeKind: z.enum(['codex', 'claude_agent_sdk', 'antigravity_sdk', 'antigravity_cli', 'jinggong']).optional(),
  providerId: idSchema.optional(),
  model: z.string().trim().max(160).optional(),
  scriptCommand: z.string().trim().max(4000).optional(),
  scriptTimeoutSec: z.number().int().min(5).max(3600).optional(),
  gateChecklist: z.array(z.string().trim().min(1).max(400)).max(20).optional(),
  subLoopTemplateId: idSchema.optional(),
  rejectTargetNodeIds: z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)).max(20).optional(),
});

const templateInputSchema = z.object({
  id: idSchema.optional(),
  name: z.string().trim().min(1).max(100),
  category: z.enum(['bugfix', 'feature', 'delivery', 'frontend', 'custom']),
  description: z.string().trim().min(1).max(2000),
  workModes: z.array(z.enum(['development', 'delivery'])).min(1).max(2),
  maxReworkRounds: z.number().int().min(1).max(10).optional(),
  nodes: z.array(nodeSchema).min(1).max(20),
});

const startRunSchema = z.object({
  templateId: idSchema,
  title: z.string().trim().max(120).optional(),
  goal: z.string().trim().min(1).max(20000),
  workMode: z.enum(['development', 'delivery']),
  projectId: idSchema.optional(),
  deliveryProjectId: idSchema.optional(),
  sessionId: idSchema.optional(),
  jiraKey: z.string().trim().max(64).optional(),
  runtimeKind: z.enum(['codex', 'claude_agent_sdk', 'antigravity_sdk', 'antigravity_cli', 'jinggong']).optional(),
  providerId: idSchema.optional(),
  model: z.string().trim().max(160).optional(),
  scriptOverrides: z.record(z.string(), z.string().max(4000)).optional(),
});

const resolveGateSchema = z.object({
  runId: idSchema,
  nodeId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  action: z.enum(['approve', 'reject']),
  comment: z.string().trim().max(4000).optional(),
  targetNodeId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional(),
  reviewer: z.string().trim().max(100).optional(),
});

const listRunsFilterSchema = z.object({
  projectId: idSchema.optional(),
  status: z.enum(['pending', 'running', 'waiting_gate', 'paused', 'completed', 'failed', 'cancelled']).optional(),
  workMode: z.enum(['development', 'delivery']).optional(),
}).optional();

export function registerLoopIpc(ctx: MainIpcContext): LoopRunner {
  const { handle, store, settings, dataRoot, resourcesRoot, executable, claudeExecutable, emitToRenderer } = ctx;
  const runner = new LoopRunner({
    store,
    settings,
    dataRoot,
    resourcesRoot,
    codexExecutable: executable,
    claudeExecutable,
    emit: event => emitToRenderer('loop:event', event),
  });

  handle('loop:templates', () => store.listLoopTemplates());

  handle('loop:template-clone', (idValue: unknown, nameValue?: unknown) => {
    const source = store.getLoopTemplate(idSchema.parse(idValue));
    if (!source) throw new Error('要复制的 LOOP 模板不存在');
    const customName = nameValue === undefined ? undefined : z.string().trim().max(100).parse(nameValue);
    const cloned = cloneLoopTemplate(source, customName);
    store.saveLoopTemplate(cloned);
    emitToRenderer('loop:event', { type: 'templates-updated' });
    return cloned;
  });

  handle('loop:template-save', (value: unknown) => {
    const parsed = templateInputSchema.parse(value) as LoopTemplateInput;
    const existing = parsed.id ? store.getLoopTemplate(parsed.id) : undefined;
    if (existing?.builtin) throw new Error('内置只读蓝图不能直接修改，请先复制为自定义模板');
    const saved = buildCustomLoopTemplate({
      ...parsed,
      nodes: parsed.nodes as LoopNodeDefinition[],
    }, existing);
    store.saveLoopTemplate(saved);
    emitToRenderer('loop:event', { type: 'templates-updated' });
    return saved;
  });

  handle('loop:template-delete', (idValue: unknown) => {
    const id = idSchema.parse(idValue);
    const existing = store.getLoopTemplate(id);
    if (!existing) return;
    if (existing.builtin) throw new Error('内置只读蓝图不能删除');
    store.deleteLoopTemplate(id);
    emitToRenderer('loop:event', { type: 'templates-updated' });
  });

  handle('loop:runs', (filterValue?: unknown) => {
    const filter = listRunsFilterSchema.parse(filterValue) as LoopRunListFilter | undefined;
    return store.listLoopRuns(filter);
  });

  handle('loop:run-get', (runIdValue: unknown) => {
    const run = store.getLoopRun(idSchema.parse(runIdValue));
    if (!run) throw new Error('LOOP 运行记录不存在');
    return run;
  });

  handle('loop:gates-pending', () => runner.listPendingGates());

  handle('loop:run-start', (value: unknown) => {
    const parsed = startRunSchema.parse(value) as StartLoopRunInput;
    return runner.startRun(parsed);
  });

  handle('loop:run-pause', (runIdValue: unknown) => runner.pauseRun(idSchema.parse(runIdValue)));
  handle('loop:run-resume', (runIdValue: unknown) => runner.resumeRun(idSchema.parse(runIdValue)));
  handle('loop:run-cancel', (runIdValue: unknown) => runner.cancelRun(idSchema.parse(runIdValue)));
  handle('loop:run-retry-node', (runIdValue: unknown, nodeIdValue: unknown) =>
    runner.retryNode(idSchema.parse(runIdValue), z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).parse(nodeIdValue)));
  handle('loop:gate-resolve', (value: unknown) => runner.resolveGate(resolveGateSchema.parse(value) as ResolveLoopGateInput));

  return runner;
}
