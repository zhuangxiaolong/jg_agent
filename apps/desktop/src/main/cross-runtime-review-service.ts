import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  CrossRuntimeReviewConfig,
  CrossRuntimeReviewRun,
  CrossRuntimeReviewRuntime,
  CrossRuntimeReviewSnapshot,
  ReviewSnapshotFile,
  Session,
} from '../../../../packages/domain/src';
import {
  CROSS_RUNTIME_REVIEW_RUNTIMES,
  isSameRuntimeAndModel,
  normalizeCrossRuntimeReviewConfig,
} from '../../../../packages/domain/src';
import { resolveModelRuntime } from '../../../../packages/domain/src/runtime-compatibility';
import {
  createClaudeAgentSdkRuntimeAdapter,
  createCodexRuntimeAdapter,
  type ClaudeRuntimeOptions,
  type RuntimeAdapter,
  type RuntimeOptions,
} from '../../../../packages/agent-runtime/src';
import { AntigravityRuntimeAdapter } from '../../../../packages/agent-runtime/src/antigravity-adapter';
import { applicableDocuments } from '../../../../packages/policy/src';
import type { LocalStore } from '../../../../packages/storage/src';
import type { GitConnector } from '../../../../packages/git-connector/src';
import type { SettingsService } from './settings';
import {
  buildReviewResultInstructions,
  parseAndVerifyReviewResultV2,
  type ObservedReadEvidence,
} from './review-result-service';

export interface CrossRuntimeReviewServiceOptions {
  store: LocalStore;
  settings: SettingsService;
  git: GitConnector;
  dataRoot: string;
  codexExecutable: string;
  claudeExecutable?: string;
  antigravitySdkRoot?: string;
  runtimeFactory?: (kind: CrossRuntimeReviewRuntime, options: RuntimeOptions) => RuntimeAdapter;
  onRunUpdated?: (run: CrossRuntimeReviewRun) => void;
}

export interface ResolvedReviewExecution {
  providerId: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  runtimeKind: CrossRuntimeReviewRuntime;
  sameAsDeveloper: boolean;
}

export class CrossRuntimeReviewService {
  private readonly activeRuns = new Map<string, { adapter: RuntimeAdapter; cancelled: boolean }>();

  constructor(private readonly options: CrossRuntimeReviewServiceOptions) {}

  getConfig(): CrossRuntimeReviewConfig {
    return this.options.store.getCrossRuntimeReviewConfig();
  }

  saveConfig(patch: Partial<CrossRuntimeReviewConfig>): CrossRuntimeReviewConfig {
    const normalized = normalizeCrossRuntimeReviewConfig(patch);
    if (normalized.enabled) {
      // 启用前验证配置的 provider / model / runtime 基本完整性
      if (!normalized.providerId) throw new Error('启用独立审查前请选择审查中转站');
      if (!normalized.model) throw new Error('启用独立审查前请选择审查模型');
      const provider = this.options.settings.profiles().find(item => item.id === normalized.providerId);
      if (!provider) throw new Error('所选审查中转站不存在');
      if (!provider.hasKey) throw new Error('所选审查中转站尚未配置 API Key');
      if (!provider.models.includes(normalized.model)) throw new Error('所选审查模型不在该中转站的可用模型列表中');
      const inferred = resolveModelRuntime(provider, normalized.model);
      if (normalized.runtimeKind && normalized.runtimeKind !== inferred && !(inferred === 'antigravity_sdk' && normalized.runtimeKind === 'antigravity_sdk')) {
        // 允许用户显式锁定 runtimeKind，但给出兼容校验提示：Claude 模型不能走 Codex，Gemini 模型须走 antigravity_sdk
        if (inferred === 'antigravity_sdk' && normalized.runtimeKind !== 'antigravity_sdk') {
          throw new Error('Gemini 模型仅支持使用 Antigravity SDK Runtime 审查');
        }
        if (inferred === 'claude_agent_sdk' && normalized.runtimeKind !== 'claude_agent_sdk') {
          throw new Error('Claude 模型仅支持使用 Claude Agent SDK Runtime 审查');
        }
      }
    }
    return this.options.store.saveCrossRuntimeReviewConfig(normalized);
  }

  listRuns(sessionId: string): CrossRuntimeReviewRun[] {
    return this.options.store.getCrossRuntimeReviewRuns(sessionId);
  }

  isRunning(sessionId: string): boolean {
    return this.activeRuns.has(sessionId);
  }

  /**
   * 校验并解析审查侧中转站、模型、Runtime 与凭据。
   * 严禁在配置失效时静默回退到开发侧模型或默认中转站。
   */
  resolveExecution(session: Session, configOverride?: Partial<CrossRuntimeReviewConfig>): ResolvedReviewExecution {
    const config = configOverride
      ? normalizeCrossRuntimeReviewConfig({ ...this.getConfig(), ...configOverride })
      : this.getConfig();
    if (!config.providerId || !config.model) {
      throw new Error('未配置审查中转站或审查模型');
    }
    const provider = this.options.settings.profiles().find(item => item.id === config.providerId);
    if (!provider) throw new Error('审查中转站不存在或已被删除');
    if (!provider.models.includes(config.model)) throw new Error('审查模型不在所选中转站的可用模型列表中');
    const apiKey = this.options.settings.credential(provider.id).read(provider.baseUrl);
    if (!apiKey) throw new Error('审查中转站尚未配置 API Key');

    const inferred = resolveModelRuntime(provider, config.model);
    const runtimeKind: CrossRuntimeReviewRuntime = config.runtimeKind
      ? config.runtimeKind
      : CROSS_RUNTIME_REVIEW_RUNTIMES.includes(inferred as CrossRuntimeReviewRuntime)
        ? inferred as CrossRuntimeReviewRuntime
        : 'codex';

    if (runtimeKind === 'antigravity_sdk' && !this.options.store.getAntigravitySettings().antigravity_sdk) {
      throw new Error('Antigravity SDK 已停用，请先启用或更换审查 Runtime');
    }
    if (inferred === 'antigravity_sdk' && runtimeKind !== 'antigravity_sdk') {
      throw new Error('Gemini 审查模型必须使用 Antigravity SDK Runtime');
    }
    if (inferred === 'claude_agent_sdk' && runtimeKind !== 'claude_agent_sdk') {
      throw new Error('Claude 审查模型必须使用 Claude Agent SDK Runtime');
    }

    return {
      providerId: provider.id,
      baseUrl: provider.baseUrl,
      apiKey,
      model: config.model,
      runtimeKind,
      sameAsDeveloper: isSameRuntimeAndModel(session, { runtimeKind, model: config.model }),
    };
  }

  /**
   * 采集当前工作区的变更文件指纹快照（用于审查前后检测 stale）。
   */
  async captureSnapshot(session: Session): Promise<CrossRuntimeReviewSnapshot> {
    if (!session.workspacePath) throw new Error('当前会话未绑定工作区，无法采集审查快照');
    const diffs = await this.options.git.diff(session.workspacePath, true).catch(() => []);
    const changedFiles: ReviewSnapshotFile[] = [];
    const hashParts: string[] = [];
    for (const file of diffs) {
      const normalized = file.path.replaceAll('\\', '/');
      let sha256: string | undefined;
      try {
        const content = await readFile(path.join(session.workspacePath, file.path));
        sha256 = createHash('sha256').update(content).digest('hex');
      } catch {
        sha256 = undefined;
      }
      changedFiles.push({ path: normalized, status: file.status, ...(sha256 ? { sha256 } : {}) });
      hashParts.push(`${file.status}:${normalized}:${sha256 ?? 'missing'}`);
    }
    hashParts.sort();
    const fingerprint = createHash('sha256').update(hashParts.join('\n'), 'utf8').digest('hex');
    return {
      id: `snap-${randomUUID().slice(0, 12)}`,
      sessionId: session.id,
      projectId: session.projectId,
      workspacePath: session.workspacePath,
      fingerprint,
      changedFiles,
      capturedAt: new Date().toISOString(),
    };
  }

  async cancelReview(sessionId: string): Promise<void> {
    const active = this.activeRuns.get(sessionId);
    if (!active) return;
    active.cancelled = true;
    await active.adapter.close().catch(() => undefined);
    this.activeRuns.delete(sessionId);
  }

  /**
   * 启动一次 P0 独立只读审查（不自动修改代码，不运行命令）。
   */
  async runReview(session: Session, userGoal: string, configOverride?: Partial<CrossRuntimeReviewConfig>): Promise<CrossRuntimeReviewRun> {
    if (this.activeRuns.has(session.id)) throw new Error('当前会话已有正在运行的独立审查');
    if (!session.workspacePath) throw new Error('当前会话未绑定工作区，无法执行代码审查');
    const startedAt = new Date().toISOString();
    const startMs = Date.now();
    const snapshot = await this.captureSnapshot(session);
    let execution: ResolvedReviewExecution;
    try {
      execution = this.resolveExecution(session, configOverride);
    } catch (error) {
      const blocked: CrossRuntimeReviewRun = {
        id: `rev-${randomUUID().slice(0, 12)}`,
        sessionId: session.id,
        projectId: session.projectId,
        status: 'blocked',
        providerId: configOverride?.providerId ?? this.getConfig().providerId,
        runtimeKind: configOverride?.runtimeKind ?? this.getConfig().runtimeKind ?? 'codex',
        model: configOverride?.model ?? this.getConfig().model,
        sameAsDeveloper: false,
        snapshot,
        error: error instanceof Error ? error.message : String(error),
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startMs,
      };
      this.persist(blocked);
      return blocked;
    }

    const run: CrossRuntimeReviewRun = {
      id: `rev-${randomUUID().slice(0, 12)}`,
      sessionId: session.id,
      projectId: session.projectId,
      status: 'running',
      providerId: execution.providerId,
      runtimeKind: execution.runtimeKind,
      model: execution.model,
      sameAsDeveloper: execution.sameAsDeveloper,
      snapshot,
      startedAt,
    };
    this.persist(run);

    if (snapshot.changedFiles.length === 0) {
      const done: CrossRuntimeReviewRun = {
        ...run,
        status: 'completed',
        result: {
          schemaVersion: 2,
          outcome: 'completed',
          summary: '工作区当前无变更文件，跳过独立审查。',
          coverage: [],
          findings: [],
          unresolved: [],
        },
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startMs,
      };
      this.persist(done);
      return done;
    }

    const documents = applicableDocuments(this.options.store.listDocuments(), session);
    const rulesText = documents.map(doc => `【规范：${doc.name}】\n${doc.content}`).join('\n\n');
    const instructions = `${rulesText ? `${rulesText}\n\n` : ''}${buildReviewResultInstructions()}`;
    const observedEvidence = new Map<string, ObservedReadEvidence>();
    const observeRead = (relativePath: string, result: Record<string, unknown>) => {
      const hash = typeof result.hash === 'string' ? result.hash : '';
      const startLine = typeof result.startLine === 'number' ? result.startLine : 0;
      const endLine = typeof result.endLine === 'number' ? result.endLine : 0;
      const content = typeof result.content === 'string' ? result.content : '';
      if (!/^[a-f0-9]{64}$/i.test(hash) || startLine < 1 || endLine < startLine) return;
      const normalized = relativePath.replaceAll('\\', '/');
      const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
      const prev = observedEvidence.get(key);
      observedEvidence.set(key, {
        hash,
        segments: [...(prev?.hash === hash ? prev.segments : []), { startLine, endLine, content }],
      });
    };

    const allowedTools = new Set(['list_project_files', 'search_project_files', 'read_project_file', 'search_dictionary', 'read_dictionary']);
    const toolGateway: NonNullable<RuntimeOptions['toolGateway']> = async (request, operation) => {
      if (!allowedTools.has(request.toolName)) {
        throw new Error(`只读审查模式禁止调用工具：${request.toolName}`);
      }
      const result = await operation();
      if (request.toolName === 'read_project_file' && typeof result.path === 'string') {
        observeRead(result.path, result);
      }
      return result;
    };

    const runtimeOptions: RuntimeOptions = {
      executable: this.options.codexExecutable,
      home: path.join(this.options.dataRoot, 'runtime', 'cross-reviews', run.id),
      baseUrl: execution.baseUrl,
      model: execution.model,
      apiKey: execution.apiKey,
      runtimeAccess: 'confirm',
      shellToolEnabled: false,
      delegationMode: 'off',
      developerInstructions: instructions,
      dictionaries: documents.filter(doc => doc.kind === 'dictionary'),
      executionMode: 'controlled_analysis',
      toolGateway,
    };

    const adapter = this.createAdapter(execution.runtimeKind, execution.baseUrl, execution.model, execution.apiKey, instructions, runtimeOptions, session);
    const activeEntry = { adapter, cancelled: false };
    this.activeRuns.set(session.id, activeEntry);

    let lastAssistantMessage = '';
    const collectedDeltas: string[] = [];
    const unsubscribe = adapter.onEvent(event => {
      if (event.type === 'message' && event.text.trim()) lastAssistantMessage = event.text;
      if (event.type === 'delta' && event.text) collectedDeltas.push(event.text);
    });

    try {
      await adapter.start();
      const threadId = await adapter.startSession(session.workspacePath);
      const changedList = snapshot.changedFiles.map(file => `- [${file.status}] ${file.path}`).join('\n');
      const prompt = [
        `请对当前工作区以下变更进行独立只读代码审查（快照 ID：${snapshot.id}，指纹：${snapshot.fingerprint.slice(0, 12)}）。`,
        `原始任务目标：${userGoal.trim() || '未提供具体任务描述，请基于变更文件审查正确性、安全性、事务边界与异常处理。'}`,
        `变更文件列表：\n${changedList}`,
        '请先实际调用 read_project_file / search_project_files 读取相关文件，最后严格输出单个 ReviewResultV2 JSON 对象。',
      ].join('\n\n');
      await adapter.sendTurn(threadId, prompt, session.workspacePath);
      if (activeEntry.cancelled) {
        const cancelled: CrossRuntimeReviewRun = { ...run, status: 'cancelled', finishedAt: new Date().toISOString(), durationMs: Date.now() - startMs };
        this.persist(cancelled);
        return cancelled;
      }

      // 审查完成后复核工作区指纹；若期间发生外部改动则标记 stale
      const afterSnapshot = await this.captureSnapshot(session);
      if (afterSnapshot.fingerprint !== snapshot.fingerprint) {
        const stale: CrossRuntimeReviewRun = {
          ...run,
          status: 'stale',
          error: '审查期间工作区文件发生变化，本轮审查结果已失效，请重新触发审查',
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
        };
        this.persist(stale);
        return stale;
      }

      const rawOutput = lastAssistantMessage.trim() || collectedDeltas.join('').trim();
      const parsed = parseAndVerifyReviewResultV2(rawOutput, observedEvidence, snapshot.id);
      if (!parsed.result) {
        const failed: CrossRuntimeReviewRun = {
          ...run,
          status: 'failed',
          error: parsed.error ?? '审查结果未通过结构化与证据核验',
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
        };
        this.persist(failed);
        return failed;
      }

      const finished: CrossRuntimeReviewRun = {
        ...run,
        status: parsed.result.outcome,
        result: parsed.result,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startMs,
      };
      this.persist(finished);
      return finished;
    } catch (error) {
      const failed: CrossRuntimeReviewRun = {
        ...run,
        status: activeEntry.cancelled ? 'cancelled' : 'failed',
        error: activeEntry.cancelled ? undefined : (error instanceof Error ? error.message : String(error)),
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startMs,
      };
      this.persist(failed);
      return failed;
    } finally {
      unsubscribe();
      this.activeRuns.delete(session.id);
      await adapter.close().catch(() => undefined);
    }
  }

  private createAdapter(
    kind: CrossRuntimeReviewRuntime,
    baseUrl: string,
    model: string,
    apiKey: string,
    instructions: string,
    runtimeOptions: RuntimeOptions,
    session: Session,
  ): RuntimeAdapter {
    if (this.options.runtimeFactory) return this.options.runtimeFactory(kind, runtimeOptions);
    if (kind === 'antigravity_sdk') {
      const sdkRoot = this.options.antigravitySdkRoot ?? '';
      return new AntigravityRuntimeAdapter({
        ...runtimeOptions,
        executable: path.join(sdkRoot, 'jg-antigravity-sidecar.exe'),
        sidecar: path.join(sdkRoot, 'jg-antigravity-sidecar.exe'),
        baseUrl: baseUrl.replace(/\/v1(?:beta)?\/?$/i, '').replace(/\/$/, ''),
        projectName: session.projectId,
        delegationMode: 'off',
        shellToolEnabled: false,
        isFullAccess: () => false,
        maxModelCalls: 40,
        sanitizeToolResult: data => { this.options.settings.assertCleanValue(data); return data; },
      });
    }
    if (kind === 'claude_agent_sdk') {
      if (!this.options.claudeExecutable) {
        throw new Error('Claude Agent SDK 可执行文件未配置，无法执行 Claude 独立审查');
      }
      const claudeOptions: ClaudeRuntimeOptions = {
        model,
        reasoningEffort: session.reasoningEffort,
        apiKey,
        relayBaseUrl: baseUrl,
        executablePath: this.options.claudeExecutable,
        controlledMode: true,
        delegationMode: 'off',
        additionalSystemPrompt: instructions,
        authorizedDirectories: () => ({ mode: 'restricted', directories: [] }),
        toolGateway: runtimeOptions.toolGateway,
      };
      return createClaudeAgentSdkRuntimeAdapter(claudeOptions);
    }
    return createCodexRuntimeAdapter(runtimeOptions);
  }

  private persist(run: CrossRuntimeReviewRun): void {
    this.options.store.saveCrossRuntimeReviewRun(run);
    this.options.onRunUpdated?.(run);
  }
}
