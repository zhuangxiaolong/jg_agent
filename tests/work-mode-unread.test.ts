import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { WorkModeSwitch } from '../apps/desktop/src/renderer/components/WorkModeSwitch';
import type { Bootstrap, Session, WorkMode } from '../packages/domain/src';
import {
  clearModeSessionUnread,
  emptyModeUnread,
  formatUnreadBadgeCount,
  markModeSessionUnread,
  modeUnreadCounts,
  shouldClearActiveSessionUnread,
  shouldMarkSessionCompletionUnread,
  syncModeUnreadFromSnapshot,
  updateCachedModeSession,
} from '../apps/desktop/src/renderer/state/work-mode-unread';

function makeSession(id: string, workMode: WorkMode, extra: Partial<Session> = {}): Session {
  return {
    id,
    workMode,
    title: id,
    system: '通用',
    workspacePath: `d:/sessions/${id}`,
    createdAt: '2026-12-16T00:00:00.000Z',
    model: 'test-model',
    status: 'completed',
    ...extra,
  };
}

function makeBootstrap(mode: WorkMode, sessions: Session[]): Bootstrap {
  return {
    mode,
    projects: [],
    deliveryProjects: [],
    sessions,
    activeSessionIds: [],
    provider: {} as Bootstrap['provider'],
    settings: {} as Bootstrap['settings'],
    layout: { leftVisible: true, rightVisible: true, bottomVisible: false },
    runtime: { kind: 'codex', available: true, compatible: true, version: '1.0.0', detail: 'ok' },
    dataDirectory: 'd:/data',
    closeToTray: true,
    gitVersion: '',
  };
}

test('syncModeUnreadFromSnapshot keeps each work mode unread state isolated', () => {
  let state = emptyModeUnread();
  state = syncModeUnreadFromSnapshot(state, 'delivery', makeBootstrap('delivery', [
    makeSession('del-1', 'delivery', { unreadCompletionId: 'evt-del-1' }),
    makeSession('del-2', 'delivery'),
  ]));
  state = syncModeUnreadFromSnapshot(state, 'development', makeBootstrap('development', [
    makeSession('dev-1', 'development', { unreadCompletionId: 'evt-dev-1' }),
    makeSession('dev-2', 'development', { unreadCompletionId: 'evt-dev-2' }),
  ]));

  assert.deepEqual(modeUnreadCounts(state), { delivery: 1, development: 2 });
  assert.equal(state.delivery['del-1'], 'evt-del-1');
  assert.equal(state.development['dev-2'], 'evt-dev-2');

  const unchanged = syncModeUnreadFromSnapshot(state, 'delivery', makeBootstrap('delivery', [
    makeSession('del-1', 'delivery', { unreadCompletionId: 'evt-del-1' }),
  ]));
  assert.equal(unchanged, state);
});

test('markModeSessionUnread and clearModeSessionUnread handle cross-mode completions and restarts', () => {
  let state = emptyModeUnread();
  state = markModeSessionUnread(state, 'delivery', 'del-bg', 'evt-100');
  assert.deepEqual(modeUnreadCounts(state), { delivery: 1, development: 0 });

  state = markModeSessionUnread(state, 'development', 'dev-bg', 'evt-200');
  assert.deepEqual(modeUnreadCounts(state), { delivery: 1, development: 1 });

  state = clearModeSessionUnread(state, 'del-bg', 'delivery');
  assert.deepEqual(modeUnreadCounts(state), { delivery: 0, development: 1 });

  state = clearModeSessionUnread(state, 'dev-bg');
  assert.deepEqual(modeUnreadCounts(state), { delivery: 0, development: 0 });
});

test('formatUnreadBadgeCount formats empty, normal, and overflow counts', () => {
  assert.equal(formatUnreadBadgeCount(0), '');
  assert.equal(formatUnreadBadgeCount(-1), '');
  assert.equal(formatUnreadBadgeCount(1), '1');
  assert.equal(formatUnreadBadgeCount(99), '99');
  assert.equal(formatUnreadBadgeCount(100), '99+');
});

test('updateCachedModeSession updates cached background snapshot session status and unreadCompletionId', () => {
  const snapshot = makeBootstrap('delivery', [
    makeSession('del-1', 'delivery', { status: 'running' }),
    makeSession('del-2', 'delivery', { status: 'idle' }),
  ]);
  const completed = updateCachedModeSession(snapshot, 'del-1', { status: 'completed', unreadCompletionId: 'evt-99' });
  assert.ok(completed);
  assert.equal(completed.sessions[0].status, 'completed');
  assert.equal(completed.sessions[0].unreadCompletionId, 'evt-99');
  assert.equal(completed.sessions[1].status, 'idle');

  const restarted = updateCachedModeSession(completed, 'del-1', { status: 'running', unreadCompletionId: undefined });
  assert.equal(restarted?.sessions[0].status, 'running');
  assert.equal(restarted?.sessions[0].unreadCompletionId, undefined);
});

test('shouldMarkSessionCompletionUnread skips active visible session in current mode', () => {
  assert.equal(shouldMarkSessionCompletionUnread({
    sessionId: 'del-1',
    activeSessionId: 'del-1',
    inCurrentMode: true,
    conversationVisible: true,
  }), false);

  assert.equal(shouldMarkSessionCompletionUnread({
    sessionId: 'del-1',
    activeSessionId: 'del-1',
    inCurrentMode: true,
    conversationVisible: false,
  }), true);

  assert.equal(shouldMarkSessionCompletionUnread({
    sessionId: 'del-2',
    activeSessionId: 'del-1',
    inCurrentMode: true,
    conversationVisible: true,
  }), true);

  assert.equal(shouldMarkSessionCompletionUnread({
    sessionId: 'del-1',
    activeSessionId: 'del-1',
    inCurrentMode: false,
    conversationVisible: true,
  }), true);

  assert.equal(shouldMarkSessionCompletionUnread({
    sessionId: '',
    activeSessionId: '',
    inCurrentMode: true,
    conversationVisible: true,
  }), false);
});

test('shouldClearActiveSessionUnread clears unread only when active session is visible', () => {
  assert.equal(shouldClearActiveSessionUnread({
    sessionId: 'del-1',
    conversationVisible: true,
    unreadBySession: { 'del-1': 'evt-1' },
  }), true);

  assert.equal(shouldClearActiveSessionUnread({
    sessionId: 'del-1',
    conversationVisible: false,
    unreadBySession: { 'del-1': 'evt-1' },
  }), false);

  assert.equal(shouldClearActiveSessionUnread({
    sessionId: 'del-2',
    conversationVisible: true,
    unreadBySession: { 'del-1': 'evt-1' },
  }), false);

  assert.equal(shouldClearActiveSessionUnread({
    sessionId: '',
    conversationVisible: true,
    unreadBySession: { 'del-1': 'evt-1' },
  }), false);
});

test('模式切换按钮及未读提示使用工作模式名称', () => {
  for (const count of [0, 2]) {
    const html = renderToStaticMarkup(createElement(WorkModeSwitch, {
      mode: 'delivery',
      unreadCounts: { delivery: count, development: 0 },
      onSwitch: () => undefined,
    }));
    assert.ok(html.includes('<span class="work-mode-label">工作模式</span>'));
    assert.ok(html.includes('<span class="work-mode-label">开发模式</span>'));
    assert.match(html, /aria-pressed="true"/);
    assert.doesNotMatch(html, /交付模式/);
    assert.ok(html.includes(count > 0
      ? 'aria-label="工作模式，2 个已完成未查看会话"'
      : 'aria-label="工作模式"'));
    assert.ok(html.includes(count > 0
      ? 'title="工作模式（2 个已完成未查看会话）"'
      : 'title="工作模式"'));
  }
});
