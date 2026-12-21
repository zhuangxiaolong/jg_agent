import { useMemo, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactElement } from 'react';
import type { AgentEvent, AgentTask, AgentTaskEvent, Bootstrap, DesktopApi, FileDiff, LayoutPreferences, Project, RuntimeKind, Session, SessionStatus, WorkMode } from '../../../../../packages/domain/src';
import { AgentTasksPanel } from '../AgentTasksPanel';
import { engineVersion } from '../branding';
import { ContextInspector } from '../ContextInspector';
import { DiffPreview } from '../DiffPreview';
import { GitChangesResizeHandle } from '../GitChangesResizeHandle';
import { GitPanel } from '../GitPanel';
import { IterationWorkbench } from '../IterationWorkbench';
import { isJiraSessionCreating } from '../jira-create-state';
import { JiraPanel } from '../JiraPanel';
import { PerformancePanel } from '../PerformancePanel';
import { ProjectFilesPanel } from '../ProjectFilesPanel';
import { ProjectGitPanel } from '../ProjectGitPanel';
import type { SettingsTab } from '../SettingsPanel';
import type { FileContextMenu } from '../state/use-git-diff';
import type { ResizeKind } from '../state/use-panel-layout';
import { Icon } from '../ui';
import { buildDiffTree, diffStatusTone, type DiffTreeNode } from '../utils/diff-tree';
import { message, reasoningLabel, runtimeLabel } from '../utils/session-format';

export type InspectorTab = 'jira' | 'context' | 'git' | 'files' | 'agents' | 'performance' | 'iteration' | 'knowledge';

export interface RightInspectorDockProps {
  api: DesktopApi;
  mode: WorkMode;
  data: Bootstrap | null;
  layout: LayoutPreferences;
  browserOpen: boolean;
  showSettings: boolean;
  currentInspector: InspectorTab;
  setInspector: (tab: InspectorTab) => void;
  hasAgentTasks: boolean;
  project?: Project;
  sessionProject?: Project;
  session?: Session;
  sessionId: string;
  sessionRuntimeKind: RuntimeKind;
  configuredProvider?: { id: string; name: string; baseUrl: string; enabled: boolean; hasKey: boolean; models: Array<{ id: string; name: string; enabled: boolean }> };
  configuredBackend: string;
  jiraAssociationId: string;
  setJiraLocalProjectId: (id: string) => void;
  onCreateJiraSession: (key: string, jiraProjectKey: string) => Promise<Session | undefined>;
  busy: string;
  running: boolean;
  status: SessionStatus;
  sessionEvents: readonly AgentEvent[];
  latestWorkingInfo?: string;
  runningSessionIds?: ReadonlySet<string>;
  projectBindingChanged: boolean;
  agentTasks: { tasks: AgentTask[]; events: AgentTaskEvent[]; refreshTasks: () => Promise<void> };
  diffs: FileDiff[];
  activeDiff?: FileDiff;
  diffBusy: boolean;
  diffError: string;
  diffExpanded: boolean;
  setDiffExpanded: (value: boolean | ((current: boolean) => boolean)) => void;
  setSelectedFile: (path: string) => void;
  gitDiffHeight: number | null;
  setGitDiffHeight: (value: number | null) => void;
  fileContextMenu: FileContextMenu | null;
  setFileContextMenu: (value: FileContextMenu | null) => void;
  fileAction: string;
  filePreviewPath: string;
  onRefresh: () => Promise<unknown>;
  onRefreshDiff: (id?: string) => Promise<void>;
  onRunFileAction: (action: 'stage' | 'unstage' | 'discard', file: FileDiff) => Promise<void>;
  onExecuteGovernanceStep: (input: { taskId: string; prompt: string }) => Promise<void>;
  onResumeGovernedTask: (input: { projectId?: string; prompt: string }) => Promise<void>;
  onOpenSettings: (tab?: SettingsTab) => void;
  onBeginResize: (kind: ResizeKind, event: ReactPointerEvent<HTMLButtonElement>) => void;
  onAdjustResize: (kind: ResizeKind, event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  onChangeLayout: (patch: Partial<LayoutPreferences>) => void;
  setError: (text: string) => void;
  setNotice: (text: string) => void;
}

export function RightInspectorDock(props: RightInspectorDockProps) {
  const {
    api, mode, data, layout, browserOpen, showSettings, currentInspector, setInspector, hasAgentTasks,
    project, sessionProject, session, sessionId, sessionRuntimeKind, configuredProvider, configuredBackend,
    jiraAssociationId, setJiraLocalProjectId, onCreateJiraSession, busy, running, status, sessionEvents, latestWorkingInfo, runningSessionIds, projectBindingChanged,
    agentTasks, diffs, activeDiff, diffBusy, diffError, diffExpanded, setDiffExpanded, setSelectedFile,
    gitDiffHeight, setGitDiffHeight, fileContextMenu, setFileContextMenu, fileAction, filePreviewPath,
    onRefresh, onRefreshDiff, onRunFileAction, onExecuteGovernanceStep, onResumeGovernedTask,
    onOpenSettings, onBeginResize, onAdjustResize, onChangeLayout, setError, setNotice,
  } = props;

  if (mode === 'delivery') {
    return <aside id="right-panel" className="inspector" aria-label="右侧信息面板" hidden={!layout.rightVisible || browserOpen}>
      <button type="button" className="panel-resize-handle inspector-resize-handle" role="separator" aria-label="调整右侧面板宽度" aria-orientation="vertical" aria-valuemin={320} aria-valuemax={840} aria-valuenow={Math.min(layout.rightWidth ?? 420, 840)} title="拖动调整右侧面板宽度" onPointerDown={event => onBeginResize('right', event)} onKeyDown={event => onAdjustResize('right', event)} onDoubleClick={() => onChangeLayout({ rightWidth: 420 })} />
      <div className="inspector-tabs" role="group" aria-label="右侧面板分类">
        <button id="context-panel-tab" className={currentInspector === 'context' ? 'active' : ''} aria-pressed={currentInspector === 'context'} aria-controls="context-panel" onClick={() => setInspector('context')}>会话与数据</button>
        <button id="performance-panel-tab" className={currentInspector === 'performance' ? 'active' : ''} aria-pressed={currentInspector === 'performance'} aria-controls="performance-panel" onClick={() => setInspector('performance')}>执行监控{running && <i className="inspector-live-dot" aria-hidden="true" />}</button>
        <button id="knowledge-panel-tab" className={currentInspector === 'knowledge' ? 'active' : ''} aria-pressed={currentInspector === 'knowledge'} aria-controls="knowledge-panel" onClick={() => setInspector('knowledge')}>知识中心</button>
      </div>
      <div id="knowledge-panel" className="inspector-panel" role="region" aria-labelledby="knowledge-panel-tab" hidden={currentInspector !== 'knowledge'}><div className="inspector-empty"><div className="empty-icon"><Icon name="layers" /></div><strong>知识中心</strong><p>统一管理知识来源、数据字典与产品手册</p></div></div>
      <div id="context-panel" className="inspector-panel" role="region" aria-labelledby="context-panel-tab" hidden={currentInspector !== 'context'}>
        {currentInspector === 'context' && layout.rightVisible && !showSettings && (session && data
          ? <ContextInspector key={JSON.stringify([session.id, session.deliveryProjectId, session.workspaceId, session.workspacePath, sessionRuntimeKind])}
              api={api} session={session} project={undefined} running={running} runtimeName={runtimeLabel(sessionRuntimeKind)}
              provider={configuredProvider} reasoning={reasoningLabel(session.reasoningEffort)} backend={configuredBackend}
              documents={data.settings?.documents ?? []} dataDirectory={data.dataDirectory} gitVersion={data.gitVersion}
              engine={engineVersion(data.runtime.version)} onManage={onOpenSettings} />
          : <p className="inspector-empty">选择会话后查看会话与数据。</p>)}
      </div>
      <div id="performance-panel" className="inspector-panel" role="region" aria-label="执行监控" hidden={currentInspector !== 'performance'}>{currentInspector === 'performance' && <PerformancePanel api={api} session={session} running={running} status={status} runtimeKind={sessionRuntimeKind} sessionEvents={sessionEvents} latestWorkingInfo={latestWorkingInfo} runningSessionIds={runningSessionIds} allSessions={data?.sessions} />}</div>
    </aside>;
  }

  return <aside id="right-panel" className="inspector" aria-label="右侧任务与代码面板" hidden={!layout.rightVisible || browserOpen}>
    <button type="button" className="panel-resize-handle inspector-resize-handle" role="separator" aria-label="调整右侧面板宽度" aria-orientation="vertical" aria-valuemin={320} aria-valuemax={840} aria-valuenow={Math.min(layout.rightWidth ?? 420, 840)} title="拖动调整右侧面板宽度" onPointerDown={event => onBeginResize('right', event)} onKeyDown={event => onAdjustResize('right', event)} onDoubleClick={() => onChangeLayout({ rightWidth: 420 })} />
    <div className="inspector-tabs" role="group" aria-label="右侧面板分类">
      <button id="jira-panel-tab" className={currentInspector === 'jira' ? 'active' : ''} aria-pressed={currentInspector === 'jira'} aria-controls="jira-panel" onClick={() => setInspector('jira')}>Jira</button>
      {hasAgentTasks && <button id="agents-panel-tab" className={currentInspector === 'agents' ? 'active' : ''} aria-pressed={currentInspector === 'agents'} aria-controls="agents-panel" onClick={() => setInspector('agents')}>子 Agent</button>}
      <button id="iteration-panel-tab" className={currentInspector === 'iteration' ? 'active' : ''} aria-pressed={currentInspector === 'iteration'} aria-controls="iteration-panel" disabled={!project && !sessionProject} onClick={() => setInspector('iteration')}>项目工作台</button>
      <button id="git-panel-tab" className={currentInspector === 'git' ? 'active' : ''} aria-pressed={currentInspector === 'git'} aria-controls="git-panel" disabled={!project && !sessionProject} onClick={() => setInspector('git')}>Git{diffs.length > 0 && <span>{diffs.length}</span>}</button>
      <button id="files-panel-tab" className={currentInspector === 'files' ? 'active' : ''} aria-pressed={currentInspector === 'files'} aria-controls="files-panel" disabled={!project && !sessionProject} onClick={() => setInspector('files')}>项目文件</button>
      <button id="performance-panel-tab" className={currentInspector === 'performance' ? 'active' : ''} aria-pressed={currentInspector === 'performance'} aria-controls="performance-panel" onClick={() => setInspector('performance')}>执行监控{running && <i className="inspector-live-dot" aria-hidden="true" />}</button>
      <button id="context-panel-tab" className={currentInspector === 'context' ? 'active' : ''} aria-pressed={currentInspector === 'context'} aria-controls="context-panel" onClick={() => setInspector('context')}>上下文</button>
      <button className={`icon-button ${diffBusy ? 'spinning' : ''}`} onClick={() => { void onRefreshDiff(); }} disabled={!session?.projectId || diffBusy} title="刷新代码差异" aria-label="刷新代码差异"><Icon name="refresh" /></button>
    </div>
    <div id="jira-panel" className="inspector-panel jira-inspector-panel" role="region" aria-label="右侧 Jira 任务" hidden={currentInspector !== 'jira'}>{data?.settings && <JiraPanel compact api={api} settings={data.settings.jira} projects={data.projects} projectId={jiraAssociationId} onProjectChange={setJiraLocalProjectId} onConfigure={() => onOpenSettings('jira')} onCreateIssue={onCreateJiraSession} creating={isJiraSessionCreating(busy)} />}</div>
    {hasAgentTasks && <div id="agents-panel" className="inspector-panel" role="region" aria-labelledby="agents-panel-tab" hidden={currentInspector !== 'agents'}><AgentTasksPanel api={api} session={session} providers={data?.settings.providers} antigravityEnabled={data?.settings.antigravity?.antigravity_sdk} tasks={agentTasks.tasks} events={agentTasks.events} refreshTasks={agentTasks.refreshTasks} onError={text => setError(message(text))} /></div>}
    <div id="iteration-panel" className="inspector-panel" role="region" aria-labelledby="iteration-panel-tab" hidden={currentInspector !== 'iteration'}>{currentInspector === 'iteration' && layout.rightVisible && !browserOpen && !showSettings && ((sessionProject || project) ? <IterationWorkbench project={sessionProject || project} session={session} runActive={running} onExecuteStep={onExecuteGovernanceStep} onResume={onResumeGovernedTask} /> : <div className="inspector-empty"><strong>选择项目后打开项目工作台</strong></div>)}</div>
    <div id="performance-panel" className="inspector-panel" role="region" aria-label="执行监控" hidden={currentInspector !== 'performance'}>{currentInspector === 'performance' && <PerformancePanel api={api} session={session} running={running} status={status} runtimeKind={sessionRuntimeKind} sessionEvents={sessionEvents} latestWorkingInfo={latestWorkingInfo} agentTasks={agentTasks.tasks} runningSessionIds={runningSessionIds} allSessions={data?.sessions} onOpenAgents={hasAgentTasks ? () => setInspector('agents') : undefined} />}</div>
    <div id="git-panel" className="inspector-panel" role="region" aria-labelledby="git-panel-tab" hidden={currentInspector !== 'git'} style={{ '--git-diff-flex': gitDiffHeight === null ? '3 1 0' : `0 1 ${gitDiffHeight}px` } as CSSProperties}>
      {diffs.length ? <div id="diff-panel" className="diff-content"><GitChangesTree files={diffs} selectedPath={activeDiff?.path || ''} onSelect={path => { setSelectedFile(path); setDiffExpanded(true); }} onContextMenu={(file, x, y) => { setFileContextMenu({ file, x, y }); }} />{activeDiff && <DiffPreview key={sessionId} file={activeDiff} expanded={diffExpanded} onToggle={() => setDiffExpanded(value => !value)} />}</div> : <div id="diff-panel" className="inspector-empty"><div className="empty-icon"><Icon name="layers" /></div><strong>{diffBusy ? '正在读取 Git 差异' : session ? diffError ? '项目目录暂不可用' : '本次会话暂无代码变更' : '代码差异将在这里显示'}</strong><p>{session ? diffError || '仅展示本会话任务产生的修改；历史未采集修改不推断归属。' : '选择项目并创建会话，即可查看文件变更。'}</p></div>}
      {fileContextMenu && <div className="file-context-menu" role="menu" aria-label={`文件 Git 操作：${fileContextMenu.file.path}`} style={{ left: Math.min(fileContextMenu.x, Math.max(8, window.innerWidth - 230)), top: Math.min(fileContextMenu.y, Math.max(8, window.innerHeight - 340)) }}>
        <div className="file-context-heading">{fileContextMenu.file.path}</div>
        <button role="menuitem" onClick={() => { setSelectedFile(fileContextMenu.file.path); setDiffExpanded(true); setFileContextMenu(null); }}><Icon name="layers" />查看对比</button>
        <button role="menuitem" onClick={() => { void api.copyText(fileContextMenu.file.path).then(() => { setFileContextMenu(null); setNotice('文件路径已复制。'); }).catch(reason => setError(message(reason))); }}><Icon name="copy" />复制文件路径</button>
        <button role="menuitem" onClick={() => { const file = fileContextMenu.file; setFileContextMenu(null); void api.openChangedFile(sessionId, file.path).catch(reason => setError(message(reason))); }}><Icon name="file" />用系统编辑器打开</button>
        <button role="menuitem" onClick={() => { const file = fileContextMenu.file; setFileContextMenu(null); void api.revealProjectFile(sessionId, file.path).catch(reason => setError(message(reason))); }}><Icon name="folder" />使用资源管理器打开</button>
        {!fileContextMenu.file.staged && <button role="menuitem" disabled={!!fileAction} onClick={() => { void onRunFileAction('stage', fileContextMenu.file); }}><Icon name="check" />暂存此文件</button>}
        {fileContextMenu.file.staged && <button role="menuitem" disabled={!!fileAction} onClick={() => { void onRunFileAction('unstage', fileContextMenu.file); }}><Icon name="arrow" />取消暂存</button>}
        <button role="menuitem" className="danger-menu-item" disabled={!!fileAction} onClick={() => { void onRunFileAction('discard', fileContextMenu.file); }}><Icon name="close" />撤销此文件更改</button>
        <button role="menuitem" onClick={() => { setInspector('git'); setFileContextMenu(null); }}><Icon name="branch" />在 Git 面板中处理</button>
      </div>}
      <GitChangesResizeHandle height={gitDiffHeight} onResize={setGitDiffHeight} />
      <div className="inspector-footnote"><Icon name="branch" /><span>{session ? '仅展示本次会话任务产生的代码修改' : '选择会话后查看 Git 状态'}</span></div>
      <div className="git-panel-unified"><div className="git-session-changes-heading"><strong>本次会话代码变更</strong><span>{diffs.length} 个文件</span></div>{sessionProject && !projectBindingChanged ? <GitPanel key={`${sessionId}-${sessionProject.id}-${session?.workspacePath}-${session?.system}`} sessionId={sessionId} project={sessionProject} workspacePath={session?.workspacePath} baseBranch={session?.baseBranch} jiraUrl={session?.jiraIssue?.url} running={running} onChanged={async () => { await onRefresh(); await onRefreshDiff(sessionId); }} /> : !session && project ? <ProjectGitPanel key={`project-${project.id}`} project={project} disabled={running || !!busy} onChanged={async () => { await onRefresh(); }} /> : null}</div>
    </div>
    <div id="files-panel" className="inspector-panel" role="region" aria-labelledby="files-panel-tab" hidden={currentInspector !== 'files'}>{currentInspector === 'files' && layout.rightVisible && !browserOpen && !showSettings && ((project || sessionProject) ? <ProjectFilesPanel project={project || sessionProject!} sessionId={sessionProject ? sessionId : undefined} initialPath={filePreviewPath} onError={reason => setError(message(reason))} /> : <div className="inspector-empty"><strong>选择项目查看文件</strong></div>)}</div>
    <div id="context-panel" className="inspector-panel" role="region" aria-labelledby="context-panel-tab" hidden={currentInspector !== 'context'}>
      {currentInspector === 'context' && layout.rightVisible && !browserOpen && !showSettings && (session && data
        ? <ContextInspector key={JSON.stringify([session.id, session.projectId, session.workspaceId, session.workspacePath, sessionRuntimeKind])}
            api={api} session={session} project={sessionProject} running={running} runtimeName={runtimeLabel(sessionRuntimeKind)}
            provider={configuredProvider} reasoning={reasoningLabel(session.reasoningEffort)} backend={configuredBackend}
            documents={data.settings?.documents ?? []} dataDirectory={data.dataDirectory} gitVersion={data.gitVersion}
            engine={engineVersion(data.runtime.version)} onManage={onOpenSettings} />
        : <p className="inspector-empty">选择会话后查看上下文。</p>)}
    </div>
  </aside>;
}

function GitChangesTree({ files, selectedPath, onSelect, onContextMenu }: { files: FileDiff[]; selectedPath: string; onSelect: (path: string) => void; onContextMenu: (file: FileDiff, x: number, y: number) => void }) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const tree = useMemo(() => buildDiffTree(files), [files]);
  function fileCount(node: DiffTreeNode): number { return node.file ? 1 : node.children.reduce((total, child) => total + fileCount(child), 0); }
  function tones(node: DiffTreeNode): string[] {
    if (node.file) return [diffStatusTone(node.file.status)];
    return [...new Set(node.children.flatMap(tones))].slice(0, 3);
  }
  function render(nodes: DiffTreeNode[], depth = 0): ReactElement[] {
    return nodes.map(node => {
      if (node.file) {
        const file = node.file;
        const tone = diffStatusTone(file.status);
        return <button type="button" key={node.path} className={`diff-tree-row diff-file-row status-${tone}${file.staged ? ' staged' : ''}${file.path === selectedPath ? ' selected' : ''}`} style={{ paddingLeft: 10 + depth * 15 }} onClick={() => onSelect(file.path)} onContextMenu={event => { event.preventDefault(); onContextMenu(file, event.clientX, event.clientY); }} title={`${file.path}${file.staged ? '（含暂存变更）' : ''}（右键打开 Git 操作）`}><Icon name="file" /><span className="diff-tree-name">{node.name}</span>{file.staged && <small className="diff-file-stage">已暂存</small>}<b className={`file-status status-${tone}`}>{file.status}</b></button>;
      }
      const isCollapsed = !!collapsed[node.path];
      const folderTones = tones(node);
      return <div className="diff-tree-folder" key={node.path}><button type="button" className="diff-tree-row diff-folder-row" style={{ paddingLeft: 8 + depth * 15 }} aria-expanded={!isCollapsed} onClick={() => setCollapsed(current => ({ ...current, [node.path]: !current[node.path] }))} title={node.path}><Icon name="chevron" className={`diff-tree-chevron${isCollapsed ? '' : ' expanded'}`} /><Icon name="folder" /><span className="diff-tree-name">{node.name}</span><span className="diff-folder-markers" aria-hidden="true">{folderTones.map(tone => <i key={tone} className={`status-${tone}`} />)}</span><small className="diff-folder-count">{fileCount(node)}</small></button>{!isCollapsed && node.children.length > 0 && <div className="diff-tree-children">{render(node.children, depth + 1)}</div>}</div>;
    });
  }
  return <div className="file-list" aria-label="已更改的文件">{render(tree)}</div>;
}
