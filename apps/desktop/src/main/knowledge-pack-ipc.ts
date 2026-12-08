import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { app, dialog, type BrowserWindow } from 'electron';
import { z } from 'zod';
import { applyKnowledgePack, buildKnowledgePack, diffKnowledgePack, packCatalog, packKey, parseKnowledgePack, writeKnowledgePack } from '../../../../packages/knowledge-pack/src';
import type { LocalStore } from '../../../../packages/storage/src';
import { assertNoPlaintextCredentials } from '../../../../packages/knowledge/src/security';

const ids = z.array(z.string().min(1).max(4000)).max(100000).optional();
const request = z.object({
  scope: z.enum(['all', 'selected']), sourceIds: ids, projectKnowledgeIds: ids,
  knowledgeCaseIds: ids, manualIds: ids, expertIds: ids,
}).strict();
const choices = z.record(z.string().min(1).max(4100), z.enum(['skip', 'overwrite', 'copy']));
const filters = [{ name: '精工知识包', extensions: ['jinggongpack'] }];

export function registerKnowledgePackIpc(deps: {
  handle: (channel: string, handler: (...args: any[]) => unknown) => void;
  store: LocalStore;
  window: BrowserWindow;
  credentialScanner: () => (text: string) => boolean;
  dataRoot: string;
}): void {
  const { handle, store, window, credentialScanner, dataRoot } = deps;
  const scan = () => {
    const matchesCredential = credentialScanner();
    return (text: string) => {
      if (matchesCredential(text)) return true;
      try { assertNoPlaintextCredentials(text, { allowSchemaMetadata: true }); return false; }
      catch { return true; }
    };
  };
  let pending: ({ token: string; diff: ReturnType<typeof diffKnowledgePack> } & Awaited<ReturnType<typeof parseKnowledgePack>>) | undefined;
  let choosing = false;
  const build = (input: unknown) => buildKnowledgePack(store, request.parse(input), scan(), app.getVersion());
  handle('knowledge:pack-catalog', () => packCatalog(store));
  handle('knowledge:pack-export-preview', (input: unknown) => {
    const { manifest, estimatedBytes, product } = build(input);
    return { counts: manifest.counts, estimatedBytes, product, skippedSensitive: manifest.skippedSensitive };
  });
  handle('knowledge:pack-export', async (input: unknown) => {
    const built = build(input);
    const now = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium' })
      .format(new Date()).replace(' ', '-').replaceAll(':', '').replace(/^(\d{4})-(\d{2})-(\d{2})/, '$1$2$3');
    const target = await dialog.showSaveDialog(window, {
      title: '保存知识包', filters, defaultPath: '知识包-' + built.product + '-' + now + '.jinggongpack',
    });
    if (target.canceled || !target.filePath) return null;
    return writeKnowledgePack(target.filePath, built.manifest, built.json);
  });
  handle('knowledge:pack-import-preview', async () => {
    if (choosing) throw new Error('正在打开知识包，请稍候。');
    choosing = true;
    pending = undefined;
    try {
      const result = await dialog.showOpenDialog(window, { title: '选择知识包', properties: ['openFile'], filters });
      if (result.canceled || !result.filePaths[0]) return null;
      const parsed = await parseKnowledgePack(result.filePaths[0], scan());
      const token = randomUUID();
      const diff = diffKnowledgePack(store, parsed.payload);
      pending = { ...parsed, token, diff };
      return { token, manifest: parsed.manifest, skippedSensitive: parsed.skippedSensitive, ...diff };
    } finally { choosing = false; }
  });
  handle('knowledge:pack-import-apply', (token: unknown, input: unknown) => {
    if (!pending || pending.token !== z.uuid().parse(token)) throw new Error('导入预览已失效，请重新选择知识包。');
    const { payload, diff } = pending;
    const selected = choices.parse(input);
    const current = diffKnowledgePack(store, payload);
    if (JSON.stringify(diff) !== JSON.stringify(current)) throw new Error('本地知识已发生变化，请重新预览。');
    const keys = new Set([...diff.additions, ...diff.conflicts, ...diff.duplicates].map(item => packKey(item.kind, item.id)));
    if (!Object.keys(selected).every(key => keys.has(key))) throw new Error('导入选择含有未知条目。');
    const result = applyKnowledgePack(store, payload, selected, () => store.backup(path.join(dataRoot, 'database', 'backups', 'pre-knowledge-import-' + randomUUID() + '.db')));
    pending = undefined;
    return result;
  });
}
