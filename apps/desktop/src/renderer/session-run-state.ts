/**
 * 只有当前进程确实持有运行任务时才锁定会话输入框。
 * 持久化的 session.status 可能来自上次异常退出，不能单独代表当前仍在运行。
 */
export function isSessionRunActive(sessionId: string, activeSessionIds: ReadonlySet<string>, sendingSessionIds: ReadonlySet<string>): boolean {
  return Boolean(sessionId && (sendingSessionIds.has(sessionId) || activeSessionIds.has(sessionId)));
}

/**
 * 用主进程返回的当前工作模式活动会话快照校准本地运行集合：
 * 补齐正在运行的会话，同时清理已经结束的陈旧运行标记（例如跨模式切换期间结束的会话）。
 */
export function reconcileModeRunningSessions(
  current: ReadonlySet<string>,
  modeSessionIds: Iterable<string>,
  activeSessionIds: Iterable<string>,
  options?: {
    observedRunStatuses?: ReadonlySet<string>;
    sendingSessionIds?: ReadonlySet<string>;
  },
): Set<string> {
  const next = new Set(current);
  const activeSet = new Set(activeSessionIds);
  const observed = options?.observedRunStatuses;
  const sending = options?.sendingSessionIds;
  for (const id of modeSessionIds) {
    if (observed?.has(id) || sending?.has(id)) continue;
    if (activeSet.has(id)) next.add(id);
    else next.delete(id);
  }
  for (const id of activeSet) {
    if (!observed?.has(id)) next.add(id);
  }
  return next;
}
