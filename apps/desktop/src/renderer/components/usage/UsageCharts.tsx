import type { UsageCurrency, UsageHeatmapCell, UsageModelDistributionItem, UsageModelHealthRow, UsageTrendPoint } from '../../../../../../packages/domain/src/usage';

const PALETTE = ['#4e8cf7', '#e5a93c', '#45b97c', '#9b72f2', '#e06c75', '#38bdf8', '#f472b6', '#94a3b8'];

export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(2)}K`;
  return Math.round(value).toLocaleString();
}

export function formatCurrency(value: number, currency: UsageCurrency, digits = 2): string {
  const symbol = currency === 'USD' ? '$' : '¥';
  if (!Number.isFinite(value) || value <= 0) return `${symbol}0.${'0'.repeat(digits)}`;
  if (value < 0.01 && digits <= 2) return `${symbol}${value.toFixed(4)}`;
  return `${symbol}${value.toFixed(digits)}`;
}

export function formatDurationMs(value?: number): string {
  if (value === undefined || !Number.isFinite(value)) return '-';
  if (value < 1000) return `${Math.round(value)}ms`;
  return `${(value / 1000).toFixed(1)}s`;
}

export function SparklineChart({ points, metric, color = '#4e8cf7' }: { points: UsageTrendPoint[]; metric: 'requests' | 'totalTokens' | 'cost'; color?: string }) {
  const width = 260;
  const height = 46;
  const pad = 4;
  const values = points.length ? points.map(item => item[metric]) : [0, 0];
  const max = Math.max(...values, 1);
  const stepX = values.length > 1 ? (width - pad * 2) / (values.length - 1) : 0;
  const coords = values.map((val, idx) => {
    const x = pad + idx * stepX;
    const y = height - pad - (val / max) * (height - pad * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const areaPoints = `${pad},${height - pad} ${coords.join(' ')} ${(pad + (values.length - 1) * stepX).toFixed(1)},${height - pad}`;
  return (
    <svg className="usage-sparkline" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true">
      <polygon points={areaPoints} fill={color} fillOpacity="0.12" />
      <polyline points={coords.join(' ')} fill="none" stroke={color} strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

export function UsageHeatmap({
  dates,
  cells,
  metric,
  currency,
  onMetricChange,
}: {
  dates: string[];
  cells: UsageHeatmapCell[];
  metric: 'tokens' | 'requests' | 'cost';
  currency: UsageCurrency;
  onMetricChange: (next: 'tokens' | 'requests' | 'cost') => void;
}) {
  const cellMap = new Map(cells.map(cell => [`${cell.date}:${cell.hour}`, cell]));
  const maxVal = Math.max(...cells.map(cell => cell[metric]), 0);

  function levelFor(value: number): number {
    if (value <= 0 || maxVal <= 0) return 0;
    const ratio = value / maxVal;
    if (ratio >= 0.75) return 4;
    if (ratio >= 0.45) return 3;
    if (ratio >= 0.2) return 2;
    return 1;
  }

  function tooltipFor(cell: UsageHeatmapCell): string {
    const hour = String(cell.hour).padStart(2, '0');
    return `${cell.date} ${hour}:00\n请求：${cell.requests} 次\nToken：${formatCompactTokens(cell.tokens)}\n费用：${formatCurrency(cell.cost, currency, 4)}`;
  }

  const hours = Array.from({ length: 24 }, (_, idx) => idx);

  return (
    <section className="usage-card">
      <div className="usage-card-header">
        <div>
          <h3>用量热力图</h3>
          <span className="usage-card-sub">按日期 × 小时（24h）分布</span>
        </div>
        <div className="usage-segmented" role="group" aria-label="热力图指标">
          <button type="button" className={metric === 'tokens' ? 'active' : ''} onClick={() => onMetricChange('tokens')}>Token</button>
          <button type="button" className={metric === 'requests' ? 'active' : ''} onClick={() => onMetricChange('requests')}>请求</button>
          <button type="button" className={metric === 'cost' ? 'active' : ''} onClick={() => onMetricChange('cost')}>费用</button>
        </div>
      </div>
      <div className="usage-heatmap-wrap">
        <div className="usage-heatmap-grid" style={{ gridTemplateColumns: `46px repeat(24, minmax(10px, 1fr))` }}>
          <div className="usage-heatmap-corner" />
          {hours.map(hour => (
            <div key={hour} className="usage-heatmap-hour">{hour % 3 === 0 ? `${String(hour).padStart(2, '0')}` : ''}</div>
          ))}
          {dates.map(date => (
            <div key={date} className="usage-heatmap-row">
              <span className="usage-heatmap-date">{date.slice(5).replace('-', '/')}</span>
              {hours.map(hour => {
                const cell = cellMap.get(`${date}:${hour}`) ?? { date, hour, requests: 0, tokens: 0, cost: 0 };
                const level = levelFor(cell[metric]);
                return <span key={hour} className={`usage-heat-cell level-${level}`} title={tooltipFor(cell)} />;
              })}
            </div>
          ))}
        </div>
      </div>
      <div className="usage-heatmap-legend">
        <span>低</span>
        {[0, 1, 2, 3, 4].map(lv => <span key={lv} className={`usage-heat-cell level-${lv}`} />)}
        <span>高</span>
      </div>
    </section>
  );
}

export function ModelHealthTimeline({
  overallSuccessRate,
  models,
}: {
  overallSuccessRate: number;
  models: UsageModelHealthRow[];
}) {
  return (
    <section className="usage-card">
      <div className="usage-card-header">
        <div>
          <h3>模型健康时间线</h3>
          <span className="usage-card-sub">绿=正常 · 黄=有重试/部分失败 · 红=失败为主</span>
        </div>
        <span className="usage-health-summary">{overallSuccessRate}% 成功</span>
      </div>
      {!models.length ? (
        <p className="usage-empty">当前时间范围内暂无模型请求记录。</p>
      ) : (
        <div className="usage-health-list">
          {models.map(row => (
            <div key={row.model} className="usage-health-row">
              <span className="usage-health-model" title={row.model}>{row.model}</span>
              <div className="usage-health-buckets" style={{ gridTemplateColumns: `repeat(${Math.max(1, row.buckets.length)}, minmax(6px, 1fr))` }}>
                {row.buckets.map(bucket => (
                  <span
                    key={bucket.bucket}
                    className={`usage-health-block state-${bucket.state}`}
                    title={`${bucket.label}\n总请求：${bucket.total}（成功 ${bucket.success} / 失败 ${bucket.failed} / 中断 ${bucket.interrupted} / 重试 ${bucket.retries}）`}
                  />
                ))}
              </div>
              <span className="usage-health-rate">{row.successRate}%</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function DonutDistributionChart({
  title,
  centerPrimary,
  centerSecondary,
  items,
  mode,
  currency,
}: {
  title: string;
  centerPrimary: string;
  centerSecondary: string;
  items: UsageModelDistributionItem[];
  mode: 'tokens' | 'cost';
  currency: UsageCurrency;
}) {
  const size = 128;
  const stroke = 14;
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const sorted = [...items]
    .sort((a, b) => (mode === 'tokens' ? b.totalTokens - a.totalTokens : b.cost - a.cost))
    .slice(0, 6);
  const total = sorted.reduce((sum, item) => sum + (mode === 'tokens' ? item.totalTokens : item.cost), 0);

  let offset = 0;
  const segments = sorted.map((item, idx) => {
    const value = mode === 'tokens' ? item.totalTokens : item.cost;
    const fraction = total > 0 ? value / total : 0;
    const dash = fraction * circumference;
    const currentOffset = offset;
    offset += dash;
    return { item, color: PALETTE[idx % PALETTE.length], dash, offset: currentOffset, value };
  });

  return (
    <section className="usage-card">
      <div className="usage-card-header">
        <h3>{title}</h3>
      </div>
      {!sorted.length ? (
        <p className="usage-empty">暂无可展示的分布数据。</p>
      ) : (
        <div className="usage-donut-body">
          <div className="usage-donut-svg-wrap">
            <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
              <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="var(--line, #2b302e)" strokeWidth={stroke} />
              {total > 0 && segments.map(seg => (
                <circle
                  key={`${seg.item.model}:${seg.item.runtimeKind}`}
                  cx={size / 2}
                  cy={size / 2}
                  r={radius}
                  fill="none"
                  stroke={seg.color}
                  strokeWidth={stroke}
                  strokeDasharray={`${seg.dash} ${circumference}`}
                  strokeDashoffset={-seg.offset}
                  transform={`rotate(-90 ${size / 2} ${size / 2})`}
                />
              ))}
            </svg>
            <div className="usage-donut-center">
              <strong>{centerPrimary}</strong>
              <span>{centerSecondary}</span>
            </div>
          </div>
          <ul className="usage-donut-legend">
            {segments.map(seg => {
              const share = mode === 'tokens' ? seg.item.tokenShare : seg.item.costShare;
              const valueText = mode === 'tokens'
                ? formatCompactTokens(seg.item.totalTokens)
                : seg.item.pricedRequests > 0 ? formatCurrency(seg.item.cost, currency) : '-';
              return (
                <li key={`${seg.item.model}:${seg.item.runtimeKind}`}>
                  <span className="usage-legend-dot" style={{ background: seg.color }} />
                  <span className="usage-legend-model" title={seg.item.model}>{seg.item.model}</span>
                  <span className="usage-legend-value">{valueText}</span>
                  <span className="usage-legend-share">{seg.value > 0 ? `${share.toFixed(1)}%` : '-'}</span>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}
