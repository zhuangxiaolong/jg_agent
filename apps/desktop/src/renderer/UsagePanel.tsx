import { useEffect, useState } from 'react';
import type { UsageRecord, UsageSettings } from '../../../../packages/domain/src/usage';
import './usage.css';

type Snapshot = { records: UsageRecord[]; settings: UsageSettings };
const emptySettings: UsageSettings = { prices: {} };

export function UsagePanel() {
  const [snapshot, setSnapshot] = useState<Snapshot>({ records: [], settings: emptySettings });
  const [message, setMessage] = useState('');
  const [model, setModel] = useState('');
  const [input, setInput] = useState('');
  const [output, setOutput] = useState('');
  const [daily, setDaily] = useState('');
  const [monthly, setMonthly] = useState('');
  const api = window.jinggong.usage;

  async function refresh() {
    if (!api) return;
    const next = await api.overview();
    setSnapshot(next);
    setDaily(next.settings.dailyBudget?.toString() ?? '');
    setMonthly(next.settings.monthlyBudget?.toString() ?? '');
  }
  useEffect(() => { void refresh(); }, []);

  const grouped = new Map<string, { requests: number; input: number; output: number; cached: number; cost: number; priced: boolean }>();
  for (const record of snapshot.records) {
    const day = record.createdAt.slice(0, 10);
    const key = `${day} · ${record.model} · ${record.runtimeKind}`;
    const row = grouped.get(key) ?? { requests: 0, input: 0, output: 0, cached: 0, cost: 0, priced: false };
    row.requests++;
    row.input += record.inputTokens ?? 0;
    row.output += record.outputTokens ?? 0;
    row.cached += record.cachedTokens ?? 0;
    const price = snapshot.settings.prices[record.model];
    if (price && (record.inputTokens !== undefined || record.outputTokens !== undefined || record.cachedTokens !== undefined)) {
      row.cost += ((record.inputTokens ?? 0) * (price.inputPerMillion ?? 0) + (record.outputTokens ?? 0) * (price.outputPerMillion ?? 0) + (record.cachedTokens ?? 0) * (price.cachedPerMillion ?? 0)) / 1_000_000;
      row.priced = true;
    }
    grouped.set(key, row);
  }
  const rows = [...grouped.entries()].sort(([a], [b]) => b.localeCompare(a));
  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const totalFor = (period: string) => rows.filter(([key]) => key.startsWith(period)).reduce((sum, [, row]) => sum + (row.priced ? row.cost : 0), 0);
  const todayCost = totalFor(today);
  const monthCost = totalFor(month);

  async function save() {
    if (!api) return;
    const prices = { ...snapshot.settings.prices };
    if (model.trim()) prices[model.trim()] = { inputPerMillion: input === '' ? undefined : Number(input), outputPerMillion: output === '' ? undefined : Number(output) };
    const saved = await api.saveSettings({ prices, dailyBudget: daily === '' ? undefined : Number(daily), monthlyBudget: monthly === '' ? undefined : Number(monthly) });
    setSnapshot(current => ({ ...current, settings: saved }));
    setMessage('价格和预算已保存，历史用量已按当前价格重算。');
  }

  return <section className="usage-panel" aria-label="用量与成本">
    <h3>用量与成本</h3>
    <p>费用为估算值，价格单位为元/百万 Token。未配置价格的记录仅展示 Token。</p>
    {(snapshot.settings.dailyBudget !== undefined && todayCost > snapshot.settings.dailyBudget || snapshot.settings.monthlyBudget !== undefined && monthCost > snapshot.settings.monthlyBudget) && <p role="alert">用量估算已超过预算阈值。</p>}
    <div className="usage-budget"><span>今日估算 ¥{todayCost.toFixed(4)}</span><span>本月估算 ¥{monthCost.toFixed(4)}</span></div>
    <div className="usage-pricing"><label>模型<input value={model} onChange={event => setModel(event.target.value)} placeholder="与会话模型名称一致" /></label><label>输入价<input type="number" min="0" value={input} onChange={event => setInput(event.target.value)} /></label><label>输出价<input type="number" min="0" value={output} onChange={event => setOutput(event.target.value)} /></label><label>日预算<input type="number" min="0" value={daily} onChange={event => setDaily(event.target.value)} /></label><label>月预算<input type="number" min="0" value={monthly} onChange={event => setMonthly(event.target.value)} /></label><button onClick={() => void save()}>保存价格与预算</button></div>
    {message && <p role="status">{message}</p>}
    <div className="usage-table-wrap"><table><thead><tr><th>日期 · 模型 · Runtime</th><th>请求</th><th>输入</th><th>输出</th><th>缓存</th><th>估算费用</th></tr></thead><tbody>{rows.map(([key, row]) => <tr key={key}><td>{key}</td><td>{row.requests}</td><td>{row.input.toLocaleString()}</td><td>{row.output.toLocaleString()}</td><td>{row.cached.toLocaleString()}</td><td>{row.priced ? `¥${row.cost.toFixed(6)}（估算）` : '未配置价格'}</td></tr>)}</tbody></table></div>
    {!rows.length && <p>暂无用量记录。</p>}
  </section>;
}
