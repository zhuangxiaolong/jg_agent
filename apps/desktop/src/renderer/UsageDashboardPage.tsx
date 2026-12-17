import { useCallback, useEffect, useState } from 'react';
import type { UsageApi, UsageDashboardRuntimeKind, UsageDashboardSummary, UsageSettings, UsageTimeRange } from '../../../../packages/domain/src/usage';
import { Icon } from './ui';
import {
  DonutDistributionChart,
  formatCompactTokens,
  formatCurrency,
  formatDurationMs,
  ModelHealthTimeline,
  SparklineChart,
  UsageHeatmap,
} from './components/usage/UsageCharts';
import { UsageEventsTab } from './components/usage/UsageEventsTab';
import { UsagePricingTab } from './components/usage/UsagePricingTab';
import { UsageQuotaTab } from './components/usage/UsageQuotaTab';
import { UsageSettingsTab } from './components/usage/UsageSettingsTab';
import './usage-dashboard.css';

type DashboardTab = 'overview' | 'requests' | 'errors' | 'quota' | 'pricing' | 'settings';

const TABS: Array<{ id: DashboardTab; label: string }> = [
  { id: 'overview', label: '概览' },
  { id: 'requests', label: '请求事件' },
  { id: 'errors', label: '错误事件' },
  { id: 'quota', label: '额度' },
  { id: 'pricing', label: '价格' },
  { id: 'settings', label: '设置' },
];

const RANGES: Array<{ id: UsageTimeRange; label: string }> = [
  { id: 'cycle', label: '本周期用量' },
  { id: 'today', label: '今日' },
  { id: '7d', label: '最近 7 天' },
  { id: '30d', label: '最近 30 天' },
  { id: 'all', label: '全部历史' },
];

const RUNTIME_ACCENTS: Record<UsageDashboardRuntimeKind, string> = {
  antigravity_sdk: '#4e8cf7',
  claude_agent_sdk: '#e5a93c',
  codex: '#45b97c',
};

export function UsageDashboardPage({
  api,
  onOpenSession,
}: {
  api: UsageApi;
  onOpenSession?: (sessionId: string) => void;
}) {
  const [tab, setTab] = useState<DashboardTab>('overview');
  const [range, setRange] = useState<UsageTimeRange>('7d');
  const [runtimeKind, setRuntimeKind] = useState<UsageDashboardRuntimeKind | 'all'>('all');
  const [model, setModel] = useState<string>('all');
  const [heatmapMetric, setHeatmapMetric] = useState<'tokens' | 'requests' | 'cost'>('tokens');
  const [summary, setSummary] = useState<UsageDashboardSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const next = await api.dashboard({
        range,
        runtimeKind,
        model: model === 'all' ? undefined : model,
      });
      setSummary(next);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setLoading(false);
    }
  }, [api, range, runtimeKind, model]);

  useEffect(() => {
    void loadDashboard();
  }, [loadDashboard, refreshTick]);

  async function handleSaveSettings(next: UsageSettings) {
    await api.saveSettings(next);
    setRefreshTick(tick => tick + 1);
  }

  const currency = summary?.currency ?? 'CNY';
  const kpi = summary?.kpi;
  const quotaAlert = summary?.quotas.find(item => item.status === 'exceeded' || item.status === 'warning');

  return (
    <div className="usage-dashboard" aria-label="用量看板">
      <header className="usage-dash-header">
        <div className="usage-dash-title">
          <span className="usage-dash-badge"><Icon name="chart" /></span>
          <div>
            <h2>用量看板</h2>
            <span className="usage-dash-subtitle">全 Runtime 本地聚合统计 · 零阻塞异步采集</span>
          </div>
        </div>
        <nav className="usage-dash-tabs" role="tablist" aria-label="用量看板分类">
          {TABS.map(item => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className={tab === item.id ? 'active' : ''}
              onClick={() => setTab(item.id)}
            >
              {item.label}
            </button>
          ))}
          <button
            type="button"
            className={`icon-button ${loading ? 'spinning' : ''}`}
            title="刷新数据"
            aria-label="刷新用量数据"
            onClick={() => setRefreshTick(tick => tick + 1)}
          >
            <Icon name="refresh" />
          </button>
        </nav>
      </header>

      {error && <div className="usage-alert error" role="alert">{error}</div>}
      {quotaAlert && (
        <div className={`usage-alert ${quotaAlert.status === 'exceeded' ? 'error' : 'warning'}`} role="status">
          <span>
            {quotaAlert.label}{quotaAlert.status === 'exceeded' ? '已超过配置上限' : '已达到预警阈值'}：
            当前费用 {formatCurrency(quotaAlert.usedCost, currency)}，Token {formatCompactTokens(quotaAlert.usedTokens)}。
          </span>
          <button type="button" className="usage-link-btn" onClick={() => setTab('quota')}>查看额度</button>
        </div>
      )}

      <div className="usage-dash-toolbar">
        <div className="usage-toolbar-left">
          <select aria-label="时间范围" value={range} onChange={e => setRange(e.target.value as UsageTimeRange)}>
            {RANGES.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
          <span className="usage-period-caption">{summary?.periodLabel ?? '加载中…'}</span>
        </div>
        {tab === 'overview' && summary && (
          <div className="usage-toolbar-right">
            {runtimeKind !== 'all' && (
              <button type="button" className="usage-link-btn" onClick={() => setRuntimeKind('all')}>显示全部 Runtime</button>
            )}
            <select aria-label="按模型过滤" value={model} onChange={e => setModel(e.target.value)}>
              <option value="all">全部模型</option>
              {summary.availableModels.map(item => <option key={item} value={item}>{item}</option>)}
            </select>
          </div>
        )}
      </div>

      <div className="usage-dash-body">
        {tab === 'overview' && summary && kpi && (
          <>
            <section className="usage-runtime-section" aria-label="Runtime 使用概览">
              <div className="usage-runtime-grid">
                {summary.runtimeSummaries.map(item => {
                  const active = runtimeKind === item.runtimeKind;
                  const accent = RUNTIME_ACCENTS[item.runtimeKind];
                  return (
                    <button
                      key={item.runtimeKind}
                      type="button"
                      className={`usage-runtime-card ${active ? 'active' : ''}`}
                      aria-pressed={active}
                      onClick={() => setRuntimeKind(prev => (prev === item.runtimeKind ? 'all' : item.runtimeKind))}
                    >
                      <div className="usage-runtime-card-head">
                        <span className="usage-runtime-name">
                          <span className="usage-runtime-dot" style={{ background: accent }} />
                          <strong>{item.label}</strong>
                        </span>
                        <span className="usage-runtime-share">
                          {item.tokenShare > 0 ? `${item.tokenShare.toFixed(1)}% Token` : '暂无用量'}
                        </span>
                      </div>
                      <div className="usage-runtime-metrics">
                        <div>
                          <span className="usage-runtime-metric-label">请求</span>
                          <strong>{item.requests.toLocaleString()}</strong>
                        </div>
                        <div>
                          <span className="usage-runtime-metric-label">Token</span>
                          <strong>{formatCompactTokens(item.totalTokens)}</strong>
                        </div>
                        <div>
                          <span className="usage-runtime-metric-label">估算费用</span>
                          <strong>{item.pricedRequests > 0 ? formatCurrency(item.cost, currency) : '-'}</strong>
                        </div>
                      </div>
                      <div className="usage-runtime-bar-track" aria-hidden="true">
                        <div className="usage-runtime-bar-fill" style={{ width: `${Math.min(100, item.tokenShare)}%`, background: accent }} />
                      </div>
                      <div className="usage-runtime-foot">
                        <span>
                          <span className="dot-success">{item.successRequests} 成功</span>
                          {' · '}
                          <span className={item.failedRequests > 0 ? 'dot-error' : 'dot-muted'}>{item.failedRequests} 错误</span>
                        </span>
                        <span>{formatCompactTokens(item.inputTokens)} 入 / {formatCompactTokens(item.outputTokens)} 出</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>

            <div className="usage-kpi-grid">
              <section className="usage-kpi-card">
                <div className="usage-kpi-head">
                  <span>请求次数</span>
                  <span className="usage-kpi-meta">均值 {formatDurationMs(kpi.avgDurationMs)}</span>
                </div>
                <strong className="usage-kpi-value">{kpi.totalRequests.toLocaleString()}</strong>
                <div className="usage-kpi-details">
                  <span className="dot-success">{kpi.successRequests} 成功</span>
                  <span className="dot-error">{kpi.failedRequests} 错误</span>
                  <span className="dot-muted">{kpi.recordedUsageRequests} 已记录</span>
                </div>
                <div className="usage-kpi-sub">
                  {kpi.totalRetries} 次重试 · {kpi.interruptedRequests} 次中断
                </div>
                <SparklineChart points={summary.sparkline} metric="requests" color="#4e8cf7" />
              </section>

              <section className="usage-kpi-card">
                <div className="usage-kpi-head">
                  <span>累计 Token</span>
                  <span className="usage-kpi-meta">首字 {formatDurationMs(kpi.avgTtftMs)}</span>
                </div>
                <strong className="usage-kpi-value">{formatCompactTokens(kpi.totalTokens)}</strong>
                <div className="usage-kpi-details">
                  <span>{formatCompactTokens(kpi.inputTokens)} 输入 / {formatCompactTokens(kpi.outputTokens)} 输出</span>
                </div>
                <div className="usage-kpi-sub">
                  缓存命中 <b className="usage-accent-warn">{kpi.cacheHitRate.toFixed(1)}%</b> ({formatCompactTokens(kpi.cachedTokens)})
                </div>
                <SparklineChart points={summary.sparkline} metric="totalTokens" color="#45b97c" />
              </section>

              <section className="usage-kpi-card">
                <div className="usage-kpi-head">
                  <span>估算费用 ({currency})</span>
                  <button type="button" className="usage-link-btn" onClick={() => setTab('pricing')}>配置价格</button>
                </div>
                <strong className="usage-kpi-value">{formatCurrency(kpi.totalCost, currency)}</strong>
                <div className="usage-kpi-details">
                  <span>单次均价 {formatCurrency(kpi.avgCostPerRequest, currency)}</span>
                </div>
                <div className="usage-kpi-sub">
                  已定价 {kpi.pricedRequests} / {kpi.totalRequests} 次请求
                </div>
                <SparklineChart points={summary.sparkline} metric="cost" color="#e5a93c" />
              </section>
            </div>

            <div className="usage-donut-grid">
              <DonutDistributionChart
                title="费用分布"
                centerPrimary={formatCurrency(kpi.totalCost, currency)}
                centerSecondary={`费用 (${currency})`}
                items={summary.distribution}
                mode="cost"
                currency={currency}
              />
              <DonutDistributionChart
                title="Token 分布"
                centerPrimary={formatCompactTokens(kpi.totalTokens)}
                centerSecondary="Token"
                items={summary.distribution}
                mode="tokens"
                currency={currency}
              />
            </div>

            <UsageHeatmap
              dates={summary.heatmapDates}
              cells={summary.heatmap}
              metric={heatmapMetric}
              currency={currency}
              onMetricChange={setHeatmapMetric}
            />

            <ModelHealthTimeline
              overallSuccessRate={summary.healthTimeline.overallSuccessRate}
              models={summary.healthTimeline.models}
            />
          </>
        )}

        {tab === 'requests' && (
          <UsageEventsTab
            api={api}
            onlyErrors={false}
            range={range}
            availableModels={summary?.availableModels ?? []}
            availableRuntimes={summary?.availableRuntimes ?? []}
            refreshTick={refreshTick}
            onOpenSession={onOpenSession}
          />
        )}

        {tab === 'errors' && (
          <UsageEventsTab
            api={api}
            onlyErrors={true}
            range={range}
            availableModels={summary?.availableModels ?? []}
            availableRuntimes={summary?.availableRuntimes ?? []}
            refreshTick={refreshTick}
            onOpenSession={onOpenSession}
          />
        )}

        {tab === 'quota' && summary && (
          <UsageQuotaTab
            quotas={summary.quotas}
            settings={summary.settings}
            currency={currency}
            onSaveSettings={handleSaveSettings}
          />
        )}

        {tab === 'pricing' && summary && (
          <UsagePricingTab
            settings={summary.settings}
            availableModels={summary.availableModels}
            onSaveSettings={handleSaveSettings}
          />
        )}

        {tab === 'settings' && summary && (
          <UsageSettingsTab
            api={api}
            settings={summary.settings}
            range={range}
            onSaveSettings={handleSaveSettings}
            onRefresh={() => setRefreshTick(tick => tick + 1)}
          />
        )}
      </div>
    </div>
  );
}
