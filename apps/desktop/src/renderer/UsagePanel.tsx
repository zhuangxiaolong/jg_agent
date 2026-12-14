import { useEffect, useState } from 'react';
import type { UsageDashboardSummary, UsageSettings } from '../../../../packages/domain/src/usage';
import { formatCompactTokens, formatCurrency } from './components/usage/UsageCharts';
import './usage.css';

export function UsagePanel({ onOpenDashboard }: { onOpenDashboard?: () => void }) {
  const [summary, setSummary] = useState<UsageDashboardSummary | null>(null);
  const [message, setMessage] = useState('');
  const [daily, setDaily] = useState('');
  const [weekly, setWeekly] = useState('');
  const [monthly, setMonthly] = useState('');
  const api = window.jinggong.usage;

  useEffect(() => {
    if (!api) return;
    let active = true;
    void api.dashboard({ range: '30d' }).then(next => {
      if (!active) return;
      setSummary(next);
      setDaily(next.settings.dailyBudget?.toString() ?? '');
      setWeekly(next.settings.weeklyBudget?.toString() ?? '');
      setMonthly(next.settings.monthlyBudget?.toString() ?? '');
    });
    return () => { active = false; };
  }, [api]);

  async function save() {
    if (!api || !summary) return;
    const nextSettings: UsageSettings = {
      ...summary.settings,
      dailyBudget: daily === '' ? undefined : Number(daily),
      weeklyBudget: weekly === '' ? undefined : Number(weekly),
      monthlyBudget: monthly === '' ? undefined : Number(monthly),
    };
    await api.saveSettings(nextSettings);
    const refreshed = await api.dashboard({ range: '30d' });
    setSummary(refreshed);
    setMessage('预算阈值已保存，完整价格与图表请在“用量看板”中管理。');
  }

  const currency = summary?.currency ?? 'CNY';
  const dailyQuota = summary?.quotas.find(item => item.period === 'daily');
  const weeklyQuota = summary?.quotas.find(item => item.period === 'weekly');
  const monthlyQuota = summary?.quotas.find(item => item.period === 'monthly');

  return <section className="usage-panel" aria-label="用量与成本">
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
      <h3>用量与成本</h3>
      {onOpenDashboard && <button type="button" className="primary-button" onClick={onOpenDashboard}>打开完整用量看板</button>}
    </div>
    <p>支持查看请求健康度、24 小时热力图、Token/费用分布、错误明细与模型单价配置。</p>
    {summary && (
      <div className="usage-budget">
        <span>今日估算 {formatCurrency(dailyQuota?.usedCost ?? 0, currency)}（{formatCompactTokens(dailyQuota?.usedTokens ?? 0)}）</span>
        <span>本周估算 {formatCurrency(weeklyQuota?.usedCost ?? 0, currency)}（{formatCompactTokens(weeklyQuota?.usedTokens ?? 0)}）</span>
        <span>本月估算 {formatCurrency(monthlyQuota?.usedCost ?? 0, currency)}（{formatCompactTokens(monthlyQuota?.usedTokens ?? 0)}）</span>
      </div>
    )}
    <div className="usage-pricing">
      <label>日预算 ({currency})<input type="number" min="0" value={daily} onChange={event => setDaily(event.target.value)} /></label>
      <label>周预算 ({currency})<input type="number" min="0" value={weekly} onChange={event => setWeekly(event.target.value)} /></label>
      <label>月预算 ({currency})<input type="number" min="0" value={monthly} onChange={event => setMonthly(event.target.value)} /></label>
      <button type="button" onClick={() => void save()}>保存预算</button>
    </div>
    {message && <p role="status">{message}</p>}
  </section>;
}
