import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import type {
  DeliveryTaskProject,
  DesktopApi,
  LoopCategory,
  LoopGateItem,
  LoopNodeDefinition,
  LoopNodeKind,
  LoopNodeRunStatus,
  LoopRun,
  LoopRunStatus,
  LoopTemplate,
  Project,
  WorkMode,
} from '../../../../packages/domain/src';
import type { ExpertProfile } from '../../../../packages/domain/src/expert';
import { Icon } from './ui';
import './loop-workbench.css';

const RUN_STATUS_LABELS: Record<LoopRunStatus, string> = {
  pending: '待启动',
  running: '运行中',
  waiting_gate: '待我确认',
  paused: '已暂停',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

const NODE_STATUS_LABELS: Record<LoopNodeRunStatus, string> = {
  pending: '待执行',
  running: '执行中',
  waiting_gate: '待确认',
  succeeded: '已通过',
  failed: '失败',
  rejected: '已打回',
  skipped: '已跳过',
  cancelled: '已取消',
};

const NODE_KIND_LABELS: Record<LoopNodeKind, string> = {
  agent: 'Agent 角色',
  script: '脚本门禁',
  human_gate: '人工关口',
  sub_loop: '子 LOOP',
};

const CATEGORY_LABELS: Record<LoopCategory, string> = {
  bugfix: '缺陷修复',
  feature: '需求研发',
  delivery: '交付方案',
  frontend: '前端改造',
  custom: '自定义',
};

interface Props {
  api: DesktopApi;
  mode: WorkMode;
  projects: Project[];
  deliveryProjects: DeliveryTaskProject[];
  defaultProjectId?: string;
}

type ActiveTab = 'runs' | 'gates' | 'templates';

export function LoopWorkbenchPage({ api, mode, projects, deliveryProjects, defaultProjectId }: Props) {
  const loopApi = api.loops!;
  const [tab, setTab] = useState<ActiveTab>('runs');
  const [templates, setTemplates] = useState<LoopTemplate[]>([]);
  const [runs, setRuns] = useState<LoopRun[]>([]);
  const [gates, setGates] = useState<LoopGateItem[]>([]);
  const [experts, setExperts] = useState<ExpertProfile[]>([]);
  const [selectedRunId, setSelectedRunId] = useState('');
  const [selectedNodeId, setSelectedNodeId] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  // 审批输入状态
  const [gateComment, setGateComment] = useState('');
  const [gateRejectTarget, setGateRejectTarget] = useState('');

  // 新建运行弹窗状态
  const [launchOpen, setLaunchOpen] = useState(false);
  const [launchTemplateId, setLaunchTemplateId] = useState('');
  const [launchTitle, setLaunchTitle] = useState('');
  const [launchGoal, setLaunchGoal] = useState('');
  const [launchProjectId, setLaunchProjectId] = useState(defaultProjectId ?? '');
  const [launchJiraKey, setLaunchJiraKey] = useState('');
  const [launchVerifyCmd, setLaunchVerifyCmd] = useState('');

  // 模板编辑器弹窗状态
  const [editingTemplate, setEditingTemplate] = useState<LoopTemplate | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [nextTemplates, nextRuns, nextGates] = await Promise.all([
        loopApi.listTemplates(),
        loopApi.listRuns(),
        loopApi.listPendingGates(),
      ]);
      setTemplates(nextTemplates);
      setRuns(nextRuns);
      setGates(nextGates);
      setSelectedRunId(current => (current && nextRuns.some(r => r.id === current)) ? current : nextRuns[0]?.id ?? '');
      setError('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }, [loopApi]);

  useEffect(() => {
    void loadAll();
    if (api.experts) {
      void api.experts.profiles().then(setExperts).catch(() => {});
    }
    const off = loopApi.onEvent(() => { void loadAll(); });
    return () => { off(); };
  }, [api.experts, loadAll, loopApi]);

  const selectedRun = useMemo(() => runs.find(r => r.id === selectedRunId), [runs, selectedRunId]);
  const orderedNodes = useMemo(() => selectedRun ? [...selectedRun.nodes].sort((a, b) => a.order - b.order) : [], [selectedRun]);
  const selectedNode = useMemo(() => {
    if (!orderedNodes.length) return undefined;
    return orderedNodes.find(n => n.nodeId === selectedNodeId)
      ?? orderedNodes.find(n => n.nodeId === selectedRun?.currentNodeId)
      ?? orderedNodes[0];
  }, [orderedNodes, selectedNodeId, selectedRun?.currentNodeId]);

  const selectedRunGate = useMemo(
    () => (selectedRun && selectedNode ? gates.find(g => g.runId === selectedRun.id && g.nodeId === selectedNode.nodeId) : undefined),
    [gates, selectedNode, selectedRun],
  );

  useEffect(() => {
    if (selectedRunGate) {
      setGateRejectTarget(current => selectedRunGate.rejectTargets.some(t => t.nodeId === current) ? current : selectedRunGate.rejectTargets[0]?.nodeId ?? '');
    }
  }, [selectedRunGate]);

  const stats = useMemo(() => ({
    running: runs.filter(r => r.status === 'running').length,
    waitingGate: gates.length,
    completed: runs.filter(r => r.status === 'completed').length,
    attention: runs.filter(r => r.status === 'failed' || r.status === 'paused').length,
  }), [gates.length, runs]);

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, p.name);
    for (const dp of deliveryProjects) map.set(dp.id, dp.name);
    return map;
  }, [deliveryProjects, projects]);

  function openLaunchModal(templateId?: string) {
    const fallback = templateId || templates.find(t => t.workModes.includes(mode))?.id || templates[0]?.id || '';
    setLaunchTemplateId(fallback);
    setLaunchTitle('');
    setLaunchGoal('');
    setLaunchProjectId(defaultProjectId || (mode === 'delivery' ? deliveryProjects[0]?.id : projects[0]?.id) || '');
    setLaunchJiraKey('');
    setLaunchVerifyCmd('');
    setLaunchOpen(true);
  }

  async function runAction(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
      await loadAll();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  async function handleStartRun(event: FormEvent) {
    event.preventDefault();
    if (!launchTemplateId || !launchGoal.trim()) return;
    await runAction(async () => {
      const template = templates.find(t => t.id === launchTemplateId);
      const verifyNode = template?.nodes.find(n => n.kind === 'script');
      const scriptOverrides = launchVerifyCmd.trim() && verifyNode ? { [verifyNode.id]: launchVerifyCmd.trim() } : undefined;
      const created = await loopApi.startRun({
        templateId: launchTemplateId,
        title: launchTitle.trim() || undefined,
        goal: launchGoal.trim(),
        workMode: mode,
        ...(mode === 'delivery' ? { deliveryProjectId: launchProjectId || undefined } : { projectId: launchProjectId || undefined }),
        jiraKey: launchJiraKey.trim() || undefined,
        scriptOverrides,
      });
      setLaunchOpen(false);
      setTab('runs');
      setSelectedRunId(created.id);
      setSelectedNodeId(created.nodes[0]?.nodeId ?? '');
    });
  }

  async function handleGateDecision(gate: LoopGateItem, action: 'approve' | 'reject', commentText: string, targetNodeId?: string) {
    await runAction(async () => {
      await loopApi.resolveGate({
        runId: gate.runId,
        nodeId: gate.nodeId,
        action,
        comment: commentText.trim() || undefined,
        targetNodeId: action === 'reject' ? targetNodeId : undefined,
      });
      setGateComment('');
    });
  }

  async function handleSaveTemplate(event: FormEvent) {
    event.preventDefault();
    if (!editingTemplate) return;
    await runAction(async () => {
      await loopApi.saveTemplate({
        id: editingTemplate.id,
        name: editingTemplate.name,
        category: editingTemplate.category,
        description: editingTemplate.description,
        workModes: editingTemplate.workModes,
        maxReworkRounds: editingTemplate.maxReworkRounds,
        nodes: editingTemplate.nodes,
      });
      setEditingTemplate(null);
    });
  }

  function updateEditorNode(index: number, patch: Partial<LoopNodeDefinition>) {
    setEditingTemplate(current => {
      if (!current) return null;
      const nextNodes = current.nodes.map((n, idx) => idx === index ? { ...n, ...patch } : n);
      return { ...current, nodes: nextNodes };
    });
  }

  function addEditorNode() {
    setEditingTemplate(current => {
      if (!current) return null;
      const seq = current.nodes.length + 1;
      return {
        ...current,
        nodes: [
          ...current.nodes,
          {
            id: `step-${seq}`,
            title: `自定义阶段 ${seq}`,
            kind: 'agent',
            expertId: experts[0]?.id,
            workspaceMode: 'read',
            promptTemplate: '请围绕目标执行本阶段任务：\n{{goal}}\n\n前序输出：\n{{prev_output}}',
          },
        ],
      };
    });
  }

  return <div className="loop-page">
    <header className="loop-header">
      <div>
        <h1>LOOP 交付流水线</h1>
        <p>固化角色分工、自动脚本门禁与人工审批关口；支持打回返工、暂停恢复与从任意节点重跑。</p>
      </div>
      <div className="loop-header-actions">
        <button type="button" className="secondary-button" disabled={busy} onClick={() => void loadAll()}><Icon name="refresh" />刷新</button>
        <button type="button" className="primary-button" disabled={busy || !templates.length} onClick={() => openLaunchModal()}><Icon name="plus" />启动 LOOP</button>
      </div>
    </header>

    {error && <div className="loop-error" role="alert">{error}</div>}

    <section className="loop-stats" aria-label="LOOP 运行统计">
      <article className="loop-stat-card"><span>运行中</span><strong>{stats.running}</strong></article>
      <article className={`loop-stat-card ${stats.waitingGate ? 'warn' : ''}`}><span>待我确认</span><strong>{stats.waitingGate}</strong></article>
      <article className="loop-stat-card"><span>已完成</span><strong>{stats.completed}</strong></article>
      <article className="loop-stat-card"><span>暂停 / 失败</span><strong>{stats.attention}</strong></article>
    </section>

    <nav className="loop-tabs" aria-label="LOOP 工作台视图">
      <button type="button" className={`loop-tab ${tab === 'runs' ? 'active' : ''}`} onClick={() => setTab('runs')}>运行与监控 ({runs.length})</button>
      <button type="button" className={`loop-tab ${tab === 'gates' ? 'active' : ''}`} onClick={() => setTab('gates')}>待我确认 {gates.length > 0 && <span className="loop-badge-count">{gates.length}</span>}</button>
      <button type="button" className={`loop-tab ${tab === 'templates' ? 'active' : ''}`} onClick={() => setTab('templates')}>LOOP 模板库 ({templates.length})</button>
    </nav>

    {tab === 'runs' && <div className="loop-split">
      <aside className="loop-list-pane" aria-label="LOOP 运行列表">
        <strong>运行记录</strong>
        {!runs.length && <p className="loop-muted">暂无 LOOP 运行记录，点击右上角「启动 LOOP」开始第一条标准化交付流水线。</p>}
        {runs.map(run => <button
          key={run.id}
          type="button"
          className={`loop-run-item ${run.id === selectedRun?.id ? 'selected' : ''}`}
          onClick={() => { setSelectedRunId(run.id); setSelectedNodeId(run.currentNodeId ?? run.nodes[0]?.nodeId ?? ''); }}
        >
          <div className="loop-run-item-top">
            <strong>{run.title}</strong>
            <span className={`loop-status-pill status-${run.status}`}>{RUN_STATUS_LABELS[run.status]}</span>
          </div>
          <small>{run.templateName}{run.projectId ? ` · ${projectNameById.get(run.projectId) ?? '项目'}` : ''}{run.jiraKey ? ` · ${run.jiraKey}` : ''}</small>
          <small>打回 {run.reworkCount}/{run.maxReworkRounds} · {new Date(run.updatedAt).toLocaleString('zh-CN')}</small>
        </button>)}
      </aside>

      <section className="loop-detail-pane" aria-label="LOOP 运行详情">
        {!selectedRun ? <p className="loop-muted">请选择一条运行记录查看节点流水线、工具轨迹与产物快照。</p> : <>
          <div className="loop-header">
            <div>
              <strong>{selectedRun.title}</strong>
              <div className="loop-muted">{selectedRun.templateName} v{selectedRun.templateVersion} · 目标：{selectedRun.goal.slice(0, 140)}</div>
            </div>
            <div className="loop-header-actions">
              <span className={`loop-status-pill status-${selectedRun.status}`}>{RUN_STATUS_LABELS[selectedRun.status]}</span>
              {selectedRun.status === 'running' && <button type="button" className="secondary-button" disabled={busy} onClick={() => void runAction(async () => { await loopApi.pauseRun(selectedRun.id); })}>暂停</button>}
              {(selectedRun.status === 'paused' || selectedRun.status === 'failed') && <button type="button" className="primary-button" disabled={busy} onClick={() => void runAction(async () => { await loopApi.resumeRun(selectedRun.id); })}>恢复运行</button>}
              {selectedRun.status !== 'completed' && selectedRun.status !== 'cancelled' && <button type="button" className="secondary-button" disabled={busy} onClick={() => void runAction(async () => { await loopApi.cancelRun(selectedRun.id); })}>取消</button>}
            </div>
          </div>

          {selectedRun.error && <div className="loop-error">{selectedRun.error}</div>}

          <div className="loop-pipeline" role="list" aria-label="节点流水线">
            {orderedNodes.map(node => <button
              key={node.nodeId}
              type="button"
              className={`loop-node-card ${selectedNode?.nodeId === node.nodeId ? 'selected' : ''}`}
              onClick={() => setSelectedNodeId(node.nodeId)}
            >
              <div className="loop-node-card-top">
                <span>#{node.order + 1} {NODE_KIND_LABELS[node.kind]}</span>
                <span className={`loop-status-pill status-${node.status}`}>{NODE_STATUS_LABELS[node.status]}</span>
              </div>
              <strong>{node.nodeTitle}</strong>
              <small className="loop-muted">
                {node.attempt > 0 ? `第 ${node.attempt} 次` : '未开始'}
                {node.durationMs !== undefined ? ` · ${(node.durationMs / 1000).toFixed(1)}s` : ''}
                {node.model ? ` · ${node.model}` : ''}
              </small>
            </button>)}
          </div>

          {selectedRunGate && <div className="loop-gate-box" role="region" aria-label="人工关口审批">
            <h3>人工关口待确认：{selectedRunGate.nodeTitle}</h3>
            {!!selectedRunGate.checklist.length && <ul className="loop-checklist">
              {selectedRunGate.checklist.map((item, idx) => <li key={idx}>{item}</li>)}
            </ul>}
            <div className="loop-gate-controls">
              <textarea rows={2} placeholder="填写审批意见（放行可选填；打回返工必填具体修正意见）" value={gateComment} onChange={e => setGateComment(e.target.value)} />
              <button type="button" className="primary-button" disabled={busy} onClick={() => void handleGateDecision(selectedRunGate, 'approve', gateComment)}>放行进入下一步</button>
              {!!selectedRunGate.rejectTargets.length && <>
                <select aria-label="选择打回节点" value={gateRejectTarget} onChange={e => setGateRejectTarget(e.target.value)} style={{ width: 'auto' }}>
                  {selectedRunGate.rejectTargets.map(target => <option key={target.nodeId} value={target.nodeId}>打回至：{target.nodeTitle}</option>)}
                </select>
                <button type="button" className="secondary-button" disabled={busy || !gateComment.trim()} onClick={() => void handleGateDecision(selectedRunGate, 'reject', gateComment, gateRejectTarget)}>打回返工</button>
              </>}
            </div>
          </div>}

          {selectedNode && <div className="loop-node-inspector">
            <div className="loop-header">
              <div>
                <strong>节点详情：{selectedNode.nodeTitle}</strong>
                <span className="loop-muted"> · {NODE_KIND_LABELS[selectedNode.kind]}{selectedNode.expertId ? ` · 角色 ${selectedNode.expertId}` : ''}{selectedNode.exitCode !== undefined && selectedNode.exitCode !== null ? ` · 退出码 ${selectedNode.exitCode}` : ''}</span>
              </div>
              <div className="loop-header-actions">
                {selectedRun.status !== 'running' && <button type="button" className="secondary-button" disabled={busy} onClick={() => void runAction(async () => { await loopApi.retryNode(selectedRun.id, selectedNode.nodeId); })}>从此节点重跑</button>}
              </div>
            </div>

            {selectedNode.outputSummary && <div>
              <div className="loop-muted">输出摘要</div>
              <pre className="loop-pre">{selectedNode.outputSummary}</pre>
            </div>}

            {!!selectedNode.artifacts.length && <div>
              <div className="loop-muted">产物快照 ({selectedNode.artifacts.length})</div>
              {selectedNode.artifacts.map(art => <details key={art.id} open={selectedNode.artifacts.length === 1}>
                <summary>{art.name}（{art.kind}）</summary>
                <pre className="loop-pre">{art.content}</pre>
              </details>)}
            </div>}

            {!!selectedNode.toolTraces.length && <div>
              <div className="loop-muted">工具调用轨迹 ({selectedNode.toolTraces.length})</div>
              <pre className="loop-pre">{selectedNode.toolTraces.map(t => `[${t.status}] ${t.toolName}: ${t.summary}`).join('\n')}</pre>
            </div>}

            <div>
              <div className="loop-muted">执行日志 ({selectedNode.logs.length})</div>
              <pre className="loop-pre">{selectedNode.logs.length ? selectedNode.logs.join('\n') : '暂无执行日志'}</pre>
            </div>
          </div>}
        </>}
      </section>
    </div>}

    {tab === 'gates' && <div className="loop-detail-pane">
      <strong>全局待我确认 ({gates.length})</strong>
      {!gates.length && <p className="loop-muted">当前没有等待人工确认的 LOOP 关口。</p>}
      {gates.map(gate => {
        const defaultTarget = gate.rejectTargets[0]?.nodeId ?? '';
        return <article key={`${gate.runId}-${gate.nodeId}`} className="loop-gate-box">
          <div className="loop-header">
            <div>
              <h3>{gate.runTitle} · {gate.nodeTitle}</h3>
              <div className="loop-muted">{gate.templateName}{gate.jiraKey ? ` · ${gate.jiraKey}` : ''} · 等待自 {new Date(gate.waitingSince).toLocaleString('zh-CN')}</div>
            </div>
            <button type="button" className="secondary-button" onClick={() => { setSelectedRunId(gate.runId); setSelectedNodeId(gate.nodeId); setTab('runs'); }}>查看运行详情</button>
          </div>
          {!!gate.checklist.length && <ul className="loop-checklist">
            {gate.checklist.map((item, idx) => <li key={idx}>{item}</li>)}
          </ul>}
          {!!gate.previousOutputs.length && <details>
            <summary>查看前序节点产物摘要 ({gate.previousOutputs.length})</summary>
            <pre className="loop-pre">{gate.previousOutputs.map(o => `【${o.nodeTitle}】\n${o.outputSummary || '（无摘要）'}`).join('\n\n')}</pre>
          </details>}
          <div className="loop-gate-controls">
            <textarea rows={2} placeholder="输入审批意见或打回返工要求" value={gateComment} onChange={e => setGateComment(e.target.value)} />
            <button type="button" className="primary-button" disabled={busy} onClick={() => void handleGateDecision(gate, 'approve', gateComment)}>放行</button>
            {!!gate.rejectTargets.length && <button type="button" className="secondary-button" disabled={busy || !gateComment.trim()} onClick={() => void handleGateDecision(gate, 'reject', gateComment, defaultTarget)}>打回至「{gate.rejectTargets[0].nodeTitle}」</button>}
          </div>
        </article>;
      })}
    </div>}

    {tab === 'templates' && <div className="loop-template-grid">
      {templates.map(template => <article key={template.id} className="loop-template-card">
        <div className="loop-run-item-top">
          <strong>{template.name}</strong>
          <span className="loop-status-pill status-pending">{template.builtin ? '内置蓝图' : `自定义 v${template.version}`} · {CATEGORY_LABELS[template.category]}</span>
        </div>
        <div className="loop-muted">{template.description}</div>
        <div className="loop-template-steps">
          {template.nodes.map((node, idx) => <span key={node.id} className="loop-step-chip">{idx + 1}. {node.title} ({NODE_KIND_LABELS[node.kind]})</span>)}
        </div>
        <div className="loop-header-actions">
          <button type="button" className="primary-button" disabled={busy} onClick={() => openLaunchModal(template.id)}>启动运行</button>
          <button type="button" className="secondary-button" disabled={busy} onClick={() => void runAction(async () => { const cloned = await loopApi.cloneTemplate(template.id); setEditingTemplate(cloned); })}>复制定制</button>
          {!template.builtin && <>
            <button type="button" className="secondary-button" disabled={busy} onClick={() => setEditingTemplate(JSON.parse(JSON.stringify(template)))}>编辑</button>
            <button type="button" className="secondary-button" disabled={busy} onClick={() => void runAction(async () => { await loopApi.deleteTemplate(template.id); })}>删除</button>
          </>}
        </div>
      </article>)}
    </div>}

    {launchOpen && <div className="loop-modal-backdrop" onClick={() => setLaunchOpen(false)}>
      <div className="loop-modal" role="dialog" aria-label="启动 LOOP 运行" onClick={e => e.stopPropagation()}>
        <strong>启动新的 LOOP 交付流水线</strong>
        <form className="loop-form" onSubmit={e => void handleStartRun(e)}>
          <label>选择 LOOP 模板
            <select value={launchTemplateId} onChange={e => setLaunchTemplateId(e.target.value)} required>
              {templates.map(t => <option key={t.id} value={t.id}>{t.name}{t.builtin ? '（内置）' : ''}</option>)}
            </select>
          </label>
          <div className="loop-form-row">
            <label>绑定项目
              <select value={launchProjectId} onChange={e => setLaunchProjectId(e.target.value)}>
                <option value="">不绑定项目</option>
                {(mode === 'delivery' ? deliveryProjects : projects).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
            <label>关联 Jira 编号（可选）
              <input value={launchJiraKey} onChange={e => setLaunchJiraKey(e.target.value)} placeholder="例如 MES-1234" />
            </label>
          </div>
          <label>运行标题（可选）
            <input value={launchTitle} onChange={e => setLaunchTitle(e.target.value)} placeholder="留空则自动按模板与目标生成" />
          </label>
          <label>需求 / 缺陷目标描述
            <textarea rows={4} required value={launchGoal} onChange={e => setLaunchGoal(e.target.value)} placeholder="描述具体要解决的缺陷、需求或交付方案目标…" />
          </label>
          <label>覆盖脚本门禁命令（可选，留空默认自动识别 dotnet build / npm run build）
            <input value={launchVerifyCmd} onChange={e => setLaunchVerifyCmd(e.target.value)} placeholder="例如 dotnet build JZ.IMS.sln 或 npm test" />
          </label>
          <div className="loop-header-actions">
            <button type="button" className="secondary-button" onClick={() => setLaunchOpen(false)}>取消</button>
            <button type="submit" className="primary-button" disabled={busy || !launchGoal.trim()}>立即启动</button>
          </div>
        </form>
      </div>
    </div>}

    {editingTemplate && <div className="loop-modal-backdrop" onClick={() => setEditingTemplate(null)}>
      <div className="loop-modal" role="dialog" aria-label="编辑 LOOP 模板" onClick={e => e.stopPropagation()}>
        <strong>编辑自定义 LOOP 模板</strong>
        <form className="loop-form" onSubmit={e => void handleSaveTemplate(e)}>
          <div className="loop-form-row">
            <label>模板名称
              <input required value={editingTemplate.name} onChange={e => setEditingTemplate({ ...editingTemplate, name: e.target.value })} />
            </label>
            <label>最大打回返工轮次
              <input type="number" min={1} max={10} value={editingTemplate.maxReworkRounds} onChange={e => setEditingTemplate({ ...editingTemplate, maxReworkRounds: Number(e.target.value) || 3 })} />
            </label>
          </div>
          <label>模板说明
            <textarea rows={2} required value={editingTemplate.description} onChange={e => setEditingTemplate({ ...editingTemplate, description: e.target.value })} />
          </label>
          <div>
            <div className="loop-header">
              <strong>流程节点 ({editingTemplate.nodes.length})</strong>
              <button type="button" className="secondary-button" onClick={addEditorNode}>+ 添加节点</button>
            </div>
          </div>
          {editingTemplate.nodes.map((node, idx) => <div key={node.id + idx} className="loop-editor-node">
            <div className="loop-form-row">
              <label>节点标题
                <input required value={node.title} onChange={e => updateEditorNode(idx, { title: e.target.value })} />
              </label>
              <label>节点类型
                <select value={node.kind} onChange={e => updateEditorNode(idx, { kind: e.target.value as LoopNodeKind })}>
                  <option value="agent">Agent 角色</option>
                  <option value="script">脚本门禁</option>
                  <option value="human_gate">人工关口</option>
                  <option value="sub_loop">子 LOOP</option>
                </select>
              </label>
            </div>
            {node.kind === 'agent' && <div className="loop-form-row">
              <label>绑定专家角色
                <select value={node.expertId ?? ''} onChange={e => updateEditorNode(idx, { expertId: e.target.value || undefined })}>
                  <option value="">默认通用 Agent</option>
                  {experts.map(ex => <option key={ex.id} value={ex.id}>{ex.name}</option>)}
                </select>
              </label>
              <label>工作区权限
                <select value={node.workspaceMode ?? 'read'} onChange={e => updateEditorNode(idx, { workspaceMode: e.target.value as 'read' | 'worktree' })}>
                  <option value="read">只读分析/审查</option>
                  <option value="worktree">允许修改代码</option>
                </select>
              </label>
            </div>}
            {node.kind === 'script' && <label>执行命令
              <input required value={node.scriptCommand ?? 'auto-verify'} onChange={e => updateEditorNode(idx, { scriptCommand: e.target.value })} />
            </label>}
            {node.kind === 'sub_loop' && <label>子 LOOP 模板
              <select value={node.subLoopTemplateId ?? ''} onChange={e => updateEditorNode(idx, { subLoopTemplateId: e.target.value || undefined })}>
                <option value="">请选择子模板</option>
                {templates.filter(t => t.id !== editingTemplate.id).map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </label>}
            {editingTemplate.nodes.length > 1 && <div>
              <button type="button" className="text-button" onClick={() => setEditingTemplate({ ...editingTemplate, nodes: editingTemplate.nodes.filter((_, i) => i !== idx) })}>删除此节点</button>
            </div>}
          </div>)}
          <div className="loop-header-actions">
            <button type="button" className="secondary-button" onClick={() => setEditingTemplate(null)}>取消</button>
            <button type="submit" className="primary-button" disabled={busy}>保存模板</button>
          </div>
        </form>
      </div>
    </div>}
  </div>;
}
