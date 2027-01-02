import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AgentEvent, DesktopApi, FileDiff } from '../../../../../packages/domain/src';
import { buildFdeChangeBriefMarkdown, buildFdeEvidenceChecklist, evaluateFdeGuardrail, inferFdeEvidenceFromEvents, type FdeEvidenceItem } from '../../../../../packages/workspace/src/fde-guardrails';
import { Icon } from '../ui';

const STATUS_CYCLE: Array<FdeEvidenceItem['status']> = ['pending', 'pending_token', 'passed', 'failed'];
const STATUS_META: Record<FdeEvidenceItem['status'], { text: string; color: string }> = {
  passed: { text: '已通过', color: '#16a34a' },
  failed: { text: '未通过', color: '#dc2626' },
  pending_token: { text: '待补Token', color: '#d97706' },
  pending: { text: '待核对', color: '#64748b' },
};

export function FdeEvidenceStrip({
  api,
  sessionId,
  title,
  repoLabel,
  branch,
  diffs,
  sessionEvents = [],
  onNotice,
}: {
  api: DesktopApi;
  sessionId?: string;
  title: string;
  repoLabel: string;
  branch?: string;
  diffs: readonly FileDiff[];
  sessionEvents?: readonly AgentEvent[];
  onNotice: (text: string) => void;
}) {
  const [statuses, setStatuses] = useState<Partial<Record<FdeEvidenceItem['key'], FdeEvidenceItem['status']>>>({});
  const [details, setDetails] = useState<Partial<Record<FdeEvidenceItem['key'], string>>>({});
  const guardrail = useMemo(() => evaluateFdeGuardrail(diffs.map(d => d.path)), [diffs]);
  const [refreshTick, setRefreshTick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const inferred = useMemo(() => inferFdeEvidenceFromEvents(sessionEvents), [sessionEvents, refreshTick]);
  const effectiveCompileStatus = (statuses.compile && statuses.compile !== 'pending' && statuses.compile !== 'pending_token') ? statuses.compile : (inferred.compile?.status === 'pending_token' ? 'pending' : inferred.compile?.status ?? statuses.compile);
  const effectiveApiStatus = (statuses.api && statuses.api !== 'pending' && statuses.api !== 'pending_token') ? statuses.api : (inferred.api?.status ?? statuses.api);
  const effectiveDbStatus = (statuses.database && statuses.database !== 'pending' && statuses.database !== 'pending_token') ? statuses.database : (inferred.database?.status === 'pending_token' ? 'pending' : inferred.database?.status ?? statuses.database);
  const evidence = useMemo(() => buildFdeEvidenceChecklist({
    compileStatus: effectiveCompileStatus === 'pending_token' ? 'pending' : effectiveCompileStatus,
    compileDetail: (statuses.compile && statuses.compile !== 'pending' && statuses.compile !== 'pending_token') ? details.compile : (inferred.compile?.detail ?? details.compile),
    apiStatus: effectiveApiStatus,
    apiDetail: (statuses.api && statuses.api !== 'pending' && statuses.api !== 'pending_token') ? details.api : (inferred.api?.detail ?? details.api),
    dbStatus: effectiveDbStatus === 'pending_token' ? 'pending' : effectiveDbStatus,
    dbDetail: (statuses.database && statuses.database !== 'pending' && statuses.database !== 'pending_token') ? details.database : (inferred.database?.detail ?? details.database),
  }), [statuses, details, inferred, effectiveCompileStatus, effectiveApiStatus, effectiveDbStatus]);

  const loadSavedEvidence = useCallback(async (manual = false) => {
    if (!sessionId || !api.fde?.getEvidence) {
      setStatuses({});
      setDetails({});
      return;
    }
    if (manual) setRefreshing(true);
    try {
      const saved = await api.fde.getEvidence(sessionId);
      if (saved) {
        const nextStatuses: Partial<Record<FdeEvidenceItem['key'], FdeEvidenceItem['status']>> = {};
        const nextDetails: Partial<Record<FdeEvidenceItem['key'], string>> = {};
        for (const item of saved.evidence) {
          nextStatuses[item.key] = item.status;
          nextDetails[item.key] = item.detail;
        }
        setStatuses(nextStatuses);
        setDetails(nextDetails);
      }
      if (manual) {
        setRefreshTick(tick => tick + 1);
        onNotice('已重新核对黄灯快审三级证据状态。');
      }
    } catch {
      if (manual) onNotice('刷新黄灯快审状态失败，请稍后重试。');
    } finally {
      if (manual) setRefreshing(false);
    }
  }, [api, sessionId, onNotice]);

  useEffect(() => {
    void loadSavedEvidence(false);
  }, [loadSavedEvidence]);

  const badgeColor = guardrail.overallLevel === 'red' ? '#dc2626' : guardrail.overallLevel === 'yellow' ? '#d97706' : '#16a34a';
  const badgeText = guardrail.overallLevel === 'red' ? '🔴 红灯拦截' : guardrail.overallLevel === 'yellow' ? '🟡 黄灯快审' : '🟢 绿灯自助';

  function cycle(key: FdeEvidenceItem['key'], current: FdeEvidenceItem['status']) {
    const allowed = key === 'api' ? STATUS_CYCLE : STATUS_CYCLE.filter(s => s !== 'pending_token');
    const next = allowed[(allowed.indexOf(current) + 1) % allowed.length];
    const nextStatuses = { ...statuses, [key]: next };
    setStatuses(nextStatuses);
    if (sessionId && api.fde?.saveEvidence) {
      const nextEvidence = buildFdeEvidenceChecklist({
        compileStatus: nextStatuses.compile === 'pending_token' ? 'pending' : nextStatuses.compile,
        compileDetail: details.compile,
        apiStatus: nextStatuses.api,
        apiDetail: details.api,
        dbStatus: nextStatuses.database === 'pending_token' ? 'pending' : nextStatuses.database,
        dbDetail: details.database,
      });
      void api.fde.saveEvidence(sessionId, { evidence: nextEvidence }).catch(() => {});
    }
  }

  async function copyBrief() {
    const md = buildFdeChangeBriefMarkdown({ title, repoLabel, branch, guardrail, evidence });
    await api.copyText(md);
    onNotice('已复制人话变更说明书与三级证据清单（Markdown）。');
  }

  return <section aria-label="FDE 三级证据门槛与风险分级" style={{ border: `1px solid ${badgeColor}55`, borderRadius: 8, padding: '8px 10px', margin: '6px 8px', background: 'rgba(255,255,255,0.02)', fontSize: 11 }}>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginBottom: 6 }}>
      <span style={{ color: badgeColor, fontWeight: 600 }} title={guardrail.headline}>{badgeText}{diffs.length ? ` · ${diffs.length} 文件` : ''}</span>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
        <button type="button" className="text-button" style={{ fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 3 }} disabled={refreshing} onClick={() => void loadSavedEvidence(true)} title="重新从会话报告与已保存证据核对状态">
          {refreshing ? '刷新中' : '刷新'}
        </button>
        <button type="button" className="text-button" style={{ fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 3 }} onClick={() => void copyBrief()} title="复制人话变更说明书、对接说明与三级证据清单">
          <Icon name="copy" />变更说明书
        </button>
      </span>
    </div>
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 4 }}>
      {evidence.map(item => {
        const meta = STATUS_META[item.status];
        return <button key={item.key} type="button" onClick={() => cycle(item.key, item.status)} title={`${item.detail}（点击切换状态）`} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4, padding: '3px 6px', borderRadius: 5, border: '1px solid rgba(148,163,184,0.22)', background: 'rgba(15,23,42,0.35)', color: 'inherit', fontSize: 10.5, cursor: 'pointer', textAlign: 'left' }}>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.label}</span>
          <b style={{ color: meta.color, flexShrink: 0 }}>{meta.text}</b>
        </button>;
      })}
    </div>
  </section>;
}
