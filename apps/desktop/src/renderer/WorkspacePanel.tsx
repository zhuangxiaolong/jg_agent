import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import type { DesktopApi, DesktopWorkspace, DesktopWorkspaceDiscoveredRepository, DesktopWorkspaceRepository, FileDiff, GitState, WorkspaceAccess, WorkspaceRepositoryRole } from '../../../../packages/domain/src';
import { buildBizMapTemplate, buildFdeChangeBriefMarkdown, buildFdeEvidenceChecklist, evaluateFdeGuardrail } from '../../../../packages/workspace/src/fde-guardrails';
import { Icon } from './ui';
import { message } from './utils/session-format';

interface EditableDiscoveredRepo extends DesktopWorkspaceDiscoveredRepository {
  selected: boolean;
  alias: string;
  role: WorkspaceRepositoryRole;
  access: WorkspaceAccess;
}

const ROLE_LABELS: Record<WorkspaceRepositoryRole, string> = {
  backend: '后端 API',
  frontend: '前端代码',
  common: '公共库',
  service: '服务',
  test: '测试',
  deployment: '部署',
  docs: '文档',
  other: '其他',
};

const ROLE_COLORS: Record<WorkspaceRepositoryRole, string> = {
  backend: '#0B7A3B',
  frontend: '#2563EB',
  common: '#7C3AED',
  service: '#0D9488',
  test: '#D97706',
  deployment: '#475569',
  docs: '#64748B',
  other: '#6B7280',
};

export function WorkspaceSidebarSection({
  api,
  busy,
  onError,
  onNotice,
  onCreateSession,
}: {
  api: DesktopApi;
  busy: boolean;
  onError: (text: string) => void;
  onNotice: (text: string) => void;
  onCreateSession?: (workspace: DesktopWorkspace, repository?: DesktopWorkspaceRepository) => void;
}) {
  const [workspaces, setWorkspaces] = useState<DesktopWorkspace[]>([]);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState('');
  const [createSystem, setCreateSystem] = useState('MES6');
  const [scanRoot, setScanRoot] = useState('');
  const [scanning, setScanning] = useState(false);
  const [scanTruncated, setScanTruncated] = useState(false);
  const [scanHint, setScanHint] = useState('');
  const [discoveredRepos, setDiscoveredRepos] = useState<EditableDiscoveredRepo[]>([]);
  const [addRepoFor, setAddRepoFor] = useState<DesktopWorkspace | null>(null);
  const [addRepoTab, setAddRepoTab] = useState<'scan' | 'single'>('scan');
  const [addScanRoot, setAddScanRoot] = useState('');
  const [addScanning, setAddScanning] = useState(false);
  const [addScanTruncated, setAddScanTruncated] = useState(false);
  const [addScanHint, setAddScanHint] = useState('');
  const [addDiscoveredRepos, setAddDiscoveredRepos] = useState<EditableDiscoveredRepo[]>([]);
  const [repoRole, setRepoRole] = useState<WorkspaceRepositoryRole>('backend');
  const [repoAccess, setRepoAccess] = useState<WorkspaceAccess>('write');
  const [repoAlias, setRepoAlias] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [renamingId, setRenamingId] = useState('');
  const [renameValue, setRenameValue] = useState('');
  const [renamingRepoKey, setRenamingRepoKey] = useState('');
  const [renameRepoValue, setRenameRepoValue] = useState('');
  const [contextMenu, setContextMenu] = useState<{ workspace: DesktopWorkspace; x: number; y: number } | null>(null);
  const [repoContextMenu, setRepoContextMenu] = useState<{ workspace: DesktopWorkspace; repository: DesktopWorkspaceRepository; x: number; y: number } | null>(null);

  useEffect(() => {
    if (!contextMenu && !repoContextMenu) return;
    const close = () => { setContextMenu(null); setRepoContextMenu(null); };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [contextMenu, repoContextMenu]);

  const load = useCallback(async () => {
    try {
      const list = await api.listWorkspaces();
      setWorkspaces(list);
    } catch (reason) {
      onError(message(reason));
    }
  }, [api, onError]);

  useEffect(() => { void load(); }, [load]);

  function resetCreateModal() {
    setCreateName('');
    setCreateSystem('MES6');
    setScanRoot('');
    setScanTruncated(false);
    setScanHint('');
    setDiscoveredRepos([]);
  }

  function resetAddRepoModal() {
    setAddRepoTab('scan');
    setAddScanRoot('');
    setAddScanTruncated(false);
    setAddScanHint('');
    setAddDiscoveredRepos([]);
    setRepoAlias('');
  }

  async function handleScanForCreate() {
    if (!api.discoverWorkspaceRepositories) {
      onError('当前版本暂不支持自动扫描 Git 仓库');
      return;
    }
    setScanning(true);
    setScanHint('');
    try {
      const result = await api.discoverWorkspaceRepositories({});
      if (!result) return;
      setScanRoot(result.scanRoot);
      setScanTruncated(result.truncated);
      if (!createName.trim() && result.suggestedWorkspaceName) {
        setCreateName(result.suggestedWorkspaceName);
      }
      if (result.suggestedSystem) {
        setCreateSystem(result.suggestedSystem);
      }
      const next: EditableDiscoveredRepo[] = result.repositories.map(item => ({
        ...item,
        selected: true,
        alias: item.suggestedAlias,
        role: item.suggestedRole,
        access: item.suggestedAccess,
      }));
      setDiscoveredRepos(next);
      setScanHint(
        next.length > 0
          ? `已自动识别 ${next.length} 个 Git 仓库${result.suggestedSystem !== '通用' ? `，推断系统代际：${result.suggestedSystem}` : ''}，可按需勾选或调整别名与角色。`
          : '该目录下未发现 Git 仓库（支持最多 3 层子目录），你也可以先创建空工作区后再手动添加。',
      );
    } catch (reason) {
      onError(message(reason));
    } finally {
      setScanning(false);
    }
  }

  async function handleScanForAddRepo() {
    if (!addRepoFor || !api.discoverWorkspaceRepositories) {
      onError('当前版本暂不支持自动扫描 Git 仓库');
      return;
    }
    setAddScanning(true);
    setAddScanHint('');
    try {
      const result = await api.discoverWorkspaceRepositories({ workspaceId: addRepoFor.id });
      if (!result) return;
      setAddScanRoot(result.scanRoot);
      setAddScanTruncated(result.truncated);
      const next: EditableDiscoveredRepo[] = result.repositories.map(item => ({
        ...item,
        selected: !item.alreadyAdded,
        alias: item.suggestedAlias,
        role: item.suggestedRole,
        access: item.suggestedAccess,
      }));
      setAddDiscoveredRepos(next);
      const freshCount = next.filter(item => !item.alreadyAdded).length;
      setAddScanHint(
        next.length > 0
          ? `已扫描到 ${next.length} 个 Git 仓库，其中 ${freshCount} 个未加入当前工作区。`
          : '该目录下未发现 Git 仓库。',
      );
    } catch (reason) {
      onError(message(reason));
    } finally {
      setAddScanning(false);
    }
  }

  function makeUniqueAlias(raw: string, used: Set<string>): string {
    const cleaned = raw
      .trim()
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^[^A-Za-z0-9]+/, '')
      .replace(/-+/g, '-')
      .replace(/[-_.]+$/, '')
      .slice(0, 56);
    const base = cleaned || 'repo';
    let candidate = base;
    let index = 2;
    while (used.has(candidate.toLowerCase())) {
      const suffix = `-${index++}`;
      candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    }
    used.add(candidate.toLowerCase());
    return candidate;
  }

  async function handleCreate(event: FormEvent) {
    event.preventDefault();
    if (!createName.trim()) return;
    setSubmitting(true);
    try {
      const usedAliases = new Set<string>();
      const selectedRepos = discoveredRepos
        .filter(item => item.selected)
        .map(item => ({
          selectedPath: item.rootPath,
          alias: makeUniqueAlias(item.alias || item.suggestedAlias || item.name, usedAliases),
          role: item.role,
          access: item.access,
        }));
      const created = await api.createWorkspace({
        name: createName.trim(),
        system: createSystem,
        ...(selectedRepos.length ? { repositories: selectedRepos } : {}),
      });
      if (created) {
        setWorkspaces(current => [...current, created]);
        setExpanded(current => ({ ...current, [created.id]: true }));
        resetCreateModal();
        setCreateOpen(false);
        onNotice(
          created.repositories.length > 0
            ? `已创建工作区“${created.name}”，并自动导入 ${created.repositories.length} 个 Git 仓库。`
            : `已创建工作区“${created.name}”，请右键工作区添加后端/前端 Git 仓库。`,
        );
      }
    } catch (reason) {
      onError(message(reason));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleAddRepo(event: FormEvent) {
    event.preventDefault();
    if (!addRepoFor) return;
    setSubmitting(true);
    try {
      if (addRepoTab === 'scan') {
        const picked = addDiscoveredRepos.filter(item => item.selected && !item.alreadyAdded);
        if (!picked.length) {
          onError('请先扫描目录并勾选要加入的 Git 仓库');
          return;
        }
        const usedAliases = new Set(addRepoFor.repositories.map(item => item.alias.toLowerCase()));
        const payload = picked.map(item => ({
          selectedPath: item.rootPath,
          alias: makeUniqueAlias(item.alias || item.suggestedAlias || item.name, usedAliases),
          role: item.role,
          access: item.access,
        }));
        if (!api.addWorkspaceRepositories) {
          throw new Error('当前版本暂不支持批量导入 Git 仓库');
        }
        const updated = await api.addWorkspaceRepositories(addRepoFor.id, payload);
        setWorkspaces(current => current.map(item => item.id === updated.id ? updated : item));
        setExpanded(current => ({ ...current, [updated.id]: true }));
        resetAddRepoModal();
        setAddRepoFor(null);
        onNotice(`已向工作区“${updated.name}”批量导入 ${payload.length} 个 Git 仓库。`);
        return;
      }
      const updated = await api.addWorkspaceRepository(addRepoFor.id, {
        role: repoRole,
        access: repoAccess,
        ...(repoAlias.trim() ? { alias: repoAlias.trim() } : {}),
      });
      if (updated) {
        setWorkspaces(current => current.map(item => item.id === updated.id ? updated : item));
        setExpanded(current => ({ ...current, [updated.id]: true }));
        resetAddRepoModal();
        setAddRepoFor(null);
        onNotice(`已向工作区“${updated.name}”添加${ROLE_LABELS[repoRole]}仓库。`);
      }
    } catch (reason) {
      onError(message(reason));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDeleteWorkspace(item: DesktopWorkspace) {
    if (!window.confirm(`确认删除工作区“${item.name}”？仅解除关联，不会删除本地 Git 仓库目录。`)) return;
    try {
      await api.deleteWorkspace(item.id);
      setWorkspaces(current => current.filter(w => w.id !== item.id));
    } catch (reason) {
      onError(message(reason));
    }
  }

  async function handleRemoveRepo(workspace: DesktopWorkspace, repo: DesktopWorkspaceRepository) {
    if (!window.confirm(`从工作区“${workspace.name}”移除仓库“${repo.alias}”？不会删除本地代码。`)) return;
    try {
      const updated = await api.removeWorkspaceRepository(workspace.id, repo.id);
      setWorkspaces(current => current.map(item => item.id === updated.id ? updated : item));
    } catch (reason) {
      onError(message(reason));
    }
  }

  async function handleRefreshRepo(workspace: DesktopWorkspace, repo: DesktopWorkspaceRepository) {
    try {
      const updated = await api.refreshWorkspaceRepository(workspace.id, repo.id);
      setWorkspaces(current => current.map(item => item.id === updated.id ? updated : item));
      onNotice(`已刷新仓库“${repo.alias}”状态。`);
    } catch (reason) {
      onError(message(reason));
    }
  }

  async function handleRenameSubmit(event: FormEvent, ws: DesktopWorkspace) {
    event.preventDefault();
    const nextName = renameValue.trim();
    if (!nextName) return;
    setSubmitting(true);
    try {
      const updated = await api.updateWorkspace(ws.id, {
        name: nextName,
        ...(ws.description ? { description: ws.description } : {}),
        ...(ws.system ? { system: ws.system } : {}),
        ...(ws.instructions ? { instructions: ws.instructions } : {}),
      });
      setWorkspaces(current => current.map(item => item.id === updated.id ? updated : item));
      setRenamingId('');
      onNotice(`工作区已重命名为“${updated.name}”。`);
    } catch (reason) {
      onError(message(reason));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRenameRepoSubmit(event: FormEvent, ws: DesktopWorkspace, repo: DesktopWorkspaceRepository) {
    event.preventDefault();
    const nextAlias = renameRepoValue.trim();
    if (!nextAlias) return;
    setSubmitting(true);
    try {
      const updated = await api.updateWorkspaceRepository(ws.id, repo.id, {
        alias: nextAlias,
        role: repo.role,
        access: repo.access,
        ...(repo.description ? { description: repo.description } : {}),
      });
      setWorkspaces(current => current.map(item => item.id === updated.id ? updated : item));
      setRenamingRepoKey('');
      onNotice(`仓库已重命名为“${nextAlias}”。`);
    } catch (reason) {
      onError(message(reason));
    } finally {
      setSubmitting(false);
    }
  }

  return <section className="workspace-sidebar-section" aria-label="多仓库工作区">
    <div className="sidebar-section projects-heading">
      <span>工作区（多仓）</span>
      <button type="button" className="icon-button" disabled={busy} title="新建全栈/FDE 多仓库工作区" aria-label="新建工作区" onClick={() => setCreateOpen(true)}><Icon name="plus" /></button>
    </div>
    {!workspaces.length && <div className="sidebar-empty">可建工作区把后端 API 与前端仓库分开显示，便于联调修改。</div>}
    {workspaces.map(ws => {
      const isOpen = expanded[ws.id] !== false;
      const isRenaming = renamingId === ws.id;
      return <div className="project-group" key={ws.id}>
        <div className="project-row" onContextMenu={event => { event.preventDefault(); event.stopPropagation(); setRepoContextMenu(null); setContextMenu({ workspace: ws, x: event.clientX, y: event.clientY }); }}>
          {isRenaming ? (
            <form className="project-rename-form" onSubmit={e => void handleRenameSubmit(e, ws)}>
              <input aria-label="工作区名称" value={renameValue} onChange={e => setRenameValue(e.target.value)} autoFocus required maxLength={100} disabled={submitting} onKeyDown={e => { if (e.key === 'Escape' && !submitting) setRenamingId(''); }} />
              <div>
                <span>仅修改显示名称，仓库目录保持原样。</span>
                <button className="icon-button" type="submit" disabled={submitting || !renameValue.trim()} aria-label="保存工作区名称"><Icon name="check" /></button>
                <button className="icon-button" type="button" disabled={submitting} onClick={() => setRenamingId('')} aria-label="取消重命名"><Icon name="close" /></button>
              </div>
            </form>
          ) : (
            <button type="button" className="project-item" aria-expanded={isOpen} onClick={() => setExpanded(current => ({ ...current, [ws.id]: !isOpen }))} title={`${ws.name}（${ws.repositories.length} 个仓库）· 右键可重命名/新建会话/添加仓库`}>
              <Icon name="folder" />
              <span>{ws.name}</span>
              <span className={`project-chevron ${isOpen ? 'expanded' : ''}`}><Icon name="chevron" /></span>
            </button>
          )}
        </div>
        {isOpen && <div style={{ paddingLeft: 14 }}>
          {ws.repositories.length === 0 && <div className="sidebar-empty" style={{ padding: '4px 8px' }}>右键工作区可添加仓库</div>}
          {ws.repositories.map(repo => {
            const repoKey = `${ws.id}:${repo.id}`;
            const isRenamingRepo = renamingRepoKey === repoKey;
            return <div className="project-row" key={repo.id} onContextMenu={event => { event.preventDefault(); event.stopPropagation(); setContextMenu(null); setRepoContextMenu({ workspace: ws, repository: repo, x: event.clientX, y: event.clientY }); }}>
              {isRenamingRepo ? (
                <form className="project-rename-form" onSubmit={e => void handleRenameRepoSubmit(e, ws, repo)}>
                  <input aria-label="仓库显示名称" value={renameRepoValue} onChange={e => setRenameRepoValue(e.target.value)} autoFocus required maxLength={64} disabled={submitting} onKeyDown={e => { if (e.key === 'Escape' && !submitting) setRenamingRepoKey(''); }} />
                  <div>
                    <span>仅修改显示名称，仓库目录保持原样。</span>
                    <button className="icon-button" type="submit" disabled={submitting || !renameRepoValue.trim()} aria-label="保存仓库名称"><Icon name="check" /></button>
                    <button className="icon-button" type="button" disabled={submitting} onClick={() => setRenamingRepoKey('')} aria-label="取消重命名"><Icon name="close" /></button>
                  </div>
                </form>
              ) : (
                <button type="button" className="project-item" title={`${repo.alias} · ${repo.rootPath}\n分支：${repo.currentBranch || '未知'} · 右键可重命名/新建会话/删除`} onClick={() => onCreateSession?.(ws, repo)}>
                  <Icon name="branch" />
                  <span>{repo.alias}</span>
                </button>
              )}
            </div>;
          })}
        </div>}
      </div>;
    })}

    {contextMenu && (
      <div className="file-context-menu" role="menu" aria-label={`工作区操作：${contextMenu.workspace.name}`} style={{ left: Math.min(contextMenu.x, Math.max(8, window.innerWidth - 200)), top: Math.min(contextMenu.y, Math.max(8, window.innerHeight - 220)) }} onPointerDown={e => e.stopPropagation()} onContextMenu={e => e.preventDefault()}>
        <button type="button" role="menuitem" onClick={() => { const ws = contextMenu.workspace; setContextMenu(null); onCreateSession?.(ws); }}><Icon name="plus" />新建会话</button>
        <button type="button" role="menuitem" onClick={() => { const ws = contextMenu.workspace; setContextMenu(null); setRenameValue(ws.name); setRenamingId(ws.id); }}><Icon name="edit" />重命名</button>
        <button type="button" role="menuitem" onClick={() => { const ws = contextMenu.workspace; setContextMenu(null); resetAddRepoModal(); setRepoRole(ws.repositories.some(r => r.role === 'backend') ? 'frontend' : 'backend'); setAddRepoFor(ws); }}><Icon name="plus" />添加仓库</button>
        <button type="button" role="menuitem" className="danger-menu-item" onClick={() => { const ws = contextMenu.workspace; setContextMenu(null); void handleDeleteWorkspace(ws); }}><Icon name="close" />删除工作区</button>
      </div>
    )}

    {repoContextMenu && (
      <div className="file-context-menu" role="menu" aria-label={`仓库操作：${repoContextMenu.repository.alias}`} style={{ left: Math.min(repoContextMenu.x, Math.max(8, window.innerWidth - 200)), top: Math.min(repoContextMenu.y, Math.max(8, window.innerHeight - 180)) }} onPointerDown={e => e.stopPropagation()} onContextMenu={e => e.preventDefault()}>
        <button type="button" role="menuitem" onClick={() => { const { workspace, repository } = repoContextMenu; setRepoContextMenu(null); onCreateSession?.(workspace, repository); }}><Icon name="plus" />新建会话</button>
        <button type="button" role="menuitem" onClick={() => { const { workspace, repository } = repoContextMenu; setRepoContextMenu(null); setRenameRepoValue(repository.alias); setRenamingRepoKey(`${workspace.id}:${repository.id}`); }}><Icon name="edit" />重命名</button>
        <button type="button" role="menuitem" className="danger-menu-item" onClick={() => { const { workspace, repository } = repoContextMenu; setRepoContextMenu(null); void handleRemoveRepo(workspace, repository); }}><Icon name="close" />移除项目</button>
      </div>
    )}

    {createOpen && <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !submitting && !scanning) { resetCreateModal(); setCreateOpen(false); } }}>
      <form className="settings-modal delivery-project-modal ws-smart-modal" onSubmit={e => void handleCreate(e)}>
        <div className="modal-heading">
          <span className="modal-icon"><Icon name="layers" /></span>
          <div>
            <h2>新建多仓库工作区</h2>
            <p>指定工作区目录可自动识别 Git 仓库、推断系统代际与角色并一键创建子项目</p>
          </div>
          <button type="button" className="icon-button" aria-label="关闭" disabled={submitting || scanning} onClick={() => { resetCreateModal(); setCreateOpen(false); }}><Icon name="close" /></button>
        </div>

        <div className="ws-scan-bar">
          <div className="ws-scan-info">
            <span className="ws-scan-label">工作区根目录（可选，推荐）</span>
            <span className="ws-scan-path" title={scanRoot || '尚未选择目录'}>
              {scanRoot || '选择包含后端/前端 Git 仓库的上级目录，自动扫描导入'}
            </span>
          </div>
          <button type="button" className="secondary-button ws-scan-button" disabled={submitting || scanning} onClick={() => void handleScanForCreate()}>
            <Icon name="folder" />
            {scanning ? '扫描中…' : scanRoot ? '重新选择目录' : '选择目录并扫描'}
          </button>
        </div>

        {scanHint && <div className="ws-scan-hint">{scanHint}{scanTruncated ? '（已达单次扫描上限 40 个，请缩小目录范围）' : ''}</div>}

        {discoveredRepos.length > 0 && (
          <div className="ws-discovered-box">
            <div className="ws-discovered-header">
              <span>已识别 <strong>{discoveredRepos.length}</strong> 个仓库（已选 <strong>{discoveredRepos.filter(r => r.selected).length}</strong> 个）</span>
              <div className="ws-discovered-actions">
                <button type="button" className="text-button" onClick={() => setDiscoveredRepos(prev => prev.map(item => ({ ...item, selected: true })))}>全选</button>
                <button type="button" className="text-button" onClick={() => setDiscoveredRepos(prev => prev.map(item => ({ ...item, selected: false })))}>全不选</button>
              </div>
            </div>
            <div className="ws-discovered-list">
              {discoveredRepos.map(repo => (
                <div className={`ws-discovered-item ${repo.selected ? 'selected' : ''}`} key={repo.rootPath}>
                  <label className="ws-discovered-check" title={repo.rootPath}>
                    <input
                      type="checkbox"
                      checked={repo.selected}
                      onChange={e => setDiscoveredRepos(prev => prev.map(item => item.rootPath === repo.rootPath ? { ...item, selected: e.target.checked } : item))}
                    />
                    <span className="ws-discovered-dot" style={{ background: ROLE_COLORS[repo.role] }} />
                    <span className="ws-discovered-name">{repo.name}</span>
                    {repo.currentBranch && <span className="ws-discovered-branch">{repo.currentBranch}</span>}
                  </label>
                  <div className="ws-discovered-fields">
                    <input
                      aria-label={`${repo.name} 别名`}
                      value={repo.alias}
                      maxLength={64}
                      placeholder="别名"
                      title="工作区内唯一别名（字母、数字、._-）"
                      onChange={e => setDiscoveredRepos(prev => prev.map(item => item.rootPath === repo.rootPath ? { ...item, alias: e.target.value } : item))}
                    />
                    <select
                      aria-label={`${repo.name} 角色`}
                      value={repo.role}
                      title={repo.roleReason}
                      onChange={e => setDiscoveredRepos(prev => prev.map(item => item.rootPath === repo.rootPath ? { ...item, role: e.target.value as WorkspaceRepositoryRole } : item))}
                    >
                      {(Object.keys(ROLE_LABELS) as WorkspaceRepositoryRole[]).map(role => <option key={role} value={role}>{ROLE_LABELS[role]}</option>)}
                    </select>
                  </div>
                  <div className="ws-discovered-meta" title={repo.rootPath}>{repo.roleReason}</div>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="ws-form-grid">
          <div>
            <label htmlFor="ws-name">工作区名称</label>
            <input id="ws-name" value={createName} onChange={e => setCreateName(e.target.value)} autoFocus required maxLength={100} placeholder="例如：金尚 MES6 全栈工作区" />
          </div>
          <div>
            <label htmlFor="ws-system">业务系统代际</label>
            <select id="ws-system" value={createSystem} onChange={e => setCreateSystem(e.target.value)}>
              <option value="MES6">MES6 (iMES / .NET 10)</option>
              <option value="MES5">MES5 (JZ.IMS / .NET Core 3.1)</option>
              <option value="WMS">WMS</option>
              <option value="通用">通用 / 全栈</option>
            </select>
          </div>
        </div>

        <div className="modal-actions">
          <button type="button" className="secondary-button" disabled={submitting || scanning} onClick={() => { resetCreateModal(); setCreateOpen(false); }}>取消</button>
          <button type="submit" className="primary-button" disabled={!createName.trim() || submitting || scanning}>
            {submitting
              ? '创建中…'
              : discoveredRepos.some(r => r.selected)
                ? `创建并导入 ${discoveredRepos.filter(r => r.selected).length} 个仓库`
                : '创建工作区'}
          </button>
        </div>
      </form>
    </div>}

    {addRepoFor && <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !submitting && !addScanning) { resetAddRepoModal(); setAddRepoFor(null); } }}>
      <form className="settings-modal delivery-project-modal ws-smart-modal" onSubmit={e => void handleAddRepo(e)}>
        <div className="modal-heading">
          <span className="modal-icon"><Icon name="branch" /></span>
          <div>
            <h2>添加 Git 仓库到「{addRepoFor.name}」</h2>
            <p>可扫描目录批量自动识别导入，或手动添加单个仓库</p>
          </div>
          <button type="button" className="icon-button" aria-label="关闭" disabled={submitting || addScanning} onClick={() => { resetAddRepoModal(); setAddRepoFor(null); }}><Icon name="close" /></button>
        </div>

        <div className="ws-tab-switch" role="tablist">
          <button type="button" role="tab" aria-selected={addRepoTab === 'scan'} className={addRepoTab === 'scan' ? 'active' : ''} onClick={() => setAddRepoTab('scan')}>智能批量扫描</button>
          <button type="button" role="tab" aria-selected={addRepoTab === 'single'} className={addRepoTab === 'single' ? 'active' : ''} onClick={() => setAddRepoTab('single')}>添加单个仓库</button>
        </div>

        {addRepoTab === 'scan' ? (
          <>
            <div className="ws-scan-bar">
              <div className="ws-scan-info">
                <span className="ws-scan-label">待扫描目录</span>
                <span className="ws-scan-path" title={addScanRoot || '尚未选择目录'}>
                  {addScanRoot || '选择目录自动发现未加入的 Git 仓库'}
                </span>
              </div>
              <button type="button" className="secondary-button ws-scan-button" disabled={submitting || addScanning} onClick={() => void handleScanForAddRepo()}>
                <Icon name="folder" />
                {addScanning ? '扫描中…' : addScanRoot ? '重新扫描' : '选择目录并扫描'}
              </button>
            </div>
            {addScanHint && <div className="ws-scan-hint">{addScanHint}{addScanTruncated ? '（已达单次扫描上限 40 个）' : ''}</div>}
            {addDiscoveredRepos.length > 0 && (
              <div className="ws-discovered-box">
                <div className="ws-discovered-header">
                  <span>可导入 <strong>{addDiscoveredRepos.filter(r => r.selected && !r.alreadyAdded).length}</strong> 个新仓库</span>
                  <div className="ws-discovered-actions">
                    <button type="button" className="text-button" onClick={() => setAddDiscoveredRepos(prev => prev.map(item => item.alreadyAdded ? item : { ...item, selected: true }))}>全选新仓</button>
                    <button type="button" className="text-button" onClick={() => setAddDiscoveredRepos(prev => prev.map(item => ({ ...item, selected: false })))}>全不选</button>
                  </div>
                </div>
                <div className="ws-discovered-list">
                  {addDiscoveredRepos.map(repo => (
                    <div className={`ws-discovered-item ${repo.selected && !repo.alreadyAdded ? 'selected' : ''} ${repo.alreadyAdded ? 'already-added' : ''}`} key={repo.rootPath}>
                      <label className="ws-discovered-check" title={repo.rootPath}>
                        <input
                          type="checkbox"
                          disabled={repo.alreadyAdded}
                          checked={!repo.alreadyAdded && repo.selected}
                          onChange={e => setAddDiscoveredRepos(prev => prev.map(item => item.rootPath === repo.rootPath ? { ...item, selected: e.target.checked } : item))}
                        />
                        <span className="ws-discovered-dot" style={{ background: ROLE_COLORS[repo.role] }} />
                        <span className="ws-discovered-name">{repo.name}</span>
                        {repo.alreadyAdded ? <span className="ws-discovered-badge">已添加</span> : repo.currentBranch ? <span className="ws-discovered-branch">{repo.currentBranch}</span> : null}
                      </label>
                      {!repo.alreadyAdded && (
                        <div className="ws-discovered-fields">
                          <input
                            aria-label={`${repo.name} 别名`}
                            value={repo.alias}
                            maxLength={64}
                            placeholder="别名"
                            onChange={e => setAddDiscoveredRepos(prev => prev.map(item => item.rootPath === repo.rootPath ? { ...item, alias: e.target.value } : item))}
                          />
                          <select
                            aria-label={`${repo.name} 角色`}
                            value={repo.role}
                            onChange={e => setAddDiscoveredRepos(prev => prev.map(item => item.rootPath === repo.rootPath ? { ...item, role: e.target.value as WorkspaceRepositoryRole } : item))}
                          >
                            {(Object.keys(ROLE_LABELS) as WorkspaceRepositoryRole[]).map(role => <option key={role} value={role}>{ROLE_LABELS[role]}</option>)}
                          </select>
                        </div>
                      )}
                      <div className="ws-discovered-meta" title={repo.rootPath}>{repo.roleReason}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}
            <div className="modal-actions">
              <button type="button" className="secondary-button" disabled={submitting || addScanning} onClick={() => { resetAddRepoModal(); setAddRepoFor(null); }}>取消</button>
              <button type="submit" className="primary-button" disabled={submitting || addScanning || !addDiscoveredRepos.some(r => r.selected && !r.alreadyAdded)}>
                {submitting ? '导入中…' : `导入 ${addDiscoveredRepos.filter(r => r.selected && !r.alreadyAdded).length} 个仓库`}
              </button>
            </div>
          </>
        ) : (
          <>
            <label htmlFor="ws-repo-role">仓库角色</label>
            <select id="ws-repo-role" value={repoRole} onChange={e => setRepoRole(e.target.value as WorkspaceRepositoryRole)}>
              {(Object.keys(ROLE_LABELS) as WorkspaceRepositoryRole[]).map(role => <option key={role} value={role}>{ROLE_LABELS[role]}</option>)}
            </select>
            <label htmlFor="ws-repo-alias">别名（可选，用于区分仓库）</label>
            <input id="ws-repo-alias" value={repoAlias} onChange={e => setRepoAlias(e.target.value)} maxLength={64} placeholder="例如：mes-api / mes-web" />
            <label htmlFor="ws-repo-access">访问权限</label>
            <select id="ws-repo-access" value={repoAccess} onChange={e => setRepoAccess(e.target.value as WorkspaceAccess)}>
              <option value="write">可写（允许修改与提交）</option>
              <option value="read">只读（仅浏览与参照）</option>
            </select>
            <div className="modal-actions">
              <button type="button" className="secondary-button" disabled={submitting} onClick={() => { resetAddRepoModal(); setAddRepoFor(null); }}>取消</button>
              <button type="submit" className="primary-button" disabled={submitting}>{submitting ? '打开目录…' : '选择 Git 仓库目录'}</button>
            </div>
          </>
        )}
      </form>
    </div>}
  </section>;
}

/** FDE 护栏、四级证据门槛与多仓库分仓变更面板。 */
export function WorkspaceFdePanel({
  api,
  workspace,
  initialRepositoryId,
  onClose,
  onError,
  onNotice,
}: {
  api: DesktopApi;
  workspace: DesktopWorkspace;
  initialRepositoryId?: string;
  onClose: () => void;
  onError: (text: string) => void;
  onNotice: (text: string) => void;
}) {
  const [activeRepoId, setActiveRepoId] = useState(initialRepositoryId || workspace.repositories[0]?.id || '');
  const activeRepo = workspace.repositories.find(r => r.id === activeRepoId) || workspace.repositories[0];
  const [gitState, setGitState] = useState<GitState | null>(null);
  const [diffs, setDiffs] = useState<FileDiff[]>([]);
  const [loading, setLoading] = useState(false);
  const [commitMessage, setCommitMessage] = useState('');

  const loadRepo = useCallback(async () => {
    if (!activeRepo || !api.workspaceGitState || !api.workspaceGitDiff) return;
    setLoading(true);
    try {
      const [st, df] = await Promise.all([
        api.workspaceGitState(workspace.id, activeRepo.id),
        api.workspaceGitDiff(workspace.id, activeRepo.id),
      ]);
      setGitState(st);
      setDiffs(df);
    } catch (reason) {
      onError(message(reason));
    } finally {
      setLoading(false);
    }
  }, [api, workspace.id, activeRepo, onError]);

  useEffect(() => { void loadRepo(); }, [loadRepo]);

  const guardrail = useMemo(() => evaluateFdeGuardrail(diffs.map(d => d.path)), [diffs]);
  const evidence = useMemo(() => buildFdeEvidenceChecklist({}), []);
  const badgeColor = guardrail.overallLevel === 'red' ? '#dc2626' : guardrail.overallLevel === 'yellow' ? '#d97706' : '#16a34a';

  async function copyChangeBrief() {
    const md = buildFdeChangeBriefMarkdown({
      title: `${workspace.name} · ${activeRepo?.alias || '未选择仓库'}`,
      repoLabel: activeRepo ? `[${ROLE_LABELS[activeRepo.role]}] ${activeRepo.alias}` : workspace.name,
      branch: gitState?.branch,
      guardrail,
      evidence,
    });
    await api.copyText(md);
    onNotice('已复制人话变更说明书与四级证据清单（Markdown）。');
  }

  async function copyBizMap() {
    await api.copyText(buildBizMapTemplate(workspace.name, workspace.repositories));
    onNotice('已复制业务地图模板，可保存为项目 docs/biz-map.md。');
  }

  async function handleCommit() {
    if (!activeRepo || !api.workspaceGitCommit || !commitMessage.trim()) return;
    try {
      await api.workspaceGitCommit(workspace.id, activeRepo.id, commitMessage.trim());
      setCommitMessage('');
      onNotice(`已在仓库 ${activeRepo.alias} 提交代码。`);
      await loadRepo();
    } catch (reason) {
      onError(message(reason));
    }
  }

  async function handlePush() {
    if (!activeRepo || !api.workspaceGitPush) return;
    try {
      await api.workspaceGitPush(workspace.id, activeRepo.id, 'origin');
      onNotice(`已推送仓库 ${activeRepo.alias} 分支 ${gitState?.branch || ''}。`);
      await loadRepo();
    } catch (reason) {
      onError(message(reason));
    }
  }

  async function handleDiscard(filePath: string) {
    if (!activeRepo || !api.workspaceGitDiscard) return;
    try {
      await api.workspaceGitDiscard(workspace.id, activeRepo.id, filePath);
      await loadRepo();
    } catch (reason) {
      onError(message(reason));
    }
  }

  async function handleDiscardAll() {
    if (!activeRepo || !api.workspaceGitDiscardAll || !diffs.length) return;
    try {
      const count = await api.workspaceGitDiscardAll(workspace.id, activeRepo.id);
      if (count > 0) onNotice(`已一键撤销仓库 ${activeRepo.alias} 的 ${count} 个变更文件。`);
      await loadRepo();
    } catch (reason) {
      onError(message(reason));
    }
  }

  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="settings-modal" style={{ width: 'min(820px, 92vw)', maxHeight: '86vh', overflow: 'auto', padding: 18 }}>
      <div className="modal-heading">
        <span className="modal-icon"><Icon name="layers" /></span>
        <div><h2>{workspace.name} · FDE 分仓工作台</h2><p>{workspace.system || '通用'} · 后端与前端分开查看、红黄绿灯护栏、四级证据门槛</p></div>
        <button type="button" className="icon-button" aria-label="关闭" onClick={onClose}><Icon name="close" /></button>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, margin: '10px 0 12px' }}>
        {workspace.repositories.map(repo => (
          <button key={repo.id} type="button" className={repo.id === activeRepo?.id ? 'primary-button' : 'secondary-button'} style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => setActiveRepoId(repo.id)}>
            [{ROLE_LABELS[repo.role]}] {repo.alias} {repo.currentBranch ? `(${repo.currentBranch})` : ''}
          </button>
        ))}
        <button type="button" className="secondary-button" style={{ marginLeft: 'auto', padding: '4px 10px', fontSize: 12 }} onClick={() => void loadRepo()} disabled={loading}><Icon name="refresh" />刷新</button>
      </div>

      <div style={{ border: `1px solid ${badgeColor}`, borderRadius: 8, padding: '10px 12px', marginBottom: 12, background: 'rgba(255,255,255,0.02)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
          <strong style={{ color: badgeColor }}>{guardrail.headline}</strong>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" className="secondary-button" style={{ fontSize: 12, padding: '3px 8px' }} onClick={() => void copyChangeBrief()}>复制人话变更说明书</button>
            <button type="button" className="secondary-button" style={{ fontSize: 12, padding: '3px 8px' }} onClick={() => void copyBizMap()}>复制业务地图模板</button>
          </div>
        </div>
        <div style={{ fontSize: 12, opacity: 0.8, marginTop: 4 }}>
          当前仓库：{activeRepo?.rootPath || '未选择'} · 分支：{gitState?.branch || '读取中'} · 权限：{activeRepo?.access === 'write' ? '可写' : '只读'}
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 8, marginBottom: 12 }}>
        {evidence.map(item => (
          <div key={item.key} style={{ border: '1px solid rgba(148,163,184,0.25)', borderRadius: 6, padding: '8px 10px', fontSize: 12 }}>
            <div style={{ fontWeight: 600 }}>{item.label}</div>
            <div style={{ opacity: 0.75, marginTop: 3 }}>{item.detail}</div>
          </div>
        ))}
      </div>

      <div style={{ marginBottom: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <strong style={{ fontSize: 13 }}>当前仓库变更（{diffs.length} 个文件）</strong>
          {activeRepo?.access === 'write' && diffs.length > 0 && api.workspaceGitDiscardAll && (
            <button type="button" className="secondary-button" style={{ fontSize: 11, padding: '2px 8px', color: '#f87171', borderColor: 'rgba(248,113,113,0.4)' }} onClick={() => void handleDiscardAll()} disabled={loading}>
              一键撤销全部
            </button>
          )}
        </div>
        <div style={{ marginTop: 6, maxHeight: 220, overflow: 'auto', border: '1px solid rgba(148,163,184,0.2)', borderRadius: 6 }}>
          {diffs.length === 0 ? <div style={{ padding: 12, fontSize: 12, opacity: 0.7 }}>当前仓库无未提交变更。</div> : guardrail.files.map(file => (
            <div key={file.path} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', borderBottom: '1px solid rgba(148,163,184,0.12)', fontSize: 12 }}>
              <span>{file.level === 'red' ? '🔴' : file.level === 'yellow' ? '🟡' : '🟢'}</span>
              <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={file.path}>{file.path}</span>
              <small style={{ opacity: 0.7 }}>{file.reason}</small>
              {activeRepo?.access === 'write' && <button type="button" className="secondary-button" style={{ fontSize: 11, padding: '2px 6px' }} onClick={() => void handleDiscard(file.path)}>撤销</button>}
            </div>
          ))}
        </div>
      </div>

      {activeRepo?.access === 'write' && <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <input value={commitMessage} onChange={e => setCommitMessage(e.target.value)} placeholder="输入中文提交说明…" style={{ flex: 1 }} />
        <button type="button" className="primary-button" disabled={!diffs.length || !commitMessage.trim() || guardrail.blockedForFde} onClick={() => void handleCommit()}>提交当前仓</button>
        <button type="button" className="secondary-button" disabled={!!diffs.length} title="FDE 护栏：禁止直推 main/master/prod" onClick={() => void handlePush()}>推送评审分支</button>
      </div>}
    </div>
  </div>;
}
