import { useState } from 'react';
import type { ExportPreview, ExportRequest, ImportPreview, KnowledgePackApi, KnowledgePackKind, PackDecision, PackEntry } from '../../../../packages/domain/src/knowledge-pack';

const labels: Record<KnowledgePackKind, string> = {
  sources: '知识来源', documents: '文档', chunks: '分块', symbols: '代码符号', relations: '知识关系',
  projectKnowledge: '项目知识', knowledgeCases: '诊断案例', manuals: '操作手册', experts: '专家档案',
};
const keyOf = (entry: PackEntry) => entry.kind + ':' + entry.id;
const size = (bytes: number) => bytes < 1024 * 1024 ? (bytes / 1024).toFixed(1) + ' KiB' : (bytes / 1024 / 1024).toFixed(1) + ' MiB';
const countText = (counts: ExportPreview['counts']) => (Object.keys(labels) as KnowledgePackKind[])
  .map(kind => labels[kind] + ' ' + counts[kind]).join(' · ');

export function KnowledgePackPanel({ api, onImported }: { api: KnowledgePackApi; onImported: () => Promise<void> }) {
  const [mode, setMode] = useState<'export' | 'import'>();
  const [scope, setScope] = useState<ExportRequest['scope']>('all');
  const [catalog, setCatalog] = useState<PackEntry[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [preview, setPreview] = useState<ExportPreview>();
  const [imported, setImported] = useState<ImportPreview>();
  const [decisions, setDecisions] = useState<Record<string, PackDecision>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const selection = (kind: KnowledgePackKind) => catalog.filter(item => item.kind === kind && selected.includes(keyOf(item))).map(item => item.id);
  const request: ExportRequest = scope === 'all' ? { scope } : {
    scope, sourceIds: selection('sources'), projectKnowledgeIds: selection('projectKnowledge'),
    knowledgeCaseIds: selection('knowledgeCases'), manualIds: selection('manuals'), expertIds: selection('experts'),
  };

  async function run(action: () => Promise<void>) {
    setBusy(true); setError(''); setMessage('');
    try { await action(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }

  function openExport() {
    void run(async () => { setCatalog(await api.packCatalog()); setMode('export'); setPreview(undefined); });
  }
  function openImport() {
    void run(async () => {
      const result = await api.packImportPreview();
      if (result) { setImported(result); setDecisions({}); setMode('import'); }
    });
  }
  function reset() { setMode(undefined); setPreview(undefined); setImported(undefined); setError(''); }

  function importGroup(title: string, entries: PackEntry[], type: 'addition' | 'duplicate' | 'conflict') {
    return <details open={type === 'conflict'}>
      <summary>{title}（{entries.length}）</summary>
      {(Object.keys(labels) as KnowledgePackKind[]).map(kind => {
        const rows = entries.filter(item => item.kind === kind);
        return rows.length > 0 && <fieldset key={kind}>
          <legend>{labels[kind]}（{rows.length}）</legend>
          {rows.map(entry => <label className="knowledge-pack-row" key={keyOf(entry)}>
            <span title={entry.id}>{entry.title}</span>
            <select aria-label={entry.title + '的导入方式'} disabled={busy}
              value={decisions[keyOf(entry)] ?? (type === 'addition' ? '' : 'skip')}
              onChange={event => setDecisions(previous => {
                const next = { ...previous };
                if (event.target.value) next[keyOf(entry)] = event.target.value as PackDecision;
                else delete next[keyOf(entry)];
                return next;
              })}>
              {type === 'addition' && <option value="">新增</option>}
              <option value="skip">跳过</option>
              {type === 'conflict' && <option value="overwrite">覆盖</option>}
              {type !== 'addition' && <option value="copy">保留副本</option>}
            </select>
          </label>)}
        </fieldset>;
      })}
    </details>;
  }

  return <div className="knowledge-pack">
    <div className="knowledge-pack-actions">
      <button type="button" className="knowledge-action" disabled={busy} onClick={openExport}>导出知识包</button>
      <button type="button" className="knowledge-action" disabled={busy} onClick={openImport}>导入知识包</button>
    </div>
    {error && <p className="knowledge-message" role="alert">{error}</p>}
    {message && <p className="knowledge-message" role="status">{message}</p>}
    {mode === 'export' && <section className="knowledge-pack-editor" aria-label="导出知识包设置">
      <div className="knowledge-pack-actions">
        <label>导出范围 <select value={scope} disabled={busy} onChange={event => { setScope(event.target.value as ExportRequest['scope']); setPreview(undefined); }}>
          <option value="all">全部</option><option value="selected">选中条目</option>
        </select></label>
        <button type="button" className="knowledge-action" disabled={busy} onClick={reset}>关闭</button>
      </div>
      {scope === 'selected' && <div className="knowledge-pack-list">
        {(Object.keys(labels) as KnowledgePackKind[]).map(kind => {
          const rows = catalog.filter(item => item.kind === kind);
          return rows.length > 0 && <fieldset key={kind}>
            <legend>{labels[kind]}</legend>
            {rows.map(entry => <label className="knowledge-pack-row" key={keyOf(entry)}>
              <input type="checkbox" checked={selected.includes(keyOf(entry))} disabled={busy} onChange={event => {
                setSelected(previous => event.target.checked ? [...previous, keyOf(entry)] : previous.filter(item => item !== keyOf(entry)));
                setPreview(undefined);
              }} /><span>{entry.title}</span>
            </label>)}
          </fieldset>;
        })}
      </div>}
      {preview && <p role="status">{countText(preview.counts)}。预计 {size(preview.estimatedBytes)}，排除敏感条目 {preview.skippedSensitive} 项。</p>}
      <div className="knowledge-pack-actions">
        <button type="button" className="knowledge-action" disabled={busy || (scope === 'selected' && !selected.length)}
          onClick={() => void run(async () => setPreview(await api.packExportPreview(request)))}>预估条数和大小</button>
        <button type="button" className="knowledge-action" disabled={busy || !preview} onClick={() => void run(async () => {
          const result = await api.packExport(request);
          if (result) { reset(); setMessage('已保存到 ' + result.filePath + '。' + countText(result.counts) + '。排除敏感条目 ' + result.skippedSensitive + ' 项，包大小 ' + size(result.bytes) + '。'); }
        })}>选择保存位置</button>
      </div>
    </section>}
    {mode === 'import' && imported && <section className="knowledge-pack-editor" aria-label="导入知识包预览">
      <p>知识包 v{imported.manifest.version} · 由 {imported.manifest.producer.appVersion} 导出 · 排除敏感条目 {imported.skippedSensitive} 项</p>
      <div className="knowledge-pack-list">
        {importGroup('新增', imported.additions, 'addition')}
        {importGroup('重复', imported.duplicates, 'duplicate')}
        {importGroup('冲突', imported.conflicts, 'conflict')}
      </div>
      <div className="knowledge-pack-actions">
        <button type="button" className="knowledge-action" disabled={busy} onClick={() => void run(async () => {
          const result = await api.packImportApply(imported.token, decisions);
          reset();
          setMessage('已写入 ' + result.applied + ' 项，其中覆盖 ' + result.overwritten + ' 项，跳过 ' + result.skipped + ' 项。');
          await onImported();
        })}>确认导入</button>
        <button type="button" className="knowledge-action" disabled={busy} onClick={reset}>取消</button>
      </div>
    </section>}
  </div>;
}
