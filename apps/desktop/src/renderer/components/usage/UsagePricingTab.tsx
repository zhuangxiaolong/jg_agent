import { useEffect, useMemo, useState } from 'react';
import {
  BUILTIN_USAGE_PRICE_PRESETS,
  DEFAULT_USD_TO_CNY_RATE,
  DEFAULT_VENDOR_MULTIPLIER,
  USAGE_MODEL_VENDORS,
  calculateRelayUnitPrice,
  convertCurrencyAmount,
  defaultVendorMultipliers,
  inferModelVendor,
  type UsageCurrency,
  type UsageModelVendor,
  type UsagePricing,
  type UsageSettings,
  type UsageVendorMultipliers,
} from '../../../../../../packages/domain/src/usage';

type PricingSortField = 'custom' | 'model' | 'vendor' | 'officialInput' | 'relayInput' | 'officialOutput' | 'relayOutput' | 'cached';
type SortDirection = 'asc' | 'desc';

const VENDOR_LABEL_MAP = Object.fromEntries(USAGE_MODEL_VENDORS.map(item => [item.id, item.shortLabel])) as Record<UsageModelVendor, string>;

function formatUnitPrice(value: number | undefined, currency: UsageCurrency): string {
  if (value === undefined || !Number.isFinite(value)) return '-';
  const symbol = currency === 'USD' ? '$' : '¥';
  const fixed = value === 0 ? '0' : Number(value.toFixed(4)).toString();
  return `${symbol}${fixed}`;
}

function formatMultiplier(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '1×';
  return `${Number(value.toFixed(4))}×`;
}

function toMultiplierDrafts(source?: UsageVendorMultipliers): Record<UsageModelVendor, string> {
  const defaults = defaultVendorMultipliers();
  return {
    gpt: (source?.gpt ?? defaults.gpt).toString(),
    claude: (source?.claude ?? defaults.claude).toString(),
    gemini: (source?.gemini ?? defaults.gemini).toString(),
    grok: (source?.grok ?? defaults.grok).toString(),
    deepseek: (source?.deepseek ?? defaults.deepseek).toString(),
    other: (source?.other ?? defaults.other).toString(),
  };
}

function parseMultiplierDrafts(drafts: Record<UsageModelVendor, string>): Record<UsageModelVendor, number> {
  const result = defaultVendorMultipliers();
  for (const vendor of USAGE_MODEL_VENDORS) {
    const parsed = Number(drafts[vendor.id]);
    result[vendor.id] = Number.isFinite(parsed) && parsed > 0 && parsed <= 100 ? parsed : DEFAULT_VENDOR_MULTIPLIER;
  }
  return result;
}

function buildNormalizedOrder(prices: Record<string, UsagePricing>, currentOrder: string[]): string[] {
  const keys = Object.keys(prices);
  const keySet = new Set(keys);
  const ordered = currentOrder.filter(key => keySet.has(key));
  const seen = new Set(ordered);
  const remaining = keys.filter(key => !seen.has(key)).sort((a, b) => a.localeCompare(b));
  return [...ordered, ...remaining];
}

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
  const [usdToCnyRate, setUsdToCnyRate] = useState((settings.usdToCnyRate ?? DEFAULT_USD_TO_CNY_RATE).toString());
  const [vendorMultiplierDrafts, setVendorMultiplierDrafts] = useState<Record<UsageModelVendor, string>>(() => toMultiplierDrafts(settings.vendorMultipliers));
  const [prices, setPrices] = useState<Record<string, UsagePricing>>(settings.prices ?? {});
  const [priceOrder, setPriceOrder] = useState<string[]>(() => buildNormalizedOrder(settings.prices ?? {}, settings.priceOrder ?? []));

  const [model, setModel] = useState('');
  const [vendorOverride, setVendorOverride] = useState<UsageModelVendor | 'auto'>('auto');
  const [inputPrice, setInputPrice] = useState('');
  const [outputPrice, setOutputPrice] = useState('');
  const [cachedPrice, setCachedPrice] = useState('');
  const [priceCurrency, setPriceCurrency] = useState<UsageCurrency>('USD');

  const [vendorFilter, setVendorFilter] = useState<UsageModelVendor | 'all'>('all');
  const [sortBy, setSortBy] = useState<PricingSortField>(() => (settings.priceOrder?.length ? 'custom' : 'model'));
  const [sortDir, setSortDir] = useState<SortDirection>('asc');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    setCurrency(settings.currency ?? 'CNY');
    setUsdToCnyRate((settings.usdToCnyRate ?? DEFAULT_USD_TO_CNY_RATE).toString());
    setVendorMultiplierDrafts(toMultiplierDrafts(settings.vendorMultipliers));
    setPrices(settings.prices ?? {});
    setPriceOrder(buildNormalizedOrder(settings.prices ?? {}, settings.priceOrder ?? []));
  }, [settings]);

  const effectiveRate = useMemo(() => {
    const parsed = Number(usdToCnyRate);
    return Number.isFinite(parsed) && parsed > 0 && parsed <= 100 ? parsed : DEFAULT_USD_TO_CNY_RATE;
  }, [usdToCnyRate]);

  const parsedMultipliers = useMemo(() => parseMultiplierDrafts(vendorMultiplierDrafts), [vendorMultiplierDrafts]);

  async function persist(
    nextPrices: Record<string, UsagePricing>,
    options?: {
      currency?: UsageCurrency;
      rate?: number;
      vendorMultipliers?: Record<UsageModelVendor, number>;
      order?: string[];
      tip?: string;
    },
  ) {
    setSaving(true);
    setNotice('');
    const nextOrder = buildNormalizedOrder(nextPrices, options?.order ?? priceOrder);
    try {
      await onSaveSettings({
        ...settings,
        prices: nextPrices,
        currency: options?.currency ?? currency,
        usdToCnyRate: options?.rate ?? effectiveRate,
        vendorMultipliers: options?.vendorMultipliers ?? parsedMultipliers,
        priceOrder: nextOrder,
      });
      setNotice(options?.tip ?? '价格配置已保存，历史费用已重算。');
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
        ...(vendorOverride !== 'auto' ? { vendor: vendorOverride } : {}),
      },
    };
    const nextOrder = priceOrder.includes(key) ? priceOrder : [key, ...priceOrder];
    setPrices(next);
    setPriceOrder(nextOrder);
    setModel('');
    setVendorOverride('auto');
    setInputPrice('');
    setOutputPrice('');
    setCachedPrice('');
    void persist(next, { order: nextOrder });
  }

  function handleDelete(key: string) {
    const next = { ...prices };
    delete next[key];
    const nextOrder = priceOrder.filter(item => item !== key);
    setPrices(next);
    setPriceOrder(nextOrder);
    void persist(next, { order: nextOrder, tip: `已删除模型 ${key} 的价格配置。` });
  }

  function handleLoadPresets() {
    const existingCount = Object.keys(prices).length;
    const addedKeys = Object.keys(BUILTIN_USAGE_PRICE_PRESETS).filter(key => !(key in prices));
    const merged: Record<string, UsagePricing> = { ...BUILTIN_USAGE_PRICE_PRESETS, ...prices };
    const nextOrder = buildNormalizedOrder(merged, [...addedKeys, ...priceOrder]);
    setPrices(merged);
    setPriceOrder(nextOrder);
    const tip = addedKeys.length > 0
      ? `已载入主流模型参考价：新增 ${addedKeys.length} 项（含 gpt-6.3-astra 等最新模型），保留已有 ${existingCount} 项自定义配置。`
      : '内置主流模型参考价均已在列表中，未覆盖你已自定义的单价。';
    void persist(merged, { order: nextOrder, tip });
  }

  function handleResetMultipliers() {
    const defaults = defaultVendorMultipliers();
    setVendorMultiplierDrafts(toMultiplierDrafts(defaults));
    void persist(prices, { vendorMultipliers: defaults, tip: '各厂商中转站倍率已恢复为默认 1×。' });
  }

  function handleHeaderSort(field: Exclude<PricingSortField, 'custom'>) {
    if (sortBy === field) {
      setSortDir(prev => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(field);
      setSortDir(field === 'model' || field === 'vendor' ? 'asc' : 'desc');
    }
  }

  function handleMoveOrder(key: string, delta: -1 | 1) {
    const normalized = buildNormalizedOrder(prices, priceOrder);
    const idx = normalized.indexOf(key);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= normalized.length) return;
    const nextOrder = [...normalized];
    const [moved] = nextOrder.splice(idx, 1);
    nextOrder.splice(target, 0, moved);
    setPriceOrder(nextOrder);
    setSortBy('custom');
    setSortDir('asc');
    void persist(prices, { order: nextOrder, tip: '价格列表顺序已更新。' });
  }

  const rows = useMemo(() => {
    const orderIndex = new Map(buildNormalizedOrder(prices, priceOrder).map((key, idx) => [key, idx]));
    const mapped = Object.entries(prices).map(([key, item]) => {
      const vendor = inferModelVendor(key, item.vendor);
      const itemCurrency: UsageCurrency = item.currency ?? 'CNY';
      const multiplier = parsedMultipliers[vendor] ?? DEFAULT_VENDOR_MULTIPLIER;
      const officialInputDisplay = item.inputPerMillion !== undefined
        ? convertCurrencyAmount(item.inputPerMillion, itemCurrency, currency, effectiveRate)
        : undefined;
      const officialOutputDisplay = item.outputPerMillion !== undefined
        ? convertCurrencyAmount(item.outputPerMillion, itemCurrency, currency, effectiveRate)
        : undefined;
      const relayInput = calculateRelayUnitPrice(item.inputPerMillion, itemCurrency, currency, multiplier, effectiveRate);
      const relayOutput = calculateRelayUnitPrice(item.outputPerMillion, itemCurrency, currency, multiplier, effectiveRate);
      const relayCached = calculateRelayUnitPrice(item.cachedPerMillion, itemCurrency, currency, multiplier, effectiveRate);
      const officialCachedDisplay = item.cachedPerMillion !== undefined
        ? convertCurrencyAmount(item.cachedPerMillion, itemCurrency, currency, effectiveRate)
        : undefined;
      return {
        key,
        item,
        vendor,
        vendorLabel: VENDOR_LABEL_MAP[vendor],
        itemCurrency,
        multiplier,
        officialInputDisplay,
        officialOutputDisplay,
        officialCachedDisplay,
        relayInput,
        relayOutput,
        relayCached,
        customIndex: orderIndex.get(key) ?? Number.MAX_SAFE_INTEGER,
      };
    });

    const filtered = vendorFilter === 'all' ? mapped : mapped.filter(row => row.vendor === vendorFilter);
    const dir = sortDir === 'asc' ? 1 : -1;
    const compareNumber = (a: number | undefined, b: number | undefined) => {
      const av = a ?? -1;
      const bv = b ?? -1;
      if (av === bv) return 0;
      return (av - bv) * dir;
    };

    return filtered.sort((a, b) => {
      if (sortBy === 'custom') return (a.customIndex - b.customIndex) * dir;
      if (sortBy === 'model') return a.key.localeCompare(b.key) * dir;
      if (sortBy === 'vendor') {
        const cmp = a.vendorLabel.localeCompare(b.vendorLabel) * dir;
        return cmp !== 0 ? cmp : a.key.localeCompare(b.key);
      }
      if (sortBy === 'officialInput') return compareNumber(a.officialInputDisplay, b.officialInputDisplay) || a.key.localeCompare(b.key);
      if (sortBy === 'relayInput') return compareNumber(a.relayInput, b.relayInput) || a.key.localeCompare(b.key);
      if (sortBy === 'officialOutput') return compareNumber(a.officialOutputDisplay, b.officialOutputDisplay) || a.key.localeCompare(b.key);
      if (sortBy === 'relayOutput') return compareNumber(a.relayOutput, b.relayOutput) || a.key.localeCompare(b.key);
      if (sortBy === 'cached') return compareNumber(a.relayCached ?? a.officialCachedDisplay, b.relayCached ?? b.officialCachedDisplay) || a.key.localeCompare(b.key);
      return 0;
    });
  }, [prices, priceOrder, parsedMultipliers, currency, effectiveRate, vendorFilter, sortBy, sortDir]);

  function handleSaveCurrentOrder() {
    const nextOrder = buildNormalizedOrder(prices, rows.map(row => row.key));
    setPriceOrder(nextOrder);
    setSortBy('custom');
    setSortDir('asc');
    void persist(prices, { order: nextOrder, tip: '已将当前排序保存为默认顺序。' });
  }

  const detectedFormVendor = inferModelVendor(model, vendorOverride === 'auto' ? undefined : vendorOverride);
  const formMultiplier = parsedMultipliers[detectedFormVendor] ?? DEFAULT_VENDOR_MULTIPLIER;
  const previewRelayInput = inputPrice !== '' ? calculateRelayUnitPrice(Number(inputPrice), priceCurrency, currency, formMultiplier, effectiveRate) : undefined;
  const previewRelayOutput = outputPrice !== '' ? calculateRelayUnitPrice(Number(outputPrice), priceCurrency, currency, formMultiplier, effectiveRate) : undefined;
  const canReorder = sortBy === 'custom' && sortDir === 'asc' && vendorFilter === 'all';

  function sortIndicator(field: Exclude<PricingSortField, 'custom'>): string {
    if (sortBy !== field) return '⇅';
    return sortDir === 'asc' ? '↑' : '↓';
  }

  return (
    <div className="usage-pricing-section">
      <section className="usage-card">
        <div className="usage-card-header">
          <div>
            <h3>显示币种、汇率与中转站倍率</h3>
            <span className="usage-card-sub">
              模型只需录入原厂价（每百万 Token），系统自动按「原厂价 × 汇率 × 厂商中转站倍率」计算中转站输入/输出价并重算费用；支持精确匹配和前缀通配（如 <code>claude-sonnet-4-*</code>）。
            </span>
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

        <div className="usage-vendor-multiplier-block">
          <div className="usage-vendor-multiplier-head">
            <span>各模型平台 / 厂商中转站倍率</span>
            <small>默认 1× 表示按原厂价计费；例如 0.2 表示按原厂价 2 折计费，1.2 表示加价 20%</small>
          </div>
          <div className="usage-vendor-multiplier-grid">
            {USAGE_MODEL_VENDORS.map(vendor => (
              <label key={vendor.id} className="usage-vendor-multiplier-item">
                <span>{vendor.label}</span>
                <div className="usage-multiplier-input-wrap">
                  <input
                    type="number"
                    min="0.001"
                    max="100"
                    step="0.01"
                    aria-label={`${vendor.label} 中转站倍率`}
                    value={vendorMultiplierDrafts[vendor.id]}
                    onChange={e => setVendorMultiplierDrafts(prev => ({ ...prev, [vendor.id]: e.target.value }))}
                  />
                  <span>×</span>
                </div>
              </label>
            ))}
          </div>
        </div>

        <div className="usage-form-actions">
          <button
            type="button"
            className="primary-button"
            disabled={saving}
            onClick={() => void persist(prices, { currency, rate: effectiveRate, vendorMultipliers: parsedMultipliers, tip: '币种、汇率与厂商中转站倍率已保存，历史费用已重算。' })}
          >
            保存币种与倍率设置
          </button>
          <button type="button" className="secondary-button" disabled={saving} onClick={handleResetMultipliers}>恢复默认倍率 (1×)</button>
          {notice && <span className="usage-notice">{notice}</span>}
        </div>
      </section>

      <section className="usage-card">
        <div className="usage-card-header">
          <div>
            <h3>新增 / 编辑模型单价（录入原厂价）</h3>
            <span className="usage-card-sub">同一厂商只需录入原厂输入/输出价，中转站单价将随上方汇率与该厂商倍率自动联动计算。</span>
          </div>
        </div>
        <div className="usage-form-grid">
          <label>
            模型名称或前缀
            <input list="usage-known-models" value={model} onChange={e => setModel(e.target.value)} placeholder="例如 gpt-6.3-astra" />
            <datalist id="usage-known-models">
              {availableModels.map(item => <option key={item} value={item} />)}
            </datalist>
          </label>
          <label>
            所属厂商
            <select value={vendorOverride} onChange={e => setVendorOverride(e.target.value as UsageModelVendor | 'auto')}>
              <option value="auto">自动识别（{VENDOR_LABEL_MAP[inferModelVendor(model)]}）</option>
              {USAGE_MODEL_VENDORS.map(vendor => (
                <option key={vendor.id} value={vendor.id}>{vendor.label}</option>
              ))}
            </select>
          </label>
          <label>原厂输入 / 1M<input type="number" min="0" step="0.001" value={inputPrice} onChange={e => setInputPrice(e.target.value)} placeholder="如 2.5" /></label>
          <label>原厂输出 / 1M<input type="number" min="0" step="0.001" value={outputPrice} onChange={e => setOutputPrice(e.target.value)} placeholder="如 15" /></label>
          <label>原厂缓存读取 / 1M<input type="number" min="0" step="0.001" value={cachedPrice} onChange={e => setCachedPrice(e.target.value)} placeholder="如 0.25" /></label>
          <label>
            原厂单价币种
            <select value={priceCurrency} onChange={e => setPriceCurrency(e.target.value as UsageCurrency)}>
              <option value="USD">USD ($)</option>
              <option value="CNY">CNY (¥)</option>
            </select>
          </label>
        </div>
        {(previewRelayInput !== undefined || previewRelayOutput !== undefined) && (
          <div className="usage-relay-preview">
            <span>
              按当前汇率 ({effectiveRate}) 与 {VENDOR_LABEL_MAP[detectedFormVendor]} 中转站倍率 ({formatMultiplier(formMultiplier)}) 折算：
            </span>
            <strong>中转输入 {formatUnitPrice(previewRelayInput, currency)} / 1M</strong>
            <span>·</span>
            <strong>中转输出 {formatUnitPrice(previewRelayOutput, currency)} / 1M</strong>
          </div>
        )}
        <div className="usage-form-actions">
          <button type="button" className="primary-button" disabled={saving || !model.trim()} onClick={handleAddOrUpdate}>添加 / 更新单价</button>
        </div>
      </section>

      <div className="usage-pricing-toolbar">
        <div className="usage-segmented" role="group" aria-label="按厂商筛选">
          <button type="button" className={vendorFilter === 'all' ? 'active' : ''} onClick={() => setVendorFilter('all')}>全部</button>
          {USAGE_MODEL_VENDORS.map(vendor => (
            <button key={vendor.id} type="button" className={vendorFilter === vendor.id ? 'active' : ''} onClick={() => setVendorFilter(vendor.id)}>
              {vendor.shortLabel}
            </button>
          ))}
        </div>
        <div className="usage-pricing-sort-controls">
          <select aria-label="价格排序字段" value={sortBy} onChange={e => setSortBy(e.target.value as PricingSortField)}>
            <option value="custom">自定义顺序</option>
            <option value="model">按模型名称</option>
            <option value="vendor">按厂商</option>
            <option value="officialInput">按原厂输入价</option>
            <option value="relayInput">按中转输入价</option>
            <option value="officialOutput">按原厂输出价</option>
            <option value="relayOutput">按中转输出价</option>
            <option value="cached">按缓存读取价</option>
          </select>
          <button
            type="button"
            className="secondary-button"
            onClick={() => setSortDir(prev => (prev === 'asc' ? 'desc' : 'asc'))}
          >
            {sortDir === 'asc' ? '升序 ↑' : '降序 ↓'}
          </button>
          {sortBy !== 'custom' && vendorFilter === 'all' && rows.length > 1 && (
            <button type="button" className="usage-link-btn" disabled={saving} onClick={handleSaveCurrentOrder}>
              保存当前顺序
            </button>
          )}
        </div>
      </div>

      <div className="usage-table-card">
        <table className="usage-data-table usage-pricing-table">
          <thead>
            <tr>
              {canReorder && <th>顺序</th>}
              <th>
                <button type="button" className="usage-sort-header" onClick={() => handleHeaderSort('model')}>
                  模型 / 通配前缀 <span>{sortIndicator('model')}</span>
                </button>
              </th>
              <th>
                <button type="button" className="usage-sort-header" onClick={() => handleHeaderSort('vendor')}>
                  厂商 / 倍率 <span>{sortIndicator('vendor')}</span>
                </button>
              </th>
              <th>
                <button type="button" className="usage-sort-header" onClick={() => handleHeaderSort('officialInput')}>
                  原厂输入 / 1M <span>{sortIndicator('officialInput')}</span>
                </button>
              </th>
              <th>
                <button type="button" className="usage-sort-header" onClick={() => handleHeaderSort('relayInput')}>
                  中转输入 ({currency}) <span>{sortIndicator('relayInput')}</span>
                </button>
              </th>
              <th>
                <button type="button" className="usage-sort-header" onClick={() => handleHeaderSort('officialOutput')}>
                  原厂输出 / 1M <span>{sortIndicator('officialOutput')}</span>
                </button>
              </th>
              <th>
                <button type="button" className="usage-sort-header" onClick={() => handleHeaderSort('relayOutput')}>
                  中转输出 ({currency}) <span>{sortIndicator('relayOutput')}</span>
                </button>
              </th>
              <th>
                <button type="button" className="usage-sort-header" onClick={() => handleHeaderSort('cached')}>
                  缓存读取 (原厂 / 中转) <span>{sortIndicator('cached')}</span>
                </button>
              </th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={row.key}>
                {canReorder && (
                  <td className="usage-order-cell">
                    <button type="button" className="usage-order-btn" title="上移" disabled={saving || index === 0} onClick={() => handleMoveOrder(row.key, -1)}>↑</button>
                    <button type="button" className="usage-order-btn" title="下移" disabled={saving || index === rows.length - 1} onClick={() => handleMoveOrder(row.key, 1)}>↓</button>
                  </td>
                )}
                <td><code>{row.key}</code></td>
                <td>
                  <span className="usage-tag">{row.vendorLabel}</span>
                  <span className="usage-multiplier-pill">{formatMultiplier(row.multiplier)}</span>
                </td>
                <td className="usage-num-cell">{formatUnitPrice(row.item.inputPerMillion, row.itemCurrency)}</td>
                <td className="usage-num-cell usage-relay-price">{formatUnitPrice(row.relayInput, currency)}</td>
                <td className="usage-num-cell">{formatUnitPrice(row.item.outputPerMillion, row.itemCurrency)}</td>
                <td className="usage-num-cell usage-relay-price">{formatUnitPrice(row.relayOutput, currency)}</td>
                <td className="usage-num-cell">
                  {row.item.cachedPerMillion !== undefined
                    ? `${formatUnitPrice(row.item.cachedPerMillion, row.itemCurrency)} / ${formatUnitPrice(row.relayCached, currency)}`
                    : <span className="usage-muted">-</span>}
                </td>
                <td>
                  <button type="button" className="usage-link-btn" onClick={() => {
                    setModel(row.key);
                    setVendorOverride(row.item.vendor ?? 'auto');
                    setInputPrice(row.item.inputPerMillion?.toString() ?? '');
                    setOutputPrice(row.item.outputPerMillion?.toString() ?? '');
                    setCachedPrice(row.item.cachedPerMillion?.toString() ?? '');
                    setPriceCurrency(row.itemCurrency);
                  }}>编辑</button>
                  <button type="button" className="usage-link-btn danger" onClick={() => handleDelete(row.key)}>删除</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && <p className="usage-empty">暂未配置模型单价，可点击上方“一键载入主流参考价”。</p>}
      </div>
    </div>
  );
}
