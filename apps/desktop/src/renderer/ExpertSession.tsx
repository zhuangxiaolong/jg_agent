import { memo, useEffect, useId, useRef, useState } from 'react';
import type { AgentEvent, Session } from '../../../../packages/domain/src';
import { formatLocalDateTime } from './message-timing';
import { ExpertAvatar } from './ExpertAvatar';
import { Icon } from './ui';
import type { ExpertProfile, ExpertRun, ExpertSelection } from '../../../../packages/domain/src/expert';
import { defaultExpertProfile } from '../../../../packages/domain/src/expert';
import './expert-session.css';

export const ExpertSession = memo(function ExpertSession({ session, running, latestExpert, settingsOpen, open }: {session:Session; running:boolean; latestExpert?:AgentEvent['expert']; settingsOpen:boolean; open:()=>void}) {
  const api = window.jinggong.experts;
  const panelId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const [profiles,setProfiles] = useState<ExpertProfile[]>([]);
  const [selection,setSelection] = useState<ExpertSelection>({profileId:'auto',scope:'auto'});
  const [runs,setRuns] = useState<ExpertRun[]>([]);
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  useEffect(()=>{
    if (!api || settingsOpen) return;
    let live = true;
    Promise.all([api.profiles(),api.session(session.id)]).then(([p,s])=>{
      if (live) {setProfiles(p); setSelection(s.selection); setRuns(s.runs); setError('');}
    }).catch(e=>{if (live) setError(String(e));});
    return ()=>{live=false;};
  },[api,session.id,session.status,running,settingsOpen]);
  async function select(next:ExpertSelection) {
    if (!api) return;
    setBusy(true);
    try {await api.select(session.id,next);setSelection(next);setError('');} catch(e){setError(String(e));} finally {setBusy(false);}
  }
  if (!api) return null;
  const scope = selection.scope === 'auto' ? session.manualKnowledgeScope && session.manualKnowledgeScope !== 'auto' ? session.manualKnowledgeScope : session.system : selection.scope;
  const automatic = selection.profileId === 'auto';
  const enabledProfiles = profiles.filter(profile => profile.enabled);
  const selected = enabledProfiles.find(profile => profile.id === selection.profileId);
  const displayedExpert = automatic
    ? latestExpert ?? defaultExpertProfile(profiles, session.workMode)
    : selected;
  const summaryName = displayedExpert?.name ?? (automatic ? '自动路由' : '普通 Agent');
  const summaryMode = automatic && latestExpert ? (running ? '自动路由 · 本轮专家' : '自动路由 · 最近回复') : '';
  return <div className="expert-session">
    <button className="expert-session-trigger" type="button" popoverTarget={panelId}
      aria-label={`专家角色：${summaryName}`} title={[summaryName, summaryMode].filter(Boolean).join(' · ')}>
      {displayedExpert ? <ExpertAvatar id={displayedExpert.id} size={18} /> : <Icon name="layers" />}
      <span>{summaryName}</span>
      <Icon name="chevron" className="expert-session-chevron" />
    </button>
    <div id={panelId} ref={panelRef} popover="auto" className="expert-session-popover" role="region" aria-label="会话专家">
      <header>
        <strong>会话专家</strong>
        <button className="expert-session-center" type="button" onClick={() => { panelRef.current?.hidePopover(); open(); }}>专家中心<Icon name="chevron" /></button>
      </header>
      <div className="expert-session-fields">
        <label>专家角色<select value={automatic || selected ? selection.profileId : 'off'} disabled={running || busy} onChange={e=>void select({...selection,profileId:e.target.value})}><option value="auto">自动路由</option><option value="off">普通 Agent</option>{enabledProfiles.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <label>产品知识范围<select value={selection.scope} disabled={running || busy} onChange={e=>void select({...selection,scope:e.target.value as ExpertSelection['scope']})}>{['auto','off','MES5','MES6','WMS','SRM','JMOM','PDA'].map(s=><option key={s} value={s}>{s === 'auto' ? '自动 · '+(scope ?? '未知') : s === 'off' ? '关闭手册' : s}</option>)}</select></label>
      </div>
      {error && <p className="expert-session-error" role="alert">{error}</p>}
      {runs.length > 0 && <section className="expert-session-history" aria-label="专家调用记录">
        <h4>调用记录</h4>
        {runs.map(run => <details key={run.id}>
          <summary><ExpertAvatar id={run.profileId} size={20} /> 本地时间 {formatLocalDateTime(run.createdAt)} · {run.name} · {run.status}</summary>
          <p>{run.router} → {run.name} v{run.version} · {run.reason} · {run.workflowId}</p>
          <p>{run.scope.join(' + ')} · {run.runtime} · {run.provider} · {run.model}</p>
          <code>{run.hash}</code>
          {run.error && <p>{run.error}</p>}
          <p>本轮检索及加载记录</p>
          <ul>{run.sources.map((s,i)=><li key={i}>{s.kind} · {s.label} {s.version} · <code>{s.hash.slice(0,12)}</code></li>)}</ul>
          <select aria-label="回答反馈" value={run.feedback?.rating ?? ''} onChange={async e=>{try {await api.feedback(session.id,run.id,{rating:e.target.value as '有帮助'|'无帮助'|'不准确'});setRuns((await api.session(session.id)).runs);} catch(e){setError(String(e));}}}><option value="" disabled>评价回答</option>{['有帮助','无帮助','不准确'].map(t=><option key={t}>{t}</option>)}</select>
          {run.feedback?.rating === '不准确' && <select aria-label="不准确原因" value={run.feedback.reason ?? ''} onChange={async e=>{try {await api.feedback(session.id,run.id,{rating:'不准确',reason:e.target.value});setRuns((await api.session(session.id)).runs);} catch(e){setError(String(e));}}}><option disabled value="">选择原因</option>{['知识引用错误','产品版本不匹配','业务理解错误','流程遗漏','代码建议错误','其他'].map(t=><option key={t}>{t}</option>)}</select>}
        </details>)}
      </section>}
    </div>
  </div>;
});
