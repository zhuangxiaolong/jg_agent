import './logging';
import { app, BrowserWindow, dialog, ipcMain, nativeImage, net, Notification, shell, type IpcMainInvokeEvent, type Tray } from 'electron';
import type { AppUpdater } from 'electron-updater';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { lstat, realpath, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { runtimeEnvironment } from '../../../../packages/agent-runtime/src';
import { AntigravityCliRuntimeAdapter } from '../../../../packages/agent-runtime/src/antigravity-cli-adapter';
import type { AgentEvent, AgentRunEvent, AgentRunRecord, ConversationAttachment, JiraIssue, RequirementAdmission, RuntimeHealth, RuntimeKind, Session, UpdateMode, UpdateStatus, VerificationRunSummary } from '../../../../packages/domain/src';
import { resolveDeliveryScheduleNotificationMode, shouldSuppressScheduleSessionNotification, type DeliveryScheduleNotificationMode } from '../../../../packages/domain/src/delivery-schedules';
import { serializePluginIpcFailure } from '../../../../packages/domain/src/ipc';
import { requiresRequirementAdmission } from '../../../../packages/domain/src/jira-requirements';
import { isAntigravityRuntime } from '../../../../packages/domain/src/runtime-compatibility';
import { canGenerateSessionTitle, sessionTitleFromPrompt } from '../../../../packages/domain/src/session-title';
import { DEFAULT_UPDATE_URL, updateFeed } from '../../../../packages/domain/src/updates';
import { addWindowsGitToPath, GitConnector } from '../../../../packages/git-connector/src';
import { JiraConnector } from '../../../../packages/jira-connector/src';
import { applicableDocuments, evaluateRequirements } from '../../../../packages/policy/src';
import { createDefaultRequirementAdmission, hashRequirementSnapshot } from '../../../../packages/requirements/src';
import { jiraSnapshot, LocalStore } from '../../../../packages/storage/src';
import { resolveWeComTurnSummary } from '../../../../packages/wecom-notification/src';
import { WeComDesktopNotificationService, type WeComDeliveryRepository } from '../../../../packages/wecom-notification/src/desktop-service';
import { WorkspaceService } from '../../../../packages/workspace/src';
import { AgentTaskRunner } from './agent-tasks';
import { verifyAntigravityCli } from './antigravity-cli';
import { AntigravityPrewarmPool, resolveAntigravityPrewarmPolicy } from './antigravity-prewarm';
import { BrowserManager } from './browser';
import { ensureBuiltinDictionaries } from './bundled-dictionaries';
import { ensureBundledOperationManuals } from './bundled-operation-manuals';
import { CodexAppServerPrewarm } from './codex-app-server-prewarm';
import { ComputerManager } from './computer';
import { DesktopContextEngine } from './context-engine-ipc';
import { CrossRuntimeReviewService } from './cross-runtime-review-service';
import { ConversationAttachmentStore } from './conversation-attachments';
import { DpapiCredentialVault } from './credentials';
import { migrateLegacyDataRoot, migrateLegacyWindowsShortcut } from './data-migration';
import { DeliverySchedules } from './delivery-schedules';
import { finishExpertRun } from './expert-center';
import { registerAllIpc, type MainIpcContext, type ProjectDevelopmentSession, type ActiveVerificationEntry } from './ipc';
import { JiraImageStore } from './jira-images';
import { JiraTestImages } from './jira-workflow';
import { KnowledgeEngine } from './knowledge-engine';
import { RunLifecycle } from './lifecycle';
import { OperationManualLibrary } from './operation-manual-library';
import { DesktopPerformanceService } from './performance-service';
import { UsageTracker } from './usage-tracker';
import { PluginManagerService } from './plugin-manager';
import type { RuntimeEventBatcher } from './runtime-event-batcher';
import { RuntimePrewarmService } from './runtime-prewarm';
import { readLocalImageAsDataUrl, WebCardImageService, type ImageResizer } from './rich-media';
import { idSchema, jiraIssueKeySchema, jiraProjectScopeSchema, parseExternalHttpUrl, redact } from './security';
import { SessionFollowups } from './session-followups';
import { SessionGitService } from './session-git';
import { indexSessionHistoryTurns } from './session-history';
import { rememberCompletedSession } from './session-memory';
import { syncCodexMemories } from './codex-memory';
import { AutoLearningService } from './auto-learning';
import { SessionRuntimes } from './session-runtimes';
import { resetRuntimeAfterReadAccessChange, sessionReadAccess, SessionTurnService } from './session-turn-service';
import { SettingsService } from './settings';
import { TaskWorkspaceService } from './task-workspaces';
import { createDesktopTray } from './tray';
import { VerificationRunService } from './verification-service';

app.setName('精工Agent');
let browsers: BrowserManager;
let computer: ComputerManager;
const jiraTestImages = new JiraTestImages();
let jiraFlowBusy = false;
// 会话请求使用 Chromium 网络栈，跟随 Windows 系统代理。
const fetchForSession: typeof fetch = async (input, init) => {
  const url = input instanceof URL ? input.href : input;
  try {
    return await net.fetch(url, { ...init, credentials: 'omit', cache: 'no-store' });
  } catch (error) {
    if (init?.signal?.aborted) throw error;
    const code = error instanceof Error ? error.message.match(/net::(ERR_[A-Z_]+)/)?.[1] : undefined;
    throw new Error(`无法连接到 ${new URL(typeof url === 'string' ? url : url.url).hostname}${code ? `（${code}）` : ''}，请检查网络或系统代理。`, { cause: error });
  }
};

const dataRoot = process.env.JINGGONG_TEST_DATA ?? path.join(process.env.LOCALAPPDATA ?? app.getPath('appData'), 'JinggongAgent');
let updaterInstance: AppUpdater | undefined;
function getAutoUpdater(): AppUpdater {
  if (updaterInstance) return updaterInstance;
  const rawVersion = app.getVersion();
  const semverVersion = rawVersion.replace(/-(\d+(?:\.\d+)*)$/, (_match, value: string) => `-${value.split('.').map(part => String(Number(part))).join('.')}`);
  const originalDescriptor = Object.getOwnPropertyDescriptor(app, 'getVersion');
  Object.defineProperty(app, 'getVersion', { configurable: true, writable: true, value: () => semverVersion });
  try { updaterInstance = require('electron-updater').autoUpdater as AppUpdater; }
  finally {
    if (originalDescriptor) Object.defineProperty(app, 'getVersion', originalDescriptor);
    else Reflect.deleteProperty(app, 'getVersion');
  }
  return updaterInstance;
}

const cliArgumentIndex = process.argv.findIndex(value => value === '--cli');
const cliMode = cliArgumentIndex >= 0;
const startupHidden = process.platform === 'win32' && (process.argv.includes('--hidden') || app.commandLine.hasSwitch('hidden'));
const windowsAppId = 'com.jinggong.agent';
const packagedWindows = process.platform === 'win32' && app.isPackaged;
if (packagedWindows) app.setAppUserModelId(windowsAppId);
app.setPath('userData', path.join(dataRoot, cliMode ? 'cli-window' : 'window'));
const primaryInstance = cliMode || app.requestSingleInstanceLock();
if (!primaryInstance) app.quit();

let window: BrowserWindow, store: LocalStore, git: GitConnector, sessionGit: SessionGitService, settings: SettingsService;
let wecomNotifications: WeComDesktopNotificationService, workspaceService: WorkspaceService, pluginManager: PluginManagerService;
let images: JiraImageStore, contextEngine: DesktopContextEngine, turnService: SessionTurnService, crossRuntimeReviewService: CrossRuntimeReviewService;
let tray: Tray | undefined, runtimePrewarm: RuntimePrewarmService | undefined, codexAppServerPrewarm: CodexAppServerPrewarm | undefined, antigravityPrewarm: AntigravityPrewarmPool | undefined;
let agentTaskRunner: AgentTaskRunner | undefined, deliverySchedules: DeliverySchedules | undefined, autoLearningService: AutoLearningService | undefined;
let performanceService: DesktopPerformanceService | undefined, usageTracker: UsageTracker | undefined, operationManualLibrary: OperationManualLibrary | undefined, knowledgeEngine: KnowledgeEngine | undefined;
const runtimes = new SessionRuntimes();

const liveApprovals = new Map<string, Map<string, NonNullable<AgentEvent['approval']>>>();
const runtimeEventBuffers = new Map<string, RuntimeEventBatcher>();
const runs = new RunLifecycle();
const quickChatControllers = new Map<string, AbortController>();
const terminalSessions = new Set<string>();
const terminalOutcomes = new Map<string, 'completed' | 'failed' | 'interrupted'>();
const followups = new SessionFollowups({
  events: sessionId => store.events(sessionId),
  publish: (sessionId, type, text, requestId, attachments) => emit(sessionId, type, text, requestId, undefined, undefined, undefined, attachments),
  ready: sessionId => !quitting && !shutdownStarted && !terminalSessions.has(sessionId) && !runs.get(sessionId) && !quickChatControllers.has(sessionId) && !runtimes.hasActive(sessionId),
  execute: (sessionId, turn) => turnService.sendSessionTurn(sessionId, { prompt: turn.prompt, attachmentIds: turn.attachmentIds }, turn.id),
});
const verificationService = new VerificationRunService(text => settings ? settings.redact(text) : redact(text));
const activeVerifications = new Map<string, ActiveVerificationEntry>();
const verificationStarting = new Set<string>();
let quitting = false;
let shutdownStarted = false;
let updateDownloaded = false;
let installingUpdate = false;
let updaterEnabled = false;
let updateStatus: UpdateStatus = { state: 'disabled', message: '开发运行模式不会检查在线更新' };
const creating = new Set<string>();
let gitBusy = false;

const resourcesRoot = app.isPackaged ? process.resourcesPath : path.resolve(__dirname, '../apps/desktop/resources');
const executable = path.join(resourcesRoot, 'runtime', 'codex', 'bin', 'codex.exe');
const jinggongExecutable = path.join(resourcesRoot, 'runtime', 'jinggong', 'bin', 'jinggong-runtime.exe');
const claudeExecutable = path.join(resourcesRoot, 'runtime', 'claude_agent_sdk', 'bin', 'claude.exe');
const antigravitySdkRoot = path.join(resourcesRoot, 'runtime', 'antigravity_sdk');
const rendererFile = path.join(__dirname, 'renderer', 'index.html');
const attachments = new ConversationAttachmentStore(dataRoot, () => store, sessionById);

function clean(text: string): string { return settings ? settings.redact(text) : redact(text); }
function assertIdle(): void { if (runs.size || gitBusy || creating.size || jiraFlowBusy || activeVerifications.size || verificationStarting.size || (agentTaskRunner?.activeCount ?? 0) > 0) throw new Error('请等待当前任务、验证、子 Agent、会话创建、Jira 或 Git 操作结束后再修改配置或代码'); }
function assertSessionIdle(sessionId: string): void { if (runs.get(sessionId) || followups.isDispatching(sessionId) || agentTaskRunner?.hasActiveSession(sessionId) || activeVerifications.has(sessionId) || verificationStarting.has(sessionId) || gitBusy || creating.size || jiraFlowBusy) throw new Error('请等待当前会话任务、验证、子 Agent、会话创建、Jira 或 Git 操作结束后再修改会话'); }
function agentStartBlocked(): boolean { return gitBusy || creating.size > 0 || jiraFlowBusy || activeVerifications.size > 0 || verificationStarting.size > 0; }
function publishVerification(event: { runId: string; sessionId: string; state: 'started' | 'completed'; status?: VerificationRunSummary['status']; processStatus?: VerificationRunSummary['processStatus']; exitCode?: number | null }): void { if (window && !window.isDestroyed()) window.webContents.send('verification:event', event); }

const safeSessionWorkspaceId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
function sameWorkspacePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase() : path.resolve(left) === path.resolve(right);
}
async function migrateSessionWorkspace(session: Session): Promise<Session> {
  const managedRoot = await realpath(path.join(dataRoot, 'workspaces'));
  const id = path.basename(session.workspacePath);
  if (!safeSessionWorkspaceId.test(id)) return session;
  const candidate = path.resolve(managedRoot, id);
  try {
    const marker = await lstat(candidate);
    if (!marker.isDirectory() || marker.isSymbolicLink() || !sameWorkspacePath(path.dirname(candidate), managedRoot)) return session;
    const state = await git.state(candidate);
    if (state.branch !== `agent/${id}` || sameWorkspacePath(candidate, session.workspacePath)) return session;
    const updated = { ...session, workspacePath: candidate, branch: state.branch };
    store.saveSession(updated);
    return updated;
  } catch { return session; }
}
async function migrateLegacySessionWorkspaces(sessions: Session[]): Promise<void> {
  if (store.getSetting<boolean>('legacy-session-workspaces-migrated-v1') === true) return;
  for (const session of sessions) { if (session.projectId) await migrateSessionWorkspace(session); }
  store.setSetting('legacy-session-workspaces-migrated-v1', true);
}
async function backfillSessionHistoryIndex(sessions: Session[]): Promise<void> {
  if (store.getSetting<boolean>('session-history-fts-backfilled-v1') === true) return;
  const knownSecrets = settings.memorySecrets();
  for (const session of sessions) {
    if (quitting || shutdownStarted) return;
    if (session.imported || session.status !== 'completed') continue;
    try { indexSessionHistoryTurns(store, session, knownSecrets); } catch { /* 单会话异常不中断回填 */ }
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  store.setSetting('session-history-fts-backfilled-v1', true);
}

function publishUpdate(status: UpdateStatus): UpdateStatus {
  updateStatus = status;
  if (window && !window.isDestroyed()) window.webContents.send('app:update-status', status);
  return status;
}
function updateMode(): UpdateMode { return store.getPreferences().updateMode ?? 'automatic'; }
function configureUpdaterMode(mode: UpdateMode): void { if (updaterEnabled) getAutoUpdater().autoDownload = mode === 'automatic'; }
async function checkForUpdate(): Promise<UpdateStatus> {
  if (!updaterEnabled) return publishUpdate({ state: 'disabled', message: '当前安装包未包含在线更新配置' });
  if (['checking', 'downloading', 'downloaded'].includes(updateStatus.state)) return updateStatus;
  publishUpdate({ state: 'checking', message: '正在检查更新…' });
  try {
    const result = await getAutoUpdater().checkForUpdates();
    if (updateStatus.state === 'checking' && result?.updateInfo?.version && result.updateInfo.version !== app.getVersion()) {
      const version = result.updateInfo.version;
      const skipped = store.getPreferences().skippedUpdateVersion === version;
      publishUpdate(skipped ? { state: 'not-available', version, message: `已跳过版本 ${version}` } : { state: 'available', version, message: `发现版本 ${version}` });
    }
    return updateStatus;
  } catch (error) { return publishUpdate({ state: 'error', message: redact(error instanceof Error ? error.message : String(error)) }); }
}
async function downloadUpdate(): Promise<UpdateStatus> {
  if (!updaterEnabled) return publishUpdate({ state: 'disabled', message: '当前安装包未包含在线更新配置' });
  if (updateStatus.state !== 'available') return updateStatus;
  publishUpdate({ ...updateStatus, state: 'downloading', progress: 0, message: '正在下载更新…' });
  try { await getAutoUpdater().downloadUpdate(); } catch (error) { return publishUpdate({ state: 'error', message: redact(error instanceof Error ? error.message : String(error)) }); }
  return updateStatus;
}

function trusted(event: IpcMainInvokeEvent): void {
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('拒绝未知 IPC 来源');
  const url = new URL(event.senderFrame.url);
  if (url.protocol !== 'file:' || path.resolve(fileURLToPath(url)) !== path.resolve(rendererFile)) throw new Error('拒绝不受信任页面');
}
function handle(channel: string, fn: (...args: any[]) => any): void {
  ipcMain.handle(channel, async (event, ...args) => {
    try { trusted(event); return { ok: true, value: await fn(...args) }; }
    catch (error) {
      const pluginFailure = channel.startsWith('plugin:') ? serializePluginIpcFailure(error, clean) : undefined;
      return pluginFailure ?? { ok: false, error: clean(error instanceof Error ? error.message : String(error)) };
    }
  });
}

function sessionById(value: unknown): Session { const s = store.getSession(idSchema.parse(value)); if (!s) throw new Error('会话不存在'); return s; }
function developmentSessionById(value: unknown): Session { const s = sessionById(value); if ((s.workMode ?? 'development') !== 'development') throw new Error('此能力仅对开发会话开放'); return s; }
function developmentLearningCandidate(value: unknown) {
  const candidate = store.getLearningCandidate(z.object({ candidateId: idSchema }).passthrough().parse(value).candidateId);
  if (!candidate) throw new Error('学习候选不存在');
  developmentSessionById(candidate.sessionId); return candidate;
}
function developmentSessionInput(value: unknown): Session { return developmentSessionById(z.object({ sessionId: idSchema }).passthrough().parse(value).sessionId); }
async function sessionWithWorkspace(value: unknown): Promise<Session> { return migrateSessionWorkspace(sessionById(value)); }
async function projectDevelopmentSession(value: unknown): Promise<ProjectDevelopmentSession> {
  const session = await sessionWithWorkspace(value);
  if (!session.projectId || !store.listProjects().some(project => project.id === session.projectId)) throw new Error('该操作需要关联的本机项目');
  if (!session.branch) throw new Error('会话没有有效的 Git 分支');
  return session as ProjectDevelopmentSession;
}
async function removeEmptyConversationWorkspace(session: Session): Promise<void> {
  if (session.projectId) return;
  const root = path.resolve(dataRoot, 'sessions');
  const workspace = path.resolve(session.workspacePath);
  if (path.dirname(workspace) !== root || path.basename(workspace) !== session.id) return;
  try {
    const stat = await lstat(workspace);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    await rmdir(workspace);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && (error as NodeJS.ErrnoException).code !== 'ENOTEMPTY' && (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

function jiraConnector(): JiraConnector {
  const jira = store.getJira();
  if (!jira.baseUrl || !jira.account) throw new Error('请先在设置中保存 Jira 地址和账号');
  const password = settings.jiraCredential().read(`${jira.baseUrl}\n${jira.account}`);
  if (!password) throw new Error('请先在设置中输入并保存 Jira 密码');
  return new JiraConnector({ ...jira, password });
}
function jiraCacheScope(): string {
  const jira = store.getJira();
  return createHash('sha256').update(JSON.stringify([jira.baseUrl, jira.account, jira.dateFieldId ?? '11116'])).digest('hex');
}
function assertJiraScope(scope: string): void { if (scope !== jiraCacheScope()) throw new Error('Jira 连接已更改，本次旧连接结果未保存，请重新查询'); }
function allowedJiraKey(value: unknown, projectValue?: unknown): string {
  const key = jiraIssueKeySchema.parse(value);
  const project = jiraProjectScopeSchema.parse(projectValue) ?? store.getJira().projectKey ?? 'NEWDEVGROUP';
  if (project !== '*' && !key.startsWith(`${project.toUpperCase()}-`)) throw new Error('任务不属于所选 Jira 项目');
  return key;
}
function checkedJiraIssue(issue: JiraIssue): JiraIssue { return jiraSnapshot(issue); }
function markAdmissionUnavailable(admission: RequirementAdmission, status: 'stale' | 'error'): RequirementAdmission { return { ...admission, status, implementationAllowed: false }; }
function requirementAdmissionFor(issue: JiraIssue, generation: Session['system'] | 'unknown', now = new Date().toISOString()): RequirementAdmission { return createDefaultRequirementAdmission(issue, generation ?? 'unknown', now); }
function failedRequirementAdmission(issue: JiraIssue, generation: Session['system'] | 'unknown', now = new Date().toISOString()): RequirementAdmission {
  return { id: randomUUID(), status: 'error', implementationAllowed: false, projectGeneration: generation ?? 'unknown', taskType: 'unknown', snapshotHash: hashRequirementSnapshot(issue), templateVersion: 'unavailable', ruleVersion: 'unavailable', checkedAt: now, items: [], resolutions: [], acceptanceCriteria: [], stageBlockers: [] };
}
function saveSessionJiraIssue(session: Session, issue: JiraIssue): Session {
  const current = store.getSession(session.id) ?? session;
  const admission = current.requirementAdmission;
  const updated: Session = {
    ...current, jiraIssue: issue,
    ...(!requiresRequirementAdmission(issue)
      ? { requirementAdmission: undefined, ...(admission ? { requirementAdmissionHistory: [...(current.requirementAdmissionHistory ?? []), admission].slice(-100) } : {}) }
      : admission && hashRequirementSnapshot(issue) !== admission.snapshotHash ? { requirementAdmission: markAdmissionUnavailable(admission, 'stale') } : {}),
  };
  store.saveSession(updated);
  return updated;
}

function resolveSessionScheduleNotificationMode(session: Session): DeliveryScheduleNotificationMode | undefined {
  if (!session.deliveryScheduleId && !session.deliveryScheduleNotificationMode) return undefined;
  if (session.deliveryScheduleId) {
    const task = store.listDeliverySchedules().find(item => item.id === session.deliveryScheduleId);
    if (task) return resolveDeliveryScheduleNotificationMode(task.notificationMode);
  }
  return resolveDeliveryScheduleNotificationMode(session.deliveryScheduleNotificationMode);
}

function showScheduledErrorNotification(body: string): void {
  const text = clean(body).slice(0, 200);
  if (process.platform === 'win32' && window && !window.isDestroyed() && (window.isMinimized() || !window.isVisible() || !window.isFocused())) {
    if (!window.isVisible() && !window.isMinimized()) window.showInactive();
    const badge = nativeImage.createFromPath(path.join(__dirname, 'renderer/assets/taskbar-attention.png'));
    window.setOverlayIcon(badge, '定时任务执行出错');
    window.flashFrame(true);
  }
  if (Notification.isSupported()) {
    new Notification({ title: '精工Agent定时任务出错', icon: path.join(__dirname, 'renderer/assets/app-icon-32.png'), body: text, silent: false }).show();
  }
}

function emit(sessionId: string, type: AgentEvent['type'], text: string, requestId?: number | string, terminalOverride?: 'session.cancelled', approval?: AgentEvent['approval'], activity?: AgentEvent['activity'], attachmentsList?: ConversationAttachment[], expert?: AgentEvent['expert'], citations?: AgentEvent['citations']): void {
  const event: AgentEvent = { id: randomUUID(), sessionId, type, text: ['user', 'message', 'delta'].includes(type) ? text : clean(text), requestId, ...(approval ? { approval } : {}), ...(activity ? { activity } : {}), ...(expert ? { expert } : {}), ...(citations ? { citations } : {}), ...(attachmentsList ? { attachments: attachmentsList } : {}), createdAt: new Date().toISOString() };
  store.appendEvent(event);
  const ticket = runs.get(sessionId);
  if (ticket && type !== 'message' && type !== 'delta') {
    const approvalPending = type === 'approval' && (approval?.state === 'pending' || (liveApprovals.get(sessionId)?.size ?? 0) > 0);
    const eventStatus: AgentRunRecord['status'] | undefined = type === 'error' ? 'failed' : type === 'status' && text === 'running' ? 'running'
      : type === 'status' && text === 'completed' ? 'completed' : type === 'status' && text === 'failed' ? 'failed'
        : type === 'status' && text === 'interrupted' ? 'interrupted' : type === 'approval' ? approvalPending ? 'waiting_tool' : 'running' : undefined;
    const eventType: AgentRunEvent['type'] = type === 'user' ? 'turn_started' : type === 'tool' ? 'tool_completed' : type === 'approval' && approval?.state === 'pending' ? 'tool_started' : eventStatus === 'completed' ? 'completed' : eventStatus === 'failed' ? 'failed' : eventStatus === 'interrupted' ? 'interrupted' : 'heartbeat';
    try {
      turnService.recordAgentRun(ticket, eventType, type === 'error' ? text : `${type} 事件已记录`, eventStatus);
      if (eventStatus && ['completed', 'failed', 'interrupted'].includes(eventStatus)) turnService.saveAgentRunCheckpoint(ticket, eventStatus === 'completed' ? ['当前轮 Runtime 执行完成'] : [], eventStatus === 'completed' ? [] : ['人工复核运行结果与工作区'], eventStatus === 'completed' ? ['已收到 Runtime 终态'] : ['终态验证未完成'], eventStatus === 'completed' ? [] : ['Runtime 或工具调用可能存在未确认结果']);
    } catch (error) { console.warn('[run-lifecycle] 运行记录更新失败', clean(error instanceof Error ? error.message : String(error))); }
  }
  const isTerminalStatus = type === 'status' && (text === 'completed' || text === 'failed' || text === 'interrupted');
  const terminalSessionEvents = isTerminalStatus ? store.events(sessionId) : undefined;
  const lastTerminalError = isTerminalStatus && text === 'failed'
    ? clean(terminalSessionEvents?.filter(e => e.type === 'error').at(-1)?.text ?? 'Runtime 执行失败')
    : undefined;
  if (isTerminalStatus) {
    if (ticket) finishExpertRun(store, ticket.orchestrationId, text, lastTerminalError ? lastTerminalError.slice(0, 300) : undefined);
    performanceService?.finish(sessionId, text as 'completed' | 'failed' | 'interrupted');
    deliverySchedules?.recordSessionTerminal(sessionId, text as 'completed' | 'failed' | 'interrupted', event.createdAt, lastTerminalError ? lastTerminalError.slice(0, 500) : undefined);
  }
  const statusSession = type === 'status' && ['completed', 'waiting-approval', 'failed', 'interrupted'].includes(text)
    ? store.getSession(sessionId)
    : undefined;
  const scheduleNotifyMode = statusSession ? resolveSessionScheduleNotificationMode(statusSession) : undefined;
  const suppressNotification = Boolean(
    scheduleNotifyMode
    && (text === 'completed' || text === 'waiting-approval')
    && shouldSuppressScheduleSessionNotification({ notificationMode: scheduleNotifyMode, eventType: text as 'completed' | 'waiting-approval' }),
  );
  if (type === 'status' && text === 'completed' && statusSession) {
    const completed = suppressNotification
      ? { ...statusSession, status: 'completed' as const, unreadCompletionId: undefined }
      : { ...statusSession, status: 'completed' as const, unreadCompletionId: event.id };
    store.saveSession(completed);
    setImmediate(() => {
      if (quitting || shutdownStarted) return;
      try { indexSessionHistoryTurns(store, completed, settings.memorySecrets(), { events: terminalSessionEvents, latestOnly: true }); }
      catch { console.warn('[session-history] 历史会话 FTS 增量索引跳过'); }
    });
    if (autoLearningService) {
      void autoLearningService.handleSessionCompleted(completed).catch(() => undefined);
    } else {
      try { rememberCompletedSession(store, completed, { enabled: store.getMemorySettings()?.autoCaptureEnabled !== false, knownSecrets: settings.memorySecrets() }); }
      catch { console.warn('[session-memory] 本轮内容未通过记忆检查，已跳过自动摘录'); }
    }
  }
  if (type === 'status' && text === 'failed' && statusSession && scheduleNotifyMode) {
    showScheduledErrorNotification(`定时任务「${clean(statusSession.alias || statusSession.title)}」执行失败，请在应用内查看会话详情。`);
  }
  if (isTerminalStatus && wecomNotifications && statusSession && !(text === 'completed' && suppressNotification)) {
    const sessionEvents = terminalSessionEvents ?? store.events(sessionId);
    const failedRunHasError = text === 'failed' && sessionEvents[sessionEvents.length - 2]?.type === 'error';
    const eventType = terminalOverride ?? (text === 'completed' ? 'session.completed' : text === 'failed' ? failedRunHasError ? 'session.error' : 'session.failed' : 'session.interrupted');
    const isDeliveryMode = statusSession.workMode === 'delivery';
    const devProject = statusSession.projectId ? store.listProjects().find(item => item.id === statusSession.projectId) : undefined;
    const deliveryProject = statusSession.deliveryProjectId ? store.listDeliveryTaskProjects().find(item => item.id === statusSession.deliveryProjectId) : undefined;
    const resolvedProject = isDeliveryMode ? (deliveryProject ?? devProject) : (devProject ?? deliveryProject);
    const workspaceFallback = !resolvedProject && statusSession.workspaceId
      ? store.getWorkspace<{ id: string; name?: string }>(statusSession.workspaceId)?.name?.trim()
      : undefined;
    const projectName = resolvedProject?.name?.trim() || workspaceFallback || '未关联项目';
    const turnSummary = resolveWeComTurnSummary(sessionEvents);
    const elapsedMs = turnSummary.lastUserCreatedAt ? Date.parse(event.createdAt) - Date.parse(turnSummary.lastUserCreatedAt) : NaN;
    const durationMs = Number.isFinite(elapsedMs) && elapsedMs >= 0 ? elapsedMs : undefined;
    void wecomNotifications.notifyTerminal({
      eventId: event.id,
      platformSessionId: statusSession.id,
      workspaceId: isDeliveryMode ? statusSession.deliveryProjectId : statusSession.projectId,
      workspaceName: projectName,
      projectName,
      runtimeKind: statusSession.runtimeKind ?? 'codex',
      model: statusSession.model,
      eventType,
      occurredAt: event.createdAt,
      title: statusSession.alias || statusSession.title,
      lastUserInput: turnSummary.lastUserInput || statusSession.alias || statusSession.title,
      replySummary: eventType === 'session.completed' ? turnSummary.replySummary : undefined,
      durationMs,
      errorSummary: eventType === 'session.completed' ? undefined : (turnSummary.lastError || '任务未能正常完成，请在应用内查看会话详情。'),
    }).catch(() => { console.warn('[wecom] 通知处理失败，未影响会话结果'); });
  }
  if (!window.isDestroyed()) window.webContents.send('agent:event', suppressNotification ? { ...event, suppressNotification: true } : event);
}

function antigravityDisabledHealth(kind: RuntimeKind): RuntimeHealth | undefined {
  if ((isAntigravityRuntime(kind) || kind === 'antigravity_cli') && !store.getAntigravitySettings()[kind]) {
    return { kind, available: false, compatible: false, version: '', detail: '请在 Runtime 设置启用对应的 Antigravity 实验组件' };
  }
}
async function checkRuntime(kind: RuntimeKind = store.getRuntimeKind()): Promise<RuntimeHealth> {
  const disabled = antigravityDisabledHealth(kind);
  if (disabled) return disabled;
  if (kind === 'antigravity_cli') {
    const adapter = new AntigravityCliRuntimeAdapter({ home: path.join(dataRoot, 'runtime', 'homes', kind), model: '', baseUrl: '', verifyExecutable: () => verifyAntigravityCli(dataRoot, store.getAntigravitySettings().cliExecutablePath) });
    return adapter.checkRuntime();
  }
  if (!runtimePrewarm) throw new Error('Runtime 后台服务尚未就绪');
  return runtimePrewarm.check(kind);
}

async function safeWorkspaceFile(session: Session, filename: string): Promise<string> {
  if (!filename || filename.includes('\\') || filename.includes(':') || path.isAbsolute(filename) || filename.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) throw new Error('文件路径必须位于隔离工作区');
  const root = path.resolve(session.workspacePath);
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('工作区目录身份已变化');
  let current = root;
  for (const part of filename.split('/')) {
    current = path.join(current, part);
    try { const stat = await lstat(current); if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) throw new Error('不能检查链接或硬链接文件'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return current;
}
async function safeExists(session: Session, filename: string): Promise<boolean> {
  try { return (await lstat(await safeWorkspaceFile(session, filename))).isFile(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
async function changedContents(session: Session) {
  const prepared = await sessionGit.prepareCommit(session);
  const diffs = prepared.diffs;
  const files = prepared.files;
  for (const diff of diffs) if (diff.status === 'D') files.set(diff.path, null);
  return { ...prepared, diffs, files };
}
async function requirements(session: Session) {
  const { files } = await changedContents(session);
  return evaluateRequirements(applicableDocuments(store.listDocuments(), session), files, filename => safeExists(session, filename));
}
async function gitOperation<T>(action: () => Promise<T>): Promise<T> {
  if (gitBusy) throw new Error('另一个 Git 操作仍在执行，请稍后重试');
  gitBusy = true;
  try { return await action(); } finally { gitBusy = false; }
}
async function requestExit(): Promise<void> {
  if (gitBusy || creating.size || jiraFlowBusy || activeVerifications.size || verificationStarting.size) { await dialog.showMessageBox(window, { type: 'info', title: '操作正在执行', message: '请等待当前验证、Jira、Git 操作或会话创建结束后再退出。', buttons: ['继续等待'] }); return; }
  if (runs.size || (agentTaskRunner?.activeCount ?? 0) > 0) {
    const result = await dialog.showMessageBox(window, { type: 'question', title: '任务正在执行', message: '退出将中断当前主 Agent 或子 Agent 任务，是否退出？', buttons: ['继续工作', '中断并退出'], defaultId: 0, cancelId: 0 });
    if (result.response !== 1) return;
  }
  await operationManualLibrary?.close();
  quitting = true; app.quit();
}

if (primaryInstance) app.whenReady().then(async () => {
  addWindowsGitToPath();
  const migration = await migrateLegacyDataRoot({
    targetRoot: dataRoot,
    legacyRoots: [path.join(app.getPath('appData'), 'JinggongAgent'), path.join(process.env.APPDATA ?? app.getPath('appData'), 'JinggongAgent'), path.join(process.env.LOCALAPPDATA ?? '', 'jinggong-agent'), path.join(process.env.APPDATA ?? '', 'jinggong-agent')],
  });
  if (migration.source && migration.copied.length) console.info(`已从旧版数据目录迁移 ${migration.copied.length} 项配置：${migration.source}`);
  for (const folder of ['database', 'workspaces', 'sessions', 'config', 'runtime/home', 'exports', 'logs', 'knowledge', 'attachments']) mkdirSync(path.join(dataRoot, folder), { recursive: true });
  store = await LocalStore.open(path.join(dataRoot, 'database/jinggong-agent.db'), undefined, { recoverUnfinished: !cliMode, wal: true });
  if (!cliMode) store.recoverDiagnosticStageRuns();
  if (!cliMode) setImmediate(() => void store.backfillEvidence().catch(error => console.warn('历史证据索引回填失败', error)));
  if (!cliMode) operationManualLibrary = new OperationManualLibrary(store, dataRoot, path.join(__dirname, 'operation-manual-worker.cjs'));
  pluginManager = new PluginManagerService({ store, dataRoot, executable, environment: runtimeEnvironment, credentialVault: new DpapiCredentialVault(path.join(dataRoot, 'config/secrets/mcp')) });
  git = new GitConnector(path.join(dataRoot, 'workspaces'));
  sessionGit = new SessionGitService(git, path.join(dataRoot, 'session-git'));
  settings = new SettingsService(store, dataRoot, assertIdle, app.getVersion(), () => autoLearningService?.getStatusSummary());
  autoLearningService = new AutoLearningService({
    store,
    dataRoot,
    pluginManager,
    getKnownSecrets: () => settings.memorySecrets(),
    redact: text => settings.redact(text),
    isBusy: () => quitting || shutdownStarted || gitBusy || creating.size > 0,
  });
  contextEngine = new DesktopContextEngine(store, text => redact(text) !== text, () => settings.credentialScanner());
  knowledgeEngine = new KnowledgeEngine(store, git, () => operationManualLibrary, contextEngine);
  if (process.platform === 'win32') app.setLoginItemSettings({ openAtLogin: store.getPreferences().startWithWindows !== false, args: ['--hidden'] });
  performanceService = new DesktopPerformanceService(store, dataRoot, clean);
  usageTracker = new UsageTracker(store, redact);
  if (!cliMode) usageTracker.scheduleStartupPrune();
  const performanceSettings = performanceService.telemetry.getSettings();
  await runtimes.updateCodexPolicy({ enabled: performanceSettings.runtimeReuseEnabled, idleTtlMs: performanceSettings.runtimeReuseIdleTtlMs, maxIdleInstances: performanceSettings.runtimeReuseMaxIdleInstances });
  agentTaskRunner = new AgentTaskRunner({
    store, settings, dataRoot, resourcesRoot, codexExecutable: executable, jinggongExecutable, claudeExecutable, usageTracker,
    verifyAntigravitySdk: () => runtimePrewarm!.verify('antigravity_sdk'),
    prepareTaskWorkspace: task => new TaskWorkspaceService(store, git, text => settings.redactContent(text)).prepareExecution(task),
    isSessionBusy: _sessionId => gitBusy || creating.size > 0,
    publish: event => { if (window && !window.isDestroyed()) window.webContents.send('agent-task:event', event); },
    publishSessionMessage: (sessionId, text) => { if (window && !window.isDestroyed()) emit(sessionId, 'message', text); },
  });
  workspaceService = new WorkspaceService(store);
  const wecomDeliveries: WeComDeliveryRepository = {
    findByIdempotencyKey: async key => store.findWeComDeliveryByIdempotencyKey(key), findById: async id => store.findWeComDeliveryById(id),
    listByStatus: async status => store.listWeComDeliveriesByStatus(status), insertIfAbsent: async record => store.insertWeComDeliveryIfAbsent(record), save: async record => store.saveWeComDelivery(record),
  };
  wecomNotifications = new WeComDesktopNotificationService({ listTargets: () => settings.wecomTargetsForDelivery(), credentials: { getSecret: async reference => settings.readWeComCredential(reference) ?? null }, deliveries: wecomDeliveries });
  crossRuntimeReviewService = new CrossRuntimeReviewService({
    store,
    settings,
    git,
    dataRoot,
    codexExecutable: executable,
    claudeExecutable,
    antigravitySdkRoot,
    onRunUpdated: run => { if (window && !window.isDestroyed()) window.webContents.send('cross-review:updated', run); },
  });
  turnService = new SessionTurnService({
    dataRoot, executable, jinggongExecutable, claudeExecutable, antigravitySdkRoot, fetchForSession,
    getWindow: () => window, getStore: () => store, getSettings: () => settings, getGit: () => git, getSessionGit: () => sessionGit,
    getBrowsers: () => browsers, getComputer: () => computer, getWorkspaceService: () => workspaceService, getPluginManager: () => pluginManager,
    getImages: () => images, getContextEngine: () => contextEngine, getOperationManualLibrary: () => operationManualLibrary,
    getPerformanceService: () => performanceService, getUsageTracker: () => usageTracker, getAgentTaskRunner: () => agentTaskRunner, getCodexAppServerPrewarm: () => codexAppServerPrewarm, getCrossRuntimeReviewService: () => crossRuntimeReviewService,
    getAntigravityPrewarm: () => antigravityPrewarm, getRuntimePrewarm: () => runtimePrewarm, runs, runtimes, followups, attachments, verificationService, creating, activeVerifications,
    verificationStarting, liveApprovals, runtimeEventBuffers, quickChatControllers, terminalSessions, terminalOutcomes,
    isQuitting: () => quitting, isShutdownStarted: () => shutdownStarted, agentStartBlocked, clean, assertSessionIdle, sessionById,
    sessionWithWorkspace, emit, publishVerification, jiraConnector, jiraCacheScope, assertJiraScope, checkedJiraIssue, saveSessionJiraIssue,
    markAdmissionUnavailable, requirementAdmissionFor, failedRequirementAdmission, antigravityDisabledHealth,
  });
  if (cliMode) {
    try { const code = await turnService.runStandaloneCli(process.argv.slice(cliArgumentIndex + 1)); store.close(); app.exit(code); }
    catch (error) { console.error(clean(error instanceof Error ? error.message : String(error))); store.close(); app.exit(1); }
    return;
  }
  if (packagedWindows && process.env.LOCALAPPDATA) {
    try {
      const programsDirectory = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs');
      const migrated = await migrateLegacyWindowsShortcut({ programsDirectory, localAppData: process.env.LOCALAPPDATA, dataRoot, executable: process.execPath, appId: windowsAppId, readShortcut: file => shell.readShortcutLink(file) });
      if (migrated) console.info('已备份占用精工Agent应用标识的旧版 Electron 快捷方式');
    } catch (error) { console.warn('迁移旧版 Windows 快捷方式失败：', clean(error instanceof Error ? error.message : String(error))); }
  }
  runtimePrewarm = new RuntimePrewarmService({
    workerFile: path.join(__dirname, 'runtime-prewarm-worker.cjs'), resourcesRoot, dataRoot,
    isBusy: () => quitting || shutdownStarted || runs.size > 0 || creating.size > 0 || gitBusy || jiraFlowBusy || activeVerifications.size > 0 || verificationStarting.size > 0 || (agentTaskRunner?.activeCount ?? 0) > 0,
    publish: health => { if (window && !window.isDestroyed() && !quitting) window.webContents.send('runtime:health-changed', health); },
  });
  runtimePrewarm.start(store.getRuntimeKind());
  const startupSessions = store.listSessions();
  codexAppServerPrewarm = new CodexAppServerPrewarm();
  await codexAppServerPrewarm.updatePolicy({ enabled: performanceSettings.runtimeReuseEnabled, idleTtlMs: performanceSettings.runtimeReuseIdleTtlMs, maxIdleInstances: performanceSettings.runtimeReuseMaxIdleInstances });
  antigravityPrewarm = new AntigravityPrewarmPool({
    executable: path.join(antigravitySdkRoot, 'jg-antigravity-sidecar.exe'),
    sidecar: path.join(antigravitySdkRoot, 'jg-antigravity-sidecar.exe'),
    home: path.join(dataRoot, 'runtime', 'homes', 'antigravity_sdk'),
    isEnabled: () => store.getAntigravitySettings().antigravity_sdk,
    getBaseUrl: () => settings.profiles().find(profile => profile.models.some(model => /gemini|antigravity/i.test(model)))?.baseUrl ?? '',
  });
  // Antigravity 预热池走速度优先默认值（15 分钟 / 5 个），共享设置只沿用开关且只能调高，避免被 Codex 默认值覆盖。
  await antigravityPrewarm.updatePolicy(resolveAntigravityPrewarmPolicy(performanceSettings));
  images = new JiraImageStore(dataRoot);
  const resizeRichImage: ImageResizer = (bytes, _mimeType, maxWidth, maxHeight) => {
    const image = nativeImage.createFromBuffer(bytes);
    if (image.isEmpty()) return null;
    const { width, height } = image.getSize();
    if (width <= 0 || height <= 0 || width > 32768 || height > 32768 || width * height > 100_000_000) return null;
    const scale = Math.min(1, maxWidth / width, maxHeight / height);
    if (scale >= 1) return null;
    const resized = image.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality: 'good' }).toPNG();
    return { bytes: resized, mimeType: 'image/png' };
  };
  const webCardImages = new WebCardImageService(
    dataRoot,
    () => store.getPreferences().webImageSearch !== false,
    fetch,
    resizeRichImage,
  );
  const windowIcon = process.platform === 'win32' ? path.join(resourcesRoot, 'branding/app.ico') : path.join(__dirname, 'renderer/assets/app-icon.png');
  window = new BrowserWindow({
    title: '精工Agent', icon: windowIcon, width: 1440, height: 960, minWidth: 1000, minHeight: 700,
    show: false, backgroundColor: '#111318', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, devTools: !app.isPackaged },
  });
  if (packagedWindows) window.setAppDetails({ appId: windowsAppId, appIconPath: windowIcon, relaunchCommand: `"${process.execPath}"`, relaunchDisplayName: '精工Agent' });
  if (!startupHidden) window.show();
  window.webContents.setWindowOpenHandler(({ url }) => {
    const safeUrl = parseExternalHttpUrl(url);
    if (safeUrl) void shell.openExternal(safeUrl).catch(() => {});
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    const safeUrl = parseExternalHttpUrl(url);
    if (safeUrl) void shell.openExternal(safeUrl).catch(() => {});
  });
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  browsers = new BrowserManager(window, dataRoot);
  computer = new ComputerManager();
  for (const session of startupSessions) followups.stop(session.id, '应用已重启');
  window.on('focus', () => { if (process.platform === 'win32' && !window.isDestroyed()) { window.flashFrame(false); window.setOverlayIcon(null, ''); } });
  tray = createDesktopTray(window, path.join(__dirname, 'renderer/assets/app-icon-32.png'), requestExit);

  const ipcCtx: MainIpcContext = {
    handle, getWindow: () => window, dataRoot, resourcesRoot, executable, jinggongExecutable, claudeExecutable, antigravitySdkRoot,
    rendererAssetsDir: path.join(__dirname, 'renderer/assets'), store, settings, git, sessionGit, browsers, computer, workspaceService,
    pluginManager, images, runs, runtimes, followups, contextEngine, knowledgeEngine, operationManualLibrary, performanceService, usageTracker,
    agentTaskRunner, codexAppServerPrewarm, antigravityPrewarm, runtimePrewarm, verificationService, wecomNotifications, jiraTestImages, creating,
    activeVerifications, verificationStarting, liveApprovals, runtimeEventBuffers, quickChatControllers, terminalSessions, terminalOutcomes,
    isGitBusy: () => gitBusy, setGitBusy: busy => { gitBusy = busy; }, isJiraFlowBusy: () => jiraFlowBusy, setJiraFlowBusy: busy => { jiraFlowBusy = busy; },
    hasTray: () => !!tray && !tray.isDestroyed(), getUpdateStatus: () => updateStatus, isUpdaterEnabled: () => updaterEnabled,
    isUpdateDownloaded: () => updateDownloaded, publishUpdate, configureUpdaterMode, checkForUpdate, downloadUpdate,
    setUpdateFeedUrl: url => { getAutoUpdater().setFeedURL(updateFeed(url).feed); },
    clean, assertIdle, assertSessionIdle, gitOperation, sessionById, developmentSessionById, developmentLearningCandidate,
    developmentSessionInput, sessionWithWorkspace, projectDevelopmentSession, sameWorkspacePath, safeWorkspaceFile, changedContents,
    requirements, emit, publishVerification, checkRuntime, antigravityDisabledHealth,
    sessionDelegationMode: session => turnService.sessionDelegationMode(session),
    agentOrchestrationAvailability: session => turnService.agentOrchestrationAvailability(session),
    assertClaudeModelCompatible: session => turnService.assertClaudeModelCompatible(session),
    prewarmCodexSession: id => turnService.prewarmCodexSession(id),
    authorizeReadDirectory: id => turnService.authorizeReadDirectory(id),
    sessionReadAccess, resetRuntimeAfterReadAccessChange,
    diagnosticsForSession: session => turnService.diagnosticsForSession(session),
    jiraConnector, jiraCacheScope, assertJiraScope, allowedJiraKey, checkedJiraIssue, saveSessionJiraIssue, markAdmissionUnavailable,
    requirementAdmissionFor, failedRequirementAdmission,
    createSession: (value, schedule) => turnService.createSession(value, schedule),
    sendSessionTurn: (value, input, queuedTurnId) => turnService.sendSessionTurn(value, input, queuedTurnId),
    recordAgentRun: (ticket, type, summary, status, data) => turnService.recordAgentRun(ticket, type, summary, status, data),
    saveAgentRunCheckpoint: (ticket, completed, pending, validation, knownRisks) => turnService.saveAgentRunCheckpoint(ticket, completed, pending, validation, knownRisks),
    conversationImageDataUrl: (sid, aid, full) => attachments.imageDataUrl(sid, aid, full),
    messageLocalImageDataUrl: async (sid, file, full) => {
      const session = sessionById(sid);
      return readLocalImageAsDataUrl({
        file,
        fullSize: full,
        resizeImage: resizeRichImage,
        resolveRelativePath: async relativeFile => safeWorkspaceFile(await sessionWithWorkspace(session.id), relativeFile),
      });
    },
    searchWebCardImage: query => webCardImages.search(query),
    conversationAttachmentFilePath: (sid, aid) => attachments.attachmentFilePath(sid, aid),
    resolveConversationAttachmentFile: (sid, aid) => attachments.resolveAttachmentFile(sid, aid),
    prepareOpenConversationAttachment: (sid, aid) => attachments.prepareOpenFilePath(sid, aid),
    readConversationAttachmentPreview: (sid, aid) => attachments.readAttachmentPreview(sid, aid),
    copyConversationAttachment: (sid, aid, mode) => attachments.copyAttachmentToClipboard(sid, aid, mode),
    addConversationAttachments: (sid, sources) => attachments.addAttachments(sid, sources),
    addConversationAttachmentPaths: (sid, sources) => attachments.addAttachmentPaths(sid, sources),
    addClipboardHtmlImages: (sid, html) => attachments.addClipboardHtmlImages(sid, html),
    clearPendingConversationAttachments: sid => attachments.clear(sid),
    removeConversationAttachments: session => attachments.removeForSession(session),
    removeEmptyConversationWorkspace,
    crossRuntimeReviewService,
    emitToRenderer: (channel, payload) => { if (window && !window.isDestroyed()) window.webContents.send(channel, payload); },
    onMemorySettingsChanged: () => { autoLearningService?.reschedule(false); },
    syncCodexMemories: () => syncCodexMemories(store, { knownSecrets: settings.memorySecrets(), force: true }),
    runAutoLearningScan: async () => (autoLearningService ? autoLearningService.runPeriodicScan({ force: true }) : { scannedCount: 0, memoriesSaved: 0, skillsPublished: 0, skippedReason: 'unavailable' }),
    registerDeliverySchedules: h => {
      deliverySchedules = new DeliverySchedules({
        store, handle: h, providers: () => settings.profiles(),
        createSession: task => turnService.createSession({ workMode: 'delivery', deliveryProjectId: task.deliveryProjectId, alias: task.name, runtimeKind: task.runtimeKind }, task),
        sendTurn: (sessionId, prompt) => turnService.sendSessionTurn(sessionId, prompt),
        canStart: () => !quitting && !agentStartBlocked(),
        isSessionRunning: id => !!runs.get(id) || quickChatControllers.has(id) || runtimes.hasActive(id) || terminalSessions.has(id),
        onSessionCreated: session => { if (!window.isDestroyed()) window.webContents.send('delivery-schedule:session-created', session); },
        onChanged: () => { if (!window.isDestroyed()) window.webContents.send('delivery-schedule:changed'); },
        onError: (task, errorText) => { showScheduledErrorNotification(`定时任务「${clean(task.name)}」启动失败：${errorText}`); },
        assertCleanText: value => settings.assertCleanText(value), clean,
      });
    },
  };
  registerAllIpc(ipcCtx);

  window.on('close', event => { if (!quitting) { event.preventDefault(); window.hide(); } });
  await window.loadFile(rendererFile);
  if (startupHidden) window.minimize();
  deliverySchedules?.start();
  autoLearningService?.start();
  // 首屏加载完成后再异步执行非关键后台初始化，避免拖慢窗口出现与首屏交互。
  setImmediate(() => {
    void (async () => {
      if (quitting || shutdownStarted) return;
      await Promise.allSettled([
        pluginManager.importCodexPlugins().catch(error => console.warn('默认导入 Codex 插件失败：', error instanceof Error ? error.message : String(error))),
        ensureBuiltinDictionaries(store, resourcesRoot).catch(error => console.warn('内置字典校验失败：', error instanceof Error ? error.message : String(error))),
        operationManualLibrary ? ensureBundledOperationManuals(operationManualLibrary, resourcesRoot).then(res => { if (res.installed) console.info(`已安装 ${res.installed} 份内置操作手册（${res.version}）`); }).catch(error => console.warn('内置操作手册安装失败：', error instanceof Error ? error.message : String(error))) : Promise.resolve(),
        migrateLegacySessionWorkspaces(startupSessions).catch(() => undefined),
        wecomNotifications.recoverInterruptedDeliveries().then(() => { try { store.cleanupWeComDeliveries(); } catch { console.warn('[wecom] 通知历史清理失败，应用继续启动'); } }).catch(() => undefined),
      ]);
      if (quitting || shutdownStarted) return;
      if (store.getMemorySettings()?.codexMemoryInjectionEnabled !== false) {
        try {
          const synced = syncCodexMemories(store, { knownSecrets: settings.memorySecrets() });
          if (!synced.skipped && (synced.added || synced.updated)) console.info(`已单向只读同步 Codex 记忆：新增 ${synced.added} 条，更新 ${synced.updated} 条，跳过敏感 ${synced.skippedSensitive} 条`);
        } catch { console.warn('[codex-memory] 启动时单向只读同步失败，已跳过'); }
      }
      const projectsById = new Map(store.listProjects().map(item => [item.id, item]));
      for (const session of store.listUntitledDevSessions()) {
        if (quitting || shutdownStarted) return;
        const project = session.projectId ? projectsById.get(session.projectId) : undefined;
        if (!canGenerateSessionTitle(session, project?.name)) continue;
        const firstPrompt = store.firstUserPrompt(session.id);
        if (firstPrompt && sessionTitleFromPrompt(firstPrompt)) store.nameSessionFromContent(session.id, settings.redactContent(firstPrompt));
      }
      for (const session of startupSessions) {
        if ((session.workMode ?? 'development') === 'development') void agentTaskRunner?.startForSession(session.id);
      }
      await backfillSessionHistoryIndex(startupSessions);
    })();
  });
  if (app.isPackaged) {
    const updateConfig = path.join(process.resourcesPath, 'app-update.yml');
    const updateConfigText = existsSync(updateConfig) ? readFileSync(updateConfig, 'utf8') : '';
    const publisherLine = /^publisherName:\s*(.*?)\s*$/m.exec(updateConfigText)?.[1]?.replace(/^(['"])(.*)\1$/, '$2').trim();
    const publisherConfigured = (!!publisherLine && publisherLine !== 'null' && publisherLine !== '~') || /^publisherName:\s*\r?\n\s*-\s*\S+/m.test(updateConfigText);
    if (/^provider:\s*\S+/m.test(updateConfigText)) {
      updaterEnabled = true;
      getAutoUpdater().setFeedURL(updateFeed(store.getUpdateUrl() ?? DEFAULT_UPDATE_URL).feed);
      getAutoUpdater().autoDownload = updateMode() === 'automatic';
      getAutoUpdater().autoInstallOnAppQuit = false;
      getAutoUpdater().allowPrerelease = false;
      publishUpdate({ state: 'idle', message: publisherConfigured ? '在线更新已启用（已配置签名）' : '在线更新已启用（HTTPS + SHA512 校验）' });
      getAutoUpdater().on('update-downloaded', info => { updateDownloaded = true; publishUpdate({ state: 'downloaded', version: info.version, progress: 100, message: `版本 ${info.version} 已下载，重启后完成更新` }); });
      getAutoUpdater().on('update-available', info => publishUpdate(store.getPreferences().skippedUpdateVersion === info.version ? { state: 'not-available', version: info.version, message: `已跳过版本 ${info.version}` } : { state: 'available', version: info.version, message: `发现版本 ${info.version}` }));
      getAutoUpdater().on('update-not-available', info => publishUpdate({ state: 'not-available', version: info.version, message: `当前已是最新版本 ${info.version}` }));
      getAutoUpdater().on('download-progress', info => publishUpdate({ state: 'downloading', progress: Math.round(info.percent), message: `正在下载更新 ${Math.round(info.percent)}%` }));
      getAutoUpdater().on('error', error => { publishUpdate({ state: 'error', message: redact(error.message) }); console.warn('[online-update]', redact(error.message)); });
      void checkForUpdate();
    } else { publishUpdate({ state: 'disabled', message: '当前安装包未包含在线更新配置' }); console.warn('[online-update] 未找到有效 app-update.yml，已关闭自动更新检查与安装'); }
  }
}).catch(error => { dialog.showErrorBox('精工Agent启动失败', redact(String(error))); app.quit(); });

app.on('window-all-closed', () => app.quit());
app.on('before-quit', event => {
  if (!primaryInstance) return;
  deliverySchedules?.stop();
  autoLearningService?.stop();
  if (installingUpdate) return;
  const finishShutdown = (installUpdate: boolean) => {
    const tickets = runs.tickets;
    if (!installUpdate) for (const buffer of runtimeEventBuffers.values()) buffer.flush();
    for (const ticket of tickets) runs.cancel(ticket);
    void (async () => {
      try {
        await codexAppServerPrewarm?.close(); codexAppServerPrewarm = undefined;
        await antigravityPrewarm?.close(); antigravityPrewarm = undefined;
        await runtimePrewarm?.close();
        performanceService?.close();
        usageTracker?.close();
        for (const verification of activeVerifications.values()) verification.controller.abort();
        await Promise.allSettled([...activeVerifications.values()].map(verification => verification.promise));
        for (const ticket of tickets) { const session = store?.getSession(ticket.sessionId); if (session) store.saveSession({ ...session, status: 'interrupted' }); }
        await agentTaskRunner?.close(); agentTaskRunner = undefined;
        await runtimes.closeAll();
      } finally {
        await operationManualLibrary?.close();
        if (!installUpdate) browsers?.close();
        tray?.destroy(); tray = undefined; store?.close();
        if (installUpdate) getAutoUpdater().quitAndInstall(true, true);
        else app.exit(0);
      }
    })();
  };
  if (updateDownloaded) { event.preventDefault(); quitting = true; installingUpdate = true; shutdownStarted = true; finishShutdown(true); return; }
  if (shutdownStarted) { event.preventDefault(); return; }
  event.preventDefault(); quitting = true; shutdownStarted = true; finishShutdown(false);
});
