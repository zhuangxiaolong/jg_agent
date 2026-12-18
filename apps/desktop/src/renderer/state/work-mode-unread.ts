import type { Bootstrap, WorkMode } from '../../../../../packages/domain/src';

export type ModeUnreadMap = Record<WorkMode, Record<string, string>>;

export function emptyModeUnread(): ModeUnreadMap {
  return { delivery: {}, development: {} };
}

export function unreadMapFromSnapshot(snapshot: Pick<Bootstrap, 'sessions'>): Record<string, string> {
  return Object.fromEntries(
    snapshot.sessions
      .filter(item => Boolean(item.unreadCompletionId))
      .map(item => [item.id, item.unreadCompletionId!]),
  );
}

export function syncModeUnreadFromSnapshot(
  current: ModeUnreadMap,
  targetMode: WorkMode,
  snapshot: Pick<Bootstrap, 'sessions'>,
): ModeUnreadMap {
  const nextForMode = unreadMapFromSnapshot(snapshot);
  const prevForMode = current[targetMode];
  const prevKeys = Object.keys(prevForMode);
  const nextKeys = Object.keys(nextForMode);
  if (prevKeys.length === nextKeys.length && nextKeys.every(id => prevForMode[id] === nextForMode[id])) {
    return current;
  }
  return { ...current, [targetMode]: nextForMode };
}

export function markModeSessionUnread(
  current: ModeUnreadMap,
  targetMode: WorkMode,
  sessionId: string,
  completionId: string,
): ModeUnreadMap {
  if (!sessionId || !completionId || current[targetMode][sessionId] === completionId) return current;
  return {
    ...current,
    [targetMode]: { ...current[targetMode], [sessionId]: completionId },
  };
}

export function clearModeSessionUnread(
  current: ModeUnreadMap,
  sessionId: string,
  targetMode?: WorkMode,
): ModeUnreadMap {
  if (!sessionId) return current;
  if (targetMode) {
    if (!(sessionId in current[targetMode])) return current;
    const nextForMode = { ...current[targetMode] };
    delete nextForMode[sessionId];
    return { ...current, [targetMode]: nextForMode };
  }
  const hasDelivery = sessionId in current.delivery;
  const hasDevelopment = sessionId in current.development;
  if (!hasDelivery && !hasDevelopment) return current;
  const next: ModeUnreadMap = { ...current };
  if (hasDelivery) {
    const copy = { ...current.delivery };
    delete copy[sessionId];
    next.delivery = copy;
  }
  if (hasDevelopment) {
    const copy = { ...current.development };
    delete copy[sessionId];
    next.development = copy;
  }
  return next;
}

export function modeUnreadCounts(unreadByMode: ModeUnreadMap): Record<WorkMode, number> {
  return {
    delivery: Object.keys(unreadByMode.delivery).length,
    development: Object.keys(unreadByMode.development).length,
  };
}

export function formatUnreadBadgeCount(count: number): string {
  if (count <= 0) return '';
  if (count > 99) return '99+';
  return String(count);
}

export function shouldMarkSessionCompletionUnread(options: {
  sessionId: string;
  activeSessionId: string;
  inCurrentMode: boolean;
  conversationVisible?: boolean;
}): boolean {
  const { sessionId, activeSessionId, inCurrentMode, conversationVisible = true } = options;
  if (!sessionId) return false;
  if (inCurrentMode && conversationVisible && sessionId === activeSessionId) {
    return false;
  }
  return true;
}

export function shouldClearActiveSessionUnread(options: {
  sessionId: string;
  conversationVisible: boolean;
  unreadBySession: Record<string, string>;
}): boolean {
  const { sessionId, conversationVisible, unreadBySession } = options;
  return Boolean(conversationVisible && sessionId && unreadBySession[sessionId]);
}

export function updateCachedModeSession(
  snapshot: Bootstrap | undefined,
  sessionId: string,
  patch: Partial<Pick<Bootstrap['sessions'][number], 'status' | 'unreadCompletionId'>>,
): Bootstrap | undefined {
  if (!snapshot) return snapshot;
  let matched = false;
  const sessions = snapshot.sessions.map(item => {
    if (item.id !== sessionId) return item;
    matched = true;
    return { ...item, ...patch };
  });
  return matched ? { ...snapshot, sessions } : snapshot;
}
