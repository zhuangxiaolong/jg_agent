import { useEffect, useState, type FormEvent } from 'react';
import type { DeliveryTaskProject, DesktopApi, ReasoningEffort, RuntimeKind, SessionStatus, SettingsSnapshot } from '../../../../packages/domain/src';
import { deliveryScheduleNotificationLabels, deliveryScheduleNotificationModes, deliveryScheduleRuntimes, isDeliveryScheduleRuntime, resolveDeliveryScheduleNotificationMode, type DeliveryScheduleInput, type DeliveryScheduleNotificationMode, type DeliveryScheduleRunView, type DeliveryScheduleRuntime, type DeliveryScheduleTime, type DeliveryScheduleView } from '../../../../packages/domain/src/delivery-schedules';
import { Icon } from './ui';
import { reasoningLabels } from './branding';
import { formatProviderModelLabel, sessionProviderChoices } from './session-runtime-selection';
import './delivery-schedules.css';

const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const runtimes: Record<DeliveryScheduleRuntime, string> = {
  claude_agent_sdk: 'Claude Runtime', codex: 'Codex Runtime',
};
const statuses: Record<SessionStatus | 'starting', string> = {
  idle: '待开始', starting: '正在启动', running: '运行中', 'waiting-approval': '等待审批',
  completed: '已完成', failed: '失败', interrupted: '已中断',
};
const formatDateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

function scheduleLabel(schedule: DeliveryScheduleTime): string {
  if (schedule.frequency === 'once') return `一次性 · ${schedule.dateTime.replace('T', ' ')}`;
  return `${schedule.frequency === 'daily' ? '每天' : `每周${weekdays[schedule.weekday].slice(-1)}`} ${schedule.time}`;
}

const triggerLabels = { scheduled: '定时触发', manual: '手动触发' } as const;

export type DeliverySchedulesTab = 'tasks' | 'runs';

function formatDuration(startedAt: string, finishedAt?: string): string | undefined {
  if (!finishedAt) return undefined;
  const ms = Date.parse(finishedAt) - Date.parse(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes ? `${hours} 小时 ${remMinutes} 分` : `${hours} 小时`;
}

interface Props {
  api: DesktopApi;
  projects: DeliveryTaskProject[];
  settings: SettingsSnapshot | undefined;
  defaultRuntime: RuntimeKind;
  activeTab?: DeliverySchedulesTab;
  onTabChange?: (tab: DeliverySchedulesTab) => void;
  onOpenSession: (id: string) => Promise<void>;
}

interface Draft {
  id?: string;
  name: string;
  prompt: string;
  projectId: string;
  providerId: string;
  model: string;
  reasoningEffort: ReasoningEffort | '';
  runtimeKind: DeliveryScheduleRuntime | '';
  notificationMode: DeliveryScheduleNotificationMode;
  frequency: DeliveryScheduleTime['frequency'];
  dateTime: string;
  time: string;
  weekday: number;
}

export function DeliverySchedulesPage({ api, projects, settings, defaultRuntime, activeTab, onTabChange, onOpenSession }: Props) {
  const [tasks, setTasks] = useState<DeliveryScheduleView[]>();
  const [runs, setRuns] = useState<DeliveryScheduleRunView[]>();
  const [internalTab, setInternalTab] = useState<DeliverySchedulesTab>('tasks');
  const [runScheduleFilter, setRunScheduleFilter] = useState('all');
  const [runStatusFilter, setRunStatusFilter] = useState('all');
  const [draft, setDraft] = useState<Draft>();
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [reload, setReload] = useState(0);
  const tab = activeTab ?? internalTab;
  const setTab = (next: DeliverySchedulesTab) => {
    if (onTabChange) onTabChange(next);
    else setInternalTab(next);
  };
  const providerOptions = draft?.runtimeKind ? sessionProviderChoices(settings).map(provider => {
    const models = provider.models.filter(model => model.enabled);
    return { id: provider.id, name: provider.name, models, reason: !provider.hasKey ? '未配置密钥' : models.length ? '' : '无兼容模型' };
  }) : [];
  const selectedProvider = providerOptions.find(provider => provider.id === draft?.providerId);
  const providerValid = !draft?.providerId || (!!selectedProvider && !selectedProvider.reason);
  const modelOptions = selectedProvider?.models ?? [];
  const modelValid = !draft?.model || modelOptions.some(model => model.id === draft.model);

  useEffect(() => {
    let active = true;
    let version = 0;
    const load = () => {
      const request = ++version;
      void Promise.all([api.deliverySchedules.list(), api.deliverySchedules.listRuns()]).then(([nextTasks, nextRuns]) => {
        if (active && request === version) {
          setTasks(nextTasks);
          setRuns(nextRuns);
          setLoadError('');
        }
      }).catch(error => {
        if (active && request === version) setLoadError(error instanceof Error ? error.message : String(error));
      });
    };
    const off = api.deliverySchedules.onChanged(load);
    const offEvent = api.onEvent(event => {
      if (event.type === 'status' && event.text in statuses) load();
    });
    load();
    return () => { active = false; off(); offEvent(); };
  }, [api, reload]);

  function edit(task?: DeliveryScheduleView) {
    const schedule = task?.schedule;
    const runtime = task?.runtimeKind ?? defaultRuntime;
    const runtimeKind = isDeliveryScheduleRuntime(runtime) ? runtime : task ? '' : 'claude_agent_sdk';
    setActionError('');
    setDraft({
      id: task?.id, name: task?.name ?? '', prompt: task?.prompt ?? '', projectId: task?.deliveryProjectId ?? '',
      runtimeKind, notificationMode: resolveDeliveryScheduleNotificationMode(task?.notificationMode), providerId: task?.providerId ?? '', frequency: schedule?.frequency ?? 'daily',
      model: task?.model ?? '', reasoningEffort: task?.reasoningEffort ?? '',
      dateTime: schedule?.frequency === 'once' ? schedule.dateTime : '',
      time: schedule && schedule.frequency !== 'once' ? schedule.time : '09:00',
      weekday: schedule?.frequency === 'weekly' ? schedule.weekday : 1,
    });
  }

  async function act(action: () => Promise<void>) {
    setBusy(true);
    setActionError('');
    try { await action(); }
    catch (error) { setActionError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || !draft.runtimeKind || !providerValid || !modelValid || busy) return;
    const schedule: DeliveryScheduleTime = draft.frequency === 'once'
      ? { frequency: 'once', dateTime: draft.dateTime }
      : draft.frequency === 'daily'
        ? { frequency: 'daily', time: draft.time }
        : { frequency: 'weekly', time: draft.time, weekday: draft.weekday };
    const input: DeliveryScheduleInput = {
      name: draft.name, prompt: draft.prompt, deliveryProjectId: draft.projectId || undefined, runtimeKind: draft.runtimeKind, notificationMode: draft.notificationMode, schedule,
      providerId: draft.providerId || undefined, model: draft.model || undefined, reasoningEffort: draft.reasoningEffort || undefined,
    };
    void act(async () => {
      await api.deliverySchedules.save(input, draft.id);
      setDraft(undefined);
    });
  }

  const runScheduleOptions = (() => {
    const options = new Map<string, string>();
    for (const task of tasks ?? []) options.set(task.id, task.name);
    for (const run of runs ?? []) {
      if (!options.has(run.scheduleId)) options.set(run.scheduleId, `${run.scheduleName}${run.scheduleId.startsWith('legacy:') ? '（历史记录）' : '（已删除）'}`);
    }
    return [...options.entries()];
  })();

  const filteredRuns = (runs ?? []).filter(run => {
    if (runScheduleFilter !== 'all' && run.scheduleId !== runScheduleFilter) return false;
    if (runStatusFilter === 'active') return ['starting', 'running', 'waiting-approval'].includes(run.status);
    if (runStatusFilter !== 'all' && run.status !== runStatusFilter) return false;
    return true;
  });

  function openRunsForTask(taskId: string) {
    setRunScheduleFilter(taskId);
    setRunStatusFilter('all');
    setTab('runs');
  }

  return <div className="task-workbench delivery-schedules">
    <header className="task-workbench-header">
      <div><h1>定时任务</h1><span>按本机时间执行。运行记录独立展示，不混入普通会话列表。</span></div>
      <button type="button" className="primary-button" disabled={busy || !!draft} onClick={() => { setTab('tasks'); edit(); }}><Icon name="plus" />新建定时任务</button>
    </header>
    <div className="delivery-schedule-tabs" role="tablist" aria-label="定时任务视图">
      <button type="button" role="tab" aria-selected={tab === 'tasks'} className={tab === 'tasks' ? 'active' : ''} onClick={() => setTab('tasks')}>任务列表{tasks ? ` (${tasks.length})` : ''}</button>
      <button type="button" role="tab" aria-selected={tab === 'runs'} className={tab === 'runs' ? 'active' : ''} onClick={() => setTab('runs')}>运行记录{runs ? ` (${runs.length})` : ''}</button>
    </div>
    {loadError && <div className="form-error" role="alert">{loadError}<button type="button" className="text-button" onClick={() => setReload(current => current + 1)}>重新加载</button></div>}
    {actionError && <div className="form-error" role="alert">{actionError}</div>}
    {tab === 'tasks' && <>
    {draft && <form className="delivery-schedule-form" onSubmit={save} aria-label={draft.id ? '编辑定时任务' : '新建定时任务'}>
      <h2>{draft.id ? '编辑任务' : '新建任务'}</h2>
      <fieldset disabled={busy}>
        <label className="schedule-field-wide">任务名称<input required autoFocus maxLength={100} value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
        <label className="schedule-field-wide">任务指令<textarea required maxLength={50000} rows={4} value={draft.prompt} onChange={event => setDraft({ ...draft, prompt: event.target.value })} /></label>
        <label htmlFor="delivery-schedule-project"><span>交付项目</span><select id="delivery-schedule-project" aria-label="交付项目" value={draft.projectId} onChange={event => setDraft({ ...draft, projectId: event.target.value })}>
          <option value="">未归属项目</option>
          {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select></label>
        <label><span>运行引擎</span><select aria-label="运行引擎" required value={draft.runtimeKind} onChange={event => setDraft({ ...draft, runtimeKind: event.target.value as DeliveryScheduleRuntime })}>
          {!draft.runtimeKind && <option value="" disabled>请选择运行引擎</option>}
          {deliveryScheduleRuntimes.map(id => <option key={id} value={id}>{runtimes[id]}</option>)}
        </select></label>
        <label><span>中转站</span><select aria-label="中转站" value={draft.providerId} disabled={!draft.runtimeKind} onChange={event => setDraft({ ...draft, providerId: event.target.value, model: '' })}>
          <option value="">跟随会话默认</option>
          {draft.providerId && !selectedProvider && <option value={draft.providerId} disabled>原中转站已删除</option>}
          {providerOptions.map(provider => <option key={provider.id} value={provider.id} disabled={!!provider.reason}>{provider.name}{provider.reason ? `（${provider.reason}）` : ''}</option>)}
        </select></label>
        <label><span>模型</span><select aria-label="模型" value={draft.model} disabled={!selectedProvider || !providerValid} onChange={event => setDraft({ ...draft, model: event.target.value })}>
          <option value="">{draft.providerId ? '自动选择' : '跟随会话默认'}</option>
          {!modelValid && <option value={draft.model} disabled>{draft.model}（不可用）</option>}
          {modelOptions.map(model => <option key={model.id} value={model.id}>{formatProviderModelLabel(model.id, model.name)}</option>)}
        </select></label>
        <label><span>推理强度</span><select aria-label="推理强度" value={draft.reasoningEffort} disabled={!draft.runtimeKind} onChange={event => setDraft({ ...draft, reasoningEffort: event.target.value as Draft['reasoningEffort'] })}>
          <option value="">跟随会话默认</option>
          {Object.entries(reasoningLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <label><span>消息提示</span><select aria-label="消息提示" value={draft.notificationMode} onChange={event => setDraft({ ...draft, notificationMode: event.target.value as DeliveryScheduleNotificationMode })}>
          {deliveryScheduleNotificationModes.map(id => <option key={id} value={id}>{deliveryScheduleNotificationLabels[id]}</option>)}
        </select></label>
        <label><span>执行频率</span><select aria-label="执行频率" value={draft.frequency} onChange={event => setDraft({ ...draft, frequency: event.target.value as Draft['frequency'] })}>
          <option value="once">一次性</option><option value="daily">每天</option><option value="weekly">每周</option>
        </select></label>
        {draft.frequency === 'weekly' && <label><span>执行星期</span><select aria-label="执行星期" value={draft.weekday} onChange={event => setDraft({ ...draft, weekday: Number(event.target.value) })}>
          {weekdays.map((weekday, index) => <option key={weekday} value={index}>{weekday}</option>)}
        </select></label>}
        {draft.frequency === 'once'
          ? <label>执行日期和时间<input type="datetime-local" required value={draft.dateTime} onChange={event => setDraft({ ...draft, dateTime: event.target.value })} /></label>
          : <label>执行时间<input type="time" required value={draft.time} onChange={event => setDraft({ ...draft, time: event.target.value })} /></label>}
      </fieldset>
      <div className="task-workbench-actions">
        <button type="button" className="secondary-button" disabled={busy} onClick={() => { setDraft(undefined); setActionError(''); }}>取消</button>
        <button type="submit" className="primary-button" disabled={busy || !draft.name.trim() || !draft.prompt.trim() || !draft.runtimeKind || !providerValid || !modelValid}>保存任务</button>
      </div>
    </form>}
    {!tasks && !loadError && <p role="status">正在读取定时任务…</p>}
    {tasks?.length === 0 && !draft && <div className="task-workbench-empty"><strong>暂无定时任务</strong><span>新建任务后，执行结果将保存在“运行记录”列表中，不混入普通会话列表。</span></div>}
    {tasks?.map(task => {
      const active = task.runStatus && ['starting', 'running', 'waiting-approval'].includes(task.runStatus);
      const project = projects.find(item => item.id === task.deliveryProjectId);
      const runtimeLabel = isDeliveryScheduleRuntime(task.runtimeKind) ? runtimes[task.runtimeKind] : undefined;
      const provider = settings?.providers.find(item => item.id === task.providerId);
      const providerLabel = task.providerId ? provider?.name ?? '中转站已删除' : '跟随会话默认';
      const modelLabel = task.model ? formatProviderModelLabel(task.model, provider?.modelCatalog?.find(item => item.id === task.model)?.name) : undefined;
      const reasoningLabel = task.reasoningEffort ? `推理 ${reasoningLabels[task.reasoningEffort]}` : undefined;
      const notificationLabel = deliveryScheduleNotificationLabels[resolveDeliveryScheduleNotificationMode(task.notificationMode)];
      const scheduleStatus = task.enabled ? '已启用' : '已停用';
      return <article className="delivery-schedule-card" key={task.id}>
        <header>
          <div><h2>{task.name}</h2><p>{[scheduleLabel(task.schedule), notificationLabel, project?.name ?? '未归属项目', runtimeLabel ?? '请编辑任务并重新选择运行引擎', providerLabel, modelLabel, reasoningLabel].filter(Boolean).join(' · ')}</p></div>
          <span className={task.enabled ? 'delivery-schedule-enabled' : ''}>{scheduleStatus}</span>
        </header>
        <p className="delivery-schedule-prompt">{task.prompt}</p>
        <dl>
          <div><dt>下次执行</dt><dd>{task.nextRunAt ? formatDateTime.format(new Date(task.nextRunAt)) : '—'}</dd></div>
          <div><dt>最近执行</dt><dd>{task.lastRun && task.runStatus ? `${formatDateTime.format(new Date(task.lastRun.startedAt))} · ${statuses[task.runStatus]}` : '尚未执行'}</dd></div>
        </dl>
        {task.lastRun?.error && <p className="form-error">{task.lastRun.error}</p>}
        <div className="task-workbench-actions">
          {task.resultSessionId && task.runStatus !== 'starting' && <button type="button" className="primary-button" disabled={busy} onClick={() => void act(() => onOpenSession(task.resultSessionId!))}>打开执行记录</button>}
          <button type="button" className="secondary-button" disabled={busy || !!draft} onClick={() => openRunsForTask(task.id)}>运行记录</button>
          <button type="button" className="secondary-button" disabled={busy || !!draft || !!active || !runtimeLabel} onClick={() => void act(() => api.deliverySchedules.runNow(task.id))}>立即运行</button>
          <button type="button" className="secondary-button" disabled={busy || !!draft} onClick={() => edit(task)}>编辑</button>
          <button type="button" className="secondary-button" disabled={busy || !!draft || !runtimeLabel} onClick={() => void act(() => api.deliverySchedules.setEnabled(task.id, !task.enabled))}>{task.enabled ? '暂停' : '启用'}</button>
          <button type="button" className="text-button" disabled={busy || !!draft || !!active} onClick={() => {
            if (window.confirm(`删除定时任务“${task.name}”？已有运行记录会保留。`)) void act(() => api.deliverySchedules.remove(task.id));
          }}>删除</button>
        </div>
      </article>;
    })}
    </>}
    {tab === 'runs' && <section className="delivery-schedule-runs" role="tabpanel" aria-label="定时任务运行记录">
      <div className="delivery-schedule-run-filters">
        <label><span>任务</span><select aria-label="筛选定时任务" value={runScheduleFilter} onChange={event => setRunScheduleFilter(event.target.value)}>
          <option value="all">全部任务</option>
          {runScheduleOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        <label><span>状态</span><select aria-label="筛选运行状态" value={runStatusFilter} onChange={event => setRunStatusFilter(event.target.value)}>
          <option value="all">全部状态</option>
          <option value="active">执行中</option>
          <option value="completed">已完成</option>
          <option value="failed">失败</option>
          <option value="interrupted">已中断</option>
        </select></label>
        <button type="button" className="secondary-button" disabled={busy} onClick={() => setReload(current => current + 1)}><Icon name="refresh" />刷新</button>
      </div>
      {!runs && !loadError && <p role="status">正在读取运行记录…</p>}
      {runs && filteredRuns.length === 0 && <div className="task-workbench-empty"><strong>暂无运行记录</strong><span>{runs.length ? '当前筛选条件下没有匹配的运行记录。' : '定时任务到点触发或点击“立即运行”后，记录会显示在这里。'}</span></div>}
      {filteredRuns.length > 0 && <div className="delivery-schedule-run-list" role="list" aria-label="运行记录列表">
        {filteredRuns.map(run => {
          const project = projects.find(item => item.id === run.deliveryProjectId);
          const runtimeLabel = isDeliveryScheduleRuntime(run.runtimeKind) ? runtimes[run.runtimeKind] : run.runtimeKind;
          const provider = settings?.providers.find(item => item.id === run.providerId);
          const providerLabel = run.providerId ? provider?.name ?? '中转站已删除' : '跟随会话默认';
          const modelLabel = run.model ? formatProviderModelLabel(run.model, provider?.modelCatalog?.find(item => item.id === run.model)?.name) : undefined;
          const reasoningLabel = run.reasoningEffort ? `推理 ${reasoningLabels[run.reasoningEffort]}` : undefined;
          const duration = formatDuration(run.startedAt, run.finishedAt);
          return <article className="delivery-schedule-run-card" role="listitem" key={run.id}>
            <header>
              <div className="delivery-schedule-run-title">
                <h2>{run.scheduleName}</h2>
                <span className="delivery-schedule-trigger">{triggerLabels[run.trigger]}</span>
              </div>
              <span className={`delivery-schedule-status status-${run.status}`}>{statuses[run.status]}</span>
            </header>
            <p className="delivery-schedule-run-meta">{[project?.name ?? '未归属项目', runtimeLabel, providerLabel, modelLabel, reasoningLabel].filter(Boolean).join(' · ')}</p>
            <dl>
              <div><dt>开始时间</dt><dd>{formatDateTime.format(new Date(run.startedAt))}</dd></div>
              {run.finishedAt && <div><dt>结束时间</dt><dd>{formatDateTime.format(new Date(run.finishedAt))}</dd></div>}
              {duration && <div><dt>耗时</dt><dd>{duration}</dd></div>}
            </dl>
            {run.error && <p className="form-error">{run.error}</p>}
            <div className="task-workbench-actions">
              {run.resultSessionId && run.status !== 'starting' && <button type="button" className="primary-button" disabled={busy} onClick={() => void act(() => onOpenSession(run.resultSessionId!))}>打开执行详情</button>}
              {run.sessionDeleted && <span className="delivery-schedule-muted">执行会话已删除</span>}
              {run.status === 'starting' && <span className="delivery-schedule-muted">正在启动执行…</span>}
            </div>
          </article>;
        })}
      </div>}
    </section>}
  </div>;
}
