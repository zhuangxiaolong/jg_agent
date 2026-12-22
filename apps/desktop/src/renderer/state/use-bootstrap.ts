import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Bootstrap, DesktopApi, LayoutPreferences, RuntimeHealth, RuntimeKind, Session, SettingsSnapshot, WorkMode } from '../../../../../packages/domain/src';
import type { InspectorTab } from '../components/RightInspectorDock';
import { message } from '../utils/session-format';
import { canApplyModeData, mergeModeSettingsSnapshot, resolveSessionProjectId, sanitizeModeSnapshot, updateModeScopedSession } from './work-mode-guard';
import { clearModeSessionUnread, emptyModeUnread, markModeSessionUnread, modeUnreadCounts, syncModeUnreadFromSnapshot, updateCachedModeSession, type ModeUnreadMap } from './work-mode-unread';

export interface ModeSelection { projectId: string; sessionId: string }

export function useBootstrap(options: {
  api: DesktopApi;
  mode: WorkMode;
  onModeChange: (mode: WorkMode) => void;
  resetLayout: (next: LayoutPreferences) => void;
  setError: (text: string) => void;
  setInspector: (tab: InspectorTab) => void;
  setSessionSettingsOpen: (value: boolean) => void;
  setNewSessionMenu: (value: { x: number; y: number } | null) => void;
  setMessageContextMenu: (value: null) => void;
}) {
  const {
    api, mode, onModeChange, resetLayout, setError, setInspector,
    setSessionSettingsOpen, setNewSessionMenu, setMessageContextMenu,
  } = options;

  const [data, setData] = useState<Bootstrap | null>(null);
  const activeModeRef = useRef<WorkMode>(mode);
  activeModeRef.current = mode;
  const modeSnapshots = useRef<Partial<Record<WorkMode, Bootstrap>>>({});
  const modeBootstrapRequests = useRef<Partial<Record<WorkMode, Promise<Bootstrap>>>>({});
  const modeSelections = useRef<Partial<Record<WorkMode, ModeSelection>>>({});
  const modeSwitching = useRef(false);
  const modeSwitchSequence = useRef(0);
  const alternateModePrefetched = useRef(false);
  const [modeTransitioning, setModeTransitioning] = useState(false);
  const runtimeHealthUpdates = useRef({ version: 0, values: new Map<RuntimeKind, { version: number; health: RuntimeHealth }>() });
  const visibleSessionIds = useRef(new Set<string>());
  const settingsRefreshSequence = useRef(0);

  const [projectId, setProjectId] = useState('');
  const [jiraLocalProjectId, setJiraLocalProjectId] = useState('');
  const [sessionId, selectSessionId] = useState('');
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(() => Boolean(api.usage));
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [unreadByMode, setUnreadByMode] = useState<ModeUnreadMap>(emptyModeUnread);
  const unread = unreadByMode[mode];
  const modeUnread = useMemo(() => modeUnreadCounts(unreadByMode), [unreadByMode]);
  const [updateDownloadedVersion, setUpdateDownloadedVersion] = useState('');
  const [updateAvailableVersion, setUpdateAvailableVersion] = useState('');

  const setSessionId = useCallback((id: string) => {
    if (id) {
      setSchedulesOpen(false);
      setUsageOpen(false);
    }
    setMessageContextMenu(null);
    selectSessionId(id);
  }, [setMessageContextMenu]);

  const mergeRuntimeSnapshot = useCallback((next: Bootstrap, healthVersion: number): Bootstrap => {
    const runtimes = { ...next.runtimes };
    // 请求发出后的状态推送比旧快照更新，启动和刷新时都不能把已就绪覆盖成预热中。
    for (const [kind, update] of runtimeHealthUpdates.current.values) {
      if (update.version > healthVersion) runtimes[kind] = update.health;
    }
    const kind = next.runtime.kind ?? next.settings.runtimeKind ?? 'codex';
    return { ...next, runtimes, runtime: runtimes[kind] ?? next.runtime };
  }, []);

  const isCurrentMode = useCallback((targetMode: WorkMode) => activeModeRef.current === targetMode, []);

  const loadModeSnapshot = useCallback((targetMode: WorkMode): Promise<Bootstrap> => {
    const active = modeBootstrapRequests.current[targetMode];
    if (active) return active;
    const request = api.bootstrap(targetMode).then(snapshot => {
      const merged = mergeRuntimeSnapshot(snapshot, runtimeHealthUpdates.current.version);
      const next = sanitizeModeSnapshot(merged, targetMode);
      if (!next) throw new Error(`工作模式快照不匹配：期望 ${targetMode}，实际 ${merged.mode}`);
      modeSnapshots.current[targetMode] = next;
      setUnreadByMode(current => syncModeUnreadFromSnapshot(current, targetMode, next));
      return next;
    }).finally(() => {
      if (modeBootstrapRequests.current[targetMode] === request) delete modeBootstrapRequests.current[targetMode];
    });
    modeBootstrapRequests.current[targetMode] = request;
    return request;
  }, [api, mergeRuntimeSnapshot]);

  const applyModeSnapshot = useCallback((next: Bootstrap, targetMode: WorkMode) => {
    if (!canApplyModeData(activeModeRef.current, targetMode, next)) return;
    const sanitized = sanitizeModeSnapshot(next, targetMode);
    if (!sanitized) return;
    visibleSessionIds.current = new Set(sanitized.sessions.map(item => item.id));
    setData(sanitized);
    setUnreadByMode(current => syncModeUnreadFromSnapshot(current, targetMode, sanitized));
    resetLayout(sanitized.layout);
    const remembered = modeSelections.current[targetMode];
    const rememberedSession = sanitized.sessions.find(item => item.id === remembered?.sessionId);
    const projects = targetMode === 'delivery' ? sanitized.deliveryProjects ?? [] : sanitized.projects;
    const storedLastProject = window.localStorage.getItem(`jinggong-last-project-${targetMode}`);
    const latestSession = sanitized.sessions[0];
    const latestSessionProject = latestSession
      ? (targetMode === 'delivery' ? latestSession.deliveryProjectId || '' : latestSession.projectId || '')
      : undefined;
    const rememberedProject = resolveSessionProjectId(
      projects,
      remembered ? remembered.projectId : undefined,
      storedLastProject !== null ? storedLastProject : latestSessionProject,
    );
    const explicitNoProject = (remembered !== undefined && remembered.projectId === '')
      || (remembered === undefined && (storedLastProject === '' || (storedLastProject === null && latestSessionProject === '')));
    setProjectId(rememberedProject ?? (explicitNoProject ? '' : rememberedSession ? (targetMode === 'delivery' ? rememberedSession.deliveryProjectId || '' : rememberedSession.projectId || '') : (projects[0]?.id || '')));
    setSessionId(rememberedSession?.id ?? '');
  }, [resetLayout, setSessionId]);

  const refresh = useCallback(async () => {
    const next = await loadModeSnapshot(mode);
    // 仅在仍处于发起刷新时的工作模式时才更新当前视图，避免后台任务完成后把另一模式的数据串写到当前界面。
    if (canApplyModeData(activeModeRef.current, mode, next)) setData(next);
    return next;
  }, [loadModeSnapshot, mode]);

  const runtimeChecked = useCallback((kind: RuntimeKind, health: RuntimeHealth) => {
    runtimeHealthUpdates.current.values.set(kind, { version: ++runtimeHealthUpdates.current.version, health });
    setData(current => current ? { ...current, runtimes: { ...current.runtimes, [kind]: health }, runtime: (current.runtime.kind ?? current.settings.runtimeKind) === kind ? health : current.runtime } : current);
  }, []);

  const settingsChanged = useCallback((settings: SettingsSnapshot) => {
    const sequence = ++settingsRefreshSequence.current;
    const healthVersion = runtimeHealthUpdates.current.version;
    setData(current => current && current.mode === mode && activeModeRef.current === mode ? { ...current, settings } : current);
    void api.bootstrap(mode).then(snapshot => {
      if (sequence !== settingsRefreshSequence.current) return;
      const next = sanitizeModeSnapshot(mergeRuntimeSnapshot(snapshot, healthVersion), mode);
      if (!next) return;
      modeSnapshots.current[mode] = next;
      setUnreadByMode(current => syncModeUnreadFromSnapshot(current, mode, next));
      setData(current => mergeModeSettingsSnapshot(current, next, mode, activeModeRef.current));
    }).catch(reason => { if (activeModeRef.current === mode) setError(message(reason)); });
  }, [api, mergeRuntimeSnapshot, mode, setError]);

  const updateSession = useCallback((updated: Session) => {
    setData(current => updateModeScopedSession(current, updated, activeModeRef.current));
  }, []);

  const markUnreadSession = useCallback((targetMode: WorkMode, id: string, completionId: string) => {
    setUnreadByMode(current => markModeSessionUnread(current, targetMode, id, completionId));
  }, []);

  const clearUnreadSession = useCallback((id: string, targetMode?: WorkMode) => {
    setUnreadByMode(current => clearModeSessionUnread(current, id, targetMode));
  }, []);

  const readSession = useCallback((id: string) => {
    const completionId = unreadByMode[mode][id];
    if (!completionId) return;
    setUnreadByMode(current => clearModeSessionUnread(current, id, mode));
    setData(current => current ? { ...current, sessions: current.sessions.map(item => item.id === id ? { ...item, unreadCompletionId: undefined } : item) } : current);
    modeSnapshots.current[mode] = updateCachedModeSession(modeSnapshots.current[mode], id, { unreadCompletionId: undefined });
    void api.markSessionRead(id, completionId).catch(reason => setError(message(reason)));
  }, [api, mode, setError, unreadByMode]);

  const toggleProject = useCallback(async (id: string) => {
    const item = data?.mode === 'development' ? data.projects.find(candidate => candidate.id === id) : undefined;
    if (!item) return;
    const collapsed = item.collapsed === false;
    setData(current => current?.mode === 'development' ? { ...current, projects: current.projects.map(candidate => candidate.id === id ? { ...candidate, collapsed } : candidate) } : current);
    try { await api.setProjectCollapsed(id, collapsed); }
    catch (reason) { await refresh(); if (activeModeRef.current === 'development') setError(message(reason)); }
  }, [api, data, refresh, setError]);

  const toggleDeliveryProject = useCallback(async (id: string) => {
    const item = data?.mode === 'delivery' ? data.deliveryProjects?.find(candidate => candidate.id === id) : undefined;
    if (!item) return;
    const collapsed = item.collapsed === false;
    setData(current => current?.mode === 'delivery' ? { ...current, deliveryProjects: current.deliveryProjects?.map(candidate => candidate.id === id ? { ...candidate, collapsed } : candidate) } : current);
    try { await api.setDeliveryProjectCollapsed(id, collapsed); }
    catch (reason) { await refresh(); if (activeModeRef.current === 'delivery') setError(message(reason)); }
  }, [api, data, refresh, setError]);

  const switchWorkMode = useCallback(async (next: WorkMode) => {
    if (next === mode || modeSwitching.current) return;
    const sequence = ++modeSwitchSequence.current;
    modeSwitching.current = true;
    if (data && data.mode === mode) modeSnapshots.current[mode] = data;
    modeSelections.current[mode] = { projectId, sessionId };
    setSessionSettingsOpen(false);
    setNewSessionMenu(null);
    setError('');
    const cachedTarget = modeSnapshots.current[next];
    const target = cachedTarget?.mode === next ? cachedTarget : undefined;
    try {
      const snapshot = target ?? await loadModeSnapshot(next);
      if (sequence !== modeSwitchSequence.current) return;
      setModeTransitioning(true);
      const transitionMs = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 150;
      if (transitionMs) await new Promise(resolve => window.setTimeout(resolve, transitionMs));
      if (sequence !== modeSwitchSequence.current) return;
      activeModeRef.current = next;
      applyModeSnapshot(snapshot, next);
      setSchedulesOpen(false);
      setDiagnosticsOpen(false);
      setUsageOpen(false);
      setInspector(next === 'delivery' ? 'context' : 'jira');
      onModeChange(next);
      if (transitionMs) await new Promise(resolve => window.requestAnimationFrame(() => resolve(undefined)));
      if (sequence === modeSwitchSequence.current) {
        modeSwitching.current = false;
        setModeTransitioning(false);
      }
    } catch (reason) {
      if (sequence !== modeSwitchSequence.current) return;
      activeModeRef.current = mode;
      modeSwitching.current = false;
      setModeTransitioning(false);
      setError(message(reason));
    }
  }, [applyModeSnapshot, data, loadModeSnapshot, mode, onModeChange, projectId, sessionId, setError, setInspector, setNewSessionMenu, setSessionSettingsOpen]);

  useEffect(() => {
    visibleSessionIds.current = new Set(data?.mode === mode ? data.sessions.map(item => item.id) : []);
  }, [data, mode]);

  useEffect(() => {
    if (data?.mode === mode) {
      modeSnapshots.current[mode] = data;
      modeSelections.current[mode] = { projectId, sessionId };
      const projects = mode === 'delivery' ? data.deliveryProjects ?? [] : data.projects;
      if (projectId && projects.some(item => item.id === projectId)) {
        window.localStorage.setItem(`jinggong-last-project-${mode}`, projectId);
      } else if (projectId === '' && sessionId) {
        window.localStorage.setItem(`jinggong-last-project-${mode}`, '');
      }
    }
  }, [data, mode, projectId, sessionId]);

  useEffect(() => {
    const preferences = data?.settings?.preferences;
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    function apply() {
      document.documentElement.dataset.theme = !preferences ? 'dark' : preferences.theme === 'system' ? query.matches ? 'dark' : 'light' : preferences.theme;
      document.documentElement.dataset.style = preferences?.style || 'jinggong';
      document.documentElement.dataset.conversationTextTheme = preferences?.conversationTextTheme ?? 'semantic';
    }
    apply();
    query.addEventListener('change', apply);
    return () => query.removeEventListener('change', apply);
  }, [data?.settings?.preferences]);

  return {
    data, setData, modeSnapshots, modeSelections, modeSwitching, alternateModePrefetched,
    modeTransitioning, runtimeHealthUpdates, visibleSessionIds,
    projectId, setProjectId, jiraLocalProjectId, setJiraLocalProjectId,
    sessionId, setSessionId, schedulesOpen, setSchedulesOpen, usageOpen, setUsageOpen, diagnosticsOpen, setDiagnosticsOpen,
    unread, modeUnread, markUnreadSession, clearUnreadSession, updateDownloadedVersion, setUpdateDownloadedVersion,
    updateAvailableVersion, setUpdateAvailableVersion,
    mergeRuntimeSnapshot, loadModeSnapshot, applyModeSnapshot, isCurrentMode, refresh, runtimeChecked,
    settingsChanged, updateSession, readSession, toggleProject, toggleDeliveryProject, switchWorkMode,
  };
}
