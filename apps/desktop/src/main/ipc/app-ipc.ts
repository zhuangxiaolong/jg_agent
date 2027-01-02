import { app, clipboard, dialog, nativeImage, Notification } from 'electron';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Session, WorkMode } from '../../../../../packages/domain/src';
import { isRetiredRuntime } from '../../../../../packages/domain/src/runtime-compatibility';
import { scanMemoryText } from '../../../../../packages/memory-engine/src';
import { clipboardTextSchema, idSchema, projectIdSchema } from '../security';
import { createShareImportSession, exportShare, MAX_SHARE_BYTES, parseShare, prepareShareImport } from '../sharing';
import type { MainIpcContext } from './context';

export function registerAppIpc(ctx: MainIpcContext): void {
  const { handle, getWindow, dataRoot, rendererAssetsDir, store, settings, git, browsers, runs, creating, wecomNotifications, runtimePrewarm, assertIdle, sessionById, clean, antigravityDisabledHealth, prewarmCodexSession, hasTray, getUpdateStatus, isUpdateDownloaded, checkForUpdate, downloadUpdate } = ctx;

  let cachedGitVersion: string | undefined;
  handle('app:bootstrap', async (modeValue: unknown) => {
    const mode: WorkMode = modeValue === undefined ? 'development' : z.enum(['delivery', 'development']).parse(modeValue);
    const selected = store.getRuntimeKind();
    const [codex, claude_agent_sdk] = (['codex', 'claude_agent_sdk'] as const).map(kind => runtimePrewarm!.snapshot(kind));
    if (mode === 'development' && !cachedGitVersion) {
      const version = await git.version().catch(() => '');
      if (version) cachedGitVersion = version;
    }
    const gitVersion = mode === 'development' ? (cachedGitVersion || '未检测到 Git，请安装官方 Git for Windows') : '';
    if (mode === 'delivery') store.backfillLegacyScheduledSessions?.();
    const sessions = store.listSessionsByMode ? store.listSessionsByMode(mode) : store.listSessions().filter(session => (session.workMode ?? 'development') === mode);
    const recent = sessions[0];
    if (recent && (recent.runtimeKind ?? 'codex') === 'codex') void prewarmCodexSession(recent.id).catch(() => undefined);
    const antigravity_sdk = antigravityDisabledHealth('antigravity_sdk') ?? runtimePrewarm!.snapshot('antigravity_sdk', { autoQueue: selected === 'antigravity_sdk' });
    const antigravity_cli = antigravityDisabledHealth('antigravity_cli') ?? { kind: 'antigravity_cli' as const, available: false, compatible: false, warmingUp: true, version: '', detail: '首次发送时检查 CLI 组件' };
    return { mode, projects: mode === 'development' ? store.listProjects() : [], deliveryProjects: mode === 'delivery' ? store.listDeliveryTaskProjects() : [], sessions, activeSessionIds: runs.tickets.map(ticket => ticket.sessionId).filter(id => sessions.some(session => session.id === id)), provider: settings.defaultProvider(), settings: settings.snapshot(getUpdateStatus(), mode), layout: store.getLayout(), runtime: selected === 'claude_agent_sdk' || isRetiredRuntime(selected) ? claude_agent_sdk : codex, runtimes: { codex, claude_agent_sdk, antigravity_sdk, antigravity_cli }, dataDirectory: dataRoot, closeToTray: hasTray(), gitVersion };
  });
  handle('clipboard:write', async (value: unknown) => { await clipboard.writeText(clipboardTextSchema.parse(value)); });
  handle('browser:open', (value: unknown, url?: unknown) => {
    const session = sessionById(value);
    return browsers.open(session.id, url === undefined ? undefined : z.string().max(4000).parse(url));
  });
  handle('browser:state-get', (value: unknown) => browsers.getState(sessionById(value).id));
  handle('browser:action', (value: unknown, input: unknown) => browsers.action(sessionById(value).id, input));
  handle('browser:close', (value: unknown) => browsers.hide(sessionById(value).id));
  handle('browser:viewport', (input: unknown) => {
    const value = z.object({ sessionId: idSchema }).passthrough().parse(input);
    sessionById(value.sessionId);
    return browsers.setViewport(input);
  });
  handle('share:export', async (value: unknown) => {
    const input = z.object({ kind: z.enum(['session', 'memories']), sessionId: idSchema.optional(), memoryIds: z.array(idSchema).max(500).optional() }).strict().parse(value);
    const knownSecrets = settings.memorySecrets();
    let skippedSensitive = 0;
    const content = exportShare(store, input, text => settings.redactContent(text), text => scanMemoryText(text, knownSecrets).safe, count => { skippedSensitive = count; });
    const destination = await dialog.showSaveDialog(getWindow(), { title: '导出分享文件', defaultPath: path.join(dataRoot, 'exports', `${input.kind === 'session' ? '会话经验' : '记忆'}-${new Date().toISOString().slice(0, 10)}.jgshare.json`), filters: [{ name: '精工Agent分享文件', extensions: ['json'] }] });
    if (destination.canceled || !destination.filePath) return null;
    await writeFile(destination.filePath, content, 'utf8');
    if (skippedSensitive) await dialog.showMessageBox(getWindow(), { type: 'warning', message: `已跳过 ${skippedSensitive} 条包含敏感内容的记忆，其余内容已导出。` });
    return destination.filePath;
  });
  handle('share:import', async (value?: unknown) => {
    assertIdle();
    const projectId = value === undefined ? undefined : projectIdSchema.parse(value);
    const selected = await dialog.showOpenDialog(getWindow(), { title: '导入会话或记忆分享文件', properties: ['openFile'], filters: [{ name: '精工Agent分享文件', extensions: ['json'] }] });
    if (selected.canceled) return null;
    const stat = await lstat(selected.filePaths[0]);
    if (!stat.isFile() || stat.size > MAX_SHARE_BYTES) throw new Error('请选择不超过 32 MiB 的分享文件');
    const bundle = parseShare(await readFile(selected.filePaths[0], 'utf8'));
    assertIdle();
    const knownSecrets = settings.memorySecrets();
    let imported: Session | undefined;
    if (bundle.session) {
      const project = projectId ? store.listProjects().find(item => item.id === projectId) : undefined;
      if (projectId && !project) throw new Error('接收项目不存在，请重新选择');
      const id = randomUUID();
      let workspacePath: string;
      let branch: string | undefined;
      if (project) {
        creating.add(project.id);
        try { workspacePath = project.path; }
        finally { creating.delete(project.id); }
      } else {
        workspacePath = path.join(dataRoot, 'sessions', id);
        await mkdir(workspacePath, { recursive: false });
      }
      const provider = settings.profiles()[0];
      imported = createShareImportSession({ id, ...(project ? { projectId: project.id } : {}), title: bundle.session.title, system: bundle.session.system, workspacePath, ...(branch ? { branch } : {}), createdAt: new Date().toISOString(), model: provider?.models[0] ?? '', providerId: provider?.id, status: 'idle' });
    }
    const prepared = prepareShareImport(store, bundle, imported, text => scanMemoryText(text, knownSecrets).safe);
    store.importSharedData(prepared.session, prepared.events, prepared.memories);
    if (prepared.skippedSensitive) await dialog.showMessageBox(getWindow(), { type: 'warning', message: `已跳过 ${prepared.skippedSensitive} 条包含敏感内容的记忆，安全记忆已导入并标记为待复核。` });
    return { sessions: imported ? 1 : 0, memories: prepared.memories.length, skippedSensitive: prepared.skippedSensitive, ...(imported ? { sessionId: imported.id } : {}) };
  });
  const notificationIcon = path.join(rendererAssetsDir, 'app-icon-32.png');
  handle('notification:complete', (value: unknown) => {
    if (typeof value !== 'string' || !value.trim() || value.length > 120) throw new Error('会话提醒标题无效');
    const win = getWindow();
    if (process.platform === 'win32' && !win.isDestroyed() && (win.isMinimized() || !win.isVisible() || !win.isFocused())) {
      if (!win.isVisible() && !win.isMinimized()) win.showInactive();
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#38bdf8"/><path d="m4 8 2.4 2.4L12 5" fill="none" stroke="white" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      win.setOverlayIcon(nativeImage.createFromDataURL(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`), '会话已完成');
      win.flashFrame(true);
    }
    if (Notification.isSupported()) new Notification({ title: '精工Agent', icon: notificationIcon, body: `会话「${clean(value.trim())}」已完成。`, silent: true }).show();
  });
  handle('notification:attention', (value: unknown) => {
    if (typeof value !== 'string' || !value.trim() || value.length > 120) throw new Error('会话提醒标题无效');
    const win = getWindow();
    if (process.platform === 'win32' && !win.isDestroyed() && (win.isMinimized() || !win.isVisible() || !win.isFocused())) {
      if (!win.isVisible() && !win.isMinimized()) win.showInactive();
      const badge = nativeImage.createFromPath(path.join(rendererAssetsDir, 'taskbar-attention.png'));
      win.setOverlayIcon(badge, '会话等待您选择或输入');
      win.flashFrame(true);
    }
    if (Notification.isSupported()) new Notification({ title: '精工Agent需要您的操作', icon: notificationIcon, body: '会话「' + clean(value.trim()) + '」等待您选择或输入。', silent: true }).show();
  });
  handle('notification:wecom-test', async (value: unknown) => {
    const result = await wecomNotifications.sendTest(idSchema.parse(value));
    return { status: result.status, errorSummary: result.record?.errorSummary };
  });
  handle('notification:wecom-retry', async (value: unknown) => {
    const result = await wecomNotifications.retry(idSchema.parse(value));
    return { status: result.status, errorSummary: result.record?.errorSummary };
  });
  handle('app:update-install', () => {
    if (!isUpdateDownloaded()) throw new Error('当前没有已下载完成的更新');
    app.quit();
  });
  handle('app:update-check', () => checkForUpdate());
  handle('app:update-download', () => downloadUpdate());
  handle('app:backup', async () => {
    const result = await dialog.showSaveDialog(getWindow(), { title: '导出本地会话数据库（不含密钥和代码）', defaultPath: path.join(dataRoot, 'exports', `jinggong-${Date.now()}.db`), filters: [{ name: 'SQLite 数据库', extensions: ['db'] }] });
    if (result.canceled || !result.filePath) return null;
    await store.backup(result.filePath);
    return result.filePath;
  });
}
