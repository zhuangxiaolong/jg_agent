import { useEffect, useState } from 'react';
import { BUILTIN_USAGE_PRICE_PRESETS, type UsageCurrency, type UsagePricing, type UsageSettings } from '../../../../../../packages/domain/src/usage';

export function UsagePricingTab({
  settings,
  availableModels,
  onSaveSettings,
}: {
  settings: UsageSettings;
  availableModels: string[];
  onSaveSettings: (next: UsageSettings) => Promise<void>;
}) {
  const [currency, setCurrency] = useState<UsageCurrency>(settings.currency ?? 'CNY');
  const [usdToCnyRate, setUsdToCnyRate] = useState((settings.usdToCnyRate ?? 7.2).toString());
  const [prices, setPrices] = useState<Record<string, UsagePricing>>(settings.prices ?? {});
  const [model, setModel] = useState('');
  const [inputPrice, setInputPrice] = useState('');
  const [outputPrice, setOutputPrice] = useState('');
  const [cachedPrice, setCachedPrice] = useState('');
  const [priceCurrency, setPriceCurrency] = useState<UsageCurrency>(settings.currency ?? 'USD');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    setCurrency(settings.currency ?? 'CNY');
    setUsdToCnyRate((settings.usdToCnyRate ?? 7.2).toString());
    setPrices(settings.prices ?? {});
  }, [settings]);

  async function persist(nextPrices: Record<string, UsagePricing>, nextCurrency = currency, nextRate = Number(usdToCnyRate) || 7.2, tip = '价格配置已保存，历史费用已重算。') {
    setSaving(true);
    setNotice('');
    try {
      await onSaveSettings({
        ...settings,
        prices: nextPrices,
        currency: nextCurrency,
        usdToCnyRate: nextRate,
      });
      setNotice(tip);
    } finally {
      setSaving(false);
    }
  }

  function handleAddOrUpdate() {
    const key = model.trim();
    if (!key) return;
    const next: Record<string, UsagePricing> = {
      ...prices,
      [key]: {
        ...(inputPrice !== '' ? { inputPerMillion: Number(inputPrice) } : {}),
        ...(outputPrice !== '' ? { outputPerMillion: Number(outputPrice) } : {}),
        ...(cachedPrice !== '' ? { cachedPerMillion: Number(cachedPrice) } : {}),
        currency: priceCurrency,
      },
    };
    setPrices(next);
    setModel('');
    setInputPrice('');
    setOutputPrice('');
    setCachedPrice('');
    void persist(next);
  }

  function handleDelete(key: string) {
    const next = { ...prices };
    delete next[key];
    setPrices(next);
    void persist(next, currency, Number(usdToCnyRate) || 7.2, `已删除模型 ${key} 的价格配置。`);
  }

  function handleLoadPresets() {
    const merged = { ...BUILTIN_USAGE_PRICE_PRESETS, ...prices };
    setPrices(merged);
    void persist(merged, currency, Number(usdToCnyRate) || 7.2, '已载入内置主流模型参考价（保留你已自定义的模型单价）。');
  }

  const entries = Object.entries(prices).sort(([a], [b]) => a.localeCompare(b));

  return (
    <div className="usage-pricing-section">
      <section className="usage-card">
        <div className="usage-card-header">
          <div>
            <h3>显示币种与汇率</h3>
            <span className="usage-card-sub">单价单位为每百万 Token；支持精确匹配和前缀通配（如 <code>claude-sonnet-4-*</code>）。</span>
          </div>
          <button type="button" className="secondary-button" disabled={saving} onClick={handleLoadPresets}>一键载入主流参考价</button>
        </div>
        <div className="usage-form-grid">
          <label>
            看板显示币种
            <select value={currency} onChange={e => setCurrency(e.target.value as UsageCurrency)}>
              <option value="CNY">人民币 (CNY ¥)</option>
              <option value="USD">美元 (USD $)</option>
            </select>
          </label>
          <label>
            美元汇率 (1 USD = ? CNY)
            <input type="number" min="0.1" max="100" step="0.01" value={usdToCnyRate} onChange={e => setUsdToCnyRate(e.target.value)} />
          </label>
        </div>
        <div className="usage-form-actions">
          <button type="button" className="primary-button" disabled={saving} onClick={() => void persist(prices, currency, Number(usdToCnyRate) || 7.2, '币种与汇率已保存。')}>保存币种设置</button>
          {notice && <span className="usage-notice">{notice}</span>}
        </div>
      </section>

      <section className="usage-card">
        <div className="usage-card-header">
          <h3>新增 / 编辑模型单价</h3>
        </div>
        <div className="usage-form-grid">
          <label>
            模型名称或前缀
            <input list="usage-known-models" value={model} onChange={e => setModel(e.target.value)} placeholder="例如 claude-sonnet-4-6" />
            <datalist id="usage-known-models">
              {availableModels.map(item => <option key={item} value={item} />)}
            </datalist>
          </label>
          <label>输入单价 / 1M<input type="number" min="0" step="0.001" value={inputPrice} onChange={e => setInputPrice(e.target.value)} placeholder="如 3" /></label>
          <label>输出单价 / 1M<input type="number" min="0" step="0.001" value={outputPrice} onChange={e => setOutputPrice(e.target.value)} placeholder="如 15" /></label>
          <label>缓存读取 / 1M<input type="number" min="0" step="0.001" value={cachedPrice} onChange={e => setCachedPrice(e.target.value)} placeholder="如 0.3" /></label>
          <label>
            该条单价币种
            <select value={priceCurrency} onChange={e => setPriceCurrency(e.target.value as UsageCurrency)}>
              <option value="USD">USD ($)</option>
              <option value="CNY">CNY (¥)</option>
            </select>
          </label>
        </div>
        <div className="usage-form-actions">
          <button type="button" className="primary-button" disabled={saving || !model.trim()} onClick={handleAddOrUpdate}>添加 / 更新单价</button>
        </div>
      </section>

      <div className="usage-table-card">
        <table className="usage-data-table">
          <thead>
            <tr>
              <th>模型 / 通配前缀</th>
              <th>单价币种</th>
              <th>输入 / 1M</th>
              <th>输出 / 1M</th>
              <th>缓存读取 / 1M</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {entries.map(([key, item]) => (
              <tr key={key}>
                <td><code>{key}</code></td>
                <td>{item.currency ?? 'CNY'}</td>
                <td>{item.inputPerMillion ?? '-'}</td>
                <td>{item.outputPerMillion ?? '-'}</td>
                <td>{item.cachedPerMillion ?? '-'}</td>
                <td>
                  <button type="button" className="usage-link-btn" onClick={() => {
                    setModel(key);
                    setInputPrice(item.inputPerMillion?.toString() ?? '');
                    setOutputPrice(item.outputPerMillion?.toString() ?? '');
                    setCachedPrice(item.cachedPerMillion?.toString() ?? '');
                    setPriceCurrency(item.currency ?? 'CNY');
                  }}>编辑</button>
                  <button type="button" className="usage-link-btn danger" onClick={() => handleDelete(key)}>删除</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!entries.length && <p className="usage-empty">暂未配置模型单价，可点击上方“一键载入主流参考价”。</p>}
      </div>
    </div>
  );
}
