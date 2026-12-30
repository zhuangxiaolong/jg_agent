import { useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import type { Bootstrap, DeliveryTaskProject, DesktopApi, DesktopWorkspace, DesktopWorkspaceRepository, LayoutPreferences, Session, SessionStatus, WorkMode } from '../../../../../packages/domain/src';
import { isScheduledDeliverySession } from '../../../../../packages/domain/src/delivery-schedules';
import { WorkspaceSidebarSection } from '../WorkspacePanel';
import { DeliveryProjectRow } from '../DeliveryProjectRow';
import { ProjectRow } from '../ProjectRow';
import { SessionRow } from '../SessionRow';
import { isSessionRunActive } from '../session-run-state';
import type { ResizeKind } from '../state/use-panel-layout';
import { Icon, Mark } from '../ui';
import { WorkModeSwitch } from './WorkModeSwitch';

export interface SidebarNavProps {
  api: DesktopApi;
  mode: WorkMode;
  data: Bootstrap | null;
  layout: LayoutPreferences;
  showSettings: boolean;
  projectId: string;
  sessionId: string;
  session?: Session;
  showSchedules: boolean;
  diagnosticsOpen: boolean;
  usageOpen: boolean;
  busy: string;
  running: boolean;
  statuses: Record<string, SessionStatus>;
  unread: Record<string, string>;
  modeUnread: Record<WorkMode, number>;
  runningSessions: ReadonlySet<string>;
  sendingSessions: ReadonlySet<string>;
  newSessionButtonRef: React.RefObject<HTMLButtonElement | null>;
  newSessionMenuRef: React.RefObject<HTMLDivElement | null>;
  newSessionMenu: { x: number; y: number } | null;
  setNewSessionMenu: (value: { x: number; y: number } | null) => void;
  onSwitchWorkMode: (mode: WorkMode) => void;
  onOpenCreateSession: (targetProjectId?: string) => void;
  onOpenIndependentSession: () => void;
  onOpenWorkbench: () => void;
  onOpenSchedules: () => void;
  onOpenDiagnostics: () => void;
  onOpenUsage: () => void;
  onAddProject: () => void;
  onOpenDeliveryProjectDialog: () => void;
  onToggleProject: (id: string) => void;
  onToggleDeliveryProject: (id: string) => void;
  onSelectProject: (id: string) => void;
  onSelectSession: (session: Session, projectId: string) => void;
  onRefresh: () => Promise<Bootstrap>;
  onProjectDeleted: (deletedId: string, next: Bootstrap) => void;
  onDeliveryProjectDeleted: (deletedId: string, next: Bootstrap) => void;
  onSessionDeleted: (deletedId: string, scopeProjectId: string | undefined, next: Bootstrap, isDelivery?: boolean) => void;
  onOpenSettings: () => void;
  onCreateWorkspaceSession?: (workspace: DesktopWorkspace, repository?: DesktopWorkspaceRepository) => void;
  onError?: (text: string) => void;
  onNotice?: (text: string) => void;
  onBeginResize: (kind: ResizeKind, event: ReactPointerEvent<HTMLButtonElement>) => void;
  onAdjustResize: (kind: ResizeKind, event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  onChangeLayout: (patch: Partial<LayoutPreferences>) => void;
}

export function SidebarNav(props: SidebarNavProps) {
  const {
    api, mode, data, layout, showSettings, projectId, sessionId, session, showSchedules, diagnosticsOpen, usageOpen,
    busy, running, statuses, unread, modeUnread, runningSessions, sendingSessions, newSessionButtonRef, newSessionMenuRef,
    newSessionMenu, setNewSessionMenu, onSwitchWorkMode, onOpenCreateSession, onOpenIndependentSession,
    onOpenWorkbench, onOpenSchedules, onOpenDiagnostics, onOpenUsage, onAddProject, onOpenDeliveryProjectDialog,
    onToggleDeliveryProject, onSelectProject, onSelectSession, onRefresh,
    onProjectDeleted, onDeliveryProjectDeleted, onSessionDeleted, onOpenSettings,
    onCreateWorkspaceSession, onError, onNotice,
    onBeginResize, onAdjustResize, onChangeLayout,
  } = props;
  const [expandedDevProjects, setExpandedDevProjects] = useState<Record<string, boolean>>({});
  const [expandedProjectSessions, setExpandedProjectSessions] = useState<Record<string, boolean>>({});
  const sessionList = (data?.sessions ?? []).filter(item => !isScheduledDeliverySession(item));
  const viewingScheduledRun = mode === 'delivery' && Boolean(session && isScheduledDeliverySession(session));

  function renderProjectGroup(item: NonNullable<typeof data>['projects'][number]) {
    const projectSessions = data?.sessions.filter(sessionItem => sessionItem.projectId === item.id) ?? [];
    // 开发模式项目会话默认收起，仅在当前窗口点击展开时显示。
    const projectExpanded = !!expandedDevProjects[item.id];
    const expanded = !!expandedProjectSessions[item.id];
    const visibleSessions = expanded ? projectSessions : projectSessions.slice(0, 3);
    return <section className="project-group" key={item.id} aria-label={`项目 ${item.name}`}>
      <ProjectRow project={{ ...item, collapsed: !projectExpanded }} selected={item.id === projectId} disabled={!!busy || running} createDisabled={!!busy} unread={data?.sessions.some(candidate => candidate.projectId === item.id && !!unread[candidate.id]) ?? false} onSelect={() => { onSelectProject(item.id); setExpandedDevProjects(current => ({ ...current, [item.id]: !current[item.id] })); }} onCreateSession={() => onOpenCreateSession(item.id)} onRenamed={async () => { await onRefresh(); }} onDeleted={async () => { const next = await onRefresh(); onProjectDeleted(item.id, next); }} />
      <div id={`project-sessions-${item.id}`} hidden={!projectExpanded}>
        {visibleSessions.map(sessionItem => <SessionRow key={sessionItem.id} session={sessionItem} status={statuses[sessionItem.id] || sessionItem.status} running={isSessionRunActive(sessionItem.id, runningSessions, sendingSessions)} selected={sessionItem.id === sessionId} disabled={!!busy || running} unread={!!unread[sessionItem.id]} onSelect={() => onSelectSession(sessionItem, item.id)} onRenamed={async () => { await onRefresh(); }} onDeleted={async () => { const next = await onRefresh(); onSessionDeleted(sessionItem.id, item.id, next, false); }} />)}
        {projectSessions.length > 3 && <button type="button" className="project-more-sessions text-button" onClick={() => setExpandedProjectSessions(current => ({ ...current, [item.id]: !expanded }))}>{expanded ? '收起会话' : `… 还有 ${projectSessions.length - 3} 个会话`}</button>}
      </div>
    </section>;
  }

  function renderDeliveryProjectGroup(item: DeliveryTaskProject) {
    const projectSessions = sessionList.filter(sessionItem => sessionItem.deliveryProjectId === item.id);
    const expanded = !!expandedProjectSessions[item.id];
    const visibleSessions = expanded ? projectSessions : projectSessions.slice(0, 3);
    return <section className="project-group delivery-project-group" key={item.id} aria-label={`交付项目 ${item.name}`}>
      <DeliveryProjectRow project={item} selected={item.id === projectId} disabled={!!busy || running} unread={projectSessions.some(candidate => !!unread[candidate.id])} onSelect={() => { onSelectProject(item.id); onToggleDeliveryProject(item.id); }} onCreateSession={() => onOpenCreateSession(item.id)} onDeleted={async () => { const next = await onRefresh(); onDeliveryProjectDeleted(item.id, next); }} />
      <div id={`delivery-project-sessions-${item.id}`} hidden={item.collapsed !== false}>
        {visibleSessions.map(sessionItem => <SessionRow key={sessionItem.id} session={sessionItem} status={statuses[sessionItem.id] || sessionItem.status} running={isSessionRunActive(sessionItem.id, runningSessions, sendingSessions)} selected={sessionItem.id === sessionId} disabled={!!busy || running} unread={!!unread[sessionItem.id]} onSelect={() => onSelectSession(sessionItem, item.id)} onRenamed={async () => { await onRefresh(); }} onDeleted={async () => { const next = await onRefresh(); onSessionDeleted(sessionItem.id, item.id, next, true); }} />)}
        {projectSessions.length > 3 && <button type="button" className="project-more-sessions text-button" onClick={() => setExpandedProjectSessions(current => ({ ...current, [item.id]: !expanded }))}>{expanded ? '收起会话' : `… 还有 ${projectSessions.length - 3} 个会话`}</button>}
      </div>
    </section>;
  }

  return <aside id="project-sidebar" className="sidebar" aria-label="项目和会话" hidden={!layout.leftVisible} inert={showSettings} aria-hidden={showSettings || undefined}>
    <div className="brand"><Mark /><div><strong>精工Agent</strong><span>{mode === 'delivery' ? '交付助手' : '研发助手'}</span></div><span className="version">v{data?.settings.appVersion?.split('-')[0] || '…'}</span></div>
    <WorkModeSwitch mode={mode} unreadCounts={modeUnread} onSwitch={onSwitchWorkMode} />
    <div className="sidebar-section top-nav">
      <button ref={newSessionButtonRef} className="nav-item" disabled={!data || !!busy} onContextMenu={(event: ReactMouseEvent<HTMLButtonElement>) => { event.preventDefault(); event.stopPropagation(); setNewSessionMenu({ x: event.clientX, y: event.clientY }); }} onClick={() => onOpenCreateSession()} title="新建会话 (Ctrl+N)" aria-keyshortcuts="Control+N"><Icon name="plus" />新建会话</button>
      <button type="button" className={`nav-item ${!session && !showSchedules && !diagnosticsOpen && !usageOpen ? 'active' : ''}`} disabled={!data || !!busy} onClick={onOpenWorkbench}><Icon name="layers" />{mode === 'delivery' ? '交付任务工作台' : '研发任务工作台'}</button>
      {mode === 'delivery' && <button type="button" className={`nav-item ${showSchedules || viewingScheduledRun ? 'active' : ''}`} aria-current={showSchedules ? 'page' : undefined} disabled={!data || !!busy} onClick={onOpenSchedules}><Icon name="clock" />定时任务</button>}

      {api.usage && <button type="button" className={`nav-item ${usageOpen ? 'active' : ''}`} aria-current={usageOpen ? 'page' : undefined} disabled={!data || !!busy} onClick={onOpenUsage}><Icon name="chart" />用量看板</button>}
    </div>
    {newSessionMenu && <div ref={newSessionMenuRef} className="new-session-menu" role="menu" aria-label="新建会话方式" style={{ left: newSessionMenu.x, top: newSessionMenu.y } as CSSProperties} onPointerDown={event => event.stopPropagation()} onContextMenu={event => event.preventDefault()}><button type="button" role="menuitem" disabled={!data || !!busy} onClick={onOpenIndependentSession}><Icon name="chat" />新建独立会话</button>{projectId && <button type="button" role="menuitem" disabled={!data || !!busy} onClick={() => { setNewSessionMenu(null); onOpenCreateSession(projectId); }}><Icon name="folder" />新建项目会话</button>}</div>}
    <div className="project-list">
      {mode === 'development' && <WorkspaceSidebarSection api={api} busy={!!busy} onError={text => onError?.(text)} onNotice={text => onNotice?.(text)} onCreateSession={onCreateWorkspaceSession} />}
      <div className="sidebar-section projects-heading"><span>{mode === 'delivery' ? '交付项目' : '本地项目'}</span><button className="icon-button" onClick={() => { if (mode === 'delivery') onOpenDeliveryProjectDialog(); else onAddProject(); }} disabled={!!busy} title={mode === 'delivery' ? '新建交付项目' : '添加 Git 项目'} aria-label={mode === 'delivery' ? '新建交付项目' : '添加 Git 项目'}><Icon name="plus" /></button></div>
      {mode === 'development' && !data?.projects.length && <div className="sidebar-empty">可以添加 Git 项目，也可以直接创建独立会话。</div>}
      {mode === 'delivery' && !data?.deliveryProjects?.length && <div className="sidebar-empty">创建交付项目后，可将交付会话归入项目。</div>}
      {mode === 'development' && data?.projects.map(item => renderProjectGroup(item))}
      {mode === 'delivery' && data?.deliveryProjects?.map(item => renderDeliveryProjectGroup(item))}
    </div>
    {!!sessionList.length && <>
      <button type="button" className="panel-resize-handle standalone-resize-handle" role="separator" aria-label="调整会话列表区域高度" aria-orientation="horizontal" aria-valuemin={15} aria-valuemax={75} aria-valuenow={layout.standaloneSessionsHeight ?? 30} title="上下拖动调整会话列表区域高度" onPointerDown={event => onBeginResize('standalone', event)} onKeyDown={event => onAdjustResize('standalone', event)} onDoubleClick={() => onChangeLayout({ standaloneSessionsHeight: 30 })} />
      <section className="standalone-sessions" aria-label="会话列表">
        <div className="standalone-sessions-heading">会话列表</div>
        {sessionList.map(sessionItem => <SessionRow key={sessionItem.id} session={sessionItem} status={statuses[sessionItem.id] || sessionItem.status} running={isSessionRunActive(sessionItem.id, runningSessions, sendingSessions)} selected={sessionItem.id === sessionId} disabled={!!busy || running} unread={!!unread[sessionItem.id]} onSelect={() => onSelectSession(sessionItem, mode === 'delivery' ? sessionItem.deliveryProjectId || '' : sessionItem.projectId || '')} onRenamed={async () => { await onRefresh(); }} onDeleted={async () => { const next = await onRefresh(); onSessionDeleted(sessionItem.id, undefined, next); }} />)}
      </section>
    </>}
    <div className="sidebar-footer">
      <div className="sidebar-actions"><button onClick={onOpenSettings} disabled={!data}><Icon name="settings" />全局设置</button></div>
      <div className="local-caption"><Icon name="shield" />数据保存在当前 Windows 用户本机</div>
    </div>
    <button type="button" className="panel-resize-handle sidebar-resize-handle" role="separator" aria-label="调整项目和会话栏宽度" aria-orientation="vertical" aria-valuemin={200} aria-valuemax={520} aria-valuenow={Math.min(layout.leftWidth ?? 220, 520)} title="拖动调整项目和会话栏宽度" onPointerDown={event => onBeginResize('left', event)} onKeyDown={event => onAdjustResize('left', event)} onDoubleClick={() => onChangeLayout({ leftWidth: 220 })} />
  </aside>;
}
