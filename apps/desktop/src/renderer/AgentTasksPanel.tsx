import { useEffect, useRef, useState } from 'react';
import type { AgentOrchestrationAvailability, AgentTask, AgentTaskEvent, AgentTaskRole, DesktopApi, ExpertCollaborationAggregate, ExpertCollaborationPlan, ExpertTaskSpec, ProviderProfile, Session } from '../../../../packages/domain/src';
import { runtimeForModel } from '../../../../packages/domain/src/runtime-compatibility';
import { mergeAgentTaskEvents, selectedAgentTask } from './agent-task-state';
import { Icon } from './ui';
import { TaskEngineeringPanel } from './TaskEngineeringPanel';
import { LearningEnginePanel } from './LearningEnginePanel';

const roleLabels: Record<AgentTaskRole, string> = {
  requirement: '需求分析', architecture: '架构分析', developer: '代码分析', review: '代码审查',
  testing: '测试分析', documentation: '文档整理', custom: '自定义分析',
};
const statusLabels: Record<AgentTask['status'], string> = {
  PENDING: '等待运行', RUNNING: '运行中', COMPLETED: '已完成', FAILED: '失败', CANCELLED: '已取消', WAITING: '等待依赖', BLOCKED: '已阻塞',
};
const planStatusLabels: Record<ExpertCollaborationPlan['status'], string> = {
  review: '待确认', confirmed: '已确认', executing: '执行中', completed: '已完成', partial: '部分完成', conflicted: '存在冲突', rejected: '已拒绝', cancelled: '已取消', failed: '失败',
};
const taskName = (task: AgentTask) => task.name.replace(/^自动子Agent\[[a-f0-9]{12}\]\s*/, '');
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

interface AgentTasksPanelProps {
  api: DesktopApi;
  session?: Session;
  providers?: ProviderProfile[];
  antigravityEnabled?: boolean;
  tasks: AgentTask[];
  events: AgentTaskEvent[];
  refreshTasks: () => Promise<void>;
  onError: (text: string) => void;
}

export function AgentTasksPanel(props: AgentTasksPanelProps) {
  // key 使会话更换与旧选中任务一起原子卸载，避免新会话请求旧任务。
  return props.session
    ? <SessionAgentTasksPanel key={props.session.id} {...props} session={props.session} />
    : null;
}

function SessionAgentTasksPanel({ api, session, providers, antigravityEnabled, tasks, events: liveEvents, refreshTasks, onError }: AgentTasksPanelProps & { session: Session }) {
  const [events, setEvents] = useState<AgentTaskEvent[]>([]);
  const [selectedTask, setSelectedTask] = useState(tasks[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [planPrompt, setPlanPrompt] = useState('');
  const [availability, setAvailability] = useState<AgentOrchestrationAvailability>();
  const [plans, setPlans] = useState<ExpertCollaborationPlan[]>([]);
  const [aggregate, setAggregate] = useState<Record<string, ExpertCollaborationAggregate | undefined>>({});
  const mounted = useRef(false);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    setSelectedTask(current => selectedAgentTask(tasks, session.id, current)?.id ?? tasks[0]?.id ?? '');
  }, [tasks, session.id]);

  useEffect(() => {
    let live = true;
    void api.getAgentOrchestrationAvailability(session.id).then(value => { if (live && mounted.current) setAvailability(value); }).catch(error => { if (live && mounted.current) onErrorRef.current(errorMessage(error)); });
    return () => { live = false; };
  }, [api, session.id]);

  async function refreshPlans() {
    if (!api.expertCollaboration) return;
    try { setPlans(await api.expertCollaboration.list(session.id)); }
    catch (error) { if (mounted.current) onErrorRef.current(errorMessage(error)); }
  }

  useEffect(() => { void refreshPlans(); }, [api, session.id]);

  const selected = selectedAgentTask(tasks, session.id, selectedTask);
  useEffect(() => {
    if (!selected) { setEvents([]); return; }
    let live = true;
    const taskId = selected.id;
    void api.listAgentTaskEvents(session.id, taskId)
      .then(rows => { if (live && mounted.current) setEvents(current => mergeAgentTaskEvents(rows, current, session.id, taskId)); })
      .catch(error => { if (live && mounted.current) onErrorRef.current(errorMessage(error)); });
    return () => { live = false; };
  }, [api, session.id, selected?.id]);

  async function cancel(taskId: string) {
    if (!selectedAgentTask(tasks, session.id, taskId)) return;
    setBusy(true);
    try { await api.cancelAgentTask(session.id, taskId); await refreshTasks(); }
    catch (error) { if (mounted.current) onErrorRef.current(errorMessage(error)); }
    finally { if (mounted.current) setBusy(false); }
  }

  async function cancelOrchestration(orchestrationId: string) {
    setBusy(true);
    try { await api.cancelAgentOrchestration(session.id, orchestrationId); await refreshTasks(); }
    catch (error) { if (mounted.current) onErrorRef.current(errorMessage(error)); }
    finally { if (mounted.current) setBusy(false); }
  }

  async function planAction(plan: ExpertCollaborationPlan, action: 'confirm' | 'reject' | 'cancel' | 'aggregate') {
    const collaboration = api.expertCollaboration;
    if (!collaboration) return;
    setBusy(true);
    try {
      if (action === 'confirm') await collaboration.confirm(session.id, plan.id);
      if (action === 'reject') await collaboration.reject(session.id, plan.id);
      if (action === 'cancel') await collaboration.cancel(session.id, plan.id);
      if (action === 'aggregate') {
        const result = await collaboration.aggregate(session.id, plan.id);
        setAggregate(current => ({ ...current, [plan.id]: result }));
      }
      await refreshPlans();
      await refreshTasks();
    } catch (error) { if (mounted.current) onErrorRef.current(errorMessage(error)); }
    finally { if (mounted.current) setBusy(false); }
  }

  async function removePlannedTask(plan: ExpertCollaborationPlan, taskKey: string) {
    const collaboration = api.expertCollaboration;
    if (!collaboration || plan.status !== 'review') return;
    setBusy(true);
    try {
      await collaboration.edit(session.id, plan.id, plan.tasks.filter(task => task.taskKey !== taskKey));
      await refreshPlans();
    } catch (error) { if (mounted.current) onErrorRef.current(errorMessage(error)); }
    finally { if (mounted.current) setBusy(false); }
  }

  async function previewPlan() {
    if (!api.expertCollaboration || !planPrompt.trim()) return;
    setBusy(true);
    try {
      await api.expertCollaboration.preview(session.id, planPrompt.trim());
      setPlanPrompt('');
      await refreshPlans();
    } catch (error) { if (mounted.current) onErrorRef.current(errorMessage(error)); }
    finally { if (mounted.current) setBusy(false); }
  }

  const executionChoices = (providers ?? []).filter(provider => provider.hasKey).flatMap(provider =>
    provider.models.map(model => {
      const name = provider.modelCatalog?.find(entry => entry.id === model)?.name;
      const runtimeKind = runtimeForModel(model, name);
      return { execution: { providerId: provider.id, model, runtimeKind }, label: `${runtimeKind} · ${provider.name} / ${name || model}` };
    }).filter(choice => choice.execution.runtimeKind !== 'antigravity_sdk' || antigravityEnabled));

  async function editPlannedTask(plan: ExpertCollaborationPlan, taskKey: string, patch: Partial<ExpertTaskSpec>) {
    const collaboration = api.expertCollaboration;
    if (!collaboration || plan.status !== 'review') return;
    setBusy(true);
    try {
      const result = await collaboration.edit(session.id, plan.id, plan.tasks.map(task => task.taskKey === taskKey ? { ...task, ...patch } : task));
      setPlans(current => current.map(item => item.id === result.id ? result : item));
    } catch (error) { if (mounted.current) onErrorRef.current(errorMessage(error)); }
    finally { if (mounted.current) setBusy(false); }
  }

  function executionSelect(plan: ExpertCollaborationPlan, task: ExpertTaskSpec) {
    if (plan.status !== 'review') return <small>{task.execution ? `${task.execution.runtimeKind} · ${task.execution.model}` : '继承主会话模型'}</small>;
    const selected = task.execution && executionChoices.findIndex(item => item.execution.providerId === task.execution?.providerId && item.execution.model === task.execution.model && item.execution.runtimeKind === task.execution.runtimeKind);
    return <select aria-label={`${task.expertName}的 Runtime 和模型`} disabled={busy} value={task.execution ? String(selected) : ''} onChange={event => {
      const value = event.target.value;
      const execution = value === '' ? undefined : executionChoices[Number(value)]?.execution;
      const targetRuntime = execution?.runtimeKind ?? session.runtimeKind ?? 'codex';
      const supportsWrite = targetRuntime === 'codex' || targetRuntime === 'antigravity_sdk';
      void editPlannedTask(plan, task.taskKey, { execution, ...(!supportsWrite ? { workspaceMode: 'read', permissionTier: 'read_only' } : {}) });
    }}>
      <option value="">继承主会话模型</option>
      {selected === -1 && <option value="-1" disabled>{task.execution?.model}（当前不可用）</option>}
      {executionChoices.map((choice, index) => <option key={JSON.stringify(choice.execution)} value={index}>{choice.label}</option>)}
    </select>;
  }

  function workspaceSelect(plan: ExpertCollaborationPlan, task: ExpertTaskSpec) {
    if (task.role !== 'developer') return null;
    if (plan.status !== 'review') return <small>{task.workspaceMode === 'worktree' ? '独立 Worktree · 文件写入' : '共享工作区 · 只读'}</small>;
    const targetRuntime = task.execution?.runtimeKind ?? session.runtimeKind ?? 'codex';
    const canWrite = Boolean(session.projectId && session.branch && session.branch !== '(detached)') && (targetRuntime === 'codex' || targetRuntime === 'antigravity_sdk');
    return <select aria-label={`${task.expertName}的工作区权限`} disabled={busy} value={task.workspaceMode} onChange={event => {
      const write = event.target.value === 'worktree';
      const constraints = task.constraints.filter(item => item !== '不得修改工作区、提交或推送 Git' && item !== '只在任务独立 Worktree 写入，不得删除文件、提交或推送 Git');
      constraints.push(write ? '只在任务独立 Worktree 写入，不得删除文件、提交或推送 Git' : '不得修改工作区、提交或推送 Git');
      void editPlannedTask(plan, task.taskKey, { workspaceMode: write ? 'worktree' : 'read', permissionTier: write ? 'workspace_write' : 'read_only', constraints });
    }}><option value="read">共享工作区 · 只读</option><option value="worktree" disabled={!canWrite}>独立 Worktree · 文件写入</option></select>;
  }

  const selectedEvents = selected ? mergeAgentTaskEvents(events, liveEvents, session.id, selected.id).filter(event => event.type !== 'approval') : [];
  const groups = [...new Set(tasks.map(task => task.orchestrationId ?? '历史任务'))].map(orchestrationId => ({ orchestrationId, tasks: tasks.filter(task => (task.orchestrationId ?? '历史任务') === orchestrationId) }));
  return <div className="agent-tasks-panel">
    <div className="agent-tasks-heading"><div><strong>子 Agent</strong><span>{tasks.filter(task => task.status === 'RUNNING').length} 个运行中 · {tasks.length ? '按编排轮次分组' : '等待主 Agent 动态委派'}</span></div><button className="icon-button" type="button" title="刷新子任务与专家计划" aria-label="刷新子任务与专家计划" disabled={busy} onClick={() => { void Promise.all([refreshTasks(), refreshPlans()]).catch(error => { if (mounted.current) onErrorRef.current(errorMessage(error)); }); }}><Icon name="refresh" /></button></div>
    {availability && <section className={`agent-orchestration-gate gate-${availability.status}`} aria-label="主会话委派状态"><strong>{availability.status === 'available' ? '主会话可委派子 Agent' : '主会话委派状态'}</strong><p>{availability.reason}</p><small>Runtime {availability.runtimeKind} {availability.runtimeVersion} · Provider {availability.providerId ?? '未配置'} · Model {availability.modelId}</small></section>}
    {api.expertCollaboration && session.projectId && <form className="agent-task-form" onSubmit={event => { event.preventDefault(); void previewPlan(); }}>
      <label>协作目标<textarea value={planPrompt} onChange={event => setPlanPrompt(event.target.value)} rows={2} maxLength={50000} required /></label>
      <button type="submit" disabled={busy || !planPrompt.trim()}>预览专家计划</button>
    </form>}
    {plans.length > 0 && <section className="agent-collaboration-plans" aria-label="专家协作计划"><div className="agent-task-group-heading"><span>专家协作计划 · {plans.length}</span><button type="button" disabled={busy} onClick={() => { void refreshPlans(); }}>刷新</button></div>{plans.slice(0, 5).map(plan => <article className="agent-collaboration-plan" key={plan.id}><div className="agent-task-detail-heading"><strong>{plan.classification === 'parallel' ? '并行协作' : plan.classification === 'sequential' ? '串行协作' : '单专家任务'}</strong><b>{planStatusLabels[plan.status]}</b></div><p>{plan.reason}</p><div className="agent-collaboration-task-list">{plan.tasks.map(task => <div className="agent-collaboration-task" key={task.taskKey}><span><strong>{task.expertName}</strong><small>{task.objective}</small>{executionSelect(plan, task)}{workspaceSelect(plan, task)}</span>{plan.status === 'review' && <button type="button" disabled={busy} onClick={() => { void removePlannedTask(plan, task.taskKey); }}>移除</button>}</div>)}</div><div className="agent-collaboration-actions">{plan.status === 'review' && <><button type="button" disabled={busy || !plan.tasks.length} onClick={() => { void planAction(plan, 'confirm'); }}>确认执行</button><button type="button" disabled={busy} onClick={() => { void planAction(plan, 'reject'); }}>拒绝</button></>}{['executing', 'partial'].includes(plan.status) && <><button type="button" disabled={busy} onClick={() => { void planAction(plan, 'aggregate'); }}>汇总结果</button><button type="button" disabled={busy} onClick={() => { void planAction(plan, 'cancel'); }}>取消计划</button></>}{aggregate[plan.id] && <span>{aggregate[plan.id]!.summary}</span>}</div>{plan.aggregate && <details><summary>最近汇总 · {plan.aggregate.conflicts.length} 项冲突</summary><p>{plan.aggregate.summary}</p>{plan.aggregate.conflicts.map(conflict => <small key={`${conflict.kind}-${conflict.subject}`}>冲突：{conflict.subject} · {conflict.details.join(' / ')}</small>)}</details>}</article>)}</section>}
    {!tasks.length && <div className="agent-tasks-empty">{availability?.status === 'available' ? '当前没有本会话子 Agent 任务；满足拆分条件时会自动创建分析任务。' : availability?.status === 'unsupported' ? availability.reason : '正在检查子 Agent 运行状态…'}</div>}
    <div className="agent-task-list" aria-label="子 Agent 任务列表">{groups.map(group => <section className="agent-task-group" key={group.orchestrationId}><div className="agent-task-group-heading"><span>编排轮次：{group.orchestrationId}</span>{group.orchestrationId !== '历史任务' && <button type="button" disabled={busy} onClick={() => { void cancelOrchestration(group.orchestrationId); }}>取消本轮</button>}</div>{group.tasks.map(task => <button type="button" key={task.id} className={`agent-task-row ${selectedTask === task.id ? 'selected' : ''}`} onClick={() => setSelectedTask(task.id)}><span className={`agent-task-dot task-${task.status.toLowerCase()}`} /><span><strong>{taskName(task)}</strong><small>{roleLabels[task.role]} · {task.runtimeKind ?? 'codex'} / {task.model ?? '未记录'} · 第 {task.attempt}/{task.maxAttempts} 次{task.parentTaskId ? ` · 修订自 ${task.parentTaskId.slice(0, 8)}` : ''}</small></span><b>{statusLabels[task.status]}</b></button>)}</section>)}</div>
    {selected && <section className="agent-task-detail" aria-label="子 Agent 任务详情"><div className="agent-task-detail-heading"><strong>{taskName(selected)}</strong>{selected.status === 'PENDING' || selected.status === 'WAITING' || selected.status === 'RUNNING' || Boolean(selected.contractVersion && !['COMPLETED', 'CANCELLED'].includes(selected.executionStatus ?? selected.status)) ? <button className="cancel-button" type="button" disabled={busy} onClick={() => { void cancel(selected.id); }}><Icon name="stop" />{selected.status === 'RUNNING' ? '停止' : '终止并保留成果'}</button> : null}</div>
      {selected.startedAt && selected.completedAt && <small>本次耗时 {((Date.parse(selected.completedAt) - Date.parse(selected.startedAt)) / 1000).toFixed(1)} 秒</small>}
      {selected.attempt > 0 && <p>输入 Token {selected.result?.usage?.inputTokens ?? '未报告'} · 输出 Token {selected.result?.usage?.outputTokens ?? '未报告'} · 缓存 Token {selected.result?.usage?.cachedTokens ?? '未报告'}</p>}
      <details><summary>任务目标</summary><p>{selected.description}</p></details>
      {selected.parentTaskId && <p className="agent-task-parent">修订自任务：{selected.parentTaskId}</p>}
      {selected.result?.structuredResult ? <section className="agent-task-structured-result"><strong>结构化结论 · {selected.result.structuredResult.outcome}</strong><p>{selected.result.structuredResult.summary}</p><h4>发现</h4>{selected.result.structuredResult.findings.map((finding, index) => <article key={`${finding.title}-${index}`}><b>{finding.title}</b><span>{finding.detail}</span>{finding.evidence.map(evidence => <small key={`${evidence.path}-${evidence.sha256}-${evidence.lineStart ?? 0}`}>{evidence.path} · SHA256 {evidence.sha256}{evidence.lineStart ? ` · L${evidence.lineStart}${evidence.lineEnd ? `-${evidence.lineEnd}` : ''}` : ''}</small>)}</article>)}{selected.result.structuredResult.risks.length > 0 && <p><b>风险：</b>{selected.result.structuredResult.risks.join('；')}</p>}{selected.result.structuredResult.unresolved.length > 0 && <p><b>未解决：</b>{selected.result.structuredResult.unresolved.join('；')}</p>}{selected.result.structuredResult.recommendedNextSteps.length > 0 && <p><b>下一步：</b>{selected.result.structuredResult.recommendedNextSteps.join('；')}</p>}</section> : selected.result?.summary && <pre className="agent-task-result">{selected.result.summary}</pre>}{selected.error && <pre className="agent-task-error">{selected.error}</pre>}
      {api.taskEngineering && <details><summary>工程契约与证据</summary><TaskEngineeringPanel key={`${session.id}:${selected.id}`} api={api.taskEngineering} task={selected} onChange={refreshTasks} onError={text => { if (mounted.current) onErrorRef.current(text); }} /></details>}
      {api.learningEngine && <details><summary>经验沉淀与 Skill 学习</summary><LearningEnginePanel key={`learning:${session.id}:${selected.id}`} api={api.learningEngine} sessionId={session.id} task={selected} onError={text => { if (mounted.current) onErrorRef.current(text); }} /> </details>}
      <details><summary className="agent-task-events-heading">执行日志 · {selectedEvents.length} 条</summary><div className="agent-task-events">{selectedEvents.map(event => <article key={event.id} className={`agent-task-event event-${event.type}`}><time>{new Date(event.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time><span>{event.type === 'user' ? '输入' : event.type === 'status' ? '状态' : event.type === 'tool' ? '工具' : event.type === 'error' ? '错误' : '输出'}</span><pre>{event.text}</pre></article>)}{!selectedEvents.length && <span className="agent-task-no-events">暂无执行日志。</span>}</div></details>
    </section>}
  </div>;
}
