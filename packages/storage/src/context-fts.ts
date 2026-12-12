import { buildFtsQuery, extractExactSymbols, tokenizeForFts } from '../../context-engine/src/tokenizer';
import type { CodeIndexSymbol, DiagnosticKnowledgeCase, KnowledgeChunk, KnowledgeDocument, KnowledgeSource, ManagedDocument, Memory, ProjectKnowledgeItem } from '../../domain/src/index';
import type { ManualChunk, OperationManual } from '../../operation-manuals/src';
import type { SqlValue, StorageDb } from './db';

export interface ContextFtsEntry {
  itemKey: string;
  kind: string;
  projectId?: string | null;
  system?: string | null;
  sourceId?: string | null;
  title: string;
  body: string;
  exactSymbols?: string;
}

export interface ContextFtsHit {
  itemKey: string;
  kind: string;
  projectId?: string;
  system?: string;
  sourceId?: string;
  bm25Score: number;
}

export function ensureContextFtsTable(db: StorageDb): void {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS context_fts USING fts5(
      item_key UNINDEXED,
      kind UNINDEXED,
      project_id UNINDEXED,
      system UNINDEXED,
      source_id UNINDEXED,
      title_tokens,
      body_tokens,
      exact_symbols,
      tokenize = 'unicode61 remove_diacritics 0 tokenchars ''_.:-$'''
    );
  `);
}

export function upsertContextFts(db: StorageDb, entry: ContextFtsEntry): void {
  const titleTokens = tokenizeForFts(entry.title, 240);
  const bodyTokens = tokenizeForFts(entry.body, 1200);
  const exactSymbols = entry.exactSymbols !== undefined
    ? entry.exactSymbols.toLowerCase()
    : extractExactSymbols(`${entry.title}
${entry.body}`);
  db.run('DELETE FROM context_fts WHERE item_key = ? AND kind = ?', [entry.itemKey, entry.kind]);
  db.run(
    'INSERT INTO context_fts(item_key, kind, project_id, system, source_id, title_tokens, body_tokens, exact_symbols) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [
      entry.itemKey,
      entry.kind,
      entry.projectId ?? '',
      entry.system ?? '',
      entry.sourceId ?? '',
      titleTokens,
      bodyTokens,
      exactSymbols,
    ],
  );
}

export function deleteContextFtsByKey(db: StorageDb, itemKey: string, kind?: string): void {
  if (kind) db.run('DELETE FROM context_fts WHERE item_key = ? AND kind = ?', [itemKey, kind]);
  else db.run('DELETE FROM context_fts WHERE item_key = ?', [itemKey]);
}

export function deleteContextFtsBySource(db: StorageDb, sourceId: string, kind?: string): void {
  if (kind) db.run('DELETE FROM context_fts WHERE source_id = ? AND kind = ?', [sourceId, kind]);
  else db.run('DELETE FROM context_fts WHERE source_id = ?', [sourceId]);
}

export function deleteContextFtsByProject(db: StorageDb, projectId: string, sourceId?: string, kind?: string): void {
  const clauses = ['project_id = ?'];
  const params: SqlValue[] = [projectId];
  if (sourceId) { clauses.push('source_id = ?'); params.push(sourceId); }
  if (kind) { clauses.push('kind = ?'); params.push(kind); }
  db.run(`DELETE FROM context_fts WHERE ${clauses.join(' AND ')}`, params);
}

export function searchContextFts(db: StorageDb, input: { query: string; kinds?: string[]; limit?: number }): ContextFtsHit[] {
  const matchExpr = buildFtsQuery(input.query);
  if (!matchExpr) return [];
  const limit = Math.max(1, Math.min(500, input.limit ?? 200));
  const params: SqlValue[] = [matchExpr];
  let kindClause = '';
  if (input.kinds && input.kinds.length > 0) {
    const placeholders = input.kinds.map(() => '?').join(', ');
    kindClause = ` AND kind IN (${placeholders})`;
    params.push(...input.kinds);
  }
  params.push(limit);
  const rows = db.records<{ item_key: string; kind: string; project_id: string; system: string; source_id: string; score: number }>(
    `SELECT item_key, kind, project_id, system, source_id,
            bm25(context_fts, 0, 0, 0, 0, 0, 3.0, 1.0, 5.0) AS score
     FROM context_fts
     WHERE context_fts MATCH ?${kindClause}
     ORDER BY score ASC
     LIMIT ?`,
    params,
  );
  return rows.map(row => ({
    itemKey: row.item_key,
    kind: row.kind,
    ...(row.project_id ? { projectId: row.project_id } : {}),
    ...(row.system ? { system: row.system } : {}),
    ...(row.source_id ? { sourceId: row.source_id } : {}),
    bm25Score: Number(row.score),
  }));
}

function hasTable(db: StorageDb, name: string): boolean {
  return db.records<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [name]).length > 0;
}

/** 全量回填 context_fts（用于 v31->v32 迁移及手动重建）。 */
export function backfillContextFts(db: StorageDb): void {
  ensureContextFtsTable(db);
  db.run('DELETE FROM context_fts');

  const sources = hasTable(db, 'knowledge_sources')
    ? new Map(db.rows<KnowledgeSource>('SELECT value FROM knowledge_sources').map(s => [s.id, s]))
    : new Map<string, KnowledgeSource>();
  const docs = hasTable(db, 'knowledge_documents')
    ? new Map(db.rows<KnowledgeDocument>('SELECT value FROM knowledge_documents').map(d => [d.id, d]))
    : new Map<string, KnowledgeDocument>();

  // 1. knowledge_symbols
  if (hasTable(db, 'knowledge_symbols')) {
    for (const sym of db.rows<CodeIndexSymbol>('SELECT value FROM knowledge_symbols')) {
      const source = sources.get(sym.sourceId);
      upsertContextFts(db, {
        itemKey: sym.id,
        kind: 'code_symbol',
        projectId: sym.projectId,
        system: source?.system,
        sourceId: sym.sourceId,
        title: sym.name,
        body: `${sym.signature || sym.name} ${sym.filePath}`,
        exactSymbols: `${sym.name.toLowerCase()} ${extractExactSymbols(sym.signature ?? '')}`.trim(),
      });
    }
  }

  // 2. knowledge_chunks
  if (hasTable(db, 'knowledge_chunks')) {
    for (const chunk of db.rows<KnowledgeChunk>('SELECT value FROM knowledge_chunks')) {
      const doc = docs.get(chunk.documentId);
      if (!doc) continue;
      const source = sources.get(doc.sourceId);
      upsertContextFts(db, {
        itemKey: chunk.id,
        kind: doc.kind === 'dictionary' ? 'business_dictionary' : 'code_file',
        projectId: doc.projectId ?? source?.projectId,
        system: doc.system ?? source?.system,
        sourceId: doc.sourceId,
        title: doc.title,
        body: chunk.text,
      });
    }
  }

  // 3. operation_manual_chunks (仅活跃 generation)
  if (hasTable(db, 'operation_manual_chunks') && hasTable(db, 'operation_manuals')) {
    const manualRows = db.records<{ manual_value: string; chunk_value: string }>(
      `SELECT m.value AS manual_value, c.value AS chunk_value
       FROM operation_manual_chunks c
       JOIN operation_manuals m ON m.id = c.manual_id AND m.active_generation = c.generation
       WHERE m.status IN ('ready', 'partial')`,
    );
    for (const row of manualRows) {
      const manual = JSON.parse(row.manual_value) as OperationManual;
      const chunk = JSON.parse(row.chunk_value) as ManualChunk;
      const sys = ['MES5', 'MES6', 'WMS'].includes(manual.productType) ? manual.productType : '通用';
      upsertContextFts(db, {
        itemKey: `${manual.id}:${chunk.id}`,
        kind: 'operation_manual',
        system: sys,
        sourceId: manual.id,
        title: `${manual.name} ${chunk.sectionPath.join(' ')}`,
        body: chunk.content,
      });
    }
  }

  // 4. diagnostic_knowledge_cases (已审核通过)
  if (hasTable(db, 'diagnostic_knowledge_cases')) {
    for (const item of db.rows<DiagnosticKnowledgeCase>("SELECT value FROM diagnostic_knowledge_cases WHERE status = 'approved'")) {
      upsertContextFts(db, {
        itemKey: item.id,
        kind: 'diagnostic_case',
        system: item.product === 'OTHER' ? '通用' : item.product,
        sourceId: item.id,
        title: item.title,
        body: [item.symptom, item.diagnosisPath, item.rootCause, item.resolution, item.verification].join('\n'),
      });
    }
  }

  // 5. project_knowledge_items (已确认)
  if (hasTable(db, 'project_knowledge_items')) {
    for (const item of db.rows<ProjectKnowledgeItem>('SELECT value FROM project_knowledge_items')) {
      if (!item.confirmed) continue;
      upsertContextFts(db, {
        itemKey: item.id,
        kind: 'project_knowledge',
        projectId: item.projectId,
        sourceId: item.id,
        title: item.title,
        body: item.content,
      });
    }
  }

  // 6. documents (已启用的研发资料)
  if (hasTable(db, 'documents')) {
    for (const doc of db.rows<ManagedDocument>('SELECT value FROM documents')) {
      if (!doc.enabled) continue;
      upsertContextFts(db, {
        itemKey: doc.id,
        kind: doc.kind === 'dictionary' ? 'business_dictionary' : 'project_knowledge',
        system: doc.system,
        sourceId: doc.id,
        title: doc.name,
        body: doc.content,
      });
    }
  }

  // 7. memories (活跃记忆)
  if (hasTable(db, 'memories')) {
    for (const mem of db.rows<Memory>('SELECT value FROM memories')) {
      if (mem.status && mem.status !== 'active') continue;
      upsertContextFts(db, {
        itemKey: mem.id,
        kind: 'memory',
        projectId: mem.projectId,
        sourceId: mem.id,
        title: mem.title,
        body: mem.content,
      });
    }
  }
}
