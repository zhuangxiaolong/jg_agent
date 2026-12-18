import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type {
  LoopNodeArtifact,
  LoopNodeDefinition,
  LoopNodeRun,
  LoopNodeToolTrace,
  LoopRun,
  LoopRunEvent,
  LoopTemplate,
  ResolveLoopGateInput,
  RuntimeKind,
  StartLoopRunInput,
} from '../../../../packages/domain/src';
import {
  applyLoopGateDecision,
  buildPendingLoopGates,
  createLoopRun,
  findNextPendingNode,
  renderLoopNodePrompt,
  resetLoopRunFromNode,
} from '../../../../packages/agent-orchestrator/src';
import {
  createClaudeAgentSdkRuntimeAdapter,
  createCodexRuntimeAdapter,
  type RuntimeAdapter,
  type RuntimeEvent,
  type RuntimeOptions,
} from '../../../../packages/agent-runtime/src';
import { AntigravityRuntimeAdapter } from '../../../../packages/agent-runtime/src/antigravity-adapter';
import { resolveModelRuntime } from '../../../../packages/domain/src/runtime-compatibility';
import type { LocalStore } from '../../../../packages/storage/src';
import type { SettingsService } from './settings';

export interface LoopScriptExecutionResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  command: string;
  summary: string;
}

export interface LoopAgentExecutionResult {
  summary: string;
  markdown: string;
  runtimeKind: RuntimeKind;
  model: string;
  toolTraces: LoopNodeToolTrace[];
  logs: string[];
}

export interface LoopRunnerOptions {
  store: LocalStore;
  settings?: SettingsService;
  dataRoot: string;
  resourcesRoot?: string;
  codexExecutable?: string;
  claudeExecutable?: string;
  emit?: (event: LoopRunEvent) => void;
  /** 测试可注入自定义脚本执行器。 */
  scriptExecutor?: (input: { command: string; cwd: string; timeoutSec: number; signal: AbortSignal; onLog: (line: string) => void }) => Promise<LoopScriptExecutionResult>;
  /** 测试可注入自定义 Agent 执行器。 */
  agentExecutor?: (input: { run: LoopRun; node: LoopNodeRun; nodeDef: LoopNodeDefinition; prompt: string; cwd: string; signal: AbortSignal; onLog: (line: string) => void; onTool: (trace: LoopNodeToolTrace) => void }) => Promise<LoopAgentExecutionResult>;
}

function nowIso(): string {
  return new Date().toISOString();
}

function detectAutoVerifyCommand(cwd: string): { command: string; label: string } | undefined {
  if (!cwd || !existsSync(cwd)) return undefined;
  try {
    const entries = readdirSync(cwd);
    const sln = entries.find(name => name.toLowerCase().endsWith('.sln'));
    if (sln) return { command: `dotnet build "${sln}" --nologo`, label: `dotnet build ${sln}` };
    if (entries.includes('package.json')) {
      const pkg = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
      if (pkg.scripts?.build) return { command: 'npm run build', label: 'npm run build' };
      if (pkg.scripts?.test) return { command: 'npm test', label: 'npm test' };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function defaultScriptExecutor(input: {
  command: string;
  cwd: string;
  timeoutSec: number;
  signal: AbortSignal;
  onLog: (line: string) => void;
}): Promise<LoopScriptExecutionResult> {
  let command = input.command.trim();
  if (command === 'auto-verify') {
    const detected = detectAutoVerifyCommand(input.cwd);
    if (!detected) {
      const msg = '未在当前项目目录检测到 .sln 或 package.json 构建脚本，已跳过自动构建并放行（可在模板或启动时指定自定义命令）。';
      input.onLog(msg);
      return { exitCode: 0, stdout: msg, stderr: '', command: 'auto-verify (no-op)', summary: msg };
    }
    command = detected.command;
    input.onLog(`自动识别校验命令：${detected.label}`);
  }

  return new Promise<LoopScriptExecutionResult>((resolve, reject) => {
    const shell = process.platform === 'win32' ? 'powershell.exe' : 'sh';
    const args = process.platform === 'win32' ? ['-NoProfile', '-NonInteractive', '-Command', command] : ['-lc', command];
    const child = spawn(shell, args, {
      cwd: input.cwd && existsSync(input.cwd) ? input.cwd : process.cwd(),
      windowsHide: true,
      env: { ...process.env, CI: '1' },
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      try { child.kill(); } catch { /* ignore */ }
      settled = true;
      reject(new Error(`脚本执行超时（>${input.timeoutSec}s）：${command}`));
    }, Math.max(5, input.timeoutSec) * 1000);

    const onAbort = () => {
      if (settled) return;
      try { child.kill(); } catch { /* ignore */ }
      clearTimeout(timer);
      settled = true;
      reject(new Error('脚本执行已被暂停或取消'));
    };
    input.signal.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', chunk => {
      const text = chunk.toString('utf8');
      stdout = (stdout + text).slice(-60000);
      for (const line of text.split(/\r?\n/).filter(Boolean).slice(-6)) input.onLog(line);
    });
    child.stderr?.on('data', chunk => {
      const text = chunk.toString('utf8');
      stderr = (stderr + text).slice(-40000);
      for (const line of text.split(/\r?\n/).filter(Boolean).slice(-6)) input.onLog(`[stderr] ${line}`);
    });
    child.on('error', error => {
      if (settled) return;
      clearTimeout(timer);
      input.signal.removeEventListener('abort', onAbort);
      settled = true;
      reject(error);
    });
    child.on('close', exitCode => {
      if (settled) return;
      clearTimeout(timer);
      input.signal.removeEventListener('abort', onAbort);
      settled = true;
      const summary = exitCode === 0
        ? `脚本执行通过（退出码 0）：${command}`
        : `脚本执行失败（退出码 ${exitCode ?? 'null'}）：${command}`;
      resolve({ exitCode, stdout, stderr, command, summary });
    });
  });
}

export class LoopRunner {
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly pumping = new Set<string>();

  constructor(private readonly options: LoopRunnerOptions) {}

  private emit(event: LoopRunEvent): void {
    this.options.emit?.(event);
  }

  private saveAndEmit(run: LoopRun): LoopRun {
    this.options.store.saveLoopRun(run);
    this.emit({ type: 'run-updated', run });
    return run;
  }

  listPendingGates() {
    return buildPendingLoopGates(this.options.store.listLoopTemplates(), this.options.store.listLoopRuns());
  }

  startRun(input: StartLoopRunInput): LoopRun {
    const template = this.options.store.getLoopTemplate(input.templateId);
    if (!template) throw new Error(`LOOP 模板不存在：${input.templateId}`);
    const now = nowIso();
    const run = createLoopRun(template, input, now);
    const running: LoopRun = { ...run, status: 'running', startedAt: now, updatedAt: now };
    this.saveAndEmit(running);
    void this.pump(running.id);
    return running;
  }

  pauseRun(runId: string): LoopRun {
    const run = this.options.store.getLoopRun(runId);
    if (!run) throw new Error('LOOP 运行不存在');
    if (run.status !== 'running') throw new Error('只有运行中的 LOOP 可以暂停');
    this.activeControllers.get(runId)?.abort();
    this.activeControllers.delete(runId);
    const now = nowIso();
    const paused: LoopRun = {
      ...run,
      status: 'paused',
      updatedAt: now,
      nodes: run.nodes.map(node => node.status === 'running'
        ? { ...node, status: 'pending', logs: [...node.logs, `[${now}] 用户手动暂停，可随时恢复执行`] }
        : node),
    };
    return this.saveAndEmit(paused);
  }

  resumeRun(runId: string): LoopRun {
    const run = this.options.store.getLoopRun(runId);
    if (!run) throw new Error('LOOP 运行不存在');
    if (run.status !== 'paused' && run.status !== 'failed') {
      throw new Error('只有已暂停或失败的 LOOP 可以恢复');
    }
    const now = nowIso();
    const resumed: LoopRun = {
      ...run,
      status: 'running',
      error: undefined,
      finishedAt: undefined,
      updatedAt: now,
      nodes: run.nodes.map(node => node.status === 'failed' ? { ...node, status: 'pending', error: undefined } : node),
    };
    this.saveAndEmit(resumed);
    void this.pump(runId);
    return resumed;
  }

  cancelRun(runId: string): LoopRun {
    const run = this.options.store.getLoopRun(runId);
    if (!run) throw new Error('LOOP 运行不存在');
    if (run.status === 'completed' || run.status === 'cancelled') return run;
    this.activeControllers.get(runId)?.abort();
    this.activeControllers.delete(runId);
    const now = nowIso();
    const cancelled: LoopRun = {
      ...run,
      status: 'cancelled',
      finishedAt: now,
      updatedAt: now,
      nodes: run.nodes.map(node => (node.status === 'running' || node.status === 'waiting_gate' || node.status === 'pending')
        ? { ...node, status: 'cancelled', finishedAt: now }
        : node),
    };
    return this.saveAndEmit(cancelled);
  }

  retryNode(runId: string, nodeId: string): LoopRun {
    const run = this.options.store.getLoopRun(runId);
    if (!run) throw new Error('LOOP 运行不存在');
    const reset = resetLoopRunFromNode(run, nodeId, nowIso());
    this.saveAndEmit(reset);
    void this.pump(runId);
    return reset;
  }

  resolveGate(input: ResolveLoopGateInput): LoopRun {
    const run = this.options.store.getLoopRun(input.runId);
    if (!run) throw new Error('LOOP 运行不存在');
    const template = this.options.store.getLoopTemplate(run.templateId);
    const updated = applyLoopGateDecision(template, run, input, nowIso());
    this.saveAndEmit(updated);
    if (updated.status === 'running') void this.pump(updated.id);
    return updated;
  }

  async waitForIdle(runId: string, timeoutMs = 15000): Promise<LoopRun> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const run = this.options.store.getLoopRun(runId);
      if (!run) throw new Error('LOOP 运行不存在');
      if (!this.pumping.has(runId) && run.status !== 'running') return run;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const latest = this.options.store.getLoopRun(runId);
    if (!latest) throw new Error('LOOP 运行不存在');
    return latest;
  }

  private resolveWorkingDirectory(run: LoopRun): { cwd: string; projectName?: string } {
    if (run.projectId) {
      const project = this.options.store.listProjects().find(item => item.id === run.projectId);
      if (project) return { cwd: project.path, projectName: project.name };
    }
    if (run.deliveryProjectId) {
      const dp = this.options.store.listDeliveryTaskProjects().find(item => item.id === run.deliveryProjectId);
      if (dp) return { cwd: this.options.dataRoot, projectName: dp.name };
    }
    return { cwd: this.options.dataRoot };
  }

  private async pump(runId: string): Promise<void> {
    if (this.pumping.has(runId)) return;
    this.pumping.add(runId);
    try {
      while (true) {
        const current = this.options.store.getLoopRun(runId);
        if (!current || current.status !== 'running') break;
        const nextNode = findNextPendingNode(current);
        if (!nextNode) {
          const now = nowIso();
          this.saveAndEmit({ ...current, status: 'completed', currentNodeId: undefined, finishedAt: now, updatedAt: now });
          break;
        }
        const template = this.options.store.getLoopTemplate(current.templateId);
        const nodeDef: LoopNodeDefinition = template?.nodes.find(n => n.id === nextNode.nodeId) ?? {
          id: nextNode.nodeId,
          title: nextNode.nodeTitle,
          kind: nextNode.kind,
        };

        if (nextNode.kind === 'human_gate') {
          const now = nowIso();
          const waiting: LoopRun = {
            ...current,
            status: 'waiting_gate',
            currentNodeId: nextNode.nodeId,
            updatedAt: now,
            nodes: current.nodes.map(n => n.nodeId === nextNode.nodeId
              ? { ...n, status: 'waiting_gate', attempt: n.attempt + 1, startedAt: now, logs: [...n.logs, `[${now}] 进入人工确认关口，等待审批放行或打回返工`] }
              : n),
          };
          this.saveAndEmit(waiting);
          break;
        }

        const startedAt = nowIso();
        const startedRun: LoopRun = {
          ...current,
          currentNodeId: nextNode.nodeId,
          updatedAt: startedAt,
          nodes: current.nodes.map(n => n.nodeId === nextNode.nodeId
            ? { ...n, status: 'running', attempt: n.attempt + 1, startedAt, finishedAt: undefined, error: undefined, logs: [...n.logs, `[${startedAt}] 开始执行节点「${n.nodeTitle}」（第 ${n.attempt + 1} 次）`] }
            : n),
        };
        this.saveAndEmit(startedRun);

        const controller = new AbortController();
        this.activeControllers.set(runId, controller);
        const { cwd, projectName } = this.resolveWorkingDirectory(startedRun);

        try {
          const activeNode = startedRun.nodes.find(n => n.nodeId === nextNode.nodeId)!;
          if (nextNode.kind === 'script') {
            await this.runScriptNode(startedRun, activeNode, nodeDef, cwd, controller.signal);
          } else if (nextNode.kind === 'sub_loop') {
            await this.runSubLoopNode(startedRun, activeNode, nodeDef, cwd, projectName, controller.signal);
          } else {
            await this.runAgentNode(startedRun, activeNode, nodeDef, cwd, projectName, controller.signal);
          }
        } catch (error) {
          const latest = this.options.store.getLoopRun(runId);
          if (!latest || latest.status === 'paused' || latest.status === 'cancelled') break;
          const finishedAt = nowIso();
          const message = error instanceof Error ? error.message : String(error);
          const failed: LoopRun = {
            ...latest,
            status: 'failed',
            error: `节点「${nextNode.nodeTitle}」执行失败：${message}`,
            updatedAt: finishedAt,
            nodes: latest.nodes.map(n => n.nodeId === nextNode.nodeId ? {
              ...n,
              status: 'failed',
              finishedAt,
              durationMs: n.startedAt ? Math.max(0, Date.parse(finishedAt) - Date.parse(n.startedAt)) : 0,
              error: message,
              logs: [...n.logs, `[${finishedAt}] 执行失败：${message}`],
            } : n),
          };
          this.saveAndEmit(failed);
          break;
        } finally {
          if (this.activeControllers.get(runId) === controller) this.activeControllers.delete(runId);
        }
      }
    } finally {
      this.pumping.delete(runId);
    }
  }

  private appendNodeLog(runId: string, nodeId: string, line: string): void {
    const latest = this.options.store.getLoopRun(runId);
    if (!latest || latest.status !== 'running') return;
    const updated: LoopRun = {
      ...latest,
      updatedAt: nowIso(),
      nodes: latest.nodes.map(n => n.nodeId === nodeId ? { ...n, logs: [...n.logs.slice(-199), line] } : n),
    };
    this.saveAndEmit(updated);
  }

  private appendNodeToolTrace(runId: string, nodeId: string, trace: LoopNodeToolTrace): void {
    const latest = this.options.store.getLoopRun(runId);
    if (!latest || latest.status !== 'running') return;
    const updated: LoopRun = {
      ...latest,
      updatedAt: nowIso(),
      nodes: latest.nodes.map(n => n.nodeId === nodeId ? { ...n, toolTraces: [...n.toolTraces.slice(-79), trace] } : n),
    };
    this.saveAndEmit(updated);
  }

  private async runScriptNode(run: LoopRun, node: LoopNodeRun, nodeDef: LoopNodeDefinition, cwd: string, signal: AbortSignal): Promise<void> {
    const command = run.scriptOverrides?.[node.nodeId]?.trim() || nodeDef.scriptCommand?.trim() || 'auto-verify';
    const executor = this.options.scriptExecutor ?? defaultScriptExecutor;
    const result = await executor({
      command,
      cwd,
      timeoutSec: nodeDef.scriptTimeoutSec ?? 180,
      signal,
      onLog: line => this.appendNodeLog(run.id, node.nodeId, line),
    });
    const latest = this.options.store.getLoopRun(run.id);
    if (!latest || latest.status !== 'running') return;
    const finishedAt = nowIso();
    const artifact: LoopNodeArtifact = {
      id: `art-${randomUUID().slice(0, 8)}`,
      name: `${node.nodeTitle}-执行日志.log`,
      kind: 'log',
      content: [`$ ${result.command}`, `退出码: ${result.exitCode ?? 'null'}`, '', result.stdout, result.stderr ? `--- STDERR ---\n${result.stderr}` : ''].filter(Boolean).join('\n'),
      createdAt: finishedAt,
    };
    if (result.exitCode !== 0) {
      const failed: LoopRun = {
        ...latest,
        status: 'failed',
        error: result.summary,
        updatedAt: finishedAt,
        nodes: latest.nodes.map(n => n.nodeId === node.nodeId ? {
          ...n,
          status: 'failed',
          finishedAt,
          durationMs: n.startedAt ? Math.max(0, Date.parse(finishedAt) - Date.parse(n.startedAt)) : 0,
          exitCode: result.exitCode,
          outputSummary: result.summary,
          error: result.summary,
          artifacts: [...n.artifacts, artifact],
          logs: [...n.logs, `[${finishedAt}] ${result.summary}`],
        } : n),
      };
      this.saveAndEmit(failed);
      return;
    }
    const succeeded: LoopRun = {
      ...latest,
      updatedAt: finishedAt,
      nodes: latest.nodes.map(n => n.nodeId === node.nodeId ? {
        ...n,
        status: 'succeeded',
        finishedAt,
        durationMs: n.startedAt ? Math.max(0, Date.parse(finishedAt) - Date.parse(n.startedAt)) : 0,
        exitCode: 0,
        outputSummary: result.summary,
        artifacts: [...n.artifacts, artifact],
        logs: [...n.logs, `[${finishedAt}] ${result.summary}`],
      } : n),
    };
    this.saveAndEmit(succeeded);
  }

  private async runSubLoopNode(run: LoopRun, node: LoopNodeRun, nodeDef: LoopNodeDefinition, cwd: string, projectName: string | undefined, signal: AbortSignal): Promise<void> {
    const subTemplate = nodeDef.subLoopTemplateId ? this.options.store.getLoopTemplate(nodeDef.subLoopTemplateId) : undefined;
    if (!subTemplate) throw new Error(`找不到子 LOOP 模板：${nodeDef.subLoopTemplateId || '未指定'}`);
    const summaries: string[] = [];
    for (const child of subTemplate.nodes) {
      if (signal.aborted) throw new Error('子 LOOP 已被暂停或取消');
      if (child.kind === 'human_gate') {
        summaries.push(`- [子关口跳过] ${child.title}`);
        continue;
      }
      if (child.kind === 'script') {
        const executor = this.options.scriptExecutor ?? defaultScriptExecutor;
        const res = await executor({ command: child.scriptCommand || 'auto-verify', cwd, timeoutSec: child.scriptTimeoutSec ?? 180, signal, onLog: line => this.appendNodeLog(run.id, node.nodeId, `[${child.title}] ${line}`) });
        if (res.exitCode !== 0) throw new Error(`子 LOOP 脚本「${child.title}」失败（退出码 ${res.exitCode}）`);
        summaries.push(`- ${child.title}：${res.summary}`);
      } else if (child.kind === 'agent') {
        const prompt = renderLoopNodePrompt(run, child, projectName);
        const res = await this.executeAgentWithRuntime(run, node, child, prompt, cwd, signal);
        summaries.push(`- ${child.title}：${res.summary}`);
      }
    }
    const latest = this.options.store.getLoopRun(run.id);
    if (!latest || latest.status !== 'running') return;
    const finishedAt = nowIso();
    const content = summaries.join('\n') || `子 LOOP「${subTemplate.name}」执行完成`;
    const artifact: LoopNodeArtifact = {
      id: `art-${randomUUID().slice(0, 8)}`,
      name: `${subTemplate.name}-子流程汇总.md`,
      kind: 'markdown',
      content,
      createdAt: finishedAt,
    };
    this.saveAndEmit({
      ...latest,
      updatedAt: finishedAt,
      nodes: latest.nodes.map(n => n.nodeId === node.nodeId ? {
        ...n,
        status: 'succeeded',
        finishedAt,
        durationMs: n.startedAt ? Math.max(0, Date.parse(finishedAt) - Date.parse(n.startedAt)) : 0,
        outputSummary: content.slice(0, 2000),
        artifacts: [...n.artifacts, artifact],
        logs: [...n.logs, `[${finishedAt}] 子 LOOP「${subTemplate.name}」完成`],
      } : n),
    });
  }

  private async runAgentNode(run: LoopRun, node: LoopNodeRun, nodeDef: LoopNodeDefinition, cwd: string, projectName: string | undefined, signal: AbortSignal): Promise<void> {
    const prompt = renderLoopNodePrompt(run, nodeDef, projectName);
    const result = await this.executeAgentWithRuntime(run, node, nodeDef, prompt, cwd, signal);
    const latest = this.options.store.getLoopRun(run.id);
    if (!latest || latest.status !== 'running') return;
    const finishedAt = nowIso();
    const artifact: LoopNodeArtifact = {
      id: `art-${randomUUID().slice(0, 8)}`,
      name: `${node.nodeTitle}-产物.md`,
      kind: 'markdown',
      content: result.markdown,
      createdAt: finishedAt,
    };
    this.saveAndEmit({
      ...latest,
      updatedAt: finishedAt,
      nodes: latest.nodes.map(n => n.nodeId === node.nodeId ? {
        ...n,
        status: 'succeeded',
        runtimeKind: result.runtimeKind,
        model: result.model,
        finishedAt,
        durationMs: n.startedAt ? Math.max(0, Date.parse(finishedAt) - Date.parse(n.startedAt)) : 0,
        outputSummary: result.summary,
        toolTraces: result.toolTraces.length ? result.toolTraces : n.toolTraces,
        artifacts: [...n.artifacts, artifact],
        logs: [...n.logs, `[${finishedAt}] Agent 节点完成（${result.runtimeKind} / ${result.model}）`],
      } : n),
    });
  }

  private async executeAgentWithRuntime(
    run: LoopRun,
    node: LoopNodeRun,
    nodeDef: LoopNodeDefinition,
    prompt: string,
    cwd: string,
    signal: AbortSignal,
  ): Promise<LoopAgentExecutionResult> {
    if (this.options.agentExecutor) {
      return this.options.agentExecutor({
        run,
        node,
        nodeDef,
        prompt,
        cwd,
        signal,
        onLog: line => this.appendNodeLog(run.id, node.nodeId, line),
        onTool: trace => this.appendNodeToolTrace(run.id, node.nodeId, trace),
      });
    }
    const settings = this.options.settings;
    if (!settings) throw new Error('未初始化模型配置服务，无法执行 Agent 节点');
    const profiles = settings.profiles();
    const defaults = this.options.store.getSessionModelDefaults();
    const providerId = nodeDef.providerId ?? run.providerId ?? defaults?.providerId ?? profiles[0]?.id;
    const provider = profiles.find(item => item.id === providerId) ?? profiles[0];
    if (!provider || !provider.models.length) throw new Error('请先在全局设置中配置可用的模型服务与 API Key');
    const model = nodeDef.model ?? run.model ?? (provider.id === defaults?.providerId ? defaults.model : undefined) ?? provider.defaultModel ?? provider.models[0];
    const apiKey = settings.credential(provider.id).read(provider.baseUrl);
    if (!apiKey) throw new Error(`模型服务「${provider.name}」未配置 API Key`);
    const inferredRuntime = resolveModelRuntime(provider, model);
    const runtimeKind: RuntimeKind = nodeDef.runtimeKind ?? run.runtimeKind ?? inferredRuntime ?? 'codex';
    const expert = nodeDef.expertId ? this.options.store.expertProfiles().find(item => item.id === nodeDef.expertId) : undefined;
    const developerInstructions = [
      expert ? `【LOOP 节点角色：${expert.name}】` : `【LOOP 节点：${nodeDef.title}】`,
      expert ? `工作步骤：${expert.steps.join(' → ')}` : '',
      expert ? `输出要求：${expert.output}` : '',
      expert ? `检查要求：${expert.checks}` : '',
      nodeDef.workspaceMode === 'read' ? '本节点为只读分析/审查阶段，严禁修改工作区文件或执行破坏性命令。' : '本节点允许按确认方案修改当前工作区文件。',
    ].filter(Boolean).join('\n');

    const runtimeHome = path.join(this.options.dataRoot, 'runtime', 'loop-nodes', node.id);
    const runtimeOptions: RuntimeOptions = {
      executable: this.options.codexExecutable ?? '',
      home: runtimeHome,
      baseUrl: provider.baseUrl,
      model,
      apiKey,
      runtimeAccess: this.options.store.getRuntimeAccess(),
      shellToolEnabled: nodeDef.workspaceMode !== 'read',
      developerInstructions,
    };

    let adapter: RuntimeAdapter;
    if (runtimeKind === 'claude_agent_sdk') {
      adapter = createClaudeAgentSdkRuntimeAdapter({
        model,
        apiKey,
        relayBaseUrl: provider.baseUrl,
        executablePath: this.options.claudeExecutable ?? '',
        delegationMode: 'off',
        additionalSystemPrompt: developerInstructions,
      });
    } else if (runtimeKind === 'antigravity_sdk') {
      const sdkRoot = path.join(this.options.resourcesRoot ?? '', 'runtime', 'antigravity_sdk');
      adapter = new AntigravityRuntimeAdapter({
        ...runtimeOptions,
        executable: path.join(sdkRoot, 'python', 'python.exe'),
        sidecar: path.join(sdkRoot, 'sidecar.py'),
        baseUrl: provider.baseUrl.replace(/\/v1(?:beta)?\/?$/i, '').replace(/\/$/, ''),
        delegationMode: 'off',
        isFullAccess: () => nodeDef.workspaceMode !== 'read',
      });
    } else {
      adapter = createCodexRuntimeAdapter(runtimeOptions);
    }

    let answer = '';
    const logs: string[] = [];
    const toolTraces: LoopNodeToolTrace[] = [];
    const unsub = adapter.onEvent((event: RuntimeEvent) => {
      if (event.type === 'message' && event.text) {
        answer = settings.redactContent(event.text).slice(0, 64000);
      } else if (event.type === 'tool' || event.performance || event.activity) {
        const text = settings.redactContent(event.text || event.performance?.operation || '').slice(0, 400);
        if (text) {
          const trace: LoopNodeToolTrace = {
            id: `tr-${randomUUID().slice(0, 8)}`,
            toolName: event.performance?.operation || event.activity?.kind || event.type,
            summary: text,
            status: event.performance?.phase === 'started'
              ? 'running'
              : (event.performance?.exitCode !== undefined && event.performance?.exitCode !== null && event.performance.exitCode !== 0)
                ? 'failed'
                : 'completed',
            timestamp: nowIso(),
          };
          toolTraces.push(trace);
          this.appendNodeToolTrace(run.id, node.nodeId, trace);
        }
      }
    });
    const onAbort = () => { void adapter.close(); };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await adapter.start();
      const threadId = await adapter.startSession(cwd);
      await adapter.sendTurn(threadId, prompt, cwd);
      if (signal.aborted) throw new Error('节点已被暂停或取消');
      if (!answer.trim()) throw new Error('Agent 未返回有效内容');
      const summary = answer.replace(/\s+/g, ' ').trim().slice(0, 600);
      return { summary, markdown: answer, runtimeKind, model, toolTraces, logs };
    } finally {
      signal.removeEventListener('abort', onAbort);
      unsub();
      await adapter.close().catch(() => {});
    }
  }
}
