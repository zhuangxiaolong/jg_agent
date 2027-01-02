import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentEvent, AgentTask, DesktopApi, RuntimeKind, Session, SessionStatus, TaskPlan, TaskPlanStep } from '../../../../packages/domain/src';
import type { ContextSourceType, PerformanceReport, PerformanceSettings, PerformanceStage } from '../../../../packages/performance/src/types';
import type { TestPlan } from '../../../../packages/performance/src/test-policy';
import { contextSourceNames } from './context-source-names';
import { buildExecutionMonitorModel, formatCallDuration, formatElapsedClock, type ExecutionMonitorViewModel } from './execution-monitor-model';
import { Icon } from './ui';
import { useTransientError } from './use-transient-error';
import './performance.css';

const stageNames: Record<PerformanceStage, string> = {
  'runtime.spawn': '引擎进程启动', 'runtime.initialize': '引擎初始化', 'workspace.index_check': '索引检查', 'workspace.index_update': '增量索引',
  search: '代码搜索', 'file.read': '文件读取', 'context.retrieve': '片段检索', 'context.build': '上下文组装',
  'context.memory_retrieve': '记忆检索', 'context.project_retrieve': '项目事实检索', 'context.skill_retrieve': 'Skill 检索', 'context.dictionary_retrieve': '字典检索', 'context.manual_retrieve': '操作手册检索', 'context.cache_lookup': '上下文缓存', 'context.budget_allocate': '预算分配',
  'skill.match': 'Skill 匹配', 'skill.load': 'Skill 加载', 'skill.resource_read': 'Skill 资源读取',
  'model.queue': '模型排队', 'model.first_token': '首个响应', 'model.response': '模型响应',
  'tool.queue': '工具排队', 'tool.execute': '工具执行', 'command.execute': '命令执行', 'test.execute': '构建 / 测试', retry: '重试', 'task.finalize': '收尾',
};
const statusNames: Record<string, string> = { running: '执行中', completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断', unavailable: '不可用' };
const duration = (ms?: number) => ms === undefined ? '不可用' : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} 秒`;

const ORB_DOTS: Array<[number, number, number]> = [
  [24, 6, 1.3], [32, 8, 1.1], [38, 13, 1.2], [41, 21, 1.3], [40, 29, 1.1], [35, 36, 1.2], [28, 41, 1.3], [20, 41, 1.1], [13, 36, 1.2], [8, 29, 1.3], [7, 21, 1.1], [10, 13, 1.2], [16, 8, 1.1],
  [24, 12, 1.1], [30, 14, 1.2], [34, 20, 1.0], [34, 27, 1.2], [29, 33, 1.1], [22, 35, 1.0], [16, 32, 1.2], [13, 25, 1.1], [15, 18, 1.0], [19, 13, 1.1],
  [24, 18, 1.2], [28, 22, 1.0], [27, 28, 1.1], [21, 29, 1.2], [19, 23, 1.0], [24, 24, 1.3],
];
const PROGRESS_DOT_COUNT = 20;

export interface PerformancePanelProps {
  api: DesktopApi;
  session?: Session;
  running?: boolean;
  status?: SessionStatus;
  runtimeKind?: RuntimeKind;
  sessionEvents?: readonly AgentEvent[];
  latestWorkingInfo?: string;
  agentTasks?: readonly AgentTask[];
  runningSessionIds?: ReadonlySet<string>;
  allSessions?: readonly Session[];
  onOpenAgents?: () => void;
}

function MonitorOrb({ state }: { state: ExecutionMonitorViewModel['state'] }) {
  if (state === 'completed') {
    return <div className="em-orb em-orb-completed" aria-hidden="true"><Icon name="check" /></div>;
  }
  if (state === 'failed' || state === 'interrupted') {
    return <div className="em-orb em-orb-failed" aria-hidden="true"><Icon name="alert" /></div>;
  }
  const active = state === 'running' || state === 'waiting-approval';
  return <div className={`em-orb ${active ? 'em-orb-running' : 'em-orb-idle'}`} aria-hidden="true">
    <svg viewBox="0 0 48 48" width="42" height="42">
      <g className="em-orb-cluster">
        {ORB_DOTS.map(([cx, cy, r], index) => <circle key={index} cx={cx} cy={cy} r={r} />)}
      </g>
    </svg>
  </div>;
}

export const PerformancePanel = memo(function PerformancePanel({
  api,
  session,
  running = false,
  status,
  runtimeKind,
  sessionEvents = [],
  latestWorkingInfo,
  agentTasks,
  runningSessionIds,
  allSessions,
  onOpenAgents,
}: PerformancePanelProps) {
  const [report, setReport] = useState<PerformanceReport>();
  const [index, setIndex] = useState<{ status: string; fileCount: number; updatedAt?: string; error?: string }>();
  const [plans, setPlans] = useState<Array<{ plan: TaskPlan; steps: TaskPlanStep[] }>>([]);
  const [error, setError] = useTransientError();
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState<TestPlan>();
  const [toolsExpanded, setToolsExpanded] = useState(true);
  const [showAllTools, setShowAllTools] = useState(false);
  const [backgroundExpanded, setBackgroundExpanded] = useState(false);
  const [expandedToolId, setExpandedToolId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const lastFingerprints = useRef({ report: '', index: '', plans: '' });

  useEffect(() => {
    let active = true;
    lastFingerprints.current = { report: '', index: '', plans: '' };
    setReport(undefined); setIndex(undefined); setPlan(undefined); setPlans([]); setExpandedToolId(null); setShowAllTools(false);
    if (!session || !api.performance) return;
    const service = api.performance, id = session.id;
    const refresh = async () => {
      try {
        const [next, state, nextPlans] = await Promise.all([
          service.report(id),
          service.indexStatus(id),
          api.taskGovernance?.listPlans ? api.taskGovernance.listPlans(id).catch(() => []) : Promise.resolve([]),
        ]);
        if (!active) return;
        const reportFp = JSON.stringify([
          next?.sampleCount,
          next?.baselineStatus,
          next?.latest?.id,
          next?.latest?.status,
          next?.latest?.toolEvents,
          next?.latest?.retryCount,
          next?.latest?.spans.length,
          next?.latest?.endedAt,
          next?.latest?.firstVisibleResponseMs,
          next?.latest?.firstUiRenderMs,
          next?.settings.version,
          next?.latest?.status === 'running' ? Math.floor((next.latest.totalDurationMs ?? 0) / 1000) : next?.latest?.totalDurationMs,
        ]);
        if (reportFp !== lastFingerprints.current.report) {
          lastFingerprints.current.report = reportFp;
          setReport(next);
        }
        const indexFp = JSON.stringify(state);
        if (indexFp !== lastFingerprints.current.index) {
          lastFingerprints.current.index = indexFp;
          setIndex(state);
        }
        const plansFp = JSON.stringify(nextPlans.map(entry => [entry.plan.id, entry.plan.revision, entry.plan.status, entry.plan.confirmedAt, entry.steps.length, entry.steps.map(s => `${s.id}:${s.status}`).join(',')]));
        if (plansFp !== lastFingerprints.current.plans) {
          lastFingerprints.current.plans = plansFp;
          setPlans(nextPlans);
        }
      } catch (reason) { if (active) setError(reason instanceof Error ? reason.message : String(reason)); }
    };
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, running ? 2500 : 6000);
    return () => { active = false; window.clearInterval(timer); };
  }, [api, session?.id, running]);

  const trace = report?.latest;
  const effectiveStatus: SessionStatus = status ?? session?.status ?? 'idle';
  const effectiveRuntime: RuntimeKind = runtimeKind ?? session?.runtimeKind ?? 'codex';

  const model = useMemo(() => buildExecutionMonitorModel({
    session,
    running,
    status: effectiveStatus,
    runtimeKind: effectiveRuntime,
    sessionEvents,
    trace,
    plans,
    agentTasks,
    runningSessionIds,
    allSessions,
    latestWorkingInfo,
    nowMs,
  }), [session, running, effectiveStatus, effectiveRuntime, sessionEvents, trace, plans, agentTasks, runningSessionIds, allSessions, latestWorkingInfo, nowMs]);

  useEffect(() => {
    if (!model.elapsedLive) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [model.elapsedLive]);

  async function change(patch: Partial<PerformanceSettings>) {
    if (!api.performance) return;
    setBusy(true);
    try { const settings = await api.performance.settings(patch); setReport(current => current ? { ...current, settings } : current); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }
  async function run(action: () => Promise<unknown>) {
    setBusy(true); try { await action(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setBusy(false); }
  }

  if (!session) return <div className="inspector-empty">选择会话后查看执行监控。</div>;
  if (!api.performance) return <div className="inspector-empty">当前构建未提供执行监控。</div>;

  const filledDots = Math.round((model.progressPercent / 100) * PROGRESS_DOT_COUNT);
  const visibleBackground = backgroundExpanded ? model.backgroundTasks : model.backgroundTasks.slice(0, 1);
  const TOOL_CALL_PREVIEW_LIMIT = 5;
  const hiddenToolCount = Math.max(0, model.toolCalls.length - TOOL_CALL_PREVIEW_LIMIT);
  const visibleToolCalls = showAllTools || hiddenToolCount === 0 ? model.toolCalls : model.toolCalls.slice(0, TOOL_CALL_PREVIEW_LIMIT);

  return <section className="performance-panel em-monitor" aria-label="会话执行监控">
    {error && <p className="inline-error" role="alert">{error}</p>}

    {model.backgroundTasks.length > 0 && <div className="em-section em-background-section">
      <div className="em-section-head">
        <span className="em-section-title">后台任务</span>
        <span className="em-badge em-badge-muted">{model.backgroundTasks.length}</span>
      </div>
      <div className="em-background-list">
        {visibleBackground.map(item => <div key={item.id} className="em-background-row">
          <Icon name="terminal" className="em-bg-icon" />
          <span className="em-bg-title" title={item.title}>{item.title}</span>
          <span className="em-bg-status">{item.status}</span>
        </div>)}
      </div>
      <div className="em-background-actions">
        {model.backgroundTasks.length > 1 && <button type="button" className="em-link-button" onClick={() => setBackgroundExpanded(v => !v)}>{backgroundExpanded ? '收起' : '查看全部'}</button>}
        {onOpenAgents && model.backgroundTasks.some(item => item.kind === 'agent-task') && <button type="button" className="em-link-button" onClick={onOpenAgents}>打开子 Agent 面板</button>}
      </div>
    </div>}

    <div className="em-section em-progress-section">
      <div className="em-section-head">
        <span className="em-section-title">任务进度</span>
        <span className={`em-badge ${model.state === 'running' || model.state === 'waiting-approval' ? 'em-badge-active' : model.state === 'completed' ? 'em-badge-success' : model.state === 'failed' ? 'em-badge-danger' : 'em-badge-muted'}`}>
          {model.totalSteps > 0 ? `${model.completedSteps}/${model.totalSteps}` : '待机'}
        </span>
      </div>

      <div className={`em-hero-card em-hero-${model.state}${model.retryNotice?.severity === 'warn' ? ' em-hero-warning' : ''}`}>
        <MonitorOrb state={model.state} />
        <div className="em-hero-copy">
          <div className="em-hero-title" title={model.currentTitle}>
            {(model.state === 'running' || model.state === 'waiting-approval') && <span className="em-hero-prefix">正在执行：</span>}
            <span>{model.currentTitle}</span>
          </div>
          <div className="em-hero-subtitle" title={model.currentSubtitle}>{model.currentSubtitle}</div>
        </div>
        <div className="em-hero-percent" aria-label={`进度 ${model.progressPercent}%`}>{model.progressPercent}%</div>
      </div>

      {model.state === 'running' && model.retryNotice && <div className={`em-retry-alert em-retry-${model.retryNotice.severity}`} role="status">
        <Icon name="alert" />
        <span>{model.retryNotice.text}</span>
      </div>}

      <div className="em-dot-progress" role="progressbar" aria-valuenow={model.progressPercent} aria-valuemin={0} aria-valuemax={100} aria-label="任务执行进度">
        {Array.from({ length: PROGRESS_DOT_COUNT }, (_, idx) => {
          const filled = idx < filledDots;
          const activeDot = (model.state === 'running' || model.state === 'waiting-approval') && idx === Math.min(PROGRESS_DOT_COUNT - 1, filledDots);
          return <span key={idx} className={`em-dot${filled ? ' filled' : ''}${activeDot ? ' active' : ''}`} />;
        })}
      </div>

      {model.steps.length > 0 ? <ul className="em-step-list" aria-label="执行步骤清单">
        {model.steps.map(step => <li key={step.id} className={`em-step em-step-${step.status}`}>
          <span className="em-step-icon" aria-hidden="true">
            {step.status === 'running' && <span className="em-spinner" />}
            {step.status === 'completed' && <Icon name="check" />}
            {step.status === 'failed' && <Icon name="alert" />}
            {step.status === 'pending' && <span className="em-circle" />}
          </span>
          <span className="em-step-text" title={step.detail ? `${step.title} — ${step.detail}` : step.title}>{step.title}</span>
        </li>)}
      </ul> : <p className="em-empty-hint">尚无本会话的执行记录。发送任务后将自动展开并实时采集进度。</p>}
    </div>

    <div className="em-section em-tools-section">
      <div className="em-tools-head">
        <button type="button" className="em-tools-toggle" aria-expanded={toolsExpanded} onClick={() => setToolsExpanded(v => !v)}>
          <span>工具调用</span>
          <span className="em-tools-count">{model.toolCallCount}</span>
          <Icon name="chevron" className={`em-tools-chevron${toolsExpanded ? ' expanded' : ''}`} />
        </button>
        <span className="em-elapsed" title="本轮执行耗时">
          <span className="em-elapsed-label">用时</span>
          <span className="em-elapsed-value">{model.elapsedMs !== undefined ? formatElapsedClock(model.elapsedMs) : '00:00'}</span>
        </span>
      </div>

      {toolsExpanded && (model.toolCalls.length > 0 ? <>
        <ol className="em-timeline" aria-label="工具调用时间线">
          {visibleToolCalls.map(item => {
            const expanded = expandedToolId === item.id;
            return <li key={item.id} className={`em-tl-item em-tl-${item.status}`}>
              <button type="button" className="em-tl-row" onClick={() => setExpandedToolId(current => current === item.id ? null : item.id)} title={item.detail || item.name}>
                <span className="em-tl-dot" aria-hidden="true" />
                <span className="em-tl-name">{item.name}</span>
                <span className="em-tl-meta">{item.status === 'running' ? '执行中' : item.status === 'failed' ? '失败' : formatCallDuration(item.durationMs)}</span>
              </button>
              {expanded && item.detail && <div className="em-tl-detail">{item.detail}</div>}
            </li>;
          })}
        </ol>
        {hiddenToolCount > 0 && <button type="button" className="em-link-button em-tools-more" onClick={() => setShowAllTools(v => !v)}>{showAllTools ? '收起至最新 5 条' : `展开全部工具调用（还有 ${hiddenToolCount} 条）`}</button>}
      </> : <p className="em-empty-hint">{model.state === 'running' ? '当前尚未触发工具调用，调用发生后会实时显示在这里。' : '本轮暂无工具调用记录。'}</p>)}
    </div>

    <details className="em-advanced-section" open>
      <summary>高级性能与诊断 <small>仅显示公开事件实测数据</small></summary>
      <div className="em-advanced-body">
        {report && <details className="performance-settings"><summary>性能策略</summary>
          {([['enabled', '性能优化总开关'], ['telemetryEnabled', '耗时监控'], ['workspaceIndexEnabled', '工作区增量索引'], ['contextOptimizationEnabled', '上下文去重与预算'], ['unifiedContextEnabled', '统一上下文检索'], ['retrievalCacheEnabled', '会话内上下文缓存'], ['contextExplainabilityEnabled', '记录来源选择与排除原因'], ['safeParallelEnabled', '安全只读并行']] as const).map(([key, label]) => <label key={key}><input type="checkbox" checked={report.settings[key]} disabled={busy} onChange={event => void change({ [key]: event.target.checked })} />{label}</label>)}
          <details><summary>上下文来源与数量上限</summary>
            {(Object.keys(contextSourceNames) as ContextSourceType[]).map(source => <label key={source}><input type="checkbox" checked={report.settings.contextSources[source]} disabled={busy} onChange={event => void change({ contextSources: { ...report.settings.contextSources, [source]: event.target.checked } })} />{contextSourceNames[source]}</label>)}
            <label>Skill 候选上限<select value={report.settings.maxSkillContexts} disabled={busy} onChange={event => void change({ maxSkillContexts: Number(event.target.value) })}>{[0, 1, 2, 3, 5, 10].map(value => <option key={value} value={value}>{value}</option>)}</select></label>
            <label>记忆条目上限<input type="number" min={0} max={50} value={report.settings.maxMemoryItems} disabled={busy} onChange={event => { const value = Number(event.target.value); if (Number.isInteger(value) && value >= 0 && value <= 50) void change({ maxMemoryItems: value }); }} /></label>
            <label>项目事实/决策上限<input type="number" min={0} max={50} value={report.settings.maxProjectAssertions} disabled={busy} onChange={event => { const value = Number(event.target.value); if (Number.isInteger(value) && value >= 0 && value <= 50) void change({ maxProjectAssertions: value }); }} /></label>
          </details>
          <label>Runtime 空闲复用与启动预热<input type="checkbox" checked={report.settings.runtimeReuseEnabled} disabled={busy} onChange={event => void change({ runtimeReuseEnabled: event.target.checked })} /></label>
          <label>Runtime 空闲保留（分钟）<input type="number" min={1} max={60} value={Math.round(report.settings.runtimeReuseIdleTtlMs / 60000)} disabled={busy} onChange={event => { const value = Number(event.target.value); if (Number.isInteger(value) && value >= 1 && value <= 60) void change({ runtimeReuseIdleTtlMs: value * 60000 }); }} /></label>
          <label>Runtime 最大空闲实例<select value={report.settings.runtimeReuseMaxIdleInstances} disabled={busy} onChange={event => void change({ runtimeReuseMaxIdleInstances: Number(event.target.value) })}><option value={1}>1</option><option value={2}>2</option><option value={3}>3</option></select></label>
          <label>当前引擎启用<input type="checkbox" checked={report.settings.runtimeOverrides[session.runtimeKind ?? 'codex'] !== false} disabled={busy} onChange={event => void change({ runtimeOverrides: { ...report.settings.runtimeOverrides, [session.runtimeKind ?? 'codex']: event.target.checked } })} /></label>
          <label>当前工作区启用<input type="checkbox" checked={report.settings.workspaceOverrides[session.workspaceId ?? session.projectId ?? session.id] !== false} disabled={busy} onChange={event => void change({ workspaceOverrides: { ...report.settings.workspaceOverrides, [session.workspaceId ?? session.projectId ?? session.id]: event.target.checked } })} /></label>
          <label>只读并行上限<select value={report.settings.maxParallelReadOperations} disabled={busy} onChange={event => void change({ maxParallelReadOperations: Number(event.target.value) })}>{[1, 2, 3, 4, 6, 8].map(value => <option key={value} value={value}>{value}</option>)}</select></label>
          <label>上下文预算（必需规范不裁剪）<input type="number" min={256} max={1000000} defaultValue={report.settings.contextBudgetTokens} key={report.settings.contextBudgetTokens} disabled={busy} onBlur={event => { const value = Number(event.target.value); if (value !== report.settings.contextBudgetTokens) void change({ contextBudgetTokens: value }); }} /></label>
          <label>日志保留天数<input type="number" min={1} max={365} defaultValue={report.settings.retainDays} key={`retain-${report.settings.retainDays}`} disabled={busy} onBlur={event => { const value = Number(event.target.value); if (value !== report.settings.retainDays) void change({ retainDays: value }); }} /></label>
          <button className="text-button" disabled={busy} onClick={() => void run(async () => { const settings = await api.performance!.reset(); setReport(current => current ? { ...current, settings } : current); })}>恢复默认策略</button><small>策略在下一轮生效；关闭后沿用原执行路径。</small>
        </details>}

        <div className="performance-index"><b>工作区索引</b><span>{index?.status ?? '检查中'} · {index?.fileCount ?? 0} 个文件</span>{index?.error && <small>{index.error}</small>}<button className="text-button" disabled={busy || !session.projectId} onClick={() => void run(() => api.performance!.rebuildIndex(session.id))}>重建索引</button></div>

        {trace && <>
          <dl><dt>本轮状态</dt><dd>{statusNames[trace.status]}</dd><dt>总耗时</dt><dd>{duration(trace.totalDurationMs)}</dd><dt>Runtime</dt><dd>{trace.runtimeKind}</dd><dt>复用</dt><dd>{trace.runtimeReuseHit === undefined ? '不可用' : trace.runtimeReuseHit ? '命中' : `未命中（${trace.runtimeReuseMissReason ?? '未知原因'}）`}</dd><dt>Provider</dt><dd>{trace.providerId ?? '不可用'}</dd><dt>模型 ID</dt><dd>{trace.modelId ?? '不可用'}</dd><dt>端点标识</dt><dd>{trace.endpoint ?? '不可用'}</dd><dt>Runtime 首个文本</dt><dd>{duration(trace.firstAssistantDeltaMs ?? trace.firstVisibleResponseMs)}</dd><dt>UI 首次渲染</dt><dd>{duration(trace.firstUiRenderMs)}</dd><dt>工具事件通知</dt><dd>{trace.toolEvents} 条（不等同于调用数）</dd><dt>重试错误通知</dt><dd>{trace.retryCount}</dd></dl>
          {trace.context && <>
            <p>上下文：约 {trace.context.estimatedTokens} Token（估算） · 必需 {trace.context.requiredEstimatedTokens ?? '不可用'} / 可选 {trace.context.optionalEstimatedTokens ?? '不可用'} · {trace.context.requiredOverBudget ? '必需上下文已超预算但未裁剪' : `预算 ${trace.context.budgetTokens}`} · 缓存 {trace.context.cacheStatus ?? '不可用'}{trace.context.stablePrefixCacheStatus ? ` · 稳定前缀 ${({ initial: '首次', hit: '命中', miss: '未命中' })[trace.context.stablePrefixCacheStatus]}` : ''} · 检索 {duration(trace.context.retrievalDurationMs)} · 组装 {duration(trace.context.buildDurationMs)} · 缓存查找 {duration(trace.context.cacheLookupDurationMs)} · 去重 {trace.context.deduplicatedCount} · 排除/裁剪 {trace.context.excluded?.length ?? trace.context.trimmedCount}</p>
            <p>来源数量：{Object.entries(trace.context.sourceCounts ?? {}).map(([source, count]) => `${contextSourceNames[source as ContextSourceType]} ${count}`).join(' · ') || '无可选来源'}</p>
            <details><summary>上下文来源详情（选中 {trace.context.selected?.length ?? 0} / 排除 {trace.context.excluded?.length ?? 0}）</summary>
              <ul>{trace.context.selected?.map((item, position) => <li key={`${item.sourceType}:${item.sourceId}:${position}`}><strong>{contextSourceNames[item.sourceType]} · {item.title}</strong> · {item.scope} · SHA256 {item.contentHash}{item.version ? ` · 版本 ${item.version}` : ''}{item.pluginHash ? ` · 插件 Hash ${item.pluginHash}` : ''}{item.path ? ` · ${item.path}${item.startLine ? `:${item.startLine}-${item.endLine}` : ''}` : ''} · 约 {item.estimatedTokens} Token · {item.reason}</li>)}</ul>
              {!!trace.context.excluded?.length && <ul>{trace.context.excluded.map((item, position) => <li key={`${item.sourceType}:${item.sourceId}:${position}`}>未选 {contextSourceNames[item.sourceType]} · {item.title} · {item.reason}</li>)}</ul>}
            </details>
          </>}
          {!!trace.loadedSkills?.length && <details><summary>本轮实际加载的 Skill（{trace.loadedSkills.length}）</summary><ul>{trace.loadedSkills.map(item => <li key={`${item.sourceId}:${item.contentHash}`}><strong>{item.title}</strong> · 版本 {item.version ?? '未知'} · Skill SHA256 {item.contentHash} · 插件 SHA256 {item.pluginHash ?? '未知'} · 约 {item.estimatedTokens} Token（估算）</li>)}</ul></details>}
          {!!trace.spans.length && <details><summary>底层阶段时间线（{trace.spans.length}）</summary><ol className="performance-timeline">{trace.spans.map(span => <li key={span.id}><strong>{stageNames[span.stage] ?? span.stage}</strong><span>{statusNames[span.status]} · {duration(span.durationMs)}</span><small>{span.operation}</small></li>)}</ol></details>}
        </>}

        <details><summary>当前不可采集的指标</summary><ul>{report?.unavailable.map(item => <li key={item}>{item}</li>)}</ul></details>
        <p>性能基线：{report?.baselineStatus === 'available' ? '可用' : '样本不足'}。已完成样本 {report?.sampleCount ?? 0}，同一运行配置至少需要 5 个样本。</p>
        {!!report?.summaries.length && <details><summary>运行配置统计</summary><ul>{report.summaries.map(summary => <li key={summary.key}>{summary.runtimeKind} · {summary.modelId ?? '未知模型'} · 样本 {summary.sampleCount} · 成功率 {(summary.successRate * 100).toFixed(1)}% · 总耗时中位数 {duration(summary.medianTotalDurationMs)} / P90 {duration(summary.p90TotalDurationMs)} · 首个响应中位数 {duration(summary.medianTimeToFirstTokenMs)}{summary.baselineStatus === 'insufficient_samples' ? ' · 样本不足' : ''}</li>)}</ul></details>}
        <details><summary>分级测试建议与真实证据</summary><p>仅采用当前项目验证器已登记的命令；建议均为“未执行”，须确认后运行。</p>
          <button className="text-button" disabled={busy || !session.projectId} onClick={() => void run(async () => setPlan(await api.performance!.testPlan(session.id)))}>按变更推荐测试</button>
          <button className="text-button" disabled={busy || !session.projectId} onClick={() => void run(async () => setPlan(await api.performance!.testPlan(session.id, true)))}>要求全量测试计划</button>
          {plan?.warnings.map((warning, i) => <p key={i}>{warning}</p>)}
          {plan?.entries.map(entry => <div className="performance-test" key={entry.command.id}><strong>{entry.command.name} · {entry.command.level}</strong><p>{entry.reason} · 未执行</p><code>{[entry.command.executable, ...entry.command.args].join(' ')}</code>{entry.selected && <button className="secondary-button" disabled={busy || session.status === 'running'} onClick={() => void run(async () => { await api.startVerification(session.id, entry.command.id as 'typecheck' | 'tests' | 'dotnet-tests'); })}>确认并运行{entry.command.name}</button>}</div>)}
          <button className="text-button" disabled={busy || !session.projectId} onClick={() => void run(async () => { const history = await api.listVerificationRuns(session.id); await api.copyText(history.length ? JSON.stringify(history, null, 2) : '未执行：当前会话没有平台采集的验证记录。'); })}>复制平台验证记录</button>
        </details>
        <div className="performance-actions"><button className="secondary-button" disabled={busy || !trace} onClick={() => void run(async () => api.copyText(await api.performance!.export(session.id)))}>复制脱敏性能数据</button><button className="secondary-button" disabled={busy} onClick={() => void run(async () => { const target = await api.performance!.exportDiagnostics(session.id); if (target) setError(`诊断文件已导出：${target}`); })}>导出诊断文件</button><button className="text-button" disabled={busy || trace?.status === 'running'} onClick={() => void run(() => api.performance!.clear(session.id))}>清理历史记录</button></div>
      </div>
    </details>
  </section>;
});
