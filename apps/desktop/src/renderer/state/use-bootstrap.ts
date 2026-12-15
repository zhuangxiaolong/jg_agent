import { useCallback, useEffect, useRef, useState } from 'react';
import type { Bootstrap, DesktopApi, LayoutPreferences, RuntimeHealth, RuntimeKind, Session, SettingsSnapshot, WorkMode } from '../../../../../packages/domain/src';
import type { InspectorTab } from '../components/RightInspectorDock';
import { message } from '../utils/session-format';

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
  const [unread, setUnread] = useState<Record<string, string>>({});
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

  const loadModeSnapshot = useCallback((targetMode: WorkMode): Promise<Bootstrap> => {
    const active = modeBootstrapRequests.current[targetMode];
    if (active) return active;
    const request = api.bootstrap(targetMode).then(snapshot => {
      const next = mergeRuntimeSnapshot(snapshot, runtimeHealthUpdates.current.version);
      modeSnapshots.current[targetMode] = next;
      return next;
    }).finally(() => {
      if (modeBootstrapRequests.current[targetMode] === request) delete modeBootstrapRequests.current[targetMode];
    });
    modeBootstrapRequests.current[targetMode] = request;
    return request;
  }, [api, mergeRuntimeSnapshot]);

  const applyModeSnapshot = useCallback((next: Bootstrap, targetMode: WorkMode) => {
    visibleSessionIds.current = new Set(next.sessions.map(item => item.id));
    setData(next);
    setUnread(Object.fromEntries(next.sessions.filter(item => item.unreadCompletionId).map(item => [item.id, item.unreadCompletionId!])));
    resetLayout(next.layout);
    const remembered = modeSelections.current[targetMode];
    const rememberedSession = next.sessions.find(item => item.id === remembered?.sessionId);
    const projects = targetMode === 'delivery' ? next.deliveryProjects ?? [] : next.projects;
    const rememberedProject = projects.some(item => item.id === remembered?.projectId) ? remembered?.projectId : undefined;
    setProjectId(rememberedProject ?? (rememberedSession ? targetMode === 'delivery' ? rememberedSession.deliveryProjectId || '' : rememberedSession.projectId || '' : projects[0]?.id || ''));
    setSessionId(rememberedSession?.id ?? '');
  }, [resetLayout, setSessionId]);

  const refresh = useCallback(async () => {
    const next = await loadModeSnapshot(mode);
    setData(next);
    return next;
  }, [loadModeSnapshot, mode]);

  const runtimeChecked = useCallback((kind: RuntimeKind, health: RuntimeHealth) => {
    runtimeHealthUpdates.current.values.set(kind, { version: ++runtimeHealthUpdates.current.version, health });
    setData(current => current ? { ...current, runtimes: { ...current.runtimes, [kind]: health }, runtime: (current.runtime.kind ?? current.settings.runtimeKind) === kind ? health : current.runtime } : current);
  }, []);

  const settingsChanged = useCallback((settings: SettingsSnapshot) => {
    const sequence = ++settingsRefreshSequence.current;
    const healthVersion = runtimeHealthUpdates.current.version;
    setData(current => current ? { ...current, settings } : current);
    void api.bootstrap(mode).then(snapshot => {
      if (sequence !== settingsRefreshSequence.current) return;
      const next = mergeRuntimeSnapshot(snapshot, healthVersion);
      setData(current => current ? { ...current, settings: next.settings, projects: next.projects, deliveryProjects: next.deliveryProjects, sessions: next.sessions, provider: next.provider, runtime: next.runtime, runtimes: next.runtimes } : current);
    }).catch(reason => setError(message(reason)));
  }, [api, mergeRuntimeSnapshot, mode, setError]);

  const updateSession = useCallback((updated: Session) => {
    setData(current => current ? { ...current, sessions: current.sessions.map(item => item.id === updated.id ? updated : item) } : current);
  }, []);

  const readSession = useCallback((id: string) => {
    const completionId = unread[id];
    if (!completionId) return;
    setUnread(current => { const next = { ...current }; delete next[id]; return next; });
    setData(current => current ? { ...current, sessions: current.sessions.map(item => item.id === id ? { ...item, unreadCompletionId: undefined } : item) } : current);
    void api.markSessionRead(id, completionId).catch(reason => setError(message(reason)));
  }, [api, setError, unread]);

  const toggleProject = useCallback(async (id: string) => {
    const item = data?.projects.find(candidate => candidate.id === id);
    if (!item) return;
    const collapsed = item.collapsed === false;
    setData(current => current ? { ...current, projects: current.projects.map(candidate => candidate.id === id ? { ...candidate, collapsed } : candidate) } : current);
    try { await api.setProjectCollapsed(id, collapsed); }
    catch (reason) { await refresh(); setError(message(reason)); }
  }, [api, data?.projects, refresh, setError]);

  const toggleDeliveryProject = useCallback(async (id: string) => {
    const item = data?.deliveryProjects?.find(candidate => candidate.id === id);
    if (!item) return;
    const collapsed = item.collapsed === false;
    setData(current => current ? { ...current, deliveryProjects: current.deliveryProjects?.map(candidate => candidate.id === id ? { ...candidate, collapsed } : candidate) } : current);
    try { await api.setDeliveryProjectCollapsed(id, collapsed); }
    catch (reason) { await refresh(); setError(message(reason)); }
  }, [api, data?.deliveryProjects, refresh, setError]);

  const switchWorkMode = useCallback(async (next: WorkMode) => {
    if (next === mode || modeSwitching.current) return;
    const sequence = ++modeSwitchSequence.current;
    modeSwitching.current = true;
    if (data) modeSnapshots.current[mode] = data;
    modeSelections.current[mode] = { projectId, sessionId };
    setSessionSettingsOpen(false);
    setNewSessionMenu(null);
    setError('');
    const target = modeSnapshots.current[next];
    try {
      const snapshot = target ?? await loadModeSnapshot(next);
      if (sequence !== modeSwitchSequence.current) return;
      setModeTransitioning(true);
      const transitionMs = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 150;
      if (transitionMs) await new Promise(resolve => window.setTimeout(resolve, transitionMs));
      if (sequence !== modeSwitchSequence.current) return;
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
      modeSwitching.current = false;
      setModeTransitioning(false);
      setError(message(reason));
    }
  }, [applyModeSnapshot, data, loadModeSnapshot, mode, onModeChange, projectId, sessionId, setError, setInspector, setNewSessionMenu, setSessionSettingsOpen]);

  useEffect(() => {
    visibleSessionIds.current = new Set(data?.sessions.map(item => item.id) ?? []);
  }, [data?.sessions]);

  useEffect(() => {
    if (data?.mode === mode) {
      modeSnapshots.current[mode] = data;
      modeSelections.current[mode] = { projectId, sessionId };
    }
  }, [data, mode, projectId, sessionId]);

  useEffect(() => {
    const preferences = data?.settings?.preferences;
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    function apply() {
      document.documentElement.dataset.theme = !preferences ? 'dark' : preferences.theme === 'system' ? query.matches ? 'dark' : 'light' : preferences.theme;
      document.documentElement.dataset.style = preferences?.style || 'jinggong';
      document.documentElement.dataset.conversationTextTheme = preferences?.conversationTextTheme ?? 'blue';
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
    unread, setUnread, updateDownloadedVersion, setUpdateDownloadedVersion,
    updateAvailableVersion, setUpdateAvailableVersion,
    mergeRuntimeSnapshot, loadModeSnapshot, applyModeSnapshot, refresh, runtimeChecked,
    settingsChanged, updateSession, readSession, toggleProject, toggleDeliveryProject, switchWorkMode,
  };
}
