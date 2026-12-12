import { createHash, randomUUID } from 'node:crypto';
import type { CodeIndexSymbol, KnowledgeApi, KnowledgeDocument, KnowledgeIndexJob, KnowledgeSearchHit, KnowledgeSource, Project, ProjectKnowledgeItem } from '../../../../packages/domain/src';
import { chunkKnowledgeText, scanCodeFile, scanCodeRepository } from '../../../../packages/knowledge/src';
import type { LocalStore } from '../../../../packages/storage/src';
import type { GitConnector } from '../../../../packages/git-connector/src';
import { detectProductSystem } from '../../../../packages/system-detection/src';
import type { OperationManualLibrary } from './operation-manual-library';
import type { DesktopContextEngine } from './context-engine-ipc';

function hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }

export class KnowledgeEngine implements Pick<KnowledgeApi, 'listSources' | 'search' | 'indexProject' | 'listProjectKnowledge' | 'saveProjectKnowledge'> {
  constructor(private readonly store: LocalStore, private readonly git: GitConnector, private readonly manuals: () => OperationManualLibrary | undefined, private readonly context: DesktopContextEngine) {}

  async listSources(): Promise<KnowledgeSource[]> {
    const sources = this.store.listKnowledgeSources();
    const now = new Date().toISOString();
    const manuals = this.manuals()?.list() ?? [];
    for (const manual of manuals) {
      const id = `manual:${manual.id}`;
      const system = ['MES5', 'MES6', 'WMS'].includes(manual.productType) ? manual.productType as 'MES5' | 'MES6' | 'WMS' : '通用';
      if (!sources.some(source => source.id === id)) sources.push({ id, kind: 'operation_manual', name: manual.name, system, status: manual.status === 'ready' ? 'active' : 'indexing', trust: 'untrusted_project_data', version: manual.manualVersion ?? manual.productVersion, contentHash: manual.sha256, createdAt: manual.createdAt, updatedAt: manual.updatedAt, lastIndexedAt: manual.updatedAt });
    }
    for (const document of this.store.listDocuments()) {
      const id = `document:${document.id}`;
      if (!sources.some(source => source.id === id)) sources.push({ id, kind: 'managed_document', name: document.name, system: document.system, status: document.enabled ? 'active' : 'disabled', trust: 'user_confirmed', contentHash: document.digest, createdAt: document.createdAt, updatedAt: document.createdAt });
    }
    return sources.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async indexProject(input: { projectId: string; sourceId?: string }): Promise<KnowledgeIndexJob> {
    const project = this.store.listProjects().find(item => item.id === input.projectId);
    if (!project) throw new Error('项目未授权，请重新选择');
    const sourceId = input.sourceId ?? `code:${project.id}`;
    const now = new Date().toISOString();
    const initial: KnowledgeIndexJob = { id: randomUUID(), sourceId, status: 'running', scannedFiles: 0, indexedFiles: 0, startedAt: now, updatedAt: now };
    this.store.saveKnowledgeIndexJob(initial);
    try {
      const state = await this.git.projectState(project);
      const result = await scanCodeRepository(project.path, project.id, sourceId, state.commits[0]?.hash);
      const detected = await detectProductSystem(project.path);
      const source: KnowledgeSource = { id: sourceId, kind: 'code_index', name: `${project.name} 代码索引`, projectId: project.id, rootPath: project.path, status: 'active', trust: 'untrusted_project_data', system: detected.system, contentHash: hash(result.files.map(file => `${file.relativePath}:${file.contentHash}`).join('\n')), createdAt: now, updatedAt: now, lastIndexedAt: now };
      this.store.saveKnowledgeSource(source);
      const documents: KnowledgeDocument[] = result.files.map(file => ({ id: `${sourceId}:${file.relativePath}`, sourceId, kind: 'code', title: file.relativePath, locator: file.relativePath, contentHash: file.contentHash, projectId: project.id, system: detected.system, updatedAt: now, metadata: { language: file.language } }));
      this.store.replaceKnowledgeDocuments(sourceId, documents);
      for (const file of result.files) this.store.replaceKnowledgeChunks(`${sourceId}:${file.relativePath}`, sourceId, project.id, chunkKnowledgeText(`${sourceId}:${file.relativePath}`, file.relativePath, file.content));
      this.store.replaceKnowledgeSymbols(project.id, sourceId, result.symbols);
      if (result.relations.length) this.store.saveKnowledgeRelations(result.relations);
      const job: KnowledgeIndexJob = { ...initial, status: 'completed', scannedFiles: result.files.length + result.skipped.length + result.errors.length, indexedFiles: result.files.length, finishedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...(result.errors.length ? { error: `${result.errors.length} 个文件读取失败，已保留其余索引` } : {}) };
      this.store.saveKnowledgeIndexJob(job);
      return job;
    } catch (error) {
      const failed: KnowledgeIndexJob = { ...initial, status: 'failed', finishedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) };
      this.store.saveKnowledgeIndexJob(failed);
      throw error;
    }
  }

  /** 单文件增量刷新代码索引并同步更新 FTS5 与语义关系。 */
  async refreshProjectFile(input: { projectId: string; relativePath: string; sourceId?: string }): Promise<{ updated: boolean; deleted?: boolean; skippedReason?: string }> {
    const project = this.store.listProjects().find(item => item.id === input.projectId);
    if (!project) throw new Error('项目未授权，请重新选择');
    const sourceId = input.sourceId ?? `code:${project.id}`;
    const state = await this.git.projectState(project).catch(() => undefined);
    const scanned = await scanCodeFile(project.path, input.relativePath, project.id, sourceId, state?.commits[0]?.hash);
    if (!scanned.file) {
      this.store.deleteFileKnowledge(project.id, sourceId, input.relativePath);
      return { updated: false, deleted: true, skippedReason: scanned.skippedReason };
    }
    const existingDoc = this.store.listKnowledgeDocuments(sourceId).find(d => d.id === `${sourceId}:${scanned.file!.relativePath}`);
    if (existingDoc && existingDoc.contentHash === scanned.file.contentHash) {
      return { updated: false };
    }
    const now = new Date().toISOString();
    const docId = `${sourceId}:${scanned.file.relativePath}`;
    const source = this.store.listKnowledgeSources(project.id).find(s => s.id === sourceId);
    const document: KnowledgeDocument = {
      id: docId, sourceId, kind: 'code', title: scanned.file.relativePath, locator: scanned.file.relativePath,
      contentHash: scanned.file.contentHash, projectId: project.id, system: source?.system, updatedAt: now,
      metadata: { language: scanned.file.language, ...(scanned.file.mtimeMs ? { mtimeMs: scanned.file.mtimeMs } : {}), ...(scanned.file.size ? { size: scanned.file.size } : {}) },
    };
    const chunks = chunkKnowledgeText(docId, scanned.file.relativePath, scanned.file.content);
    this.store.upsertFileKnowledge({ projectId: project.id, sourceId, filePath: scanned.file.relativePath, document, chunks, symbols: scanned.symbols, relations: scanned.relations });
    return { updated: true };
  }

  async search(input: { query: string; system?: import('../../../../packages/domain/src').ProductSystem; projectId?: string; limit?: number }): Promise<{ hits: KnowledgeSearchHit[]; semanticSearchConfigured: boolean }> {
    const result = await this.context.query({ text: input.query, system: input.system, projectId: input.projectId, maxItems: input.limit });
    return {
      hits: result.hits.map(hit => ({ id: hit.id, sourceId: hit.sourceId ?? hit.id, title: hit.title, text: hit.snippet,
        locator: hit.locator, score: hit.score, trust: hit.trust, reasons: hit.scoreReasons, system: hit.system,
        projectId: hit.projectId, version: hit.version })),
      semanticSearchConfigured: false,
    };
  }

  listProjectKnowledge(projectId: string): Promise<ProjectKnowledgeItem[]> { return Promise.resolve(this.store.listProjectKnowledge(projectId)); }
  saveProjectKnowledge(item: Omit<ProjectKnowledgeItem, 'id' | 'createdAt' | 'updatedAt'>): Promise<ProjectKnowledgeItem> {
    if (!item.confirmed || item.source !== 'user_confirmed') throw new Error('项目知识必须由用户确认后保存');
    if (!this.store.listProjects().some(project => project.id === item.projectId)) throw new Error('项目未授权');
    if (!item.title.trim() || !item.content.trim() || item.title.length > 200 || item.content.length > 20000) throw new Error('项目知识标题或内容无效');
    const now = new Date().toISOString(); const current: ProjectKnowledgeItem = { ...item, id: randomUUID(), createdAt: now, updatedAt: now };
    this.store.saveProjectKnowledge(current); return Promise.resolve(current);
  }
}

export type KnowledgeProjectResolver = (id: string) => Project;
