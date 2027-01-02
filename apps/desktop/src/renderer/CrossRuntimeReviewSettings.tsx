import { useEffect, useMemo, useState } from 'react';
import type {
  CrossRuntimeReviewConfig,
  CrossRuntimeReviewRun,
  CrossRuntimeReviewRuntime,
} from '../../../../packages/domain/src/cross-runtime-workflow';
import type { DesktopApi, ProviderProfile } from '../../../../packages/domain/src';
import { defaultCrossRuntimeReviewConfig } from '../../../../packages/domain/src/cross-runtime-workflow';
import { resolveModelRuntime } from '../../../../packages/domain/src/runtime-compatibility';

const RUNTIME_LABELS: Record<CrossRuntimeReviewRuntime, string> = {
  codex: 'Codex Runtime',
  claude_agent_sdk: 'Claude Agent SDK',
  antigravity_sdk: 'Antigravity SDK (Gemini)',
};

export function CrossRuntimeReviewSettings({
  api,
  providers,
  pending,
  act,
}: {
  api: DesktopApi;
  providers: ProviderProfile[];
  pending: boolean;
  act: (work: () => Promise<unknown>, success?: string) => Promise<boolean>;
}) {
  const [config, setConfig] = useState<CrossRuntimeReviewConfig>(defaultCrossRuntimeReviewConfig());
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (!api.crossRuntimeReview) { setLoaded(true); return; }
    let cancelled = false;
    void api.crossRuntimeReview.getConfig()
      .then(value => { if (!cancelled) { setConfig(value); setLoaded(true); } })
      .catch(() => { if (!cancelled) setLoaded(true); });
    return () => { cancelled = true; };
  }, [api]);

  const selectedProvider = useMemo(
    () => providers.find(item => item.id === config.providerId),
    [providers, config.providerId],
  );

  const availableModels = useMemo(() => {
    if (!selectedProvider) return [];
    return selectedProvider.models;
  }, [selectedProvider]);

  const inferredRuntime = useMemo(() => {
    if (!selectedProvider || !config.model) return undefined;
    return resolveModelRuntime(selectedProvider, config.model);
  }, [selectedProvider, config.model]);

  if (!api.crossRuntimeReview) return null;

  const save = () => {
    void act(() => api.crossRuntimeReview!.saveConfig(config), '独立代码审查配置已保存。');
  };

  return (
    <section aria-label="独立代码审查（跨 Runtime）" className="general-card">
      <div className="general-card-header">
        <div className="general-card-title">
          <h4>独立代码审查（跨 Runtime）</h4>
          <p>支持单独配置审查中转站、Runtime（Codex / Claude / Gemini）与模型。P0 阶段仅做只读审查，不自动修改代码。</p>
        </div>
        <span className={`general-card-pill${config.enabled ? ' active' : ''}`}>
          {config.enabled ? '已启用' : '未启用'}
        </span>
      </div>
      <div className="general-card-toggles">
        <label className="general-toggle-tile">
          <input
            type="checkbox"
            checked={config.enabled}
            disabled={pending || !loaded}
            onChange={event => setConfig(prev => ({ ...prev, enabled: event.target.checked }))}
          />
          <span>启用跨 Runtime 独立审查</span>
        </label>
      </div>
      <div className="general-card-grid">
        <label className="general-card-field">
          审查中转站
          <select
            aria-label="审查中转站"
            disabled={pending || !loaded}
            value={config.providerId}
            onChange={event => {
              const nextId = event.target.value;
              const nextProvider = providers.find(item => item.id === nextId);
              setConfig(prev => ({
                ...prev,
                providerId: nextId,
                model: nextProvider?.models[0] ?? '',
                runtimeKind: undefined,
              }));
            }}
          >
            <option value="">请选择中转站</option>
            {providers.map(item => (
              <option key={item.id} value={item.id}>
                {item.name}{item.hasKey ? '' : '（未配 Key）'}
              </option>
            ))}
          </select>
        </label>
        <label className="general-card-field">
          审查模型
          <select
            aria-label="审查模型"
            disabled={pending || !loaded || !selectedProvider}
            value={config.model}
            onChange={event => setConfig(prev => ({ ...prev, model: event.target.value }))}
          >
            <option value="">请选择模型</option>
            {availableModels.map(model => (
              <option key={model} value={model}>{model}</option>
            ))}
          </select>
        </label>
        <label className="general-card-field">
          审查 Runtime
          <select
            aria-label="审查 Runtime"
            disabled={pending || !loaded}
            value={config.runtimeKind ?? ''}
            onChange={event => {
              const value = event.target.value;
              setConfig(prev => ({
                ...prev,
                runtimeKind: value ? value as CrossRuntimeReviewRuntime : undefined,
              }));
            }}
          >
            <option value="">
              按模型自动推断{inferredRuntime && inferredRuntime in RUNTIME_LABELS ? `（当前：${RUNTIME_LABELS[inferredRuntime as CrossRuntimeReviewRuntime]}）` : ''}
            </option>
            <option value="codex">{RUNTIME_LABELS.codex}</option>
            <option value="claude_agent_sdk">{RUNTIME_LABELS.claude_agent_sdk}</option>
            <option value="antigravity_sdk">{RUNTIME_LABELS.antigravity_sdk}</option>
          </select>
        </label>
        <label className="general-card-field">
          审查未完成时策略
          <select
            aria-label="审查未完成时策略"
            disabled={pending || !loaded}
            value={config.onReviewIncomplete}
            onChange={event => setConfig(prev => ({ ...prev, onReviewIncomplete: event.target.value as 'block_verified' | 'warn_only' }))}
          >
            <option value="block_verified">阻断标记为“已验证通过”</option>
            <option value="warn_only">仅提示告警</option>
          </select>
        </label>
      </div>
      <div className="general-card-footer">
        <p className="field-hint">
          {config.enabled && (!config.providerId || !config.model)
            ? '请选择可用的审查中转站与审查模型后再保存。'
            : '配置失效时审查状态将标记为阻塞，不会静默回退到开发会话模型。'}
        </p>
        <div className="general-card-footer-actions">
          <button type="button" className="primary-button" disabled={pending || !loaded} onClick={save}>
            保存独立审查配置
          </button>
        </div>
      </div>
    </section>
  );
}

export function reviewRunMarker(run?: CrossRuntimeReviewRun): { label: string; tone: 'reviewed' | 'warn' | 'running' | 'unreviewed' } {
  if (!run) return { label: '未复查', tone: 'unreviewed' };
  switch (run.status) {
    case 'running':
      return { label: '复查中', tone: 'running' };
    case 'completed':
      return run.result?.findings.length
        ? { label: `已复查（${run.result.findings.length} 项待处理）`, tone: 'warn' }
        : { label: '已复查（无发现）', tone: 'reviewed' };
    case 'skipped':
      return { label: '已跳过（无变更）', tone: 'reviewed' };
    case 'partial':
      return { label: '部分复查（未全覆盖）', tone: 'warn' };
    case 'blocked':
      return { label: '未复查（审查阻塞）', tone: 'unreviewed' };
    case 'failed':
      return { label: '未复查（审查失败）', tone: 'unreviewed' };
    case 'stale':
      return { label: '复查已过期', tone: 'warn' };
    case 'cancelled':
      return { label: '未复查（已取消）', tone: 'unreviewed' };
  }
}

export function CrossRuntimeReviewBadge({ run }: { run?: CrossRuntimeReviewRun }) {
  const { label, tone } = reviewRunMarker(run);
  return (
    <span className={`review-status-marker ${tone}`} title={run ? `${run.runtimeKind} / ${run.model}${run.sameAsDeveloper ? '（同模型复核）' : ''}` : '尚未执行跨 Runtime 独立复查'}>
      {label}{run ? ` · ${run.model}` : ''}{run?.sameAsDeveloper ? '（同模型）' : ''}
    </span>
  );
}

export function CrossRuntimeReviewStrip({
  api,
  sessionId,
  hasChanges,
  onError,
}: {
  api: DesktopApi;
  sessionId: string;
  hasChanges: boolean;
  onError?: (text: string) => void;
}) {
  const [runs, setRuns] = useState<CrossRuntimeReviewRun[]>([]);
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (!api.crossRuntimeReview || !sessionId) { setRuns([]); return; }
    let cancelled = false;
    void api.crossRuntimeReview.listRuns(sessionId)
      .then(list => { if (!cancelled) setRuns(list); })
      .catch(() => { if (!cancelled) setRuns([]); });
    const off = api.crossRuntimeReview.onUpdated(run => {
      if (run.sessionId !== sessionId) return;
      setRuns(prev => {
        const idx = prev.findIndex(item => item.id === run.id);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = run;
          return next;
        }
        return [run, ...prev];
      });
    });
    return () => { cancelled = true; off(); };
  }, [api, sessionId]);

  if (!api.crossRuntimeReview) return null;
  const latest = runs[0];
  const marker = reviewRunMarker(latest);
  const isRunning = latest?.status === 'running';
  const coverage = latest?.result?.coverageSummary;
  const findings = latest?.result?.findings ?? [];

  const start = async () => {
    setBusy(true);
    try {
      await api.crossRuntimeReview!.startReview(sessionId);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    setBusy(true);
    try {
      await api.crossRuntimeReview!.cancelReview(sessionId);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`cross-review-strip ${marker.tone}`} aria-label="独立代码复查状态">
      <div className="cross-review-strip-main">
        <span className={`review-status-marker ${marker.tone}`}>{marker.label}</span>
        <span className="cross-review-strip-meta">
          {latest
            ? `${latest.runtimeKind} / ${latest.model}${coverage ? ` · 覆盖 ${coverage.coveredCount}/${coverage.expectedCount}` : ''}`
            : '不阻断 Git 提交'}
        </span>
        <div className="cross-review-strip-actions">
          {(findings.length > 0 || latest?.error || latest?.result?.summary || (coverage?.missingFiles.length ?? 0) > 0) && (
            <button type="button" className="secondary-button" onClick={() => setExpanded(value => !value)}>
              {expanded ? '收起' : '详情'}
            </button>
          )}
          {isRunning ? (
            <button type="button" className="secondary-button" disabled={busy} onClick={() => { void cancel(); }}>取消</button>
          ) : (
            <button type="button" className="secondary-button" disabled={busy || !hasChanges} onClick={() => { void start(); }} title={hasChanges ? '发起跨 Runtime 独立只读复查' : '当前无变更文件'}>
              {latest ? '重新复查' : '发起复查'}
            </button>
          )}
        </div>
      </div>
      {expanded && latest && (
        <div className="cross-review-strip-detail">
          {latest.error && <p className="cross-review-error">{latest.error}</p>}
          {latest.result?.summary && <p>{latest.result.summary}</p>}
          {coverage && coverage.missingFiles.length > 0 && (
            <p className="cross-review-missing">未覆盖文件：{coverage.missingFiles.slice(0, 8).join('、')}{coverage.missingFiles.length > 8 ? ` 等 ${coverage.missingFiles.length} 个` : ''}</p>
          )}
          {findings.length > 0 && (
            <ul className="cross-review-findings">
              {findings.map(item => (
                <li key={item.id}>
                  <strong>[{item.severity.toUpperCase()}] {item.title}</strong>
                  <span>{item.evidence.map(ev => `${ev.path}${ev.lineStart ? `:${ev.lineStart}-${ev.lineEnd ?? ev.lineStart}` : ''}`).join(', ')}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
