import test from 'node:test';
import assert from 'node:assert/strict';
import type { Bootstrap, Session, WorkMode } from '../packages/domain/src';
import {
  canApplyModeData,
  mergeModeSettingsSnapshot,
  resolveActiveBootstrap,
  resolveInitialProjectSelection,
  resolveSessionProjectId,
  sanitizeModeSnapshot,
  updateModeScopedSession,
} from '../apps/desktop/src/renderer/state/work-mode-guard';

function makeSession(id: string, workMode: WorkMode, extra: Partial<Session> = {}): Session {
  return {
    id,
    workMode,
    title: id,
    system: '通用',
    workspacePath: `d:/sessions/${id}`,
    createdAt: '2026-12-15T08:00:00.000Z',
    model: 'test-model',
    status: 'completed',
    ...extra,
  };
}

function makeBootstrap(mode: WorkMode, sessions: Session[]): Bootstrap {
  return {
    mode,
    projects: mode === 'development' ? [{ id: 'proj-dev', name: 'MES6', path: 'd:/mes6', branch: 'main' }] : [],
    deliveryProjects: mode === 'delivery' ? [{ id: 'proj-del', name: '佛山上线' }] : [],
    sessions,
    activeSessionIds: sessions.map(item => item.id),
    provider: {} as Bootstrap['provider'],
    settings: {} as Bootstrap['settings'],
    layout: { leftVisible: true, rightVisible: true, bottomVisible: false },
    runtime: { kind: 'codex', available: true, compatible: true, version: '1.0.0', detail: 'ok' },
    dataDirectory: 'd:/data',
    closeToTray: true,
    gitVersion: mode === 'development' ? 'git 2.47' : '',
  };
}

test('canApplyModeData blocks stale development refresh after switching to delivery mode', () => {
  const devSnapshot = makeBootstrap('development', [makeSession('ljmes-359', 'development')]);
  assert.equal(canApplyModeData('delivery', 'development', devSnapshot), false);
  assert.equal(canApplyModeData('delivery', 'delivery', devSnapshot), false);
  assert.equal(canApplyModeData('development', 'development', devSnapshot), true);
});

test('sanitizeModeSnapshot strips cross-mode sessions and projects', () => {
  const mixed: Bootstrap = {
    ...makeBootstrap('delivery', [
      makeSession('del-1', 'delivery', { deliveryProjectId: 'proj-del' }),
      makeSession('ljmes-359', 'development', { projectId: 'proj-dev' }),
    ]),
    projects: [{ id: 'proj-dev', name: 'MES6', path: 'd:/mes6', branch: 'main' }],
  };
  const sanitized = sanitizeModeSnapshot(mixed, 'delivery');
  assert.ok(sanitized);
  assert.equal(sanitized.mode, 'delivery');
  assert.deepEqual(sanitized.sessions.map(item => item.id), ['del-1']);
  assert.deepEqual(sanitized.activeSessionIds, ['del-1']);
  assert.equal(sanitized.projects.length, 0);
  assert.equal(sanitized.deliveryProjects?.length, 1);
  assert.equal(sanitizeModeSnapshot(mixed, 'development'), null);
});

test('resolveActiveBootstrap never leaks development snapshot into delivery view', () => {
  const devSnapshot = makeBootstrap('development', [makeSession('ljmes-359', 'development')]);
  const deliverySnapshot = makeBootstrap('delivery', [makeSession('del-1', 'delivery')]);

  const resolvedWithCache = resolveActiveBootstrap(devSnapshot, 'delivery', deliverySnapshot);
  assert.ok(resolvedWithCache);
  assert.equal(resolvedWithCache.mode, 'delivery');
  assert.deepEqual(resolvedWithCache.sessions.map(item => item.id), ['del-1']);

  const resolvedWithoutCache = resolveActiveBootstrap(devSnapshot, 'delivery', null);
  assert.equal(resolvedWithoutCache, null);
});

test('mergeModeSettingsSnapshot ignores stale settings bootstrap from previous mode', () => {
  const deliveryCurrent = makeBootstrap('delivery', [makeSession('del-1', 'delivery')]);
  const devNext = makeBootstrap('development', [makeSession('ljmes-359', 'development')]);

  const merged = mergeModeSettingsSnapshot(deliveryCurrent, devNext, 'development', 'delivery');
  assert.equal(merged, deliveryCurrent);
  assert.deepEqual(merged?.sessions.map(item => item.id), ['del-1']);
});

test('updateModeScopedSession ignores session updates belonging to the other mode', () => {
  const deliveryCurrent = makeBootstrap('delivery', [makeSession('del-1', 'delivery')]);
  const updatedDev = makeSession('del-1', 'development', { title: '污染标题' });
  const result = updateModeScopedSession(deliveryCurrent, updatedDev, 'delivery');
  assert.equal(result, deliveryCurrent);
  assert.equal(result?.sessions[0]?.title, 'del-1');
});


test('新建会话优先采用当前选中的项目，不归属项目时记住空项目，未指定时恢复上次项目', () => {
  const projects = [{ id: 'project-a' }, { id: 'project-b' }];
  assert.equal(resolveSessionProjectId(projects, 'project-b', 'project-a'), 'project-b');
  assert.equal(resolveSessionProjectId(projects, '', 'project-b'), undefined);
  assert.equal(resolveSessionProjectId(projects, undefined, 'project-b'), 'project-b');
  assert.equal(resolveSessionProjectId(projects, undefined, ''), undefined);
});

test('上次项目只在当前模式存在时恢复，已删除或跨模式的项目被忽略', () => {
  const projects = [{ id: 'development-project' }];
  assert.equal(resolveSessionProjectId(projects, undefined, 'delivery-project'), undefined);
  assert.equal(resolveSessionProjectId(projects, 'deleted-project', 'development-project'), 'development-project');
  assert.equal(resolveSessionProjectId([], undefined, 'deleted-project'), undefined);
});

test('首次进入工作模式或开发模式时不默认选中第一个项目，仅在切回已选模式时保留原选择', () => {
  const projects = [{ id: 'project-a' }, { id: 'project-b' }];
  assert.equal(resolveInitialProjectSelection(projects, undefined, ''), '');
  assert.equal(resolveInitialProjectSelection(projects, '', ''), '');
  assert.equal(resolveInitialProjectSelection(projects, 'project-b', ''), 'project-b');
  assert.equal(resolveInitialProjectSelection(projects, undefined, 'project-a'), 'project-a');
  assert.equal(resolveInitialProjectSelection(projects, 'deleted-project', ''), '');
});
