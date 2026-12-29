import { useCallback, useEffect, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type UIEvent } from 'react';
import type { Bootstrap, BrowserPanelState, ConversationAttachment, LayoutPreferences, SessionStatus, WorkMode } from '../../../../packages/domain/src';
import { requiresRequirementAdmission } from '../../../../packages/domain/src/jira-requirements';
import { isRetiredRuntime } from '../../../../packages/domain/src/runtime-compatibility';
import { agentTasksToReveal } from './agent-task-state';
import { resolveExecutionMonitorRunKey, shouldAutoRevealExecutionMonitor } from './execution-monitor-model';
import { engineText, sessionDisplayName, toolPlatformText } from './branding';
import { BrowserPanel } from './BrowserPanel';
import { ComposerBar } from './components/ComposerBar';
import { ConversationPane } from './components/ConversationPane';
import { ConversationAttachmentPreviewModal, isMarkdownAttachmentName, type ConversationAttachmentPreviewState } from './ConversationFilePreview';
import { RightInspectorDock, type InspectorTab } from './components/RightInspectorDock';
import { SidebarNav } from './components/SidebarNav';
import { conversationTypographyStyle } from './conversation-typography';
import { isScheduledDeliverySession } from '../../../../packages/domain/src/delivery-schedules';
import { DeliverySchedulesPage, type DeliverySchedulesTab } from './DeliverySchedulesPage';
import { UsageDashboardPage } from './UsageDashboardPage';
import { DeliveryTaskWorkbench } from './DeliveryTaskWorkbench';
import { DiagnosticsPage } from './DiagnosticsPage';
import { RequirementAdmissionPanel } from './RequirementAdmissionPanel';
import { runtimeForSelectedModel } from './session-runtime-selection';
import { SettingsPanel, type SettingsTab } from './SettingsPanel';
import { useBootstrap } from './state/use-bootstrap';
import { useGitDiff } from './state/use-git-diff';
import { usePanelLayout } from './state/use-panel-layout';
import { useSessionActions } from './state/use-session-actions';
import { useSessionStream } from './state/use-session-stream';
import { resolveActiveBootstrap } from './state/work-mode-guard';
import { TaskWorkbench } from './TaskWorkbench';
import { Icon, Mark } from './ui';
import { useSessionAgentTasks } from './use-session-agent-tasks';
import { useTransientError } from './use-transient-error';
import { defaultUserProfile, message, statusLabels, time } from './utils/session-format';
import './context-inspector.css';
import './interactive-blocks.css';
import './rich-media.css';
import './runtime-approval.css';

type MessageFileContextMenu = { kind: 'path'; path: string; x: number; y: number } | { kind: 'attachment'; sessionId: string; attachment: ConversationAttachment; x: number; y: number };
type MessageContextMenu = { sessionId: string; messageId: string; x: number; y: number };

export function App() {
  const [mode, setMode] = useState<WorkMode>(() => window.localStorage.getItem('jinggong-work-mode') === 'delivery' ? 'delivery' : 'development');
  function changeMode(next: WorkMode) {
    window.localStorage.setItem('jinggong-work-mode', next);
    setMode(next);
  }
  return <ModeApp mode={mode} onModeChange={changeMode} />;
}

function ModeApp({ mode, onModeChange }: { mode: WorkMode; onModeChange: (mode: WorkMode) => void }) {
  const api = window.jinggong;
  const [error, setError] = useTransientError(8000);
  const [notice, setNotice] = useTransientError();
  const [busy, setBusy] = useState('');
  const [showSettings, setShowSettings] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('general');
  const [newSessionMenu, setNewSessionMenu] = useState<{ x: number; y: number } | null>(null);
  const [browserStates, setBrowserStates] = useState<Record<string, BrowserPanelState>>({});
  const [sessionSettingsOpen, setSessionSettingsOpen] = useState(false);
  const [showReturnLatest, setShowReturnLatest] = useState(false);
  const [inspector, setInspector] = useState<InspectorTab>(mode === 'delivery' ? 'performance' : 'jira');
  const [activityTab, setActivityTab] = useState<'output' | 'tools'>('output');
  const [deliveryProjectDialogOpen, setDeliveryProjectDialogOpen] = useState(false);
  const [deliveryProjectName, setDeliveryProjectName] = useState('');
  const [filePreviewPath, setFilePreviewPath] = useState('');
  const [messageFileContextMenu, setMessageFileContextMenu] = useState<MessageFileContextMenu | null>(null);
  const [messageContextMenu, setMessageContextMenu] = useState<MessageContextMenu | null>(null);
  const [attachmentPreview, setAttachmentPreview] = useState<ConversationAttachmentPreviewState | null>(null);
  const [copiedMessage, setCopiedMessage] = useState<{ id: string }>();
  const [schedulesTab, setSchedulesTab] = useState<DeliverySchedulesTab>('tasks');

  const messagesRef = useRef<HTMLDivElement>(null);
  const sessionSettingsRef = useRef<HTMLDivElement>(null);
  const sessionSettingsTriggerRef = useRef<HTMLButtonElement>(null);
  const newSessionButtonRef = useRef<HTMLButtonElement>(null);
  const newSessionMenuRef = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const revealedAgentTasks = useRef(new Set<string>());
  const lastAutoRevealedRunKey = useRef<string | undefined>(undefined);
  const activityEndRef = useRef<HTMLDivElement>(null);
  const setDataRef = useRef<React.Dispatch<React.SetStateAction<Bootstrap | null>> | null>(null);
  const refreshDiffRef = useRef<(id?: string, background?: boolean) => Promise<void>>(async () => {});
  const gitResetRef = useRef<() => void>(() => {});

  const onLayoutSaved = useCallback((saved: LayoutPreferences) => {
    setDataRef.current?.(current => current ? { ...current, layout: saved } : current);
  }, []);
  const { layout, layoutRef, resetLayout, changeLayout, beginResize, adjustResize } = usePanelLayout({ api, mode, onLayoutSaved, onError: setError });

  const boot = useBootstrap({
    api, mode, onModeChange, resetLayout, setError, setInspector,
    setSessionSettingsOpen, setNewSessionMenu, setMessageContextMenu,
  });
  setDataRef.current = boot.setData;
  const { data: rawData, projectId, setProjectId, jiraLocalProjectId, setJiraLocalProjectId, sessionId, setSessionId, schedulesOpen, setSchedulesOpen, usageOpen, setUsageOpen, diagnosticsOpen, setDiagnosticsOpen, unread, modeUnread, updateDownloadedVersion, updateAvailableVersion, refresh } = boot;
  const data = resolveActiveBootstrap(rawData, mode, boot.modeSnapshots.current[mode]);
  const showSchedules = mode === 'delivery' && schedulesOpen && !sessionId;
  const showDiagnostics = false;
  const showUsage = Boolean(api.usage) && usageOpen && !sessionId && !showSchedules;

  const project = data?.projects.find(item => item.id === projectId);
  const deliveryProject = data?.deliveryProjects?.find(item => item.id === projectId);
  const jiraAssociationId = data?.projects.some(item => item.id === jiraLocalProjectId) ? jiraLocalProjectId : projectId;
  const session = data?.sessions.find(item => item.id === sessionId);
  const sessionProject = data?.projects.find(item => item.id === session?.projectId);
  const sessionRuntimeKind = session?.runtimeKind ?? 'codex';
  const runtimeRetired = isRetiredRuntime(sessionRuntimeKind);
  const assistantName = '精工Agent';
  const userProfile = data?.settings.preferences.userProfile ?? defaultUserProfile;
  const sessionRuntimeHealth = data?.runtimes?.[sessionRuntimeKind] ?? data?.runtime;
  const sessionTitle = session ? sessionDisplayName(session) : '';
  const configuredBackend = (sessionRuntimeKind === 'antigravity_sdk' || sessionRuntimeKind === 'antigravity_cli') ? 'Gemini API' : sessionRuntimeKind === 'claude_agent_sdk' ? 'Anthropic Messages' : 'Responses';

  const onSessionReset = useCallback(() => {
    followLatest.current = true;
    setShowReturnLatest(false);
    setSessionSettingsOpen(false);
    gitResetRef.current();
  }, []);

  const conversationVisible = Boolean(sessionId) && !showSettings && !showDiagnostics && !showSchedules && !showUsage;

  useEffect(() => {
    if (conversationVisible && sessionId && unread[sessionId]) {
      boot.readSession(sessionId);
    }
  }, [boot.readSession, conversationVisible, sessionId, unread]);

  const stream = useSessionStream({
    api, mode, data, setData: boot.setData, session, sessionId, conversationVisible, sessionRuntimeKind, activityTab,
    modeSnapshots: boot.modeSnapshots, alternateModePrefetched: boot.alternateModePrefetched,
    runtimeHealthUpdates: boot.runtimeHealthUpdates, visibleSessionIds: boot.visibleSessionIds,
    loadModeSnapshot: boot.loadModeSnapshot, applyModeSnapshot: boot.applyModeSnapshot,
    mergeRuntimeSnapshot: boot.mergeRuntimeSnapshot, runtimeChecked: boot.runtimeChecked,
    markUnreadSession: boot.markUnreadSession, clearUnreadSession: boot.clearUnreadSession, setUpdateAvailableVersion: boot.setUpdateAvailableVersion,
    setUpdateDownloadedVersion: boot.setUpdateDownloadedVersion, setError, setNotice,
    refreshDiffRef, onSessionReset,
  });
  const { status, running, rows, activityEvents } = stream;

  const gitDiff = useGitDiff({
    api, sessions: data?.sessions, session, sessionId, selectedSessionRef: stream.selectedSessionRef,
    running, pollActive: layout.rightVisible && inspector === 'git', status, refresh, setError, setNotice,
  });
  refreshDiffRef.current = gitDiff.refreshDiff;
  gitResetRef.current = () => { gitDiff.setSelectedFile(''); gitDiff.setDiffExpanded(false); };
  useEffect(() => { if (!sessionId) gitDiff.setDiffs([]); }, [sessionId, gitDiff.setDiffs]);

  const actions = useSessionActions({
    api, mode, data, setData: boot.setData, projectId, setProjectId, jiraAssociationId,
    session, sessionId, setSessionId, sessionRuntimeKind, runtimeRetired, running, busy, setBusy,
    setError, setNotice, setSessionSettingsOpen, setNewSessionMenu, setInspector, layoutRef,
    changeLayout, refresh, isCurrentMode: boot.isCurrentMode, updateSession: boot.updateSession, modeSwitching: boot.modeSwitching,
    setEvents: stream.setEvents, setStatuses: stream.setStatuses, clearUnreadSession: boot.clearUnreadSession,
    setBrowserStates, sendingSessions: stream.sendingSessions, setSendingSessions: stream.setSendingSessions,
    pendingSendCounts: stream.pendingSendCounts, runningSessions: stream.runningSessions,
    markSessionRunning: stream.markSessionRunning, clearSessionRunning: stream.clearSessionRunning,
    reconcileRunningSessions: stream.reconcileRunningSessions,
    sendingSessionIdsRef: stream.sendingSessionIdsRef, runtimeKindsRef: stream.runtimeKindsRef,
    selectedSessionRef: stream.selectedSessionRef, sessionNames: stream.sessionNames,
    runtimeApprovals: stream.runtimeApprovals, setWorkingExpanded: stream.setWorkingExpanded,
    setDiffs: gitDiff.setDiffs, setSelectedFile: gitDiff.setSelectedFile,
    setDiffExpanded: gitDiff.setDiffExpanded, setDiffError: gitDiff.setDiffError, refreshDiff: gitDiff.refreshDiff,
  });

  const agentTasks = useSessionAgentTasks(api, mode === 'development' && session ? sessionId : '', text => { if (!/会话不存在/.test(text)) setError(message(text)); });
  const hasAgentTasks = false;
  const currentInspector: InspectorTab = mode === 'delivery'
    ? (inspector === 'performance' || inspector === 'context' || inspector === 'knowledge' ? inspector : 'performance')
    : (inspector === 'agents' || inspector === 'iteration' ? 'jira' : inspector);
  const browserState = browserStates[sessionId];
  const browserOpen = !!session && !!browserState?.visible;
  const contextMessage = messageContextMenu?.sessionId === sessionId ? rows.find(row => row.id === messageContextMenu?.messageId) : undefined;

  useEffect(() => api.onBrowserState(state => { setBrowserStates(current => ({ ...current, [state.sessionId]: state })); }), [api]);
  useEffect(() => {
    if (!sessionId || !session || !running || browserOpen || showSettings) {
      if (!running) lastAutoRevealedRunKey.current = undefined;
      return;
    }
    const runKey = resolveExecutionMonitorRunKey(sessionId, running, stream.sessionEvents) ?? `${sessionId}:running`;
    if (lastAutoRevealedRunKey.current === runKey) return;
    lastAutoRevealedRunKey.current = runKey;
    setInspector('performance');
    if (!layoutRef.current.rightVisible) changeLayout({ rightVisible: true });
  }, [sessionId, session, running, stream.sessionEvents, browserOpen, showSettings, changeLayout, layoutRef]);
  useEffect(() => {
    if (!sessionId || !session) return;
    let disposed = false;
    void api.browserState(sessionId).then(state => { if (!disposed) setBrowserStates(current => current[sessionId] ? current : { ...current, [sessionId]: state }); }).catch(reason => { if (!disposed && !/会话不存在/.test(message(reason))) setError(message(reason)); });
    return () => { disposed = true; void api.setBrowserViewport({ sessionId, visible: false }).catch(() => {}); };
  }, [api, sessionId, session?.id, setError]);
  useEffect(() => {
    if (!newSessionMenu) return;
    const close = (event: PointerEvent) => { if (event.target instanceof Node && (newSessionMenuRef.current?.contains(event.target) || newSessionButtonRef.current?.contains(event.target))) return; setNewSessionMenu(null); };
    const dismiss = () => setNewSessionMenu(null);
    document.addEventListener('pointerdown', close); window.addEventListener('resize', dismiss); window.addEventListener('blur', dismiss);
    return () => { document.removeEventListener('pointerdown', close); window.removeEventListener('resize', dismiss); window.removeEventListener('blur', dismiss); };
  }, [newSessionMenu]);
  useEffect(() => {
    const element = messagesRef.current;
    if (!element) return;
    if (followLatest.current) {
      const frame = window.requestAnimationFrame(() => {
        if (messagesRef.current && followLatest.current) {
          messagesRef.current.scrollTop = messagesRef.current.scrollHeight;
        }
      });
      return () => window.cancelAnimationFrame(frame);
    }
    if (rows.length) setShowReturnLatest(true);
  }, [sessionId, rows.length, rows[rows.length - 1]?.text, running]);
  useEffect(() => {
    if (!sessionSettingsOpen) return;
    const closeOnOutside = (event: PointerEvent) => { if (event.target instanceof Node && !sessionSettingsRef.current?.contains(event.target)) setSessionSettingsOpen(false); };
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); setSessionSettingsOpen(false); sessionSettingsTriggerRef.current?.focus(); } };
    document.addEventListener('pointerdown', closeOnOutside); document.addEventListener('keydown', closeOnEscape);
    return () => { document.removeEventListener('pointerdown', closeOnOutside); document.removeEventListener('keydown', closeOnEscape); };
  }, [sessionSettingsOpen]);
  useEffect(() => {
    if (!gitDiff.fileContextMenu && !messageFileContextMenu && !messageContextMenu) return;
    const closeOnOutside = (event: PointerEvent) => { if (event.target instanceof Element && event.target.closest('.file-context-menu')) return; gitDiff.setFileContextMenu(null); setMessageFileContextMenu(null); setMessageContextMenu(null); };
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); gitDiff.setFileContextMenu(null); setMessageFileContextMenu(null); setMessageContextMenu(null); } };
    document.addEventListener('pointerdown', closeOnOutside); document.addEventListener('keydown', closeOnEscape);
    return () => { document.removeEventListener('pointerdown', closeOnOutside); document.removeEventListener('keydown', closeOnEscape); };
  }, [gitDiff.fileContextMenu, gitDiff.setFileContextMenu, messageFileContextMenu, messageContextMenu]);
  useEffect(() => {
    if (!copiedMessage) return;
    const timer = window.setTimeout(() => setCopiedMessage(undefined), 1800);
    return () => window.clearTimeout(timer);
  }, [copiedMessage]);
  useEffect(() => { if (layout.bottomVisible) activityEndRef.current?.scrollIntoView({ block: 'end' }); }, [activityEvents.length, layout.bottomVisible]);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || event.key.toLowerCase() !== 'n') return;
      event.preventDefault();
      if (!data || busy) return;
      setShowSettings(false); setSessionSettingsOpen(false); actions.openCreateSession();
    };
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, [data, busy, projectId, actions.bindProjectId, actions.baseBranch, sessionId, sessionRuntimeKind]);

  function openSettings(tab: SettingsTab = 'general') { if (sessionId) void actions.discardEmptySession(sessionId, true); setSettingsTab(tab); setShowSettings(true); }
  async function importedShare(targetId?: string) {
    const next = await refresh();
    if (!targetId || !boot.isCurrentMode(mode)) return;
    const imported = next.sessions.find(item => item.id === targetId);
    if (imported) { setProjectId(mode === 'delivery' ? imported.deliveryProjectId || '' : imported.projectId || ''); setSessionId(imported.id); }
  }
  async function openScheduledSession(id: string) {
    const next = await refresh();
    const target = next.sessions.find(item => item.id === id);
    if (!target) throw new Error('执行会话已删除');
    if (!boot.isCurrentMode('delivery')) return;
    boot.readSession(id); setProjectId(target.deliveryProjectId ?? ''); setSessionId(id);
  }
  async function closeBrowser() {
    if (!sessionId) return;
    try { await api.closeBrowser(sessionId); setBrowserStates(current => current[sessionId] ? { ...current, [sessionId]: { ...current[sessionId], visible: false } } : current); }
    catch (reason) { setError(message(reason)); }
  }
  async function addProject(keepConversation = false) {
    setBusy('project'); setError(''); setNotice('');
    try {
      const selected = await api.selectProject();
      if (!selected) return;
      await refresh();
      if (!boot.isCurrentMode('development')) return;
      if (keepConversation) setJiraLocalProjectId(selected.id);
      else { setUsageOpen(false); setProjectId(selected.id); setSessionId(''); }
    } catch (reason) { setError(message(reason)); }
    finally { setBusy(''); }
  }
  async function addDeliveryProject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = deliveryProjectName.trim();
    if (!name) return;
    setBusy('project'); setError(''); setNotice('');
    try {
      const created = await api.createDeliveryProject(name);
      await refresh();
      boot.modeSelections.current.delivery = { projectId: created.id, sessionId: '' };
      if (boot.isCurrentMode('delivery')) { setUsageOpen(false); setProjectId(created.id); setSessionId(''); }
      setDeliveryProjectDialogOpen(false);
    } catch (reason) { setError(message(reason)); }
    finally { setBusy(''); }
  }
  function handleMessagesScroll(event: UIEvent<HTMLDivElement>) {
    const element = event.currentTarget;
    const atLatest = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
    followLatest.current = atLatest;
    if (atLatest) setShowReturnLatest(false);
  }
  function returnToLatest() {
    const element = messagesRef.current;
    if (!element) return;
    followLatest.current = true; setShowReturnLatest(false);
    element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' });
  }
  const messageProjectPath = useCallback((filePath: string) => {
    if (!sessionProject) return undefined;
    const normalized = filePath.replace(/\\/g, '/');
    const root = sessionProject.path.replace(/\\/g, '/').replace(/\/$/, '');
    if (normalized.toLowerCase().startsWith(root.toLowerCase() + '/')) return normalized.slice(root.length + 1);
    if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return undefined;
    return normalized.replace(/^\.\//, '');
  }, [sessionProject]);
  const openMessageFile = useCallback((filePath: string) => {
    const relative = mode === 'development' ? messageProjectPath(filePath) : undefined;
    if (!relative) { setError(''); void api.openMessageFile(sessionId, filePath, 'open').catch(reason => setError(message(reason))); return; }
    setFilePreviewPath(relative); setInspector('files');
  }, [api, messageProjectPath, mode, sessionId, setError]);
  const showMessageFileContextMenu = useCallback((filePath: string, x: number, y: number) => {
    gitDiff.setFileContextMenu(null); setMessageContextMenu(null); setMessageFileContextMenu({ kind: 'path', path: filePath, x, y });
  }, [gitDiff.setFileContextMenu]);
  async function copyMessageMarkdown(text: string, id: string) {
    try { await api.copyText(text); setCopiedMessage({ id }); } catch (reason) { setError(message(reason)); }
  }
  function showReplyContextMenu(event: ReactMouseEvent<HTMLElement>, messageId: string) {
    event.preventDefault(); gitDiff.setFileContextMenu(null); setMessageFileContextMenu(null); setMessageContextMenu({ sessionId, messageId, x: event.clientX, y: event.clientY });
  }
  function showConversationAttachmentContextMenu(attachment: ConversationAttachment, x: number, y: number) {
    gitDiff.setFileContextMenu(null); setMessageContextMenu(null); setMessageFileContextMenu({ kind: 'attachment', sessionId, attachment, x, y });
  }
  async function openConversationAttachmentPreview(targetSessionId: string, attachment: ConversationAttachment) {
    setError('');
    setAttachmentPreview({ sessionId: targetSessionId, attachment, loading: true, error: '' });
    try {
      const data = await api.readConversationAttachmentPreview(targetSessionId, attachment.id);
      setAttachmentPreview(current => current && current.attachment.id === attachment.id ? { ...current, loading: false, data } : current);
    } catch (reason) {
      const text = message(reason);
      setAttachmentPreview(current => current && current.attachment.id === attachment.id ? { ...current, loading: false, error: text } : current);
    }
  }
  function openConversationAttachment(attachment: ConversationAttachment, targetSessionId = sessionId) {
    setError('');
    if (isMarkdownAttachmentName(attachment.name)) {
      void openConversationAttachmentPreview(targetSessionId, attachment);
      return;
    }
    void api.openConversationAttachment(targetSessionId, attachment.id).catch(reason => setError(message(reason)));
  }
  function openExternalConversationAttachment(attachment: ConversationAttachment, targetSessionId = sessionId) {
    setError('');
    void api.openConversationAttachment(targetSessionId, attachment.id).catch(reason => setError(message(reason)));
  }
  function copyConversationAttachment(attachment: ConversationAttachment, mode: 'default' | 'file' | 'text' = 'default', targetSessionId = sessionId) {
    setError('');
    void api.copyConversationAttachment(targetSessionId, attachment.id, mode).then(result => {
      if (result.copied === 'image') setNotice(`已复制图片「${result.name}」到剪贴板。`);
      else if (result.copied === 'text') setNotice(`已复制「${result.name}」文本内容到剪贴板。`);
      else setNotice(`已复制文件「${result.name}」到剪贴板，可直接粘贴到文件夹或聊天窗口。`);
    }).catch(reason => setError(message(reason)));
  }
  function saveConversationAttachment(attachment: ConversationAttachment, targetSessionId = sessionId) {
    setError('');
    void api.saveConversationAttachment(targetSessionId, attachment.id).then(result => {
      if (result.saved) setNotice(`附件已另存为：${result.path || attachment.name}`);
    }).catch(reason => setError(message(reason)));
  }
  function actOnMessageFile(action: 'open' | 'open-external' | 'preview' | 'reveal' | 'copy-default' | 'copy-file' | 'copy-text' | 'save') {
    const menu = messageFileContextMenu;
    setMessageFileContextMenu(null);
    if (!menu) return;
    setError('');
    if (menu.kind === 'attachment') {
      if (action === 'preview') { void openConversationAttachmentPreview(menu.sessionId, menu.attachment); return; }
      if (action === 'open') { openConversationAttachment(menu.attachment, menu.sessionId); return; }
      if (action === 'open-external') { openExternalConversationAttachment(menu.attachment, menu.sessionId); return; }
      if (action === 'copy-default') { copyConversationAttachment(menu.attachment, 'default', menu.sessionId); return; }
      if (action === 'copy-file') { copyConversationAttachment(menu.attachment, 'file', menu.sessionId); return; }
      if (action === 'copy-text') { copyConversationAttachment(menu.attachment, 'text', menu.sessionId); return; }
      if (action === 'save') { saveConversationAttachment(menu.attachment, menu.sessionId); return; }
      void api.revealConversationAttachment(menu.sessionId, menu.attachment.id).catch(reason => setError(message(reason)));
      return;
    }
    const pathAction = action === 'reveal' ? 'reveal' : 'open';
    const relative = messageProjectPath(menu.path);
    const operation = pathAction === 'open' ? api.openProjectFile : api.revealProjectFile;
    void (relative ? operation(sessionId, relative) : api.openMessageFile(sessionId, menu.path, pathAction)).catch(reason => setError(message(reason)));
  }

  const layoutStyle = {
    '--sidebar-width': `${layout.leftWidth ?? 220}px`,
    '--inspector-width': `${layout.rightWidth ?? 420}px`,
    '--activity-height': `${layout.bottomHeight ?? 180}px`,
    '--composer-height': `${layout.composerHeight ?? 110}px`,
    '--standalone-height': `${layout.standaloneSessionsHeight ?? 30}%`,
  } as CSSProperties;
  const conversationStyle = conversationTypographyStyle(data?.settings.preferences);

  if (showDiagnostics && api.diagnostics) {
    return <DiagnosticsPage api={api.diagnostics} mode={mode} modeUnread={modeUnread} onModeChange={next => { if (next !== mode) { setDiagnosticsOpen(false); void boot.switchWorkMode(next); } }} transitioning={boot.modeTransitioning} onClose={() => { setUsageOpen(false); setDiagnosticsOpen(false); }} />;
  }

  return <div className={`app-shell dock-layout ${layout.leftVisible ? '' : 'left-panel-hidden'} ${layout.rightVisible ? '' : 'right-panel-hidden'} ${layout.bottomVisible ? '' : 'bottom-panel-hidden'} ${boot.modeTransitioning ? 'mode-transitioning' : ''}`} style={layoutStyle}>
    <SidebarNav api={api} mode={mode} data={data} layout={layout} showSettings={showSettings} projectId={projectId} sessionId={sessionId} session={session} showSchedules={showSchedules} diagnosticsOpen={showDiagnostics} usageOpen={showUsage} busy={busy} running={running} statuses={stream.statuses} unread={unread} modeUnread={modeUnread} runningSessions={stream.runningSessionIds} sendingSessions={stream.sendingSessions} newSessionButtonRef={newSessionButtonRef} newSessionMenuRef={newSessionMenuRef} newSessionMenu={newSessionMenu} setNewSessionMenu={setNewSessionMenu} onSwitchWorkMode={next => void boot.switchWorkMode(next)} onOpenCreateSession={actions.openCreateSession} onOpenIndependentSession={actions.openIndependentSession} onOpenWorkbench={() => { setSessionSettingsOpen(false); setSchedulesOpen(false); setUsageOpen(false); setSessionId(''); }} onOpenSchedules={() => { setSessionSettingsOpen(false); setUsageOpen(false); if (!(session && isScheduledDeliverySession(session))) setSchedulesTab('tasks'); setSessionId(''); setSchedulesOpen(true); }} onOpenDiagnostics={() => setDiagnosticsOpen(true)} onOpenUsage={() => { setSessionSettingsOpen(false); setSchedulesOpen(false); setSessionId(''); setUsageOpen(true); }} onAddProject={() => void addProject()} onOpenDeliveryProjectDialog={() => { setDeliveryProjectName(''); setDeliveryProjectDialogOpen(true); }} onToggleProject={id => void boot.toggleProject(id)} onToggleDeliveryProject={id => void boot.toggleDeliveryProject(id)} onSelectProject={setProjectId} onSelectSession={(item, targetProjectId) => { setUsageOpen(false); boot.readSession(item.id); setProjectId(targetProjectId); setSessionId(item.id); }} onRefresh={refresh} onProjectDeleted={(deletedId, next) => { if (projectId === deletedId) { const replacement = next.projects[0]; setProjectId(replacement?.id || ''); setSessionId(next.sessions.find(c => c.projectId === replacement?.id)?.id || ''); } }} onDeliveryProjectDeleted={(deletedId, next) => { if (projectId === deletedId) { setProjectId(next.deliveryProjects?.[0]?.id || ''); setSessionId(''); } }} onSessionDeleted={(deletedId, scopeProjectId, next, isDelivery) => { if (sessionId === deletedId) { const candidates = next.sessions.filter(c => !isScheduledDeliverySession(c)); setSessionId(scopeProjectId ? candidates.find(c => (isDelivery ? c.deliveryProjectId : c.projectId) === scopeProjectId)?.id || '' : candidates[0]?.id || ''); } }} onOpenSettings={() => openSettings()} onCreateWorkspaceSession={workspace => { void api.createSession({ workMode: 'development', workspaceId: workspace.id }).then(async created => { await refresh(); setProjectId(''); setSessionId(created.id); }).catch(reason => setError(message(reason))); }} onError={setError} onNotice={setNotice} onBeginResize={beginResize} onAdjustResize={adjustResize} onChangeLayout={changeLayout} />

    <div className="workspace" inert={showSettings} aria-hidden={showSettings || undefined}>
      <header className="workspace-header">
        <div className="breadcrumbs"><strong>{session ? mode === 'delivery' ? isScheduledDeliverySession(session) ? (deliveryProject ? `${deliveryProject.name} · 定时任务运行记录` : '定时任务运行记录') : deliveryProject?.name || '未归属交付项目' : project?.name || '独立会话' : showUsage ? '用量看板' : showSchedules ? '定时任务' : mode === 'delivery' ? '交付任务工作台' : '研发任务工作台'}</strong>{session && <><Icon name="chevron" /><span className="breadcrumb-session">{sessionTitle}</span></>}</div>
        <div className="header-actions"><button className={`icon-button ${browserOpen ? 'panel-visible' : ''}`} title="打开会话浏览器" aria-label="打开会话浏览器" aria-controls="browser-panel" aria-expanded={browserOpen} disabled={!session} onClick={() => { if (session) void api.openBrowser(session.id).catch(reason => setError(message(reason))); }}><Icon name="box" /></button><div className="panel-toggles" role="group" aria-label="面板显示"><button className={`icon-button ${layout.leftVisible ? 'panel-visible' : ''}`} aria-label={layout.leftVisible ? '隐藏项目侧栏' : '显示项目侧栏'} title={layout.leftVisible ? '隐藏项目侧栏' : '显示项目侧栏'} aria-controls="project-sidebar" aria-expanded={layout.leftVisible} disabled={!data} onClick={() => changeLayout({ leftVisible: !layoutRef.current.leftVisible })}><Icon name="panel-left" /></button>{(mode === 'development' || mode === 'delivery') && <button className={`icon-button ${layout.rightVisible || browserOpen ? 'panel-visible' : ''}`} aria-label={browserOpen ? '隐藏浏览器面板' : layout.rightVisible ? '隐藏右侧面板' : '显示右侧面板'} title={browserOpen ? '隐藏浏览器面板' : layout.rightVisible ? '隐藏右侧面板' : '显示右侧面板'} aria-controls={browserOpen ? 'browser-panel' : 'right-panel'} aria-expanded={layout.rightVisible || browserOpen} disabled={!data} onClick={() => { if (browserOpen) void closeBrowser(); else changeLayout({ rightVisible: !layoutRef.current.rightVisible }); }}><Icon name="panel-right" /></button>}<button className={`icon-button ${layout.bottomVisible ? 'panel-visible' : ''}`} aria-label={layout.bottomVisible ? '隐藏底部面板' : '显示底部面板'} title={layout.bottomVisible ? '隐藏底部面板' : '显示底部面板'} aria-controls="bottom-panel" aria-expanded={layout.bottomVisible} disabled={!data} onClick={() => changeLayout({ bottomVisible: !layoutRef.current.bottomVisible })}><Icon name="panel-bottom" /></button></div>
          <Mark small />
        </div>
      </header>
      {(error || notice) && <div className={`banner ${error ? 'error' : 'notice'}`} role={error ? 'alert' : 'status'}><Icon name={error ? 'alert' : 'check'} /><span>{error || notice}</span>{updateAvailableVersion && !updateDownloadedVersion && <button className="secondary-button update-restart" onClick={() => { void api.downloadUpdate().then(st => { if (st.state === 'error') setError(st.message ?? '更新下载失败'); }).catch(reason => setError(message(reason))); }}>下载更新</button>}{updateDownloadedVersion && notice.includes('更新已下载') && <button className="secondary-button update-restart" onClick={() => { void api.installUpdate().catch(reason => setError(message(reason))); }}>重启并更新</button>}<button className="icon-button" aria-label="关闭提示" onClick={() => { setError(''); setNotice(''); boot.setUpdateAvailableVersion(''); }}><Icon name="close" /></button></div>}
      <div className={`workspace-body ${browserOpen ? 'with-browser' : ''} ${inspector === 'git' ? 'with-git-inspector' : ''} ${inspector === 'jira' ? 'with-jira-inspector' : ''}`}>
        <main id="agent-conversation" className="conversation" tabIndex={-1} aria-label="Agent 会话" style={conversationStyle}>
          {showUsage && api.usage ? <UsageDashboardPage api={api.usage} onOpenSession={targetId => { const target = data?.sessions.find(item => item.id === targetId); if (!target) return; setUsageOpen(false); boot.readSession(target.id); setProjectId(mode === 'delivery' ? target.deliveryProjectId || '' : target.projectId || ''); setSessionId(target.id); }} /> : showSchedules && data ? <DeliverySchedulesPage api={api} projects={data.deliveryProjects ?? []} settings={data.settings} defaultRuntime={runtimeForSelectedModel((data.settings.sessionModelDefaults && actions.defaultProvider?.id === data.settings.sessionModelDefaults.providerId ? actions.defaultProvider.models.find(m => m.id === data.settings.sessionModelDefaults?.model && m.enabled)?.id : undefined) ?? actions.defaultProvider?.models.find(m => m.enabled)?.id ?? '') ?? data.sessions[0]?.runtimeKind ?? 'claude_agent_sdk'} activeTab={schedulesTab} onTabChange={setSchedulesTab} onOpenSession={openScheduledSession} /> : session ? <>
            {mode === 'development' && requiresRequirementAdmission(session.jiraIssue) && <RequirementAdmissionPanel admission={session.requirementAdmission} historyHint={session.imported ? '导入会话无准入快照；不会补造历史结论' : '历史任务/尚未执行需求检查'} onRefresh={() => actions.refreshRequirementAdmission()} refreshing={actions.requirementBusy} disabled={running || !!busy || actions.requirementBusy} resolveAvailable={session.requirementAdmission?.status !== 'stale' && session.requirementAdmission?.status !== 'error'} onResolve={(itemId, action, valueText, reason) => actions.resolveRequirementItem(itemId, action, valueText, reason)} />}
            <ConversationPane api={api} session={session} sessionId={sessionId} project={project} assistantName={assistantName} userProfile={userProfile} sessionRuntimeKind={sessionRuntimeKind} rows={rows} runtimeApprovals={stream.runtimeApprovals} approvalBusy={actions.approvalBusy} approvalSubmitted={actions.approvalSubmitted} copiedMessage={copiedMessage} running={running} workingExpanded={stream.workingExpanded} setWorkingExpanded={stream.setWorkingExpanded} latestWorkingInfo={stream.latestWorkingInfo} workingDetails={stream.workingDetails} showReturnLatest={showReturnLatest} messagesRef={messagesRef} onScroll={handleMessagesScroll} onReturnToLatest={returnToLatest} onSelectSuggestion={actions.setPrompt} onInteractiveSubmit={actions.sendDirectPrompt} onCopyMessageMarkdown={(text, id) => void copyMessageMarkdown(text, id)} onShowReplyContextMenu={showReplyContextMenu} onOpenMessageFile={openMessageFile} onShowMessageFileContextMenu={showMessageFileContextMenu} onOpenConversationAttachment={openConversationAttachment} onOpenExternalConversationAttachment={openExternalConversationAttachment} onCopyConversationAttachment={copyConversationAttachment} onSaveConversationAttachment={saveConversationAttachment} onShowConversationAttachmentContextMenu={showConversationAttachmentContextMenu} onRespondApproval={(reqId, decision) => void actions.respondApproval(reqId, decision)} />
            <ComposerBar mode={mode} data={data} session={session} sessionId={sessionId} assistantName={assistantName} layout={layout} running={running} busy={busy} showSettings={showSettings} draftStore={actions.draftStore} setPrompt={actions.setPrompt} setConversationAttachments={actions.setConversationAttachments} latestTurnExpert={stream.latestTurnExpert} sessionRuntimeKind={sessionRuntimeKind} runtimeRetired={runtimeRetired} sessionRuntimeHealth={sessionRuntimeHealth} configuredProvider={actions.configuredProvider} configuredBackend={configuredBackend} providerChoices={actions.providerChoices} selectedProvider={actions.selectedProvider} draftProvider={actions.draftProvider} draftModel={actions.draftModel} draftSystem={actions.draftSystem} draftReasoning={actions.draftReasoning} setDraftModel={actions.setDraftModel} setDraftSystem={actions.setDraftSystem} setDraftReasoning={actions.setDraftReasoning} bindProjectId={actions.bindProjectId} bindDeliveryProjectId={actions.bindDeliveryProjectId} projectBindingChanged={actions.projectBindingChanged} baseBranch={actions.baseBranch} setBaseBranch={actions.setBaseBranch} branchOptions={actions.branchOptions} branchLoading={actions.branchLoading} sessionSettingsOpen={sessionSettingsOpen} setSessionSettingsOpen={setSessionSettingsOpen} sessionSettingsRef={sessionSettingsRef} sessionSettingsTriggerRef={sessionSettingsTriggerRef} onSend={actions.send} onCancel={() => void actions.cancel()} onInputKey={(event: ReactKeyboardEvent<HTMLTextAreaElement>) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void actions.send(); } }} onPaste={actions.handleComposerPaste} onDragOver={actions.handleComposerDragOver} onDrop={actions.handleComposerDrop} onPickAttachments={() => void actions.pickConversationAttachments()} onOpenConversationAttachment={openConversationAttachment} onOpenExternalConversationAttachment={openExternalConversationAttachment} onCopyConversationAttachment={copyConversationAttachment} onSaveConversationAttachment={saveConversationAttachment} onShowConversationAttachmentContextMenu={showConversationAttachmentContextMenu} onBindProject={id => void actions.bindCurrentSession(id)} onBindDeliveryProject={id => void actions.bindCurrentDeliveryProject(id)} onSelectProvider={actions.selectSessionProvider} onConfigureSelectedModel={actions.configureSelectedModel} onConfigure={(patch, text) => void actions.configure(patch, text)} onSwitchRuntime={kind => void actions.switchSessionRuntime(kind)} onOpenSettings={openSettings} onBeginResize={beginResize} onAdjustResize={adjustResize} onChangeLayout={changeLayout} />
          </> : data ? mode === 'delivery'
            ? <DeliveryTaskWorkbench api={api} projects={data.deliveryProjects ?? []} sessions={data.sessions} statuses={stream.statuses} onOpenSession={item => { boot.readSession(item.id); setProjectId(item.deliveryProjectId ?? ''); setSessionId(item.id); }} onCreateSession={targetProjectId => actions.openCreateSession(targetProjectId || projectId || undefined)} onCreateProject={() => { setDeliveryProjectName(''); setDeliveryProjectDialogOpen(true); }} />
            : <TaskWorkbench api={api} projects={data.projects} sessions={data.sessions} statuses={stream.statuses} onOpenSession={item => { boot.readSession(item.id); setProjectId(item.projectId ?? ''); setSessionId(item.id); }} onCreateSession={targetProjectId => actions.openCreateSession(targetProjectId || projectId || undefined)} onAddProject={() => { void addProject(); }} onOpenJira={() => { setInspector('jira'); if (!layoutRef.current.rightVisible) changeLayout({ rightVisible: true }); }} onOpenIteration={() => { setInspector('iteration'); if (!layoutRef.current.rightVisible) changeLayout({ rightVisible: true }); }} onOpenExperts={() => openSettings('experts')} onOpenKnowledge={() => openSettings('knowledge')} /> : <div className="welcome-screen"><span>正在载入本地项目与会话…</span></div>}
        </main>

        {messageContextMenu && contextMessage && <div className="file-context-menu" role="menu" aria-label="会话回复操作" style={{ left: Math.min(messageContextMenu.x, Math.max(8, window.innerWidth - 230)), top: Math.min(messageContextMenu.y, Math.max(8, window.innerHeight - 80)) }} onPointerDown={event => event.stopPropagation()} onContextMenu={event => event.preventDefault()}><button type="button" role="menuitem" autoFocus onClick={() => { setMessageContextMenu(null); void copyMessageMarkdown(contextMessage.text, contextMessage.id); }}><Icon name="copy" />复制 Markdown</button></div>}
        {messageFileContextMenu && <div className="file-context-menu message-file-context-menu" role="menu" aria-label={`会话文件操作：${messageFileContextMenu.kind === 'path' ? messageFileContextMenu.path : messageFileContextMenu.attachment.name}`} style={{ left: Math.min(messageFileContextMenu.x, Math.max(8, window.innerWidth - 230)), top: Math.min(messageFileContextMenu.y, Math.max(8, window.innerHeight - (messageFileContextMenu.kind === 'attachment' ? 240 : 120))) }} onPointerDown={event => event.stopPropagation()} onContextMenu={event => event.preventDefault()}>
          <div className="file-context-heading">{messageFileContextMenu.kind === 'path' ? messageFileContextMenu.path : messageFileContextMenu.attachment.name}</div>
          {messageFileContextMenu.kind === 'attachment' ? (
            messageFileContextMenu.attachment.kind === 'image' ? <>
              <button type="button" role="menuitem" onClick={() => actOnMessageFile('copy-default')}><Icon name="copy" />复制图片</button>
              <button type="button" role="menuitem" onClick={() => actOnMessageFile('copy-file')}><Icon name="copy" />复制文件</button>
              <button type="button" role="menuitem" onClick={() => actOnMessageFile('save')}><Icon name="download" />另存为…</button>
              <button type="button" role="menuitem" onClick={() => actOnMessageFile('open-external')}><Icon name="file" />用默认程序打开</button>
              <button type="button" role="menuitem" onClick={() => actOnMessageFile('reveal')}><Icon name="folder" />在资源管理器打开</button>
            </> : isMarkdownAttachmentName(messageFileContextMenu.attachment.name) ? <>
              <button type="button" role="menuitem" onClick={() => actOnMessageFile('preview')}><Icon name="eye" />预览 Markdown</button>
              <button type="button" role="menuitem" onClick={() => actOnMessageFile('open-external')}><Icon name="file" />用默认程序打开</button>
              <button type="button" role="menuitem" onClick={() => actOnMessageFile('copy-file')}><Icon name="copy" />复制文件</button>
              <button type="button" role="menuitem" onClick={() => actOnMessageFile('copy-text')}><Icon name="copy" />复制文本内容</button>
              <button type="button" role="menuitem" onClick={() => actOnMessageFile('save')}><Icon name="download" />另存为…</button>
              <button type="button" role="menuitem" onClick={() => actOnMessageFile('reveal')}><Icon name="folder" />在资源管理器打开</button>
            </> : <>
              <button type="button" role="menuitem" onClick={() => actOnMessageFile('open-external')}><Icon name="file" />打开文件</button>
              <button type="button" role="menuitem" onClick={() => actOnMessageFile('copy-file')}><Icon name="copy" />复制文件</button>
              <button type="button" role="menuitem" onClick={() => actOnMessageFile('save')}><Icon name="download" />另存为…</button>
              <button type="button" role="menuitem" onClick={() => actOnMessageFile('reveal')}><Icon name="folder" />在资源管理器打开</button>
            </>
          ) : <>
            <button type="button" role="menuitem" onClick={() => actOnMessageFile('open')}><Icon name="file" />打开文件</button>
            <button type="button" role="menuitem" onClick={() => actOnMessageFile('reveal')}><Icon name="folder" />在资源管理器打开</button>
          </>}
        </div>}
        {attachmentPreview && <ConversationAttachmentPreviewModal preview={attachmentPreview} onClose={() => setAttachmentPreview(null)} onCopyText={() => copyConversationAttachment(attachmentPreview.attachment, 'text', attachmentPreview.sessionId)} onCopyFile={() => copyConversationAttachment(attachmentPreview.attachment, 'file', attachmentPreview.sessionId)} onSaveAs={() => saveConversationAttachment(attachmentPreview.attachment, attachmentPreview.sessionId)} onOpenExternal={() => openExternalConversationAttachment(attachmentPreview.attachment, attachmentPreview.sessionId)} onOpenMessageFile={openMessageFile} onShowMessageFileContextMenu={showMessageFileContextMenu} />}
        {browserOpen && browserState && <BrowserPanel key={sessionId} api={api} state={browserState} suspended={showSettings || sessionSettingsOpen || !!gitDiff.fileContextMenu || !!messageFileContextMenu || !!contextMessage} onClose={() => { void closeBrowser(); }} onError={reason => setError(message(reason))} />}
        <RightInspectorDock api={api} mode={mode} data={data} layout={layout} browserOpen={browserOpen} showSettings={showSettings} currentInspector={currentInspector} setInspector={setInspector} hasAgentTasks={hasAgentTasks} project={project} sessionProject={sessionProject} session={session} sessionId={sessionId} sessionRuntimeKind={sessionRuntimeKind} configuredProvider={actions.configuredProvider} configuredBackend={configuredBackend} jiraAssociationId={jiraAssociationId} setJiraLocalProjectId={setJiraLocalProjectId} onCreateJiraSession={actions.sessionFromJira} busy={busy} running={running} status={status} sessionEvents={stream.sessionEvents} latestWorkingInfo={stream.latestWorkingInfo} runningSessionIds={stream.runningSessionIds} projectBindingChanged={actions.projectBindingChanged} agentTasks={agentTasks} diffs={gitDiff.diffs} activeDiff={gitDiff.activeDiff} diffBusy={gitDiff.diffBusy} diffError={gitDiff.diffError} diffExpanded={gitDiff.diffExpanded} setDiffExpanded={gitDiff.setDiffExpanded} setSelectedFile={gitDiff.setSelectedFile} gitDiffHeight={gitDiff.gitDiffHeight} setGitDiffHeight={gitDiff.setGitDiffHeight} fileContextMenu={gitDiff.fileContextMenu} setFileContextMenu={gitDiff.setFileContextMenu} fileAction={gitDiff.fileAction} filePreviewPath={filePreviewPath} onRefresh={refresh} onRefreshDiff={gitDiff.refreshDiff} onRunFileAction={gitDiff.runFileAction} onExecuteGovernanceStep={actions.executeGovernanceStep} onResumeGovernedTask={actions.resumeGovernedTask} onOpenSettings={openSettings} onBeginResize={beginResize} onAdjustResize={adjustResize} onChangeLayout={changeLayout} setError={setError} setNotice={setNotice} />
      </div>
      <section id="bottom-panel" className="activity-panel" aria-label="运行输出和工具活动" hidden={!layout.bottomVisible}>
        <button type="button" className="panel-resize-handle activity-resize-handle" role="separator" aria-label="调整会话输出栏高度" aria-orientation="horizontal" aria-valuemin={100} aria-valuemax={480} aria-valuenow={layout.bottomHeight ?? 180} title="拖动调整会话输出栏高度" onPointerDown={event => beginResize('bottom', event)} onKeyDown={event => adjustResize('bottom', event)} onDoubleClick={() => changeLayout({ bottomHeight: 180 })} />
        <div className="activity-panel-header"><div role="group" aria-label="运行活动分类"><button id="activity-output-tab" className={activityTab === 'output' ? 'active' : ''} aria-pressed={activityTab === 'output'} aria-controls="activity-events" onClick={() => setActivityTab('output')}><Icon name="terminal" />运行输出</button><button id="activity-tools-tab" className={activityTab === 'tools' ? 'active' : ''} aria-pressed={activityTab === 'tools'} aria-controls="activity-events" onClick={() => setActivityTab('tools')}>工具活动</button></div><span>{session ? `${activityEvents.length} 条事件` : '尚未选择会话'}</span></div>
        <div id="activity-events" className="activity-events" role="region" aria-labelledby={activityTab === 'output' ? 'activity-output-tab' : 'activity-tools-tab'} tabIndex={0}>{layout.bottomVisible ? (activityEvents.length ? activityEvents.map(event => <div key={event.id} className={`activity-event activity-${event.type}`}><time dateTime={event.createdAt}>{time(event.createdAt)}</time><span>{event.type === 'tool' ? '工具' : event.type === 'error' ? '错误' : '状态'}</span><pre>{event.type === 'tool' ? toolPlatformText(event.text) : event.type === 'status' && event.text in statusLabels ? statusLabels[event.text as SessionStatus] : engineText(event.text)}</pre></div>) : <div className="activity-empty"><Icon name="terminal" /><span>{session ? activityTab === 'tools' ? '当前会话尚无工具活动，执行后的真实工具事件会显示在这里。' : '当前会话尚无运行输出，状态、错误与工具事件会显示在这里。' : '选择会话后查看真实运行输出与工具活动。'}</span></div>) : null}<div ref={activityEndRef} /></div>
      </section>
    </div>
    {showSettings && data?.settings && <SettingsPanel mode={mode} settings={data.settings} sessions={data.sessions} projects={data.projects} currentProjectId={projectId} onImportCompleted={importedShare} onRuntimeChecked={boot.runtimeChecked} initialTab={settingsTab} onClose={() => setShowSettings(false)} onChanged={boot.settingsChanged} />}
    {deliveryProjectDialogOpen && <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !busy) setDeliveryProjectDialogOpen(false); }}><form className="settings-modal delivery-project-modal" onSubmit={event => void addDeliveryProject(event)}><div className="modal-heading"><span className="modal-icon"><Icon name="folder" /></span><div><h2>新建交付项目</h2><p>填写项目名称以开始归档交付会话</p></div><button type="button" className="icon-button" aria-label="关闭" disabled={!!busy} onClick={() => setDeliveryProjectDialogOpen(false)}><Icon name="close" /></button></div><label htmlFor="delivery-project-name">项目名称</label><input id="delivery-project-name" name="name" autoFocus maxLength={120} placeholder="例如：佛山工厂 MES 上线" value={deliveryProjectName} onChange={event => setDeliveryProjectName(event.target.value)} disabled={!!busy} />{error && <div className="form-error" role="alert"><Icon name="alert" />{error}</div>}<div className="modal-actions"><button type="button" className="secondary-button" disabled={!!busy} onClick={() => setDeliveryProjectDialogOpen(false)}>取消</button><button type="submit" className="primary-button" disabled={!deliveryProjectName.trim() || !!busy}>{busy === 'project' ? '正在创建…' : '创建项目'}</button></div></form></div>}
  </div>;
}
