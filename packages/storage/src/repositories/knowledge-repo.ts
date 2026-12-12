import type { KnowledgePackPayload } from '../../../domain/src/knowledge-pack';
import type {
  CodeIndexSymbol,
  DiagnosticCase,
  DiagnosticKnowledgeCase,
  KnowledgeChunk,
  KnowledgeDocument,
  KnowledgeIndexJob,
  KnowledgeRelation,
  KnowledgeSource,
  ManagedDocument,
  ProjectKnowledgeItem,
} from '../../../domain/src/index';
import type { ExpertProfile } from '../../../domain/src/expert';
import { assertDocumentTextSize } from '../../../knowledge/src/limits';
import {
  tokenizeManualContent,
  type ManualChunk,
  type ManualImportJob,
  type ManualProductType,
  type OperationManual,
} from '../../../operation-manuals/src';
import type { SqlValue, StorageDb } from '../db';

export class KnowledgeRepository {
  constructor(private readonly db: StorageDb) {}

  listDocuments(kind?: ManagedDocument['kind']): ManagedDocument[] {
    return kind
      ? this.db.rows('SELECT value FROM documents WHERE kind = ? ORDER BY created_at DESC, rowid DESC', [kind])
      : this.db.rows('SELECT value FROM documents ORDER BY created_at DESC, rowid DESC');
  }

  saveDocument(document: ManagedDocument): void {
    assertDocumentTextSize(document.content, document.kind);
    const value: ManagedDocument = {
      id: document.id,
      kind: document.kind,
      system: document.system,
      name: document.name,
      content: document.content,
      digest: document.digest,
      createdAt: document.createdAt,
      enabled: document.enabled,
    };
    if (document.remote) value.remote = { ...document.remote };
    this.db.transaction(() => this.db.run('INSERT INTO documents(id, kind, created_at, value) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, created_at=excluded.created_at, value=excluded.value', [value.id, value.kind, value.createdAt, JSON.stringify(value)]));
  }

  deleteDocument(id: string): void {
    this.db.transaction(() => this.db.run('DELETE FROM documents WHERE id = ?', [id]));
  }

  setDocumentEnabled(id: string, enabled: boolean): void {
    const document = this.db.rows<ManagedDocument>('SELECT value FROM documents WHERE id = ?', [id])[0];
    if (!document) throw new Error('文档不存在');
    this.saveDocument({ ...document, enabled });
  }

  listKnowledgeSources(projectId?: string): KnowledgeSource[] {
    return projectId === undefined
      ? this.db.rows('SELECT value FROM knowledge_sources ORDER BY updated_at DESC')
      : this.db.rows('SELECT value FROM knowledge_sources WHERE project_id IS NULL OR project_id=? ORDER BY updated_at DESC', [projectId]);
  }

  saveKnowledgeSource(item: KnowledgeSource): void {
    this.db.transaction(() => this.db.run('INSERT INTO knowledge_sources(id,kind,status,project_id,updated_at,value) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,status=excluded.status,project_id=excluded.project_id,updated_at=excluded.updated_at,value=excluded.value', [item.id, item.kind, item.status, item.projectId ?? null, item.updatedAt, JSON.stringify(item)]));
  }

  deleteKnowledgeSource(id: string): void {
    this.db.transaction(() => this.db.run('DELETE FROM knowledge_sources WHERE id=?', [id]));
  }

  listKnowledgeDocuments(sourceId?: string, projectId?: string): KnowledgeDocument[] {
    if (sourceId) return this.db.rows('SELECT value FROM knowledge_documents WHERE source_id=? ORDER BY updated_at DESC', [sourceId]);
    return projectId
      ? this.db.rows('SELECT value FROM knowledge_documents WHERE project_id=? ORDER BY updated_at DESC', [projectId])
      : this.db.rows('SELECT value FROM knowledge_documents ORDER BY updated_at DESC');
  }

  saveKnowledgeDocuments(documents: KnowledgeDocument[]): void {
    if (!documents.length) return;
    this.db.transaction(() => {
      for (const item of documents) {
        this.db.run('INSERT INTO knowledge_documents(id,source_id,project_id,updated_at,value) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET source_id=excluded.source_id,project_id=excluded.project_id,updated_at=excluded.updated_at,value=excluded.value', [item.id, item.sourceId, item.projectId ?? null, item.updatedAt, JSON.stringify(item)]);
      }
    });
  }

  replaceKnowledgeDocuments(sourceId: string, documents: KnowledgeDocument[]): void {
    this.db.transaction(() => {
      if (documents.length) {
        const placeholders = documents.map(() => '?').join(',');
        this.db.run(`DELETE FROM knowledge_documents WHERE source_id=? AND id NOT IN (${placeholders})`, [sourceId, ...documents.map(item => item.id)]);
      } else {
        this.db.run('DELETE FROM knowledge_documents WHERE source_id=?', [sourceId]);
      }
      for (const item of documents) {
        this.db.run('INSERT INTO knowledge_documents(id,source_id,project_id,updated_at,value) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET source_id=excluded.source_id,project_id=excluded.project_id,updated_at=excluded.updated_at,value=excluded.value', [item.id, item.sourceId, item.projectId ?? null, item.updatedAt, JSON.stringify(item)]);
      }
    });
  }

  replaceKnowledgeChunks(documentId: string, sourceId: string, projectId: string | undefined, chunks: KnowledgeChunk[]): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM knowledge_chunks WHERE document_id=?', [documentId]);
      for (const chunk of chunks) {
        this.db.run('INSERT INTO knowledge_chunks(id,document_id,source_id,project_id,content_hash,value) VALUES (?,?,?,?,?,?)', [chunk.id, documentId, sourceId, projectId ?? null, chunk.contentHash, JSON.stringify(chunk)]);
      }
    });
  }

  listKnowledgeChunks(input: { sourceId?: string; projectId?: string; documentId?: string } = {}): KnowledgeChunk[] {
    if (input.documentId) return this.db.rows('SELECT value FROM knowledge_chunks WHERE document_id=? ORDER BY rowid', [input.documentId]);
    if (input.projectId) return this.db.rows('SELECT value FROM knowledge_chunks WHERE project_id=? OR project_id IS NULL ORDER BY rowid', [input.projectId]);
    return input.sourceId
      ? this.db.rows('SELECT value FROM knowledge_chunks WHERE source_id=? ORDER BY rowid', [input.sourceId])
      : this.db.rows('SELECT value FROM knowledge_chunks ORDER BY rowid');
  }

  replaceKnowledgeSymbols(projectId: string, sourceId: string, symbols: CodeIndexSymbol[]): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM knowledge_symbols WHERE project_id=? AND source_id=?', [projectId, sourceId]);
      for (const symbol of symbols) {
        this.db.run('INSERT INTO knowledge_symbols(id,source_id,project_id,file_path,content_hash,value) VALUES (?,?,?,?,?,?)', [symbol.id, symbol.sourceId, symbol.projectId, symbol.filePath, symbol.contentHash, JSON.stringify(symbol)]);
      }
    });
  }

  listKnowledgeSymbols(projectId?: string): CodeIndexSymbol[] {
    return projectId
      ? this.db.rows("SELECT value FROM knowledge_symbols WHERE project_id=? ORDER BY file_path,json_extract(value, '$.line'),id", [projectId])
      : this.db.rows("SELECT value FROM knowledge_symbols ORDER BY file_path,json_extract(value, '$.line'),id");
  }

  saveKnowledgeRelations(items: KnowledgeRelation[]): void {
    this.db.transaction(() => {
      for (const item of items) {
        this.db.run('INSERT INTO knowledge_relations(id,from_id,to_id,relation,value) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value', [item.id, item.fromId, item.toId, item.relation, JSON.stringify(item)]);
      }
    });
  }

  listProjectKnowledge(projectId?: string): ProjectKnowledgeItem[] {
    return projectId === undefined
      ? this.db.rows('SELECT value FROM project_knowledge_items ORDER BY updated_at DESC')
      : this.db.rows('SELECT value FROM project_knowledge_items WHERE project_id=? ORDER BY updated_at DESC', [projectId]);
  }

  listKnowledgeRelations(): KnowledgeRelation[] {
    return this.db.rows('SELECT value FROM knowledge_relations ORDER BY id');
  }

  listApprovedDiagnosticKnowledge(): DiagnosticKnowledgeCase[] {
    return this.db.rows("SELECT value FROM diagnostic_knowledge_cases WHERE status = 'approved' ORDER BY id");
  }

  listAllDiagnosticKnowledge(): DiagnosticKnowledgeCase[] {
    return this.db.rows('SELECT value FROM diagnostic_knowledge_cases ORDER BY id');
  }

  importKnowledgePack(payload: KnowledgePackPayload): void {
    this.db.transaction(() => {
      const upsert = (table: string, columns: string[], rows: Array<{ value: object; fields: SqlValue[] }>) => {
        if (!rows.length) return;
        const fields = ['id', ...columns, 'value'];
        const statement = this.db.prepare(`INSERT INTO ${table}(${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})
          ON CONFLICT(id) DO UPDATE SET ${fields.slice(1).map(field => `${field}=excluded.${field}`).join(',')}`);
        for (const row of rows) statement.run(...row.fields, JSON.stringify(row.value));
      };
      upsert('knowledge_sources', ['kind', 'status', 'project_id', 'updated_at'], payload.sources.map(item => {
        const value: KnowledgeSource = { ...item, imported: true, trust: item.trust === 'system' ? 'user_confirmed' : item.trust };
        return { value, fields: [value.id, value.kind, value.status, value.projectId ?? null, value.updatedAt] };
      }));
      upsert('knowledge_documents', ['source_id', 'project_id', 'updated_at'], payload.documents.map(value => ({
        value, fields: [value.id, value.sourceId, value.projectId ?? null, value.updatedAt],
      })));
      const parent = this.db.prepare('SELECT source_id, project_id FROM knowledge_documents WHERE id = ?');
      upsert('knowledge_chunks', ['document_id', 'source_id', 'project_id', 'content_hash'], payload.chunks.map(value => {
        const document = parent.get(value.documentId);
        if (!document) throw new Error('知识分块缺少所属文档');
        return { value, fields: [value.id, value.documentId, document.source_id as string, document.project_id as string | null, value.contentHash] };
      }));
      upsert('knowledge_symbols', ['source_id', 'project_id', 'file_path', 'content_hash'], payload.symbols.map(value => ({
        value, fields: [value.id, value.sourceId, value.projectId, value.filePath, value.contentHash],
      })));
      upsert('knowledge_relations', ['from_id', 'to_id', 'relation'], payload.relations.map(item => {
        const value: KnowledgeRelation = { ...item, trust: item.trust === 'system' ? 'user_confirmed' : item.trust };
        return { value, fields: [value.id, value.fromId, value.toId, value.relation] };
      }));
      upsert('project_knowledge_items', ['project_id', 'updated_at'], payload.projectKnowledge.map(value => ({
        value, fields: [value.id, value.projectId, value.updatedAt],
      })));
      upsert('diagnostic_knowledge_cases', ['source_case_id', 'status', 'shared_across_projects', 'product', 'updated_at'], payload.knowledgeCases.map(value => {
        const hasCase = this.db.rows<DiagnosticCase>('SELECT value FROM diagnostic_cases WHERE id = ?', [value.sourceCaseId]).length > 0;
        return {
          value,
          fields: [value.id, hasCase ? value.sourceCaseId : null, value.status, value.sharedAcrossProjects ? 1 : 0, value.product, value.updatedAt],
        };
      }));
      for (const { manual, chunks } of payload.manuals) {
        const current = this.getOperationManual(manual.id);
        const originalStorageKey = current?.sha256 === manual.sha256 ? current.originalStorageKey : '';
        this.writeOperationManual({ ...manual, originalStorageKey, ...(current?.bundled ? { bundled: true } : {}) });
        this.writeOperationManualChunks(manual.id, chunks);
      }
      upsert('expert_profiles', [], payload.experts.filter(value => value.id !== 'after-sales').map(value => {
        const existing = this.db.rows<ExpertProfile>('SELECT value FROM expert_profiles WHERE id = ?', [value.id])[0];
        return { value: { ...value, builtin: existing?.builtin ?? false, isDefault: existing?.isDefault ?? false }, fields: [value.id] };
      }));
    });
  }

  saveProjectKnowledge(item: ProjectKnowledgeItem): void {
    this.db.transaction(() => this.db.run('INSERT INTO project_knowledge_items(id,project_id,updated_at,value) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,value=excluded.value', [item.id, item.projectId, item.updatedAt, JSON.stringify(item)]));
  }

  saveKnowledgeIndexJob(item: KnowledgeIndexJob): void {
    this.db.transaction(() => this.db.run('INSERT INTO knowledge_index_jobs(id,source_id,status,updated_at,value) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at,value=excluded.value', [item.id, item.sourceId, item.status, item.updatedAt, JSON.stringify(item)]));
  }

  listKnowledgeIndexJobs(sourceId?: string): KnowledgeIndexJob[] {
    return sourceId
      ? this.db.rows('SELECT value FROM knowledge_index_jobs WHERE source_id=? ORDER BY updated_at DESC', [sourceId])
      : this.db.rows('SELECT value FROM knowledge_index_jobs ORDER BY updated_at DESC');
  }

  listOperationManuals(): OperationManual[] {
    return this.db.rows<OperationManual>('SELECT value FROM operation_manuals ORDER BY updated_at DESC, rowid DESC');
  }

  getOperationManual(id: string): OperationManual | undefined {
    return this.db.rows<OperationManual>('SELECT value FROM operation_manuals WHERE id = ?', [id])[0];
  }

  findOperationManualByDigest(productType: ManualProductType, sha256: string): OperationManual | undefined {
    return this.db.rows<OperationManual>('SELECT value FROM operation_manuals WHERE product_type = ? AND sha256 = ? LIMIT 1', [productType, sha256.toLowerCase()])[0];
  }

  saveOperationManual(manual: OperationManual): void {
    this.db.transaction(() => this.writeOperationManual(manual));
  }

  private writeOperationManual(manual: OperationManual): void {
    this.db.run('INSERT INTO operation_manuals(id, product_type, status, sha256, updated_at, value) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET product_type=excluded.product_type, status=excluded.status, sha256=excluded.sha256, updated_at=excluded.updated_at, value=excluded.value', [manual.id, manual.productType, manual.status, manual.sha256.toLowerCase(), manual.updatedAt, JSON.stringify(manual)]);
  }

  private manualChunkMetadata(manual: OperationManual): string {
    return JSON.stringify({ productType: manual.productType, manualVersion: manual.manualVersion ?? null, productVersion: manual.productVersion ?? null, effectiveDate: manual.effectiveDate ?? null });
  }

  async copyManualIndex(manual: OperationManual, stagePath: string, generation: string, keepGoing: () => boolean): Promise<boolean> {
    this.db.run('ATTACH DATABASE ? AS staged_manual', [stagePath]);
    try {
      const chunks = this.db.prepare('INSERT INTO operation_manual_chunks(id, manual_id, product_type, content_hash, ordinal, value, generation) SELECT id, ?, ?, hash, ordinal, value, ? FROM staged_manual.chunks WHERE rowid BETWEEN ? AND ?');
      const terms = this.db.prepare('INSERT INTO operation_manual_chunk_terms(chunk_id, manual_id, term) SELECT chunk_id, ?, term FROM staged_manual.terms WHERE rowid BETWEEN ? AND ?');
      const copy = async (count: number, batch: number, insert: (first: number, last: number) => void) => {
        for (let first = 1; first <= count; first += batch) {
          if (!keepGoing()) return false;
          insert(first, first + batch - 1);
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        return keepGoing();
      };
      const size = this.db.prepare('SELECT (SELECT max(rowid) FROM staged_manual.chunks) AS chunks, (SELECT max(rowid) FROM staged_manual.terms) AS terms').get()!;
      return await copy(Number(size.chunks), 64, (first, last) => chunks.run(manual.id, manual.productType, generation, first, last))
        && await copy(Number(size.terms), 512, (first, last) => terms.run(manual.id, first, last));
    } finally {
      this.db.exec('DETACH DATABASE staged_manual');
    }
  }

  publishOperationManualIndex(manual: OperationManual, job: ManualImportJob): void {
    this.db.transaction(() => {
      this.writeOperationManual(manual);
      this.db.run('UPDATE operation_manuals SET active_generation = ? WHERE id = ?', [job.id, manual.id]);
      this.db.run('UPDATE operation_manual_jobs SET status = ?, updated_at = ?, value = ? WHERE id = ?', [job.status, job.updatedAt, JSON.stringify(job), job.id]);
    });
  }

  async cleanInactiveManualIndexes(stopped: () => boolean): Promise<void> {
    const stale = this.db.prepare("SELECT DISTINCT c.manual_id, c.generation FROM operation_manual_chunks c JOIN operation_manuals m ON m.id = c.manual_id WHERE c.generation <> m.active_generation AND NOT EXISTS (SELECT 1 FROM operation_manual_jobs j WHERE j.id = c.generation AND j.status = 'running')").all();
    const remove = this.db.prepare('DELETE FROM operation_manual_chunks WHERE id IN (SELECT id FROM operation_manual_chunks WHERE manual_id = ? AND generation = ? LIMIT 4)');
    for (const row of stale) {
      while (!stopped() && remove.run(row.manual_id, row.generation).changes) {
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    }
  }

  deleteOperationManual(id: string): OperationManual | undefined {
    const manual = this.getOperationManual(id);
    if (!manual) return undefined;
    this.db.transaction(() => this.db.run('DELETE FROM operation_manuals WHERE id = ?', [id]));
    return manual;
  }

  listOperationManualChunks(manualId: string, limit = -1): ManualChunk[] {
    const manual = this.getOperationManual(manualId);
    if (!manual) return [];
    return this.db.rows<ManualChunk>('SELECT json_patch(c.value, ?) AS value FROM operation_manual_chunks c JOIN operation_manuals m ON m.id = c.manual_id AND m.active_generation = c.generation WHERE m.id = ? ORDER BY c.ordinal LIMIT ?', [this.manualChunkMetadata(manual), manualId, limit]);
  }

  replaceOperationManualChunks(manualId: string, chunks: ManualChunk[]): void {
    this.db.transaction(() => this.writeOperationManualChunks(manualId, chunks));
  }

  private writeOperationManualChunks(manualId: string, chunks: ManualChunk[]): void {
    this.db.run("UPDATE operation_manuals SET active_generation = '' WHERE id = ?", [manualId]);
    this.db.run('DELETE FROM operation_manual_chunks WHERE manual_id = ?', [manualId]);
    for (const chunk of chunks) {
      this.db.run('INSERT INTO operation_manual_chunks(id, manual_id, product_type, content_hash, ordinal, value) VALUES (?, ?, ?, ?, ?, ?)', [chunk.id, chunk.manualId, chunk.productType, chunk.contentHash, chunk.ordinal, JSON.stringify(chunk)]);
      const terms = tokenizeManualContent(`${chunk.sectionPath.join(' ')} ${chunk.content}`).slice(0, 500);
      for (const term of terms) this.db.run('INSERT OR IGNORE INTO operation_manual_chunk_terms(chunk_id, manual_id, term) VALUES (?, ?, ?)', [chunk.id, manualId, term]);
    }
  }

  completeOperationManualIndex(manual: OperationManual, chunks: ManualChunk[]): void {
    this.db.transaction(() => {
      this.db.run("UPDATE operation_manuals SET active_generation = '' WHERE id = ?", [manual.id]);
      this.db.run('INSERT INTO operation_manuals(id, product_type, status, sha256, updated_at, value) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET product_type=excluded.product_type, status=excluded.status, sha256=excluded.sha256, updated_at=excluded.updated_at, value=excluded.value', [manual.id, manual.productType, manual.status, manual.sha256.toLowerCase(), manual.updatedAt, JSON.stringify(manual)]);
      this.db.run('DELETE FROM operation_manual_chunks WHERE manual_id = ?', [manual.id]);
      for (const chunk of chunks) {
        this.db.run('INSERT INTO operation_manual_chunks(id, manual_id, product_type, content_hash, ordinal, value) VALUES (?, ?, ?, ?, ?, ?)', [chunk.id, chunk.manualId, chunk.productType, chunk.contentHash, chunk.ordinal, JSON.stringify(chunk)]);
        for (const term of tokenizeManualContent(`${chunk.sectionPath.join(' ')} ${chunk.content}`).slice(0, 500)) this.db.run('INSERT OR IGNORE INTO operation_manual_chunk_terms(chunk_id, manual_id, term) VALUES (?, ?, ?)', [chunk.id, manual.id, term]);
      }
    });
  }

  searchOperationManualChunks(productTypes: ManualProductType[], terms: string[], limit = 20): Array<{ manual: OperationManual; chunk: ManualChunk; score: number }> {
    if (!productTypes.length || !terms.length) return [];
    const selectedTerms = [...new Set(terms)].slice(0, 24);
    const selectedTypes = [...new Set(productTypes)];
    const typePlaceholders = selectedTypes.map(() => '?').join(', ');
    const termPlaceholders = selectedTerms.map(() => '?').join(', ');
    const rows = this.db.records<{ manual_value: string; chunk_value: string; score: number }>(
      `SELECT m.value AS manual_value, c.value AS chunk_value, COUNT(DISTINCT t.term) AS score
       FROM operation_manual_chunk_terms t
       JOIN operation_manual_chunks c ON c.id = t.chunk_id
       JOIN operation_manuals m ON m.id = c.manual_id AND m.active_generation = c.generation
       WHERE m.product_type IN (${typePlaceholders}) AND m.status IN ('ready', 'partial', 'processing')
         AND t.term IN (${termPlaceholders})
       GROUP BY c.id
       ORDER BY score DESC, c.ordinal ASC
       LIMIT ?`,
      [...selectedTypes, ...selectedTerms, Math.max(1, Math.min(100, limit))],
    );
    return rows.map(row => {
      const manual = JSON.parse(row.manual_value) as OperationManual;
      const chunk = JSON.parse(row.chunk_value) as ManualChunk;
      chunk.productType = manual.productType;
      for (const key of ['productVersion', 'manualVersion', 'effectiveDate'] as const) {
        if (manual[key] === undefined) delete chunk[key];
        else chunk[key] = manual[key];
      }
      return { manual, chunk, score: Number(row.score) };
    });
  }

  listOperationManualJobs(manualId?: string): ManualImportJob[] {
    return manualId
      ? this.db.rows<ManualImportJob>('SELECT value FROM operation_manual_jobs WHERE manual_id = ? ORDER BY updated_at DESC', [manualId])
      : this.db.rows<ManualImportJob>('SELECT value FROM operation_manual_jobs ORDER BY updated_at DESC');
  }

  getOperationManualJob(id: string): ManualImportJob | undefined {
    return this.db.rows<ManualImportJob>('SELECT value FROM operation_manual_jobs WHERE id = ?', [id])[0];
  }

  saveOperationManualJob(job: ManualImportJob): void {
    this.db.transaction(() => this.db.run('INSERT INTO operation_manual_jobs(id, manual_id, status, updated_at, value) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at, value=excluded.value', [job.id, job.manualId, job.status, job.updatedAt, JSON.stringify(job)]));
  }

  beginOperationManualReplacement(manual: OperationManual, job: ManualImportJob): void {
    if (manual.id !== job.manualId) throw new Error('替换手册与导入任务不匹配。');
    this.db.transaction(() => {
      this.db.run('INSERT INTO operation_manuals(id, product_type, status, sha256, updated_at, value) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET product_type=excluded.product_type, status=excluded.status, sha256=excluded.sha256, updated_at=excluded.updated_at, value=excluded.value', [manual.id, manual.productType, manual.status, manual.sha256.toLowerCase(), manual.updatedAt, JSON.stringify(manual)]);
      this.db.run('INSERT INTO operation_manual_jobs(id, manual_id, status, updated_at, value) VALUES (?, ?, ?, ?, ?)', [job.id, job.manualId, job.status, job.updatedAt, JSON.stringify(job)]);
    });
  }
}
