import { useState } from 'react';
import { diagnosticStages, type DiagnosticStage, type DiagnosticStageRun } from '../../../../packages/domain/src/diagnostic-stages';

const labels: Record<DiagnosticStage, string> = {
  intake: '受理', triage: '分诊', plan: '排查计划', collect_evidence: '现场证据',
  verify_hypothesis: '假设验证', resolve: '处理方案', knowledge: '案例沉淀',
};
const status: Record<DiagnosticStageRun['status'], string> = {
  pending: '待执行', running: '运行中', succeeded: '已完成', failed: '失败', cancelled: '已取消', stale: '待复核',
};
export function DiagnosticStageTimeline({ stages, disabled, capture, analyze }: {
  stages: DiagnosticStageRun[]; disabled: boolean;
  capture: (stage: DiagnosticStage, reason?: string) => void;
  analyze: (stage: 'triage' | 'plan') => void;
}) {
  const [skip, setSkip] = useState(false);
  const [reason, setReason] = useState('');
  return <section className="diagnostics-section diagnostic-stage-timeline" aria-label="诊断阶段">
    <header><strong>诊断阶段</strong></header>
    <ol>{diagnosticStages.map((stage, index) => {
      const run = stages.find(item => item.stage === stage);
      const ready = diagnosticStages.slice(0, index).every(prior => stages.some(item => item.stage === prior && item.status === 'succeeded'));
      const locked = disabled || !ready || stages.some(item => item.status === 'running');
      return <li key={stage}>
        <details>
          <summary>{labels[stage]} · <span className={run?.status === 'stale' ? 'diagnostic-stage-stale' : undefined}>{run?.skipReason ? '已跳过' : status[run?.status ?? 'pending']}</span></summary>
          {run && <p>修订 {run.revision} · {run.executedBy === 'ai' ? 'AI' : '人工'}{run.finishedAt ? ' · ' + Math.max(0, (Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000).toFixed(1) + ' 秒' : ''}</p>}
          {run?.errorSummary && <p>{run.errorSummary}</p>}
          {run?.skipReason && <p>{run.skipReason}</p>}
          {run?.sourceRefs.map(ref => <p key={ref.id}>{ref.title} · {ref.locator}</p>)}
        </details>
        {(stage === 'triage' || stage === 'plan') && <button className="diagnostics-secondary" disabled={locked} onClick={() => analyze(stage)}>{run ? '重跑本阶段' : '开始分析'}</button>}
        <button className="diagnostics-secondary" disabled={locked} onClick={() => capture(stage)}>{run ? '重新确认记录' : '确认已有记录'}</button>
        {stage === 'knowledge' && <button className="diagnostics-secondary" disabled={locked} onClick={() => setSkip(value => !value)}>跳过</button>}
      </li>;
    })}</ol>
    {skip && <form onSubmit={event => { event.preventDefault(); if (reason.trim()) capture('knowledge', reason.trim()); setSkip(false); }}>
      <label>跳过原因 <input maxLength={1000} value={reason} onChange={event => setReason(event.target.value)} /></label>
      <button className="diagnostics-secondary" disabled={disabled || !reason.trim()}>确认跳过</button>
    </form>}
  </section>;
}
