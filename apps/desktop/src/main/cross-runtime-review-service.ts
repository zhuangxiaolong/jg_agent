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
  normalizeReviewRelativePath,
  parseAndVerifyReviewResultV2,
  reviewEvidenceKey,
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
  private readonly activeRuns = new Map<string, { adapter?: RuntimeAdapter; cancelled: boolean; modelCalls: number }>();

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
   * 采集本轮树快照或当前工作区的变更文件指纹快照（区分 Git 失败、无变更与截断）。
   * 严禁吞掉 Git 读取异常，避免将读取失败误报为“无变更已完成”。
   */
  async captureSnapshot(
    session: Session,
    turnTrees?: { before: string; after: string },
  ): Promise<CrossRuntimeReviewSnapshot> {
    if (!session.workspacePath) throw new Error('当前会话未绑定工作区，无法采集审查快照');
    const changedFiles: ReviewSnapshotFile[] = [];
    const hashParts: string[] = [];
    let truncated = false;
    let totalChangedCount = 0;

    if (turnTrees) {
      const entries = await this.options.git.listTreeDiffFiles(session.workspacePath, turnTrees.before, turnTrees.after, true);
      totalChangedCount = entries.length;
      const maxEntries = 500;
      if (entries.length > maxEntries) truncated = true;
      for (const entry of entries.slice(0, maxEntries)) {
        const normalized = entry.path.replaceAll('\\', '/');
        let sha256: string | undefined;
        let beforeSha256: string | undefined;
        let fileError: string | undefined;
        let fileTruncated = false;
        try {
          if (entry.status !== 'D') {
            const afterBlob = await this.options.git.readTreeFile(session.workspacePath, turnTrees.after, entry.path, true);
            if (afterBlob.exists) {
              sha256 = afterBlob.sha256;
              fileTruncated = Boolean(afterBlob.truncated);
            } else {
              fileError = '快照中未找到变更后文件内容';
            }
          }
          if (entry.status === 'D' || entry.status === 'M') {
            const beforeBlob = await this.options.git.readTreeFile(session.workspacePath, turnTrees.before, entry.path, true);
            if (beforeBlob.exists) beforeSha256 = beforeBlob.sha256;
          }
        } catch (error) {
          fileError = error instanceof Error ? error.message : String(error);
        }
        changedFiles.push({
          path: normalized,
          status: entry.status,
          ...(sha256 ? { sha256 } : {}),
          ...(beforeSha256 ? { beforeSha256 } : {}),
          ...(fileError ? { error: fileError } : {}),
          ...(fileTruncated ? { truncated: true } : {}),
        });
        hashParts.push(`${entry.status}:${normalized}:${sha256 ?? beforeSha256 ?? (fileError ? 'error' : 'missing')}`);
      }
    } else {
      const diffs = await this.options.git.diff(session.workspacePath, true);
      for (const file of diffs) {
        if (file.status === '!' || file.path === '（其余变更未展开）') {
          truncated = true;
          continue;
        }
        totalChangedCount += 1;
        const normalized = file.path.replaceAll('\\', '/');
        let sha256: string | undefined;
        let fileError: string | undefined;
        if (file.status !== 'D') {
          try {
            const content = await readFile(path.join(session.workspacePath, file.path));
            sha256 = createHash('sha256').update(content).digest('hex');
          } catch (error) {
            fileError = error instanceof Error ? error.message : String(error);
          }
        }
        changedFiles.push({
          path: normalized,
          status: file.status,
          ...(sha256 ? { sha256 } : {}),
          ...(fileError ? { error: fileError } : {}),
        });
        hashParts.push(`${file.status}:${normalized}:${sha256 ?? (fileError ? 'error' : 'deleted')}`);
      }
    }

    hashParts.sort();
    const fingerprint = createHash('sha256').update(hashParts.join('\n'), 'utf8').digest('hex');
    return {
      id: `snap-${randomUUID().slice(0, 12)}`,
      sessionId: session.id,
      projectId: session.projectId,
      workspacePath: session.workspacePath,
      fingerprint,
      scope: turnTrees ? 'turn_tree' : 'workspace',
      ...(turnTrees ? { beforeRef: turnTrees.before, afterRef: turnTrees.after } : {}),
      totalChangedCount,
      ...(truncated ? { truncated: true } : {}),
      changedFiles,
      capturedAt: new Date().toISOString(),
    };
  }

  async cancelReview(sessionId: string): Promise<void> {
    const active = this.activeRuns.get(sessionId);
    if (!active) return;
    active.cancelled = true;
    if (active.adapter) {
      await active.adapter.close().catch(() => undefined);
    }
    if (this.activeRuns.get(sessionId) === active) {
      this.activeRuns.delete(sessionId);
    }
  }

  /**
   * 启动一次 P0 独立只读审查（不自动修改代码，不运行命令）。
   */
  async runReview(
    session: Session,
    userGoal: string,
    configOverride?: Partial<CrossRuntimeReviewConfig>,
    turnTrees?: { before: string; after: string },
  ): Promise<CrossRuntimeReviewRun> {
    if (this.activeRuns.has(session.id)) throw new Error('当前会话已有正在运行的独立审查');
    if (!session.workspacePath) throw new Error('当前会话未绑定工作区，无法执行代码审查');
    // 在第一次 await 之前同步占位，防止自动触发/手动点击/重复终态事件并发重入
    const activeEntry: { adapter?: RuntimeAdapter; cancelled: boolean; modelCalls: number } = { cancelled: false, modelCalls: 0 };
    this.activeRuns.set(session.id, activeEntry);

    const startedAt = new Date().toISOString();
    const startMs = Date.now();
    const emptySnapshot: CrossRuntimeReviewSnapshot = {
      id: `snap-${randomUUID().slice(0, 12)}`,
      sessionId: session.id,
      projectId: session.projectId,
      workspacePath: session.workspacePath,
      fingerprint: '',
      scope: turnTrees ? 'turn_tree' : 'workspace',
      changedFiles: [],
      capturedAt: startedAt,
    };

    let unsubscribe: (() => void) | undefined;
    try {
      let snapshot: CrossRuntimeReviewSnapshot;
      try {
        snapshot = await this.captureSnapshot(session, turnTrees);
      } catch (error) {
        const failed: CrossRuntimeReviewRun = {
          id: `rev-${randomUUID().slice(0, 12)}`,
          sessionId: session.id,
          projectId: session.projectId,
          status: 'failed',
          providerId: configOverride?.providerId ?? this.getConfig().providerId,
          runtimeKind: configOverride?.runtimeKind ?? this.getConfig().runtimeKind ?? 'codex',
          model: configOverride?.model ?? this.getConfig().model,
          sameAsDeveloper: false,
          snapshot: emptySnapshot,
          error: `无法采集变更快照：${error instanceof Error ? error.message : String(error)}`,
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
        };
        this.persist(failed);
        return failed;
      }

      if (activeEntry.cancelled) {
        const cancelled: CrossRuntimeReviewRun = {
          id: `rev-${randomUUID().slice(0, 12)}`,
          sessionId: session.id,
          projectId: session.projectId,
          status: 'cancelled',
          providerId: configOverride?.providerId ?? this.getConfig().providerId,
          runtimeKind: configOverride?.runtimeKind ?? this.getConfig().runtimeKind ?? 'codex',
          model: configOverride?.model ?? this.getConfig().model,
          sameAsDeveloper: false,
          snapshot,
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
        };
        this.persist(cancelled);
        return cancelled;
      }

      if (snapshot.changedFiles.length === 0 && !snapshot.truncated) {
        const skipped: CrossRuntimeReviewRun = {
          id: `rev-${randomUUID().slice(0, 12)}`,
          sessionId: session.id,
          projectId: session.projectId,
          status: 'skipped',
          providerId: configOverride?.providerId ?? this.getConfig().providerId,
          runtimeKind: configOverride?.runtimeKind ?? this.getConfig().runtimeKind ?? 'codex',
          model: configOverride?.model ?? this.getConfig().model,
          sameAsDeveloper: false,
          snapshot,
          result: {
            schemaVersion: 2,
            outcome: 'completed',
            summary: '本轮无有效变更文件，已跳过独立审查（未调用审查模型）。',
            coverage: [],
            coverageSummary: { expectedCount: 0, coveredCount: 0, missingFiles: [], unreadableFiles: [] },
            findings: [],
            unresolved: [],
          },
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
        };
        this.persist(skipped);
        return skipped;
      }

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
        const normalized = normalizeReviewRelativePath(relativePath);
        if (!normalized) return;
        const key = reviewEvidenceKey(normalized);
        const prev = observedEvidence.get(key);
        observedEvidence.set(key, {
          hash,
          segments: [...(prev?.hash === hash ? prev.segments : []), { startLine, endLine, content }],
        });
      };

      const allowedTools = new Set(['list_project_files', 'search_project_files', 'read_project_file', 'search_dictionary', 'read_dictionary']);
      const maxModelCalls = 40;
      const toolGateway: NonNullable<RuntimeOptions['toolGateway']> = async (request, operation) => {
        if (activeEntry.cancelled) throw new Error('独立审查已取消');
        if (!allowedTools.has(request.toolName)) {
          throw new Error(`只读审查模式禁止调用工具：${request.toolName}`);
        }
        const result = await operation();
        if (request.toolName === 'read_project_file' && typeof result.path === 'string') {
          observeRead(result.path, result);
        }
        return result;
      };
      const modelRequestGateway: NonNullable<RuntimeOptions['modelRequestGateway']> = () => {
        if (activeEntry.cancelled) throw new Error('独立审查已取消，停止发送模型请求');
        if (activeEntry.modelCalls >= maxModelCalls) {
          throw new Error(`独立审查已达到单次模型请求预算上限（${maxModelCalls} 次）`);
        }
        activeEntry.modelCalls += 1;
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
        modelRequestGateway,
      };

      const adapter = this.createAdapter(execution.runtimeKind, execution.baseUrl, execution.model, execution.apiKey, instructions, runtimeOptions, session);
      activeEntry.adapter = adapter;

      let lastAssistantMessage = '';
      const collectedDeltas: string[] = [];
      unsubscribe = adapter.onEvent(event => {
        if (event.type === 'message' && event.text.trim()) lastAssistantMessage = event.text;
        if (event.type === 'delta' && event.text) collectedDeltas.push(event.text);
      });

      try {
        await adapter.start();
        const threadId = await adapter.startSession(session.workspacePath);
        const preloadedSections: string[] = [];
        const preloadedFiles = new Set<string>();
        const MAX_PRELOAD_FILES = 20;
        const MAX_PRELOAD_FILE_CHARS = 12000;
        const MAX_PRELOAD_TOTAL_CHARS = 48000;
        let remainingPreloadChars = MAX_PRELOAD_TOTAL_CHARS;
        for (const file of snapshot.changedFiles) {
          if (preloadedSections.length >= MAX_PRELOAD_FILES || remainingPreloadChars <= 0) break;
          if (file.status === 'D' || file.error || !file.sha256) continue;
          const normalizedPath = normalizeReviewRelativePath(file.path);
          if (!normalizedPath) continue;
          try {
            let rawContent: string | undefined;
            let verifiedHash: string | undefined;
            if (snapshot.scope === 'turn_tree' && snapshot.afterRef) {
              const blob = await this.options.git.readTreeFile(session.workspacePath, snapshot.afterRef, file.path, true);
              if (blob.exists && typeof blob.content === 'string' && blob.sha256 === file.sha256 && !blob.content.includes('\0')) {
                rawContent = blob.content;
                verifiedHash = blob.sha256;
              }
            } else {
              const buf = await readFile(path.join(session.workspacePath, file.path));
              const digest = createHash('sha256').update(buf).digest('hex');
              if (digest === file.sha256 && !buf.includes(0)) {
                rawContent = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
                verifiedHash = digest;
              }
            }
            if (rawContent === undefined || !verifiedHash) continue;
            const budget = Math.min(MAX_PRELOAD_FILE_CHARS, remainingPreloadChars);
            const allLines = rawContent.split('\n');
            let loadedContent = '';
            let endLine = 0;
            let truncated = false;
            for (let i = 0; i < allLines.length; i += 1) {
              const line = allLines[i];
              const candidate = i === 0 ? line : `${loadedContent}\n${line}`;
              if (i > 0 && candidate.length > budget) {
                truncated = true;
                break;
              }
              loadedContent = candidate.slice(0, budget);
              endLine = i + 1;
              if (candidate.length > budget) {
                truncated = true;
                break;
              }
            }
            if (endLine < 1) continue;
            observeRead(normalizedPath, { hash: verifiedHash, startLine: 1, endLine, content: loadedContent });
            preloadedFiles.add(reviewEvidenceKey(normalizedPath));
            remainingPreloadChars -= loadedContent.length;
            const numbered = loadedContent.split('\n').map((line, idx) => `${idx + 1}: ${line}`).join('\n');
            preloadedSections.push(
              `--- ${normalizedPath} (已校验快照 SHA-256，行 1-${endLine}${truncated ? '，后续内容请调用 read_project_file 续读' : `，共 ${allLines.length} 行`}) ---\n${numbered}`,
            );
          } catch {
            // 预载失败时回退为模型按需调用 read_project_file 读取
          }
        }
        const pendingReadFiles = snapshot.changedFiles
          .filter(file => file.status !== 'D' && !file.error && !preloadedFiles.has(reviewEvidenceKey(normalizeReviewRelativePath(file.path) ?? file.path)))
          .map(file => file.path);
        const changedList = snapshot.changedFiles.map(file => `- [${file.status}] ${file.path}${file.error ? `（读取异常：${file.error}）` : ''}`).join('\n');
        const prompt = [
          `请对以下变更进行独立只读代码审查（快照 ID：${snapshot.id}，范围：${snapshot.scope === 'turn_tree' ? '本轮固定 Git 树增量' : '当前工作区'}，指纹：${snapshot.fingerprint.slice(0, 12)}）。`,
          `原始任务目标：${userGoal.trim() || '未提供具体任务描述，请基于变更文件审查正确性、安全性、事务边界与异常处理。'}`,
          `变更文件列表（共 ${snapshot.totalChangedCount ?? snapshot.changedFiles.length} 个${snapshot.truncated ? '，列表已截断' : ''}）：\n${changedList}`,
          ...(preloadedSections.length > 0 ? [`【平台已预载并校验的变更文件内容】\n以下文件已由平台按本轮快照 SHA-256 校验后直接提供，可直接作为审查证据；如需查看更多上下文或截断后续内容，请继续调用 read_project_file / search_project_files。\n\n${preloadedSections.join('\n\n')}`] : []),
          pendingReadFiles.length > 0
            ? `以下变更文件尚未预载，请先调用 read_project_file 实际读取后再输出 JSON：${pendingReadFiles.join(', ')}。最后严格输出单个 ReviewResultV2 JSON 对象。`
            : '所有可读取变更文件已由平台按快照预载并校验；如需补充上下文可调用 read_project_file / search_project_files，最后严格输出单个 ReviewResultV2 JSON 对象。',
        ].join('\n\n');
        await adapter.sendTurn(threadId, prompt, session.workspacePath);
        if (activeEntry.cancelled) {
          const cancelled: CrossRuntimeReviewRun = { ...run, status: 'cancelled', finishedAt: new Date().toISOString(), durationMs: Date.now() - startMs };
          this.persist(cancelled);
          return cancelled;
        }

        // 审查完成后复核快照；复核失败或指纹变化均不采信旧结果
        let afterSnapshot: CrossRuntimeReviewSnapshot;
        try {
          afterSnapshot = await this.captureSnapshot(session, turnTrees);
        } catch (error) {
          const failed: CrossRuntimeReviewRun = {
            ...run,
            status: 'failed',
            error: `审查完成后复核快照失败：${error instanceof Error ? error.message : String(error)}`,
            finishedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
          };
          this.persist(failed);
          return failed;
        }
        if (afterSnapshot.fingerprint !== snapshot.fingerprint) {
          const stale: CrossRuntimeReviewRun = {
            ...run,
            status: 'stale',
            error: '审查期间变更快照发生变化，本轮审查结果已失效，请重新触发审查',
            finishedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
          };
          this.persist(stale);
          return stale;
        }

        const rawOutput = lastAssistantMessage.trim() || collectedDeltas.join('').trim();
        const parsed = parseAndVerifyReviewResultV2(rawOutput, observedEvidence, snapshot.id, {
          expectedFiles: snapshot.changedFiles,
          snapshotTruncated: snapshot.truncated,
        });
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
      }
    } finally {
      unsubscribe?.();
      if (this.activeRuns.get(session.id) === activeEntry) {
        this.activeRuns.delete(session.id);
      }
      if (activeEntry.adapter) {
        await activeEntry.adapter.close().catch(() => undefined);
      }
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
