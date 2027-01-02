import { dialog, shell } from 'electron';
import path from 'node:path';
import type { VerificationRunSummary } from '../../../../../packages/domain/src';
import { registerDeliveryIpc } from '../delivery-ipc';
import { registerDeliveryProjectPack } from '../delivery-project-pack';
import { registerDiagnosticsIpc } from '../diagnostics-ipc';
import { registerExpertCenter } from '../expert-center';
import { registerExpertCollaborationIpc } from '../expert-collaboration';
import { registerImpactAnalysisIpc } from '../impact-analysis-ipc';
import { assembleProjectContext, registerIterationIpc } from '../iteration-ipc';
import { registerKnowledgePackIpc } from '../knowledge-pack-ipc';
import { projectIdSchema } from '../security';
import { registerTaskGovernanceIpc } from '../task-governance-ipc';
import { registerUsageIpc } from '../usage-ipc';
import { evaluateVerificationGate } from '../verification-gate';
import { inspectVerificationHistory, verificationHistorySummary } from '../verification-history';
import { currentWorkspaceFingerprint, listVerificationHistory, type VerificationRunRecord } from '../verification-service';
import { CrossRuntimeReviewService } from '../cross-runtime-review-service';
import { registerCrossRuntimeReviewIpc } from './cross-runtime-review-ipc';
import { registerAppIpc } from './app-ipc';
import type { MainIpcContext } from './context';
import { registerJiraRequirementsIpc } from './jira-requirements-ipc';
import { registerKnowledgeManualsIpc } from './knowledge-manuals-ipc';
import { registerPluginIpc } from './plugin-ipc';
import { registerProjectGitIpc } from './project-git-ipc';
import { registerRuntimeIpc } from './runtime-ipc';
import { registerSessionIpc } from './session-ipc';
import { registerSettingsIpc } from './settings-ipc';
import { registerVerificationPerformanceIpc } from './verification-performance-ipc';

export type { ActiveVerificationEntry, IpcHandlerFn, MainIpcContext, ProjectDevelopmentSession, RegisterHandle } from './context';

export function registerAllIpc(ctx: MainIpcContext): void {
  const { handle, getWindow, dataRoot, store, settings, git, runs, runtimes, contextEngine, operationManualLibrary, performanceService, agentTaskRunner, assertSessionIdle, sessionById, developmentSessionById, checkRuntime, jiraConnector, jiraCacheScope, assertJiraScope } = ctx;

  // 9 个领域 IPC 模块
  registerAppIpc(ctx);
  registerSettingsIpc(ctx);
  registerSessionIpc(ctx);
  registerProjectGitIpc(ctx);
  registerRuntimeIpc(ctx);
  registerPluginIpc(ctx);
  registerJiraRequirementsIpc(ctx);
  registerKnowledgeManualsIpc(ctx);
  registerVerificationPerformanceIpc(ctx);

  // 既有专职 IPC 模块
  registerExpertCenter({
    handle, store, session: sessionById, idle: assertSessionIdle,
    manuals: () => operationManualLibrary,
    manualEnabled: () => performanceService?.telemetry.getSettings().contextSources.operation_manual !== false,
    directory: path.join(dataRoot, 'expert-evaluation'),
    secrets: () => settings.memorySecrets(),
    redact: value => settings.redactContent(value),
    credentials: session => {
      const provider = settings.profiles().find(p => p.id === session.providerId) ?? (!session.providerId ? settings.profiles()[0] : undefined);
      if (!provider || !provider.models.includes(session.model)) throw new Error('会话模型配置不可用');
      const apiKey = settings.credential(provider.id).read(provider.baseUrl);
      if (!apiKey) throw new Error('请先配置当前模型凭据');
      return { provider: provider.id, baseUrl: provider.baseUrl, apiKey };
    },
    exportPath: async format => {
      const result = await dialog.showSaveDialog(getWindow(), { defaultPath: '专家对照评测.' + format, filters: [{ name: format.toUpperCase(), extensions: [format] }] });
      return result.canceled ? undefined : result.filePath;
    },
  });
  registerExpertCollaborationIpc({ handle, store, runner: agentTaskRunner!, session: sessionById, settings, checkRuntime });
  const crossRuntimeReviewService = ctx.crossRuntimeReviewService ?? new CrossRuntimeReviewService({
    store,
    settings,
    git,
    dataRoot,
    codexExecutable: ctx.executable,
    claudeExecutable: ctx.claudeExecutable,
    antigravitySdkRoot: ctx.antigravitySdkRoot,
    onRunUpdated: run => ctx.emitToRenderer('cross-review:updated', run),
  });
  registerCrossRuntimeReviewIpc({ handle, service: crossRuntimeReviewService, session: sessionById });
  const iterationProject = (value: unknown) => {
    const id = projectIdSchema.parse(value);
    const project = store.listProjects().find(item => item.id === id);
    if (!project) throw new Error('项目未授权，请重新选择');
    return project;
  };
  const governanceSession = (taskId: string) => store.getSession(taskId) ?? (() => {
    const task = store.listAgentTasks().find(item => item.id === taskId);
    return task ? store.getSession(task.sessionId) : undefined;
  })();
  registerTaskGovernanceIpc({
    handle, store, git, project: iterationProject,
    resolveWorkspace: (taskId, projectId) => {
      const session = governanceSession(taskId);
      if (session && session.projectId !== projectId) throw new Error('任务与项目不匹配');
      return session?.workspacePath ?? iterationProject(projectId).path;
    },
    isTaskRunning: taskId => {
      const session = governanceSession(taskId);
      return !!session && (!!runs.get(session.id) || runtimes.hasActive(session.id));
    },
    resolveRuntime: async checkpoint => {
      const health = await checkRuntime(governanceSession(checkpoint.taskId)?.runtimeKind);
      return { available: health.available && health.compatible, nativeSessionResumeSupported: false };
    },
    resolveContext: async checkpoint => {
      const current = checkpoint.projectId ? await assembleProjectContext(store, checkpoint.projectId, checkpoint.taskId) : undefined;
      const saved = checkpoint.projectId ? store.listProjectContextSnapshots(checkpoint.projectId).find(item => item.id === checkpoint.contextSnapshotId) : undefined;
      const same = !!current && !!saved && current.snapshot.contextHash === saved.contextHash;
      return { contextUnchanged: same, contextSnapshotId: same ? saved.id : current?.snapshot.id, validationStillApplicable: undefined };
    },
  });
  registerImpactAnalysisIpc({
    handle, store, git, project: iterationProject, session: developmentSessionById,
    selectExportPath: async defaultPath => {
      const result = await dialog.showSaveDialog(getWindow(), { defaultPath, filters: [{ name: 'Markdown', extensions: ['md'] }] });
      return result.canceled ? undefined : result.filePath;
    },
  });
  registerDeliveryProjectPack({ handle, store, window: getWindow(), scan: value => settings.assertCleanText(value) });
  registerDeliveryIpc({
    handle, store, git, project: iterationProject,
    selectOutput: async defaultPath => {
      const result = await dialog.showSaveDialog(getWindow(), { defaultPath, filters: [{ name: '交付包', extensions: ['zip'] }] });
      return result.canceled ? null : result.filePath ?? null;
    },
    jira: jiraConnector, jiraScope: jiraCacheScope, assertJiraScope,
    assertCleanText: text => settings.assertCleanText(text),
    evidence: store,
    verificationGate: async target => {
      const sessions = target.sessionId
        ? (() => { const found = store.getSession(target.sessionId); return found && found.projectId === target.projectId ? [found] : []; })()
        : store.listSessionsByProject(target.projectId);
      const root = path.join(dataRoot, 'verification');
      const records: VerificationRunRecord[] = [];
      for (const candidate of sessions) {
        const session = { ...candidate, workspacePath: target.workspacePath };
        const history = await listVerificationHistory(root, target.projectId, session.id);
        const sourceRecords = history.map(item => item.record).filter(record => {
          if (!target.taskId) return true;
          const registration = store.getVerificationExecution(session.id, record.runId);
          return registration?.taskId === target.taskId || store.listTaskEvidence(session.id, target.taskId)
            .some(proof => proof.integrityVerified && proof.manifestRef?.includes('/' + record.runId + '/'));
        });
        const reviews = await inspectVerificationHistory(root, session, sourceRecords.slice(0, 1), store, { full: true });
        records.push(...reviews.map(review => ({ ...review.record, status: review.status })));
      }
      const current = records.length ? await currentWorkspaceFingerprint(target.workspacePath).catch(() => undefined) : undefined;
      const gate = evaluateVerificationGate({ records, currentFingerprint: current, now: new Date().toISOString(), maxAgeHours: store.getPreferences().verificationMaxAgeHours ?? 24 });
      const record = gate.record;
      const registration = record ? store.getVerificationExecution(record.sessionId, record.runId) : undefined;
      return {
        passed: gate.passed, reasons: gate.reasons,
        ...(record && registration ? {
          record: { runId: record.runId, type: record.runType, status: record.status, exitCode: record.exitCode, finishedAt: record.finishedAt, recordHash: registration.recordHash, manifestHash: registration.manifestHash },
        } : {}),
      };
    },
    verificationRuns: async (projectId, sessionId) => {
      const sessions = store.listSessions().filter(item => item.projectId === projectId && (!sessionId || item.id === sessionId));
      const root = path.join(dataRoot, 'verification');
      const summaries: VerificationRunSummary[] = [];
      for (const session of sessions) {
        const records = await listVerificationHistory(root, projectId, session.id);
        const reviews = await inspectVerificationHistory(root, session, records.map(item => item.record), store, { full: true });
        summaries.push(...reviews.map(verificationHistorySummary));
      }
      return summaries;
    },
  });
  registerIterationIpc({
    handle, store, project: iterationProject, dataRoot,
    selectFile: async (title, extensions) => {
      const result = await dialog.showOpenDialog(getWindow(), { title, properties: ['openFile'], filters: [{ name: '项目文件', extensions }] });
      return result.canceled ? undefined : result.filePaths[0];
    },
    selectSave: async (name, extensions) => {
      const result = await dialog.showSaveDialog(getWindow(), { defaultPath: name, filters: [{ name: '导出文件', extensions }] });
      return result.canceled ? undefined : result.filePath;
    },
    reveal: file => shell.showItemInFolder(file),
  });
  registerDiagnosticsIpc({
    handle, store, dataRoot, settings, context: contextEngine,
    manualEnabled: () => performanceService?.telemetry.getSettings().contextSources.operation_manual !== false,
    runtime: () => {
      const runtimeKind = store.getRuntimeKind();
      if (runtimeKind !== 'codex' && runtimeKind !== 'jinggong') throw new Error('全局 Runtime 暂不支持现场诊断，请切换为 Codex 或精工 Runtime');
      const provider = settings.profiles()[0];
      const model = provider?.models[0];
      if (!provider || !model) throw new Error('请先配置现场诊断可用的默认模型');
      const apiKey = settings.credential(provider.id).read(provider.baseUrl);
      if (!apiKey) throw new Error('请先配置当前模型凭据');
      return { runtimeKind, model, baseUrl: provider.baseUrl, apiKey };
    },
    secrets: () => settings.memorySecrets(),
    selectEvidence: async () => {
      const result = await dialog.showOpenDialog(getWindow(), { title: '选择现场诊断证据', properties: ['openFile', 'multiSelections'], filters: [{ name: '诊断证据', extensions: ['png', 'jpg', 'jpeg', 'webp', 'txt', 'log', 'md', 'json', 'xml', 'csv', 'pdf', 'docx', 'xlsx'] }] });
      return result.canceled ? [] : result.filePaths;
    },
    selectSave: async (name, extension) => {
      const result = await dialog.showSaveDialog(getWindow(), { defaultPath: name, filters: [{ name: extension.toUpperCase(), extensions: [extension] }] });
      return result.canceled ? undefined : result.filePath;
    },
    createDevSession: async input => ctx.createSession({ workMode: 'development', projectId: input.projectId, alias: input.alias }),
    gitDiffSummary: async workspacePath => {
      const changes = await git.diff(workspacePath, true);
      return changes.length ? changes.slice(0, 20).map(file => `${file.status} ${file.path}`).join('；') : '';
    },
  });
  contextEngine.register(handle);
  registerUsageIpc(store, handle, { tracker: ctx.usageTracker, getWindow });
  registerKnowledgePackIpc({ handle, store, window: getWindow(), dataRoot, credentialScanner: () => settings.credentialScanner() });
  ctx.registerDeliverySchedules(handle);
}
