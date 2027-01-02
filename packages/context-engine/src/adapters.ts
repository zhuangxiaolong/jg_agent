import { taskContentHash } from '../../agent-orchestrator/src';
import { DictionaryBroker } from '../../dictionary-context/src';
import type { ContextQuery } from '../../domain/src/context';
import type { SourceKind } from '../../domain/src/evidence';
import type { ProductSystem } from '../../domain/src';
import { normalizeMemory, normalizeMemorySettings, scanMemoryText } from '../../memory-engine/src';
import { formatManualCitation, tokenizeManualQuery, type ManualProductType } from '../../operation-manuals/src';
import { filterManualTerms } from './intent';
import type { LocalStore } from '../../storage/src';
import type { ContextAdapter, ContextCandidate } from './index';

const excerpt = (text: string, terms: string[], width = 1400) => {
  if (text.length <= width) return text;
  const lower = text.toLowerCase();
  const first = terms.map(term => lower.indexOf(term)).filter(index => index >= 0).sort((a, b) => a - b)[0] ?? 0;
  return text.slice(Math.max(0, first - 240), Math.max(0, first - 240) + width);
};

function matches(text: string, terms: string[]): boolean {
  const lower = text.toLowerCase();
  return terms.some(term => lower.includes(term));
}

export function localContextAdapters(store: LocalStore, scan: (text: string) => boolean): ContextAdapter[] {
  const adapter = (kinds: SourceKind[], search: ContextAdapter['search']): ContextAdapter => ({
    kinds,
    async search(query, terms, signal) {
      const results = await search(query, terms, signal);
      return results.filter(item => !scan(item.snippet) && !scan(item.title) && !scan(item.locator));
    },
  });
  const ftsScoreMap = (queryText: string, kinds: SourceKind[], limit = 200): Map<string, number> => {
    const map = new Map<string, number>();
    if (typeof store.searchContextFts !== 'function') return map;
    for (const hit of store.searchContextFts({ query: queryText, kinds, limit })) {
      const prev = map.get(hit.itemKey);
      if (prev === undefined || hit.bm25Score < prev) map.set(hit.itemKey, hit.bm25Score);
    }
    return map;
  };
  const code = adapter(['code_symbol', 'code_file', 'business_dictionary'], async (query, terms) => {
    const sources = new Map(store.listKnowledgeSources().filter(item => item.status === 'active').map(item => [item.id, item]));
    const documents = new Map(store.listKnowledgeDocuments().map(item => [item.id, item]));
    const symbolScores = ftsScoreMap(query.text, ['code_symbol'], 200);
    const chunkScores = ftsScoreMap(query.text, ['code_file', 'business_dictionary'], 200);
    // 若存在一跳关系，保留与命中符号相连的邻居符号供 rank() 一跳扩展
    const neighborIds = new Set<string>();
    if (symbolScores.size > 0) {
      for (const rel of store.listKnowledgeRelations()) {
        if (symbolScores.has(rel.fromId)) neighborIds.add(rel.toId);
        if (symbolScores.has(rel.toId)) neighborIds.add(rel.fromId);
      }
    }
    const allSymbols = store.listKnowledgeSymbols();
    const symbols: ContextCandidate[] = allSymbols.flatMap(item => {
      const source = sources.get(item.sourceId);
      if (!source) return [];
      const bm25Score = symbolScores.get(item.id);
      if (symbolScores.size > 0 && bm25Score === undefined && !neighborIds.has(item.id)) return [];
      return [{
        key: item.id, kind: 'code_symbol', sourceId: item.sourceId, symbol: item.name,
        title: item.name, snippet: item.signature || item.name, locator: item.filePath + ':' + item.line,
        fileKey: item.sourceId + ':' + item.filePath, contentHash: taskContentHash([item.contentHash, item.name, item.line]), version: item.commitHash,
        projectId: item.projectId, system: source.system, trust: source.trust, updatedAt: source.updatedAt,
        ...(bm25Score !== undefined ? { bm25Score } : {}),
      }];
    });
    const chunks = store.listKnowledgeChunks(query.projectId ? { projectId: query.projectId } : {}).flatMap((item): ContextCandidate[] => {
      const doc = documents.get(item.documentId);
      if (!doc || !['code', 'dictionary'].includes(doc.kind)) return [];
      const source = sources.get(doc.sourceId);
      const bm25Score = chunkScores.get(item.id);
      if (!source || (bm25Score === undefined && !matches(item.text + ' ' + doc.title, terms))) return [];
      return [{
        key: item.id, kind: doc.kind === 'dictionary' ? 'business_dictionary' : 'code_file', sourceId: doc.sourceId,
        title: doc.title, snippet: excerpt(item.text, terms), locator: item.locator, contentHash: item.contentHash,
        fileKey: doc.sourceId + ':' + doc.locator, projectId: doc.projectId ?? source.projectId, system: doc.system ?? source.system,
        trust: source.trust, version: doc.version ?? source.version, updatedAt: doc.updatedAt,
        ...(bm25Score !== undefined ? { bm25Score } : {}),
      }];
    });
    return [...symbols, ...chunks];
  });
  let dictionaryKey = '';
  let broker: DictionaryBroker | undefined;
  const dictionary = adapter(['business_dictionary'], async (query, terms, signal) => {
    const documents = store.listDocuments('dictionary').filter(item => item.enabled);
    const revision = taskContentHash(documents.map(item => [item.id, item.digest, item.name, item.system]));
    if (!broker || revision !== dictionaryKey) { dictionaryKey = revision; broker = new DictionaryBroker(documents); }
    const byId = new Map(documents.map(item => [item.id, item]));
    const output = await broker.call('search_dictionary', { query: terms.slice(0, 12).join(' ').slice(0, 200), limit: 20 });
    if (signal.aborted) return [];
    const rows = output.matches as Array<{ documentId: string; name: string; system: ProductSystem; digest: string; line: number; excerpt: string }>;
    return rows.map(row => ({
      key: row.documentId + ':' + row.line, kind: 'business_dictionary', sourceId: row.documentId,
      title: row.name, snippet: row.excerpt, locator: row.name + ' · 第 ' + row.line + ' 行', contentHash: taskContentHash(row.excerpt),
      version: byId.get(row.documentId)?.remote?.version, trust: row.documentId.startsWith('builtin-') ? 'system' : 'user_confirmed',
      system: row.system, updatedAt: byId.get(row.documentId)?.createdAt,
    }));
  });
  const manuals = adapter(['operation_manual'], async (query) => {
    const products: ManualProductType[] = query.system && ['MES5', 'MES6', 'WMS'].includes(query.system)
      ? [query.system as ManualProductType, 'COMMON'] : ['MES5', 'MES6', 'WMS', 'SRM', 'JMOM', 'PDA', 'COMMON'];
    const manualTerms = filterManualTerms(tokenizeManualQuery(query.text));
    if (!manualTerms.length) return [];
    const ftsScores = ftsScoreMap(query.text, ['operation_manual'], 80);
    return store.searchOperationManualChunks(products, manualTerms, 80)
      .filter(({ manual }) => ['ready', 'partial'].includes(manual.status))
      .map(({ manual, chunk }) => {
        const key = manual.id + ':' + chunk.id;
        const bm25Score = ftsScores.get(key);
        return {
          key, kind: 'operation_manual' as const, sourceId: manual.id,
          title: manual.name, snippet: chunk.content, locator: formatManualCitation(manual, chunk), contentHash: chunk.contentHash,
          trust: manual.bundled ? 'system' as const : 'user_confirmed' as const, version: manual.manualVersion ?? manual.productVersion,
          system: ['MES5', 'MES6', 'WMS'].includes(manual.productType) ? manual.productType as ProductSystem : '通用', updatedAt: manual.updatedAt,
          ...(bm25Score !== undefined ? { bm25Score } : {}),
        };
      });
  });
  const cases = adapter(['diagnostic_case'], async query => {
    const ftsScores = ftsScoreMap(query.text, ['diagnostic_case'], 80);
    return store.listApprovedDiagnosticKnowledge().flatMap(item => {
      if (item.sourceCaseId === query.caseId) return [];
      const origin = store.getDiagnosticCase(item.sourceCaseId);
      if (!item.sharedAcrossProjects && (!query.projectId || query.projectId !== origin?.deliveryProjectId)) return [];
      const bm25Score = ftsScores.get(item.id);
      return [{
        key: item.id, kind: 'diagnostic_case', sourceId: item.id, title: item.title,
        snippet: [item.symptom, item.diagnosisPath, item.rootCause, item.resolution, item.verification].join('\n'),
        locator: '已审核案例 ' + (origin?.code ?? item.id) + ' · ' + item.title, trust: 'user_confirmed',
        contentHash: item.anonymizedContentHash, version: item.productVersionRange,
        system: item.product === 'OTHER' ? '通用' : item.product, updatedAt: item.updatedAt,
        ...(bm25Score !== undefined ? { bm25Score } : {}),
      }];
    });
  });
  const project = adapter(['project_knowledge'], async (query, terms) => {
    const ftsScores = ftsScoreMap(query.text, ['project_knowledge'], 80);
    const local: ContextCandidate[] = query.projectId ? store.listProjectKnowledge(query.projectId).filter(item => item.confirmed)
      .map(item => {
        const bm25Score = ftsScores.get(item.id);
        return {
          key: item.id, kind: 'project_knowledge', sourceId: item.id, title: item.title, snippet: excerpt(item.content, terms),
          locator: '项目知识 ' + item.id + ' · ' + item.title, projectId: item.projectId, contentHash: taskContentHash(item.content),
          trust: 'user_confirmed', updatedAt: item.updatedAt,
          ...(bm25Score !== undefined ? { bm25Score } : {}),
        };
      }) : [];
    if (query.workMode === 'delivery') return local;
    const managed: ContextCandidate[] = store.listDocuments('requirement').filter(item => item.enabled && (ftsScores.has(item.id) || matches(item.name + '\n' + item.content, terms)))
      .map(item => {
        const bm25Score = ftsScores.get(item.id);
        return {
          key: item.id, kind: 'project_knowledge', sourceId: item.id, title: item.name,
          snippet: excerpt(item.content, terms), locator: '研发资料 ' + item.name, contentHash: item.digest,
          trust: 'user_confirmed', system: item.system, version: item.remote?.version, updatedAt: item.createdAt,
          ...(bm25Score !== undefined ? { bm25Score } : {}),
        };
      });
    return [...local, ...managed];
  });
  const memory = adapter(['memory'], async query => {
    const settings = normalizeMemorySettings(store.getMemorySettings());
    const ftsScores = ftsScoreMap(query.text, ['memory'], 80);
    return store.listMemories().flatMap(item => {
      const normalized = normalizeMemory(item);
      const active = normalized.status === 'active';
      const allowed = item.projectId ? settings.projectInjectionEnabled && item.projectId === query.projectId
        : settings.globalInjectionEnabled;
      if (!active || !allowed) return [];
      const bm25Score = ftsScores.get(item.id);
      return [{
        key: item.id, kind: 'memory', sourceId: item.id, title: item.title, snippet: item.content,
        locator: '记忆 ' + item.id + ' · ' + item.title, contentHash: taskContentHash(item.content), projectId: item.projectId,
        trust: normalized.memorySource === 'session_extraction' ? 'inferred' : 'user_confirmed', updatedAt: item.updatedAt ?? item.createdAt,
        ...(bm25Score !== undefined ? { bm25Score } : {}),
      }];
    });
  });
  const evidence = adapter(['verification', 'evidence'], async (query: ContextQuery) => {
    const scope = query.caseId ? { caseId: query.caseId } : query.sessionId ? { sessionId: query.sessionId }
      : query.projectId ? { projectId: query.projectId } : undefined;
    if (!scope) return [];
    return store.listEvidence(scope).map(item => ({
      key: item.id,
      kind: ['test_report', 'build_log'].includes(item.kind) ? 'verification' : 'evidence',
      sourceId: item.id, title: item.title, snippet: [item.title, item.kind === 'test_report' ? '测试报告' : item.kind === 'build_log' ? '构建日志' : item.kind, item.createdAt].join(' · '),
      locator: item.locator ?? item.id, contentHash: item.contentHash, projectId: item.projectId, trust: 'system', updatedAt: item.createdAt,
    }));
  });
  return [code, dictionary, manuals, cases, project, memory, evidence];
}
