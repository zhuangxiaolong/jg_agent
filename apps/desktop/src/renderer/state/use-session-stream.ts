import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentEvent, Bootstrap, CompletionSound, DesktopApi, RuntimeHealth, RuntimeKind, Session, SessionStatus, WorkMode } from '../../../../../packages/domain/src';
import { hidesRuntimeToolEvents, sessionDisplayName } from '../branding';
import { playCompletionSound } from '../completion-sound';
import { latestRunningIndicator, runningIndicatorDetails } from '../running-indicator';
import { isSessionRunActive, reconcileModeRunningSessions } from '../session-run-state';
import { pendingRuntimeApprovals } from '../session-runtime-selection';
import { message, statusLabels } from '../utils/session-format';
import { mergeEvents, mergeRendererEvents, rendererEvents, timeline } from '../utils/timeline';
import { shouldMarkSessionCompletionUnread, updateCachedModeSession } from './work-mode-unread';

const EMPTY_EVENTS: AgentEvent[] = [];

export function useSessionStream(options: {
  api: DesktopApi;
  mode: WorkMode;
  data: Bootstrap | null;
  setData: React.Dispatch<React.SetStateAction<Bootstrap | null>>;
  session?: Session;
  sessionId: string;
  conversationVisible?: boolean;
  sessionRuntimeKind: RuntimeKind;
  modeSnapshots: React.MutableRefObject<Partial<Record<WorkMode, Bootstrap>>>;
  alternateModePrefetched: React.MutableRefObject<boolean>;
  runtimeHealthUpdates: React.MutableRefObject<{ version: number; values: Map<RuntimeKind, { version: number; health: RuntimeHealth }> }>;
  visibleSessionIds: React.MutableRefObject<Set<string>>;
  loadModeSnapshot: (targetMode: WorkMode) => Promise<Bootstrap>;
  applyModeSnapshot: (next: Bootstrap, targetMode: WorkMode) => void;
  mergeRuntimeSnapshot: (next: Bootstrap, healthVersion: number) => Bootstrap;
  runtimeChecked: (kind: RuntimeKind, health: RuntimeHealth) => void;
  markUnreadSession: (targetMode: WorkMode, id: string, completionId: string) => void;
  clearUnreadSession: (id: string, targetMode?: WorkMode) => void;
  setUpdateAvailableVersion: (value: string) => void;
  setUpdateDownloadedVersion: (value: string) => void;
  setError: (text: string) => void;
  setNotice: (text: string) => void;
  refreshDiffRef: React.MutableRefObject<(id?: string, background?: boolean) => Promise<void>>;
  onSessionReset: () => void;
}) {
  const {
    api, mode, data, setData, session, sessionId, conversationVisible = true, sessionRuntimeKind,
    modeSnapshots, alternateModePrefetched, runtimeHealthUpdates, visibleSessionIds,
    loadModeSnapshot, applyModeSnapshot, mergeRuntimeSnapshot, runtimeChecked,
    markUnreadSession, clearUnreadSession, setUpdateAvailableVersion, setUpdateDownloadedVersion, setError, setNotice,
    refreshDiffRef, onSessionReset,
  } = options;

  const [events, setEvents] = useState<Record<string, AgentEvent[]>>({});
  const [statuses, setStatuses] = useState<Record<string, SessionStatus>>({});
  const [sendingSessions, setSendingSessions] = useState<ReadonlySet<string>>(new Set());
  const [runningSessionIds, setRunningSessionIds] = useState<ReadonlySet<string>>(new Set());
  const [workingExpanded, setWorkingExpanded] = useState(false);
  const pendingSendCounts = useRef(new Map<string, number>());
  const runningSessions = useRef(new Set<string>());
  const sendingSessionIdsRef = useRef<ReadonlySet<string>>(new Set());

  const commitRunningSessions = useCallback((next: Set<string>) => {
    const prev = runningSessions.current;
    if (prev.size === next.size && [...prev].every(id => next.has(id))) return;
    runningSessions.current = next;
    setRunningSessionIds(next);
  }, []);

  const markSessionRunning = useCallback((id: string) => {
    if (!id || runningSessions.current.has(id)) return;
    const next = new Set(runningSessions.current);
    next.add(id);
    runningSessions.current = next;
    setRunningSessionIds(next);
  }, []);

  const clearSessionRunning = useCallback((id: string): boolean => {
    if (!id || !runningSessions.current.has(id)) return false;
    const next = new Set(runningSessions.current);
    next.delete(id);
    runningSessions.current = next;
    setRunningSessionIds(next);
    return true;
  }, []);

  const reconcileRunningSessions = useCallback((snapshot: Bootstrap, observedRunStatuses?: ReadonlySet<string>) => {
    const next = reconcileModeRunningSessions(
      runningSessions.current,
      snapshot.sessions.map(item => item.id),
      snapshot.activeSessionIds ?? [],
      { observedRunStatuses, sendingSessionIds: sendingSessionIdsRef.current },
    );
    commitRunningSessions(next);
  }, [commitRunningSessions]);
  const attentionNotifiedSessions = useRef(new Set<string>());
  const uiRenderMarkedSessions = useRef(new Set<string>());
  const pendingUiRenderSessions = useRef(new Set<string>());
  const backgroundEventsRef = useRef(new Map<string, AgentEvent[]>());
  const runtimeKindsRef = useRef(new Map<string, RuntimeKind>());
  const selectedSessionRef = useRef('');
  const conversationVisibleRef = useRef(conversationVisible);
  conversationVisibleRef.current = conversationVisible;
  const sessionNames = useRef(new Map<string, string>());
  const scheduledSessionIdsRef = useRef(new Set<string>());
  const completionSoundRef = useRef<CompletionSound>('chime');
  const onSessionResetRef = useRef(onSessionReset);
  onSessionResetRef.current = onSessionReset;

  useEffect(() => {
    const scheduled = new Set<string>();
    for (const item of data?.sessions ?? []) {
      runtimeKindsRef.current.set(item.id, item.runtimeKind ?? 'codex');
      if (item.deliveryScheduleId || item.deliveryScheduleNotificationMode) scheduled.add(item.id);
    }
    scheduledSessionIdsRef.current = scheduled;
    sessionNames.current = new Map(data?.sessions.map(item => [item.id, sessionDisplayName(item)]) ?? []);
  }, [data?.sessions]);
  completionSoundRef.current = data?.settings?.preferences.completionSound ?? 'chime';
  sendingSessionIdsRef.current = sendingSessions;

  useEffect(() => {
    if (sessionId) void api.prewarmSession(sessionId).catch(() => undefined);
  }, [api, sessionId]);

  useEffect(() => {
    if (pendingUiRenderSessions.current.has(sessionId) && sessionId && !uiRenderMarkedSessions.current.has(sessionId) && api.performance) {
      pendingUiRenderSessions.current.delete(sessionId);
      uiRenderMarkedSessions.current.add(sessionId);
      void api.performance.markFirstUiRender(sessionId).catch(() => { uiRenderMarkedSessions.current.delete(sessionId); });
    }
  }, [api, events, sessionId]);

  useEffect(() => {
    let alive = true;
    let bootstrapping = true;
    const observedRunStatuses = new Set<string>();
    if (!api) { setError('桌面桥接未就绪，请通过精工Agent桌面程序打开。'); return; }
    const healthVersion = runtimeHealthUpdates.current.version;
    if (!alternateModePrefetched.current) {
      alternateModePrefetched.current = true;
      const alternateMode: WorkMode = mode === 'delivery' ? 'development' : 'delivery';
      void loadModeSnapshot(alternateMode).catch(() => undefined);
    }
    const offRuntime = api.onRuntimeHealthChanged?.(health => {
      if (alive) runtimeChecked(health.kind, health);
    });
    const cached = modeSnapshots.current[mode];
    if (cached && cached.mode === mode) {
      bootstrapping = false;
      applyModeSnapshot(cached, mode);
    }
    loadModeSnapshot(mode).then(snapshot => {
      if (!alive || snapshot.mode !== mode) return;
      const next = mergeRuntimeSnapshot(snapshot, healthVersion);
      reconcileRunningSessions(next, observedRunStatuses);
      bootstrapping = false;
      modeSnapshots.current[mode] = next;
      applyModeSnapshot(next, mode);
    }).catch(reason => alive && setError(message(reason)));

    let pendingEvents: AgentEvent[] = [];
    let frame: number | undefined;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let lastFlushAt = 0;
    const STREAM_FLUSH_INTERVAL_MS = 50;
    const flushEvents = () => {
      frame = undefined;
      if (flushTimer !== undefined) { clearTimeout(flushTimer); flushTimer = undefined; }
      if (!alive || pendingEvents.length === 0) return;
      lastFlushAt = performance.now();
      const batch = pendingEvents;
      pendingEvents = [];
      const activeId = selectedSessionRef.current;
      const groupedActive: AgentEvent[] = [];
      const groupedBackground = new Map<string, AgentEvent[]>();
      for (const event of batch) {
        if ((event.type === 'delta' || event.type === 'message') && event.text.trim()) {
          pendingUiRenderSessions.current.add(event.sessionId);
        }
        const runtimeKind = runtimeKindsRef.current.get(event.sessionId);
        if (event.type === 'tool' && hidesRuntimeToolEvents(runtimeKind)) continue;
        if (event.sessionId === activeId) {
          groupedActive.push(event);
        } else {
          const list = groupedBackground.get(event.sessionId);
          if (list) list.push(event);
          else groupedBackground.set(event.sessionId, [event]);
        }
      }
      for (const [id, sessionBatch] of groupedBackground) {
        const cached = backgroundEventsRef.current.get(id) ?? [];
        backgroundEventsRef.current.set(id, mergeEvents(cached, sessionBatch));
      }
      if (!groupedActive.length) return;
      setEvents(current => {
        const existing = current[activeId] || [];
        const nextActive = mergeEvents(existing, groupedActive);
        if (nextActive === existing) return current;
        return { ...current, [activeId]: nextActive };
      });
    };

    const off = api.onEvent(event => {
      if (!alive) return;
      const otherMode: WorkMode = mode === 'delivery' ? 'development' : 'delivery';
      const otherModeLabel = otherMode === 'delivery' ? '工作模式' : '开发模式';
      if (event.type === 'status' && event.text in statusLabels) {
        if (event.text !== 'waiting-approval') attentionNotifiedSessions.current.delete(event.sessionId);
        else if (!attentionNotifiedSessions.current.has(event.sessionId)) {
          attentionNotifiedSessions.current.add(event.sessionId);
          if (!event.suppressNotification) {
            const otherSession = modeSnapshots.current[otherMode]?.sessions.find(item => item.id === event.sessionId);
            const inOtherMode = !visibleSessionIds.current.has(event.sessionId);
            const name = sessionNames.current.get(event.sessionId) || (otherSession ? sessionDisplayName(otherSession) : '后台会话');
            setNotice(inOtherMode ? `${otherModeLabel}会话「${name}」等待您选择或输入。` : `会话「${name}」等待您选择或输入。`);
            void api.notifyActionRequired((inOtherMode ? `${otherModeLabel}：${name}` : name).slice(0, 120)).catch(() => {});
            playCompletionSound('bright');
          }
        }
      }
      let wasRunning = false;
      if (event.type === 'status' && ['running', 'waiting-approval'].includes(event.text)) {
        if (bootstrapping) observedRunStatuses.add(event.sessionId);
        if (event.text === 'running') {
          uiRenderMarkedSessions.current.delete(event.sessionId);
          pendingUiRenderSessions.current.delete(event.sessionId);
          clearUnreadSession(event.sessionId);
          if (!visibleSessionIds.current.has(event.sessionId)) {
            modeSnapshots.current[otherMode] = updateCachedModeSession(modeSnapshots.current[otherMode], event.sessionId, { status: 'running', unreadCompletionId: undefined });
          }
        }
        markSessionRunning(event.sessionId);
      } else if (event.type === 'status' && ['completed', 'failed', 'interrupted'].includes(event.text)) {
        if (bootstrapping) observedRunStatuses.add(event.sessionId);
        wasRunning = clearSessionRunning(event.sessionId);
      }
      if (!visibleSessionIds.current.has(event.sessionId)) {
        if (event.type === 'status' && ['completed', 'failed', 'interrupted'].includes(event.text)) {
          const otherSnapshot = modeSnapshots.current[otherMode];
          const otherSession = otherSnapshot?.sessions.find(item => item.id === event.sessionId);
          if (event.text === 'completed') {
            const suppress = Boolean(event.suppressNotification);
            modeSnapshots.current[otherMode] = updateCachedModeSession(otherSnapshot, event.sessionId, {
              status: 'completed',
              unreadCompletionId: suppress ? undefined : event.id,
            });
            if (!suppress) markUnreadSession(otherMode, event.sessionId, event.id);
            if (!otherSession) void loadModeSnapshot(otherMode).catch(() => undefined);
            if (wasRunning && !suppress) {
              const name = otherSession ? sessionDisplayName(otherSession) : '后台会话';
              const notifyName = `${otherModeLabel}：${name}`;
              setNotice(`${otherModeLabel}会话「${name}」已完成。`);
              void api.notifyCompletion(notifyName.length > 120 ? `${notifyName.slice(0, 119)}…` : notifyName).catch(() => {});
              playCompletionSound(completionSoundRef.current);
            }
          } else {
            modeSnapshots.current[otherMode] = updateCachedModeSession(otherSnapshot, event.sessionId, { status: event.text as SessionStatus });
            if (event.text === 'failed' && wasRunning && (otherSession?.deliveryScheduleId || otherSession?.deliveryScheduleNotificationMode)) {
              const name = otherSession ? sessionDisplayName(otherSession) : '后台定时任务';
              setNotice(`${otherModeLabel}定时任务「${name}」执行失败，请查看会话详情。`);
              playCompletionSound('bright');
            }
          }
        }
        return;
      }
      pendingEvents.push(event);
      if (event.type === 'status' && event.text in statusLabels) {
        const nextStatus = event.text as SessionStatus;
        setStatuses(current => current[event.sessionId] === nextStatus ? current : { ...current, [event.sessionId]: nextStatus });
      }
      if (event.type === 'status' && ['running', 'waiting-approval'].includes(event.text)) {
        if (event.sessionId === selectedSessionRef.current) setWorkingExpanded(false);
      } else if (event.type === 'status' && ['completed', 'failed', 'interrupted'].includes(event.text)) {
        if (wasRunning && event.text === 'completed') {
          if (mode === 'development') void refreshDiffRef.current(event.sessionId);
          const suppress = Boolean(event.suppressNotification);
          const markUnread = !suppress && shouldMarkSessionCompletionUnread({
            sessionId: event.sessionId,
            activeSessionId: selectedSessionRef.current,
            inCurrentMode: true,
            conversationVisible: conversationVisibleRef.current,
          });
          if (markUnread) {
            markUnreadSession(mode, event.sessionId, event.id);
          } else {
            clearUnreadSession(event.sessionId, mode);
            if (!suppress) void api.markSessionRead(event.sessionId, event.id).catch(() => {});
          }
          modeSnapshots.current[mode] = updateCachedModeSession(modeSnapshots.current[mode], event.sessionId, {
            status: 'completed',
            unreadCompletionId: markUnread ? event.id : undefined,
          });
          setData(current => current?.mode === mode ? { ...current, sessions: current.sessions.map(item => item.id === event.sessionId ? { ...item, status: 'completed', unreadCompletionId: markUnread ? event.id : undefined } : item) } : current);
          void api.getSettings(mode).then(settings => {
            if (!alive) return;
            setData(current => current?.mode === mode ? { ...current, settings } : current);
          }).catch(() => {});
          if (!suppress) {
            const name = sessionNames.current.get(event.sessionId) || '当前会话';
            setNotice(`会话「${name}」已完成。`);
            void api.notifyCompletion(name.length > 120 ? `${name.slice(0, 119)}…` : name).catch(() => {});
            playCompletionSound(completionSoundRef.current);
          }
        } else if (wasRunning && event.text === 'failed' && scheduledSessionIdsRef.current.has(event.sessionId)) {
          const name = sessionNames.current.get(event.sessionId) || '定时任务';
          setNotice(`定时任务「${name}」执行失败，请查看会话详情。`);
          playCompletionSound('bright');
        }
      }
      if (event.type === 'status' && ['completed', 'failed', 'interrupted'].includes(event.text)) flushEvents();
      else if (event.type !== 'delta') {
        if (flushTimer !== undefined) { clearTimeout(flushTimer); flushTimer = undefined; }
        if (frame === undefined) frame = window.requestAnimationFrame(flushEvents);
      } else if (frame === undefined && flushTimer === undefined) {
        const elapsed = performance.now() - lastFlushAt;
        if (elapsed >= STREAM_FLUSH_INTERVAL_MS) {
          frame = window.requestAnimationFrame(flushEvents);
        } else {
          flushTimer = setTimeout(() => {
            flushTimer = undefined;
            if (alive && frame === undefined) frame = window.requestAnimationFrame(flushEvents);
          }, STREAM_FLUSH_INTERVAL_MS - elapsed);
        }
      }
    });

    const offTitle = api.onSessionTitleChanged(updated => {
      if (!alive || !visibleSessionIds.current.has(updated.id)) return;
      setData(current => current?.mode === mode ? { ...current, sessions: current.sessions.map(item => item.id === updated.id ? { ...item, title: updated.title, titleSource: updated.titleSource } : item) } : current);
    });
    const offScheduledSession = api.onScheduledDeliverySession?.(created => {
      if (!alive) return;
      if (created.deliveryScheduleId || created.deliveryScheduleNotificationMode) {
        scheduledSessionIdsRef.current.add(created.id);
      }
      const deliverySnapshot = modeSnapshots.current.delivery;
      if (deliverySnapshot && !deliverySnapshot.sessions.some(item => item.id === created.id)) {
        modeSnapshots.current.delivery = { ...deliverySnapshot, sessions: [created, ...deliverySnapshot.sessions] };
      }
      if (mode !== 'delivery') return;
      visibleSessionIds.current.add(created.id);
      setData(current => current?.mode === 'delivery' && !current.sessions.some(item => item.id === created.id)
        ? { ...current, sessions: [created, ...current.sessions] } : current);
    });
    const offReadAccess = api.onSessionReadAccessChanged?.(updated => {
      if (!alive || !visibleSessionIds.current.has(updated.id)) return;
      setData(current => current?.mode === mode ? { ...current, sessions: current.sessions.map(item => item.id === updated.id ? { ...item, readAccess: updated.readAccess } : item) } : current);
    });
    const offUpdate = api.onUpdateStatus(status => {
      if (!alive) return;
      setData(current => current ? { ...current, settings: { ...current.settings, update: status } } : current);
      if (status.state === 'available') { setUpdateAvailableVersion(status.version ?? ''); setNotice(`发现精工Agent ${status.version ?? ''} 更新，自动更新正在后台下载。`); }
      if (status.state === 'downloaded') { setUpdateAvailableVersion(''); setUpdateDownloadedVersion(status.version ?? ''); setNotice(`精工Agent ${status.version ?? ''} 更新已下载，可立即重启完成静默更新。`); }
    });
    return () => {
      alive = false;
      pendingEvents = [];
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      if (flushTimer !== undefined) clearTimeout(flushTimer);
      off(); offTitle(); offScheduledSession?.(); offReadAccess?.(); offRuntime?.(); offUpdate();
    };
  }, [api, mode]);

  useEffect(() => {
    selectedSessionRef.current = sessionId;
    onSessionResetRef.current();
    setWorkingExpanded(false);
    if (!sessionId || !api) return;
    // 模式切换瞬间 sessionId 可能仍指向上一模式的会话，未出现在当前模式列表前不拉取事件。
    if (!session || session.id !== sessionId) return;
    let alive = true;
    setError('');
    const cachedBackground = backgroundEventsRef.current.get(sessionId);
    if (cachedBackground?.length) {
      backgroundEventsRef.current.delete(sessionId);
      setEvents(current => ({
        ...current,
        [sessionId]: mergeRendererEvents(current[sessionId] || [], cachedBackground, sessionRuntimeKind),
      }));
    }
    api.getEvents(sessionId).then(next => {
      if (!alive) return;
      const pendingBackground = backgroundEventsRef.current.get(sessionId);
      if (pendingBackground?.length) backgroundEventsRef.current.delete(sessionId);
      setEvents(current => {
        const local = pendingBackground?.length ? mergeEvents(current[sessionId] || [], pendingBackground) : (current[sessionId] || []);
        return { ...current, [sessionId]: mergeRendererEvents(next, local, sessionRuntimeKind) };
      });
    }).catch(reason => {
      if (!alive) return;
      const text = message(reason);
      if (/会话不存在/.test(text)) return;
      setError(text);
    });
    void refreshDiffRef.current(sessionId);
    return () => { alive = false; };
  }, [sessionId, session?.id, mode]);

  const status = sessionId ? statuses[sessionId] || session?.status || 'idle' : 'idle';
  // status 是持久化展示状态，异常退出后可能仍为 running；输入锁定只看当前进程实际活动任务。
  const running = isSessionRunActive(sessionId, runningSessionIds, sendingSessions);
  const sessionEvents = events[sessionId] ?? EMPTY_EVENTS;

  const latestTurnExpert = useMemo(() => {
    for (let index = sessionEvents.length - 1; index >= 0; index -= 1) {
      const event = sessionEvents[index];
      if (event.type === 'user') break;
      if ((event.type === 'message' || event.type === 'delta') && event.expert) return event.expert;
    }
    return undefined;
  }, [sessionEvents]);

  const runtimeApprovals = useMemo(() => pendingRuntimeApprovals(sessionEvents, sessionId, running), [sessionEvents, sessionId, running]);
  const rows = useMemo(() => timeline(sessionEvents, sessionRuntimeKind), [sessionEvents, sessionRuntimeKind]);
  const workingDetails = useMemo(() => runningIndicatorDetails(sessionEvents, 5, sessionRuntimeKind), [sessionEvents, sessionRuntimeKind]);
  const latestWorkingInfo = useMemo(() => latestRunningIndicator(sessionEvents, sessionRuntimeKind), [sessionEvents, sessionRuntimeKind]);

  return {
    events, setEvents, statuses, setStatuses, sendingSessions, setSendingSessions,
    pendingSendCounts, runningSessions, runningSessionIds, markSessionRunning, clearSessionRunning, reconcileRunningSessions,
    sendingSessionIdsRef, runtimeKindsRef,
    selectedSessionRef, sessionNames, workingExpanded, setWorkingExpanded,
    status, running, sessionEvents, latestTurnExpert, runtimeApprovals, rows,
    workingDetails, latestWorkingInfo,
  };
}
