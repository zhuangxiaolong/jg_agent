import type { Bootstrap, Session, WorkMode } from '../../../../../packages/domain/src';

export function resolveSessionProjectId(
  projects: ReadonlyArray<{ id: string }>,
  selectedProjectId?: string | null,
  lastProjectId?: string | null,
): string | undefined {
  if (selectedProjectId === '') return undefined;
  if (selectedProjectId && projects.some(project => project.id === selectedProjectId)) return selectedProjectId;
  if (lastProjectId === '') return undefined;
  if (lastProjectId && projects.some(project => project.id === lastProjectId)) return lastProjectId;
  return undefined;
}

export function resolveInitialProjectSelection(
  projects: ReadonlyArray<{ id: string }>,
  rememberedProjectId?: string,
  rememberedSessionProjectId?: string,
): string {
  const rememberedProject = resolveSessionProjectId(
    projects,
    rememberedProjectId !== undefined ? rememberedProjectId : '',
    undefined,
  );
  return rememberedProject ?? (rememberedSessionProjectId && projects.some(project => project.id === rememberedSessionProjectId) ? rememberedSessionProjectId : '');
}

export function sessionWorkMode(session: Pick<Session, 'workMode'>): WorkMode {
  return session.workMode === 'delivery' ? 'delivery' : 'development';
}

export function sanitizeModeSnapshot(snapshot: Bootstrap, expectedMode: WorkMode): Bootstrap | null {
  if (snapshot.mode !== expectedMode) return null;
  const sessions = snapshot.sessions.filter(item => sessionWorkMode(item) === expectedMode);
  const sessionIds = new Set(sessions.map(item => item.id));
  const activeSessionIds = snapshot.activeSessionIds?.filter(id => sessionIds.has(id));
  return {
    ...snapshot,
    mode: expectedMode,
    projects: expectedMode === 'development' ? snapshot.projects : [],
    deliveryProjects: expectedMode === 'delivery' ? (snapshot.deliveryProjects ?? []) : [],
    sessions,
    ...(activeSessionIds ? { activeSessionIds } : {}),
  };
}

export function canApplyModeData(activeMode: WorkMode, targetMode: WorkMode, snapshot?: Pick<Bootstrap, 'mode'> | null): boolean {
  if (activeMode !== targetMode) return false;
  if (snapshot && snapshot.mode !== activeMode) return false;
  return true;
}

export function resolveActiveBootstrap(data: Bootstrap | null, mode: WorkMode, cached?: Bootstrap | null): Bootstrap | null {
  if (data && data.mode === mode) return sanitizeModeSnapshot(data, mode);
  if (cached && cached.mode === mode) return sanitizeModeSnapshot(cached, mode);
  return null;
}

export function mergeModeSettingsSnapshot(
  current: Bootstrap | null,
  next: Bootstrap,
  expectedMode: WorkMode,
  activeMode: WorkMode,
): Bootstrap | null {
  if (!current) return current;
  if (!canApplyModeData(activeMode, expectedMode, next) || current.mode !== expectedMode) return current;
  const sanitized = sanitizeModeSnapshot(next, expectedMode);
  if (!sanitized) return current;
  return {
    ...current,
    settings: sanitized.settings,
    projects: sanitized.projects,
    deliveryProjects: sanitized.deliveryProjects,
    sessions: sanitized.sessions,
    provider: sanitized.provider,
    runtime: sanitized.runtime,
    runtimes: sanitized.runtimes,
  };
}

export function updateModeScopedSession(current: Bootstrap | null, updated: Session, activeMode: WorkMode): Bootstrap | null {
  if (!current || current.mode !== activeMode) return current;
  if (sessionWorkMode(updated) !== activeMode) return current;
  return {
    ...current,
    sessions: current.sessions.map(item => item.id === updated.id ? updated : item),
  };
}
