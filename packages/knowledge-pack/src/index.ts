import { randomUUID } from 'node:crypto';
import { open, rename, rm, writeFile } from 'node:fs/promises';
import { unzipSync, zipSync } from 'fflate';
import { stableTaskJson, taskContentHash } from '../../agent-orchestrator/src';
import type { ExportRequest, ExportResult, ImportPreview, ImportResult, KnowledgePackKind, KnowledgePackPayload, PackageManifest, PackCounts, PackDecision, PackEntry } from '../../domain/src/knowledge-pack';
import { chunkKnowledgeText } from '../../knowledge/src';
import type { LocalStore } from '../../storage/src';
import { manifestSchema, payloadSchema } from './schema';

const MAX_BYTES = 256 * 1024 * 1024;
type Scan = (text: string) => boolean;
type Entry<K extends KnowledgePackKind> = KnowledgePackPayload[K][number];
const groups = {
  sources: '知识来源', documents: '文档', chunks: '分块', symbols: '代码符号', relations: '知识关系',
  projectKnowledge: '项目知识', knowledgeCases: '诊断案例', manuals: '操作手册', experts: '专家档案',
} satisfies Record<KnowledgePackKind, string>;
const kinds = Object.keys(groups) as KnowledgePackKind[];

export function packKey(kind: KnowledgePackKind, id: string): string { return kind + ':' + id; }

function items<K extends KnowledgePackKind>(payload: KnowledgePackPayload, kind: K): Array<Entry<K>> {
  return payload[kind] as Array<Entry<K>>;
}

function packEntry(kind: KnowledgePackKind, value: Entry<KnowledgePackKind>): PackEntry {
  const item = 'manual' in value ? value.manual : value;
  return { kind, id: item.id, title: 'title' in item ? item.title : 'name' in item ? item.name : 'locator' in item ? item.locator : item.id };
}

function counts(payload: KnowledgePackPayload): PackCounts {
  return Object.fromEntries(kinds.map(kind => [kind, payload[kind].length])) as PackCounts;
}

function safeLocator(value: string): boolean {
  return !/^(?:[a-z]:|[\\/]|~[\\/]|[a-z][-+.\w]*:\/\/)/i.test(value) && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value);
}

function safeMetadata(item: unknown): boolean {
  if (typeof item === 'string') return !/^(?:[a-z]:[\\/]|[\\/]{2}|\/[^/])/i.test(item.trim());
  return !item || typeof item !== 'object' || Object.values(item).every(safeMetadata);
}

function scanEntry(item: unknown, scan: Scan): boolean {
  if (typeof item === 'string') return scan(item);
  return !!item && typeof item === 'object' && Object.entries(item).some(([key, value]) => scan(key) || scanEntry(value, scan));
}

function sanitize(payload: KnowledgePackPayload, scan: Scan): { payload: KnowledgePackPayload; skippedSensitive: number } {
  let skippedSensitive = 0;
  function allowed(value: unknown): boolean {
    if (scanEntry(value, scan)) { skippedSensitive++; return false; }
    return true;
  }
  const sources = payload.sources.map(({ rootPath: _root, error: _error, imported: _imported, ...source }) => source).filter(allowed);
  const sourceIds = new Set(sources.map(item => item.id));
  const documents = payload.documents.filter(item => sourceIds.has(item.sourceId) && safeLocator(item.locator) && safeMetadata(item.metadata) && allowed(item));
  const documentIds = new Set(documents.map(item => item.id));
  const chunks = payload.chunks.filter(item => documentIds.has(item.documentId) && safeLocator(item.locator) && allowed(item));
  const symbols = payload.symbols.filter(item => sourceIds.has(item.sourceId) && safeLocator(item.filePath) && allowed(item));
  const manuals = payload.manuals.flatMap(({ manual, chunks }) => {
    if (!allowed(manual)) return [];
    const safeChunks = chunks.filter(allowed);
    return [{ manual: { ...manual, chunkCount: safeChunks.length, extractedChars: safeChunks.reduce((sum, item) => sum + item.content.length, 0) }, chunks: safeChunks }];
  });
  const projectKnowledge = payload.projectKnowledge.filter(allowed);
  const knowledgeCases = payload.knowledgeCases.filter(allowed);
  const experts = payload.experts.filter(allowed);
  const endpoints = new Set([...sourceIds, ...documentIds, ...chunks.map(item => item.id), ...symbols.map(item => item.id),
    ...manuals.map(item => item.manual.id), ...projectKnowledge.map(item => item.id), ...knowledgeCases.map(item => item.id), ...experts.map(item => item.id)]);
  const relations = payload.relations.filter(item => endpoints.has(item.fromId) && endpoints.has(item.toId) && allowed(item));
  return { payload: { sources, documents, chunks, symbols, manuals, relations, projectKnowledge, knowledgeCases, experts }, skippedSensitive };
}

function snapshot(store: LocalStore, request: ExportRequest, includeUnapproved = false): KnowledgePackPayload {
  const selected = (ids: string[] | undefined, id: string) => request.scope === 'all' || !!ids?.includes(id);
  const sources = store.listKnowledgeSources().filter(item => selected(request.sourceIds, item.id));
  const sourceIds = new Set(sources.map(item => item.id));
  const documents = store.listKnowledgeDocuments().filter(item => sourceIds.has(item.sourceId));
  const documentIds = new Set(documents.map(item => item.id));
  const chunks = store.listKnowledgeChunks().filter(item => documentIds.has(item.documentId));
  // 资料管理中的文档以稳定 ID 投影到知识中心，导入以后仍可用分块检索。
  for (const item of store.listDocuments()) {
    const sourceId = 'document:' + item.id;
    if (!selected(request.sourceIds, sourceId) || sourceIds.has(sourceId)) continue;
    sources.push({ id: sourceId, kind: 'managed_document', name: item.name, system: item.system,
      status: item.enabled ? 'active' : 'disabled', trust: 'user_confirmed', contentHash: item.digest, createdAt: item.createdAt, updatedAt: item.createdAt });
    const id = sourceId + ':content';
    documents.push({ id, sourceId, kind: item.kind, title: item.name, locator: item.name, contentHash: item.digest, system: item.system, updatedAt: item.createdAt });
    chunks.push(...chunkKnowledgeText(id, item.name, item.content).map(chunk => ({ ...chunk, id: id + ':' + chunk.ordinal })));
  }
  const manuals = store.listOperationManuals()
    .filter(item => selected(request.manualIds, item.id) || selected(request.sourceIds, 'manual:' + item.id))
    .map(({ originalStorageKey: _key, pendingReplacement: _replacement, resumeStatus: _resume, bundled: _bundled, ...manual }) => ({
      manual, chunks: store.listOperationManualChunks(manual.id),
    }));
  return { sources, documents, chunks,
    symbols: store.listKnowledgeSymbols().filter(item => sourceIds.has(item.sourceId)),
    relations: store.listKnowledgeRelations(),
    projectKnowledge: store.listProjectKnowledge().filter(item => selected(request.projectKnowledgeIds, item.id)),
    knowledgeCases: (includeUnapproved ? store.listAllDiagnosticKnowledge() : store.listApprovedDiagnosticKnowledge())
      .filter(item => selected(request.knowledgeCaseIds, item.id)),
    manuals, experts: store.expertProfiles().filter(item => selected(request.expertIds, item.id)),
  };
}

export function packCatalog(store: LocalStore): PackEntry[] {
  const entries = store.listKnowledgeSources().map(item => packEntry('sources', item));
  const ids = new Set(entries.map(item => item.id));
  for (const item of store.listDocuments()) {
    const id = 'document:' + item.id;
    if (!ids.has(id)) entries.push({ kind: 'sources', id, title: item.name });
  }
  return entries.concat(
    store.listProjectKnowledge().map(item => packEntry('projectKnowledge', item)),
    store.listApprovedDiagnosticKnowledge().map(item => packEntry('knowledgeCases', item)),
    store.listOperationManuals().map(item => ({ kind: 'manuals', id: item.id, title: item.name })),
    store.expertProfiles().map(item => packEntry('experts', item)),
  );
}

export function buildKnowledgePack(store: LocalStore, request: ExportRequest, scan: Scan, appVersion: string) {
  const { payload, skippedSensitive } = sanitize(snapshot(store, request), scan);
  for (const kind of kinds) items(payload, kind).sort((a, b) => {
    const left = packEntry(kind, a).id, right = packEntry(kind, b).id;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  const json = stableTaskJson(payload);
  const estimatedBytes = Buffer.byteLength(json);
  if (estimatedBytes > MAX_BYTES - 65536) throw new Error('知识包超过 256 MiB，请分批导出。');
  const manifest: PackageManifest = {
    format: 'jinggong-knowledge-pack', version: 1, exportedAt: new Date().toISOString(),
    producer: { app: 'jinggong-agent', appVersion }, payloadHash: taskContentHash(payload),
    scope: request.scope, counts: counts(payload), skippedSensitive,
  };
  const systems = new Set([...payload.sources.flatMap(item => item.system ? [item.system] : []),
    ...payload.manuals.map(item => item.manual.productType), ...payload.knowledgeCases.map(item => item.product)]);
  return { manifest, payload, json, estimatedBytes, product: systems.size === 1 ? [...systems][0] : '通用' };
}

export async function writeKnowledgePack(filePath: string, manifest: PackageManifest, json: string): Promise<ExportResult> {
  const bytes = zipSync({ 'manifest.json': Buffer.from(stableTaskJson(manifest)), 'payload.json': Buffer.from(json) }, { level: 3 });
  if (bytes.length > MAX_BYTES) throw new Error('知识包超过 256 MiB，请分批导出。');
  const temporary = filePath + '.' + randomUUID() + '.tmp';
  try { await writeFile(temporary, bytes, { flag: 'wx' }); await rename(temporary, filePath); }
  finally { await rm(temporary, { force: true }); }
  return { filePath, counts: manifest.counts, skippedSensitive: manifest.skippedSensitive, bytes: bytes.length };
}

export async function parseKnowledgePack(filePath: string, scan: Scan) {
  const handle = await open(filePath, 'r');
  let bytes: Buffer;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('请选择不超过 256 MiB 的知识包。');
    bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!result.bytesRead) throw new Error('知识包读取过程中发生变化，请重新选择。');
      offset += result.bytesRead;
    }
    if ((await handle.stat()).size !== bytes.length) throw new Error('知识包读取过程中发生变化，请重新选择。');
  } finally { await handle.close(); }
  let meta: unknown, raw: unknown;
  try {
    const seen = new Set<string>();
    const files = unzipSync(bytes, { filter: entry => {
      if (seen.has(entry.name) || !['manifest.json', 'payload.json'].includes(entry.name)
        || entry.originalSize > (entry.name === 'manifest.json' ? 65536 : MAX_BYTES - 65536)) throw new Error('知识包条目无效');
      seen.add(entry.name);
      return true;
    } });
    const decode = new TextDecoder('utf-8', { fatal: true });
    meta = JSON.parse(decode.decode(files['manifest.json']));
    raw = JSON.parse(decode.decode(files['payload.json']));
  } catch { throw new Error('知识包损坏或文件格式无效。'); }
  const header = meta as Partial<PackageManifest> | null;
  if (header?.format !== 'jinggong-knowledge-pack') throw new Error('所选文件不是精工知识包。');
  if (typeof header.version === 'number' && header.version > 1) throw new Error('知识包版本较新，请升级应用后导入。');
  const parsedManifest = manifestSchema.safeParse(meta);
  if (!parsedManifest.success) throw new Error('知识包清单格式或版本无效。');
  try {
    if (taskContentHash(raw) !== parsedManifest.data.payloadHash) throw new Error();
  } catch { throw new Error('知识包内容校验失败，文件可能已损坏。'); }
  const parsedPayload = payloadSchema.safeParse(raw);
  if (!parsedPayload.success) throw new Error('知识包包含格式无效的条目。');
  const payload = parsedPayload.data;
  for (const kind of kinds) {
    const keys = payload[kind].map(item => packEntry(kind, item).id);
    if (new Set(keys).size !== keys.length || parsedManifest.data.counts[kind] !== keys.length) throw new Error('知识包条目数量或标识无效。');
  }
  const manualChunkIds = new Set<string>();
  for (const { manual, chunks } of payload.manuals) for (const chunk of chunks) {
    if (chunk.manualId !== manual.id || manualChunkIds.has(chunk.id)) throw new Error('手册分块的归属或标识无效。');
    manualChunkIds.add(chunk.id);
  }
  return { manifest: parsedManifest.data, ...sanitize(payload, scan) };
}

function equivalent(kind: KnowledgePackKind, value: Entry<KnowledgePackKind>): string {
  if (kind === 'sources') {
    const { rootPath: _root, error: _error, imported: _imported, ...item } = value as Entry<'sources'>;
    return taskContentHash({ ...item, trust: item.trust === 'system' ? 'user_confirmed' : item.trust });
  }
  if (kind === 'relations') {
    const item = value as Entry<'relations'>;
    return taskContentHash({ ...item, trust: item.trust === 'system' ? 'user_confirmed' : item.trust });
  }
  if (kind === 'experts') return taskContentHash({ ...value, builtin: false, isDefault: false });
  if (kind === 'manuals') {
    const entry = value as Entry<'manuals'>;
    return taskContentHash({ ...entry, manual: { ...entry.manual, chunkCount: entry.chunks.length,
      extractedChars: entry.chunks.reduce((sum, chunk) => sum + chunk.content.length, 0) } });
  }
  return taskContentHash(value);
}

export function diffKnowledgePack(store: LocalStore, payload: KnowledgePackPayload): Pick<ImportPreview, 'additions' | 'duplicates' | 'conflicts'> {
  const current = snapshot(store, { scope: 'all' }, true);
  const result: ReturnType<typeof diffKnowledgePack> = { additions: [], duplicates: [], conflicts: [] };
  for (const kind of kinds) {
    const existing = new Map(current[kind].map(item => [packEntry(kind, item).id, item]));
    for (const item of payload[kind]) {
      const entry = packEntry(kind, item);
      const previous = existing.get(entry.id);
      const bucket = previous ? equivalent(kind, previous) === equivalent(kind, item) ? 'duplicates' : 'conflicts' : 'additions';
      result[bucket].push(entry);
    }
  }
  return result;
}

export function applyKnowledgePack(store: LocalStore, payload: KnowledgePackPayload, decisions: Record<string, PackDecision>, beforeWrite?: () => void): ImportResult {
  const diff = diffKnowledgePack(store, payload);
  const conflicts = new Set(diff.conflicts.map(item => packKey(item.kind, item.id)));
  const duplicates = new Set(diff.duplicates.map(item => packKey(item.kind, item.id)));
  const remapped = new Map<string, string>();
  let applied = 0, overwritten = 0, skipped = 0;
  function merge<K extends KnowledgePackKind>(kind: K, rewrite: (item: Entry<K>) => Entry<K> = item => item): KnowledgePackPayload[K] {
    const output: Array<Entry<K>> = [];
    for (const item of items(payload, kind)) {
      const { id } = packEntry(kind, item);
      const key = packKey(kind, id);
      const decision = Object.hasOwn(decisions, key) ? decisions[key] : undefined;
      const updated = rewrite(item);
      const followsCopy = updated !== item;
      if (decision === 'skip' || (!followsCopy && (duplicates.has(key) && decision !== 'copy' || conflicts.has(key) && !decision))) { skipped++; continue; }
      if (followsCopy || decision === 'copy') {
        const copyId = randomUUID();
        remapped.set(id, copyId);
        output.push(('manual' in updated ? { manual: { ...updated.manual, id: copyId },
          chunks: updated.chunks.map(chunk => ({ ...chunk, id: randomUUID(), manualId: copyId })) } : { ...updated, id: copyId }) as Entry<K>);
      } else {
        if (conflicts.has(key)) overwritten++;
        output.push(updated);
      }
      applied++;
    }
    return output as KnowledgePackPayload[K];
  }
  const sources = merge('sources');
  const documents = merge('documents', item => remapped.has(item.sourceId) ? { ...item, sourceId: remapped.get(item.sourceId)! } : item);
  const chunks = merge('chunks', item => remapped.has(item.documentId) ? { ...item, documentId: remapped.get(item.documentId)! } : item);
  const symbols = merge('symbols', item => remapped.has(item.sourceId) ? { ...item, sourceId: remapped.get(item.sourceId)! } : item);
  const projectKnowledge = merge('projectKnowledge');
  const knowledgeCases = merge('knowledgeCases');
  const manuals = merge('manuals');
  const experts = merge('experts');
  const relations = merge('relations', item => remapped.has(item.fromId) || remapped.has(item.toId)
    ? { ...item, fromId: remapped.get(item.fromId) ?? item.fromId, toId: remapped.get(item.toId) ?? item.toId } : item);
  if (applied) {
    beforeWrite?.();
    store.importKnowledgePack({ sources, documents, chunks, symbols, relations, projectKnowledge, knowledgeCases, manuals, experts });
  }
  return { applied, skipped, overwritten };
}
