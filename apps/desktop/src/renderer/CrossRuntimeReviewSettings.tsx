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
    <section aria-label="独立代码审查（跨 Runtime）" className="settings-form">
      <div className="section-heading">
        <div>
          <h3>独立代码审查（跨 Runtime）</h3>
          <p>支持为代码审查单独配置中转站、Runtime（Codex / Claude / Gemini）与模型。P0 阶段为只读审查，不自动修改代码。</p>
        </div>
      </div>
      <label className="checkbox-row">
        <input
          type="checkbox"
          checked={config.enabled}
          disabled={pending || !loaded}
          onChange={event => setConfig(prev => ({ ...prev, enabled: event.target.checked }))}
        />
        启用跨 Runtime 独立审查
      </label>
      <label>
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
      <label>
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
      <label>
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
      <label>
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
      <button type="button" className="primary-button" disabled={pending || !loaded} onClick={save}>
        保存独立审查配置
      </button>
    </section>
  );
}

export function CrossRuntimeReviewBadge({ run }: { run: CrossRuntimeReviewRun }) {
  const label = {
    running: '审查中',
    completed: run.result?.findings.length ? `审查完成（${run.result.findings.length} 项）` : '审查通过（无发现）',
    partial: '部分审查',
    blocked: '审查阻塞',
    failed: '审查失败',
    stale: '快照已过期',
    cancelled: '已取消',
  }[run.status];
  return (
    <span className="runtime-position">
      {label} · {run.runtimeKind} / {run.model}{run.sameAsDeveloper ? '（同模型复核）' : ''}
    </span>
  );
}
