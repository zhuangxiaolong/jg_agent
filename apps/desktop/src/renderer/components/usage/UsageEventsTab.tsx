import { Fragment, useEffect, useState } from 'react';
import {
  USAGE_DASHBOARD_RUNTIMES,
  formatUsageRuntimeLabel,
  type UsageApi,
  type UsageDashboardRuntimeKind,
  type UsageErrorCode,
  type UsageEventPage,
  type UsageStatus,
  type UsageTimeRange,
} from '../../../../../../packages/domain/src/usage';
import { formatCompactTokens, formatCurrency, formatDurationMs } from './UsageCharts';

const ERROR_LABELS: Record<UsageErrorCode, string> = {
  rate_limit: '限流/配额 (429)',
  timeout: '请求超时',
  auth: '鉴权/密钥错误',
  network: '网络异常',
  aborted: '中断/取消',
  runtime_error: '运行时错误',
  unknown: '其他错误',
};

const STATUS_LABELS: Record<UsageStatus, string> = {
  completed: '成功',
  failed: '失败',
  interrupted: '中断',
  cancelled: '已取消',
};

const SOURCE_LABELS = {
  turn: '主会话',
  quick_chat: '快聊',
  agent_task: '子任务',
} as const;

export function UsageEventsTab({
  api,
  onlyErrors,
  range,
  availableModels,
  availableRuntimes,
  refreshTick,
  onOpenSession,
}: {
  api: UsageApi;
  onlyErrors: boolean;
  range: UsageTimeRange;
  availableModels: string[];
  availableRuntimes: UsageDashboardRuntimeKind[];
  refreshTick: number;
  onOpenSession?: (sessionId: string) => void;
}) {
  const [status, setStatus] = useState<UsageStatus | 'all'>('all');
  const [errorCode, setErrorCode] = useState<UsageErrorCode | 'all'>('all');
  const [runtimeKind, setRuntimeKind] = useState<UsageDashboardRuntimeKind | 'all'>('all');
  const [model, setModel] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<UsageEventPage | null>(null);
  const pageSize = 50;

  useEffect(() => {
    setPage(1);
  }, [onlyErrors, range, status, errorCode, runtimeKind, model, query]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    void api.events({
      range,
      onlyErrors,
      status: onlyErrors ? 'all' : status,
      errorCode: onlyErrors ? errorCode : 'all',
      runtimeKind,
      model: model === 'all' ? undefined : model,
      query: query.trim() || undefined,
      page,
      pageSize,
    }).then(result => {
      if (active) setData(result);
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [api, onlyErrors, range, status, errorCode, runtimeKind, model, query, page, refreshTick]);

  const totalPages = Math.max(1, Math.ceil((data?.total ?? 0) / pageSize));

  return (
    <div className="usage-events-section">
      {onlyErrors && data && (
        <div className="usage-error-pills">
          <button type="button" className={errorCode === 'all' ? 'active' : ''} onClick={() => setErrorCode('all')}>
            全部异常 ({data.total})
          </button>
          {(Object.keys(ERROR_LABELS) as UsageErrorCode[]).map(code => {
            const count = data.errorCounts[code] ?? 0;
            if (!count && errorCode !== code) return null;
            return (
              <button key={code} type="button" className={errorCode === code ? 'active' : ''} onClick={() => setErrorCode(code)}>
                {ERROR_LABELS[code]} ({count})
              </button>
            );
          })}
        </div>
      )}

      <div className="usage-filter-bar">
        {!onlyErrors && (
          <select aria-label="按状态筛选" value={status} onChange={e => setStatus(e.target.value as UsageStatus | 'all')}>
            <option value="all">全部状态</option>
            <option value="completed">成功</option>
            <option value="failed">失败</option>
            <option value="interrupted">中断</option>
            <option value="cancelled">已取消</option>
          </select>
        )}
        <div className="usage-segmented" role="group" aria-label="按 Runtime 筛选">
          <button type="button" className={runtimeKind === 'all' ? 'active' : ''} onClick={() => setRuntimeKind('all')}>全部</button>
          {USAGE_DASHBOARD_RUNTIMES.filter(item => !availableRuntimes.length || availableRuntimes.includes(item.kind)).map(item => (
            <button key={item.kind} type="button" className={runtimeKind === item.kind ? 'active' : ''} onClick={() => setRuntimeKind(item.kind)}>
              {item.label}
            </button>
          ))}
        </div>
        <select aria-label="按模型筛选" value={model} onChange={e => setModel(e.target.value)}>
          <option value="all">全部模型</option>
          {availableModels.map(item => <option key={item} value={item}>{item}</option>)}
        </select>
        <input
          type="search"
          placeholder="搜索模型、错误摘要或会话 ID…"
          value={query}
          onChange={e => setQuery(e.target.value)}
        />
        <span className="usage-filter-count">{loading ? '加载中…' : `共 ${data?.total ?? 0} 条`}</span>
      </div>

      <div className="usage-table-card">
        <table className="usage-data-table">
          <thead>
            <tr>
              <th>时间</th>
              <th>来源</th>
              <th>模型 / Runtime</th>
              <th>状态</th>
              <th>输入 / 输出 / 缓存</th>
              <th>估算费用</th>
              <th>首字 / 总耗时</th>
              <th>重试</th>
              {onlyErrors && <th>错误分类与摘要</th>}
            </tr>
          </thead>
          <tbody>
            {data?.items.map(item => {
              const expanded = expandedId === item.id;
              const itemStatus = item.status ?? 'completed';
              return (
                <Fragment key={item.id}>
                  <tr className={`usage-event-row usage-row-${itemStatus}`} onClick={() => setExpandedId(expanded ? null : item.id)}>
                    <td>{new Date(item.createdAt).toLocaleString()}</td>
                    <td><span className="usage-tag">{SOURCE_LABELS[item.sourceKind ?? 'turn']}</span></td>
                    <td>
                      <div className="usage-model-cell">
                        <strong>{item.model || '未命名'}</strong>
                        <span>{formatUsageRuntimeLabel(item.runtimeKind)}</span>
                      </div>
                    </td>
                    <td><span className={`usage-status-pill usage-status-${itemStatus}`}>{STATUS_LABELS[itemStatus]}</span></td>
                    <td>
                      {item.hasUsage !== false
                        ? `${formatCompactTokens(item.inputTokens ?? 0)} / ${formatCompactTokens(item.outputTokens ?? 0)} / ${formatCompactTokens(item.cachedTokens ?? 0)}`
                        : <span className="usage-muted">未上报</span>}
                    </td>
                    <td>{item.priced && item.cost !== undefined ? formatCurrency(item.cost, item.currency, 4) : <span className="usage-muted">-</span>}</td>
                    <td>{formatDurationMs(item.ttftMs)} / {formatDurationMs(item.durationMs)}</td>
                    <td>{item.retryCount ? <span className="usage-retry-badge">{item.retryCount}</span> : '0'}</td>
                    {onlyErrors && (
                      <td className="usage-error-cell">
                        {item.errorCode && <span className="usage-error-code">{ERROR_LABELS[item.errorCode]}</span>}
                        <span title={item.errorSummary}>{item.errorSummary || (item.retryCount ? '发生重试后恢复' : '-')}</span>
                      </td>
                    )}
                  </tr>
                  {expanded && (
                    <tr className="usage-detail-row">
                      <td colSpan={onlyErrors ? 9 : 8}>
                        <div className="usage-detail-box">
                          <div><span>事件 ID：</span><code>{item.id}</code></div>
                          {item.sessionId && (
                            <div>
                              <span>会话 ID：</span><code>{item.sessionId}</code>
                              {onOpenSession && <button type="button" className="usage-link-btn" onClick={() => onOpenSession(item.sessionId!)}>打开会话</button>}
                            </div>
                          )}
                          {item.errorSummary && <div><span>错误详情（已脱敏）：</span><code>{item.errorSummary}</code></div>}
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
        {!loading && !data?.items.length && <p className="usage-empty">当前筛选条件下暂无记录。</p>}
      </div>

      {totalPages > 1 && (
        <div className="usage-pagination">
          <button type="button" disabled={page <= 1} onClick={() => setPage(p => Math.max(1, p - 1))}>上一页</button>
          <span>第 {page} / {totalPages} 页</span>
          <button type="button" disabled={page >= totalPages} onClick={() => setPage(p => Math.min(totalPages, p + 1))}>下一页</button>
        </div>
      )}
    </div>
  );
}
