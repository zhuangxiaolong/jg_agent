import { useEffect, useState } from 'react';
import type { UsageApi, UsageSettings, UsageTimeRange } from '../../../../../../packages/domain/src/usage';

export function UsageSettingsTab({
  api,
  settings,
  range,
  onSaveSettings,
  onRefresh,
}: {
  api: UsageApi;
  settings: UsageSettings;
  range: UsageTimeRange;
  onSaveSettings: (next: UsageSettings) => Promise<void>;
  onRefresh: () => void;
}) {
  const [enabled, setEnabled] = useState(settings.enabled !== false);
  const [retainDays, setRetainDays] = useState(settings.retainDays ?? 90);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    setEnabled(settings.enabled !== false);
    setRetainDays(settings.retainDays ?? 90);
  }, [settings]);

  async function handleSave() {
    setBusy('save');
    setNotice('');
    try {
      await onSaveSettings({ ...settings, enabled, retainDays });
      setNotice('采集与保留策略已保存。');
    } finally {
      setBusy('');
    }
  }

  async function handlePrune() {
    setBusy('prune');
    setNotice('');
    try {
      const result = await api.prune(retainDays);
      setNotice(`已清理 ${result.deleted} 条超过 ${retainDays} 天的历史记录，当前剩余 ${result.remaining} 条。`);
      onRefresh();
    } finally {
      setBusy('');
    }
  }

  async function handleExport(format: 'csv' | 'json') {
    setBusy(format);
    setNotice('');
    try {
      const result = await api.exportData({ format, query: { range } });
      if (!result.canceled) setNotice(`已导出 ${result.count} 条记录到 ${result.filePath}`);
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="usage-settings-section">
      <section className="usage-card">
        <div className="usage-card-header">
          <div>
            <h3>采集与性能控制</h3>
            <span className="usage-card-sub">默认采用异步防抖批量落库与 SQLite 端聚合，不阻塞对话流式输出。</span>
          </div>
        </div>
        <div className="usage-settings-rows">
          <label className="usage-checkbox-row">
            <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
            <span>启用本地用量与健康度采集（关闭后零采集、零写入）</span>
          </label>
          <label className="usage-inline-field">
            <span>历史数据保留天数</span>
            <select value={retainDays} onChange={e => setRetainDays(Number(e.target.value))}>
              <option value={30}>30 天</option>
              <option value={90}>90 天（推荐）</option>
              <option value={180}>180 天</option>
              <option value={365}>365 天</option>
            </select>
          </label>
        </div>
        <div className="usage-form-actions">
          <button type="button" className="primary-button" disabled={!!busy} onClick={() => void handleSave()}>{busy === 'save' ? '保存中…' : '保存设置'}</button>
          <button type="button" className="secondary-button" disabled={!!busy} onClick={() => void handlePrune()}>{busy === 'prune' ? '清理中…' : '立即清理过期记录'}</button>
        </div>
      </section>

      <section className="usage-card">
        <div className="usage-card-header">
          <div>
            <h3>导出当前时间范围明细</h3>
            <span className="usage-card-sub">支持导出为 UTF-8 CSV（Excel 直接打开不乱码）或 JSON。</span>
          </div>
        </div>
        <div className="usage-form-actions">
          <button type="button" className="secondary-button" disabled={!!busy} onClick={() => void handleExport('csv')}>{busy === 'csv' ? '导出中…' : '导出 CSV'}</button>
          <button type="button" className="secondary-button" disabled={!!busy} onClick={() => void handleExport('json')}>{busy === 'json' ? '导出中…' : '导出 JSON'}</button>
          {notice && <span className="usage-notice">{notice}</span>}
        </div>
      </section>
    </div>
  );
}
