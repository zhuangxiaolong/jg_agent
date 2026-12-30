import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Bootstrap, DesktopApi } from '../packages/domain/src';
import { SidebarNav } from '../apps/desktop/src/renderer/components/SidebarNav';
import { WorkspaceSidebarSection } from '../apps/desktop/src/renderer/WorkspacePanel';
import { readFileSync } from 'node:fs';

test('开发模式本地项目会话默认收起，即使快照中 collapsed 为 false', () => {
  const noop = () => undefined;
  const data = {
    mode: 'development',
    projects: [
      { id: 'p1', name: '希塔', path: 'D:/JG_GIT/42-希塔', branch: 'main', collapsed: false },
      { id: 'p2', name: '明彩MES', path: 'D:/JG_GIT/35-明彩', branch: 'main', collapsed: false },
    ],
    sessions: [
      { id: 's1', projectId: 'p1', workMode: 'development', title: '希塔会话1', workspacePath: 'D:/JG_GIT/42-希塔', branch: 'main', status: 'idle', createdAt: '2026-12-30T00:00:00.000Z', model: 'm1' },
      { id: 's2', projectId: 'p2', workMode: 'development', title: '明彩会话1', workspacePath: 'D:/JG_GIT/35-明彩', branch: 'main', status: 'idle', createdAt: '2026-12-30T00:00:00.000Z', model: 'm1' },
    ],
    settings: { appVersion: '0.9.9-test' },
  } as unknown as Bootstrap;

  const html = renderToStaticMarkup(createElement(SidebarNav, {
    api: {} as DesktopApi,
    mode: 'development',
    data,
    layout: { leftVisible: true, rightVisible: true, bottomVisible: false, leftWidth: 220, rightWidth: 420 },
    showSettings: false,
    projectId: 'p2',
    sessionId: 's2',
    session: data.sessions[1],
    showSchedules: false,
    diagnosticsOpen: false,
    usageOpen: false,
    busy: '',
    running: false,
    statuses: {},
    unread: {},
    modeUnread: { development: 0, delivery: 0 },
    runningSessions: new Set<string>(),
    sendingSessions: new Set<string>(),
    newSessionButtonRef: createRef<HTMLButtonElement | null>(),
    newSessionMenuRef: createRef<HTMLDivElement | null>(),
    newSessionMenu: null,
    setNewSessionMenu: noop,
    onSwitchWorkMode: noop,
    onOpenCreateSession: noop,
    onOpenIndependentSession: noop,
    onOpenWorkbench: noop,
    onOpenSchedules: noop,
    onOpenDiagnostics: noop,
    onOpenUsage: noop,
    onAddProject: noop,
    onOpenDeliveryProjectDialog: noop,
    onToggleProject: noop,
    onToggleDeliveryProject: noop,
    onSelectProject: noop,
    onSelectSession: noop,
    onRefresh: async () => data,
    onProjectDeleted: noop,
    onDeliveryProjectDeleted: noop,
    onSessionDeleted: noop,
    onOpenSettings: noop,
    onBeginResize: noop,
    onAdjustResize: noop,
    onChangeLayout: noop,
  }));

  assert.match(html, /id="project-sessions-p1"[^>]*hidden=""/);
  assert.match(html, /id="project-sessions-p2"[^>]*hidden=""/);
  assert.match(html, /aria-expanded="false"[^>]*aria-controls="project-sessions-p1"/);
  assert.match(html, /aria-expanded="false"[^>]*aria-controls="project-sessions-p2"/);
});

test('开发模式多仓工作区列表默认收起', () => {
  const source = readFileSync('apps/desktop/src/renderer/WorkspacePanel.tsx', 'utf8');
  assert.match(source, /const isOpen = expanded\[ws\.id\] === true;/);
  assert.doesNotMatch(source, /const isOpen = expanded\[ws\.id\] !== false;/);
  assert.equal(typeof WorkspaceSidebarSection, 'function');
});
