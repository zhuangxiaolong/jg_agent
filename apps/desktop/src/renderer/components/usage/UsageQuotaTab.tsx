import { useEffect, useState } from 'react';
import type { UsageCurrency, UsageQuotaPeriodStatus, UsageSettings } from '../../../../../../packages/domain/src/usage';
import { formatCompactTokens, formatCurrency } from './UsageCharts';

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export function UsageQuotaTab({
  quotas,
  settings,
  currency,
  onSaveSettings,
}: {
  quotas: UsageQuotaPeriodStatus[];
  settings: UsageSettings;
  currency: UsageCurrency;
  onSaveSettings: (next: UsageSettings) => Promise<void>;
}) {
  const [dailyBudget, setDailyBudget] = useState(settings.dailyBudget?.toString() ?? '');
  const [weeklyBudget, setWeeklyBudget] = useState(settings.weeklyBudget?.toString() ?? '');
  const [monthlyBudget, setMonthlyBudget] = useState(settings.monthlyBudget?.toString() ?? '');
  const [dailyTokenLimit, setDailyTokenLimit] = useState(settings.dailyTokenLimit?.toString() ?? '');
  const [weeklyTokenLimit, setWeeklyTokenLimit] = useState(settings.weeklyTokenLimit?.toString() ?? '');
  const [monthlyTokenLimit, setMonthlyTokenLimit] = useState(settings.monthlyTokenLimit?.toString() ?? '');
  const [weekStartDay, setWeekStartDay] = useState(settings.weekStartDay ?? 1);
  const [warningThresholdPct, setWarningThresholdPct] = useState(settings.warningThresholdPct ?? 80);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    setDailyBudget(settings.dailyBudget?.toString() ?? '');
    setWeeklyBudget(settings.weeklyBudget?.toString() ?? '');
    setMonthlyBudget(settings.monthlyBudget?.toString() ?? '');
    setDailyTokenLimit(settings.dailyTokenLimit?.toString() ?? '');
    setWeeklyTokenLimit(settings.weeklyTokenLimit?.toString() ?? '');
    setMonthlyTokenLimit(settings.monthlyTokenLimit?.toString() ?? '');
    setWeekStartDay(settings.weekStartDay ?? 1);
    setWarningThresholdPct(settings.warningThresholdPct ?? 80);
  }, [settings]);

  const parseOptional = (value: string) => (value.trim() === '' ? undefined : Number(value));

  async function handleSave() {
    setSaving(true);
    setNotice('');
    try {
      await onSaveSettings({
        ...settings,
        dailyBudget: parseOptional(dailyBudget),
        weeklyBudget: parseOptional(weeklyBudget),
        monthlyBudget: parseOptional(monthlyBudget),
        dailyTokenLimit: parseOptional(dailyTokenLimit),
        weeklyTokenLimit: parseOptional(weeklyTokenLimit),
        monthlyTokenLimit: parseOptional(monthlyTokenLimit),
        weekStartDay,
        warningThresholdPct,
      });
      setNotice('本地额度规则已保存并即时生效。');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="usage-quota-section">
      <div className="usage-quota-cards">
        {quotas.map(item => {
          const pct = Math.min(100, Math.max(item.costPct ?? 0, item.tokenPct ?? 0));
          return (
            <section key={item.period} className={`usage-card quota-status-${item.status}`}>
              <div className="usage-card-header">
                <h3>{item.label}</h3>
                <span className={`usage-status-pill quota-${item.status}`}>
                  {item.status === 'exceeded' ? '已超限' : item.status === 'warning' ? '接近上限' : item.status === 'ok' ? '正常' : '未设上限'}
                </span>
              </div>
              <div className="usage-quota-metrics">
                <div>
                  <span className="usage-muted">估算费用</span>
                  <strong>
                    {formatCurrency(item.usedCost, currency)}
                    {item.budgetLimit !== undefined && <small> / {formatCurrency(item.budgetLimit, currency)}</small>}
                  </strong>
                </div>
                <div>
                  <span className="usage-muted">累计 Token</span>
                  <strong>
                    {formatCompactTokens(item.usedTokens)}
                    {item.tokenLimit !== undefined && <small> / {formatCompactTokens(item.tokenLimit)}</small>}
                  </strong>
                </div>
              </div>
              <div className="usage-progress-track">
                <div className={`usage-progress-fill quota-${item.status}`} style={{ width: `${item.status === 'unconfigured' ? 0 : pct}%` }} />
              </div>
              <div className="usage-quota-foot">
                <span>{item.requests} 次请求</span>
                {item.estimatedDaysRemaining !== undefined && <span>按当前速率预计可用 {item.estimatedDaysRemaining} 天</span>}
              </div>
            </section>
          );
        })}
      </div>

      <section className="usage-card">
        <div className="usage-card-header">
          <div>
            <h3>本地配额周期规则</h3>
            <span className="usage-card-sub">第三方 API 中转站通常不返回账号周限额，精工 Agent 基于本地记录按日 / 周 / 月周期核算预警。</span>
          </div>
        </div>
        <div className="usage-form-grid">
          <label>日费用上限 ({currency})<input type="number" min="0" step="0.01" value={dailyBudget} onChange={e => setDailyBudget(e.target.value)} placeholder="不限" /></label>
          <label>周费用上限 ({currency})<input type="number" min="0" step="0.01" value={weeklyBudget} onChange={e => setWeeklyBudget(e.target.value)} placeholder="不限" /></label>
          <label>月费用上限 ({currency})<input type="number" min="0" step="0.01" value={monthlyBudget} onChange={e => setMonthlyBudget(e.target.value)} placeholder="不限" /></label>
          <label>日 Token 上限<input type="number" min="0" step="10000" value={dailyTokenLimit} onChange={e => setDailyTokenLimit(e.target.value)} placeholder="不限" /></label>
          <label>周 Token 上限<input type="number" min="0" step="10000" value={weeklyTokenLimit} onChange={e => setWeeklyTokenLimit(e.target.value)} placeholder="不限" /></label>
          <label>月 Token 上限<input type="number" min="0" step="10000" value={monthlyTokenLimit} onChange={e => setMonthlyTokenLimit(e.target.value)} placeholder="不限" /></label>
          <label>
            周周期重置日
            <select value={weekStartDay} onChange={e => setWeekStartDay(Number(e.target.value))}>
              {WEEKDAYS.map((name, idx) => <option key={idx} value={idx}>每{name} 00:00</option>)}
            </select>
          </label>
          <label>
            预警阈值 (%)
            <input type="number" min="10" max="100" value={warningThresholdPct} onChange={e => setWarningThresholdPct(Number(e.target.value))} />
          </label>
        </div>
        <div className="usage-form-actions">
          <button type="button" className="primary-button" disabled={saving} onClick={() => void handleSave()}>{saving ? '保存中…' : '保存额度配置'}</button>
          {notice && <span className="usage-notice">{notice}</span>}
        </div>
      </section>
    </div>
  );
}
