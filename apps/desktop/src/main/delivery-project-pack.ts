import { randomUUID } from 'node:crypto';
import { open, writeFile } from 'node:fs/promises';
import { app, dialog, type BrowserWindow } from 'electron';
import { zipSync, unzipSync } from 'fflate';
import { z } from 'zod';
import { stableTaskJson, taskContentHash } from '../../../../packages/agent-orchestrator/src';
import { deliveryHash, portableDeliveryValue } from '../../../../packages/delivery/src';
import type { PackageEnvelope } from '../../../../packages/domain/src';
import type { LocalStore } from '../../../../packages/storage/src';

const FORMAT = 'jinggong-delivery-project';
const LIMIT = 32 * 1024 * 1024;
const filters = [{ name: '交付项目包', extensions: ['zip'] }];
const entries = z.array(z.record(z.string(), z.unknown()));
const envelopeSchema = z.object({
  format: z.literal(FORMAT), version: z.literal(1), exportedAt: z.iso.datetime({ offset: true }),
  producer: z.object({ app: z.literal('jinggong-agent'), appVersion: z.string() }),
  payloadHash: z.string().regex(/^[a-f0-9]{64}$/),
  payload: z.object({ project: z.object({ id: z.string(), name: z.string() }), tasks: entries, milestones: entries, issues: entries,
    meetings: entries, documents: entries, packages: entries, verification: entries }),
});
type Payload = z.infer<typeof envelopeSchema>['payload'];

export function parseProjectPackage(bytes: Uint8Array) {
  if (bytes.length > LIMIT) throw new Error('交付项目包超过 32 MiB');
  let data: unknown;
  try {
    const files = unzipSync(bytes, { filter: item => {
      if (item.name !== 'project.json' || item.originalSize > LIMIT) throw new Error('交付项目包条目无效');
      return true;
    } });
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(files['project.json']));
  } catch { throw new Error('交付项目包已损坏或文件格式无效'); }
  const result = envelopeSchema.safeParse(data);
  if (!result.success || result.data.payloadHash !== taskContentHash((data as PackageEnvelope<Payload>).payload)) throw new Error('交付项目包的格式、版本或内容校验失败');
  return result.data;
}

export function registerDeliveryProjectPack(input: {
  handle: (channel: string, fn: (...args: any[]) => unknown) => void;
  store: LocalStore;
  window: BrowserWindow;
  scan: (value: string) => void;
}): void {
  const { handle, store, window } = input;
  handle('delivery:project-export', async (value: unknown) => {
    const id = z.string().min(1).max(128).parse(value);
    const project = store.listDeliveryTaskProjects().find(item => item.id === id) ?? store.getDiagnosticLegacyProject(id);
    if (!project) throw new Error('交付项目不存在');
    const sessionMap = new Map([...store.listSessionsByDeliveryProject(id), ...store.listSessionsByProject(id)].map(item => [item.id, item]));
    const sessions = [...sessionMap.values()];
    const relatedIds = new Set(sessions.map(item => item.id));
    const rows = store.listDeliveryProjectArchiveRows(id);
    const tasks = [...rows.tasks, ...sessions.map(({ id, title, alias, status, createdAt }) => ({ id, title, alias, status, createdAt }))];
    const packages = store.listDeliveryPackages().filter(item => item.status === 'success' && (item.projectId === id || relatedIds.has(item.taskId)))
      .map(({ id, taskId, jiraKey, revision, outputSha256, createdAt }) => ({ id, taskId, jiraKey, revision, outputSha256, createdAt }));
    const verification = sessions.flatMap(item => store.listEvidence({ sessionId: item.id }))
      .filter(item => item.origin === 'verification').map(({ id, kind, originId, sessionId, locator, contentHash, createdAt }) => ({ id, kind, originId, sessionId, locator, contentHash, createdAt }));
    const documents = rows.documents.map(({ id, name, title, sha256, digest, updatedAt, status }) => ({ id, name, title, sha256, digest, updatedAt, status }));
    const payload: Payload = portableDeliveryValue({ ...rows, project, tasks, documents, packages, verification });
    const exportedAt = new Date().toISOString();
    const envelope: PackageEnvelope<Payload> = { format: FORMAT, version: 1, exportedAt,
      producer: { app: 'jinggong-agent', appVersion: app.getVersion() }, payloadHash: taskContentHash(payload), payload };
    const text = stableTaskJson(envelope);
    input.scan(text);
    if (Buffer.byteLength(text) > LIMIT) throw new Error('交付项目包超过 32 MiB');
    const packed = zipSync({ 'project.json': Buffer.from(text) });
    const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' }).format(new Date(exportedAt));
    const filename = project.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 60);
    const target = await dialog.showSaveDialog(window, {
      defaultPath: 'DeliveryProject_' + filename + '_' + date + '_r' + (Math.max(0, ...packages.map(item => item.revision)) + 1) + '_' + randomUUID().slice(0, 8) + '.zip', filters,
    });
    if (target.canceled || !target.filePath) return null;
    await writeFile(target.filePath, packed, { flag: 'wx' });
    return { filePath: target.filePath, sha256: deliveryHash(packed) };
  });
  handle('delivery:project-preview', async () => {
    const selected = await dialog.showOpenDialog(window, { title: '选择交付项目包', properties: ['openFile'], filters });
    if (selected.canceled || !selected.filePaths[0]) return null;
    const file = await open(selected.filePaths[0], 'r');
    let bytes: Buffer;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > LIMIT) throw new Error('请选择不超过 32 MiB 的交付项目包');
      bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const part = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!part.bytesRead) throw new Error('交付项目包读取过程中发生变化');
        offset += part.bytesRead;
      }
    } finally { await file.close(); }
    const { payload, exportedAt } = parseProjectPackage(bytes);
    input.scan(payload.project.name);
    return { projectName: payload.project.name, exportedAt,
      counts: Object.fromEntries(Object.entries(payload).filter(([, value]) => Array.isArray(value)).map(([key, value]) => [key, (value as unknown[]).length])) };
  });
}
