import { taskContentHash } from '../../agent-orchestrator/src';
import { DictionaryBroker } from '../../dictionary-context/src';
import type { ContextQuery } from '../../domain/src/context';
import type { SourceKind } from '../../domain/src/evidence';
import type { ProductSystem } from '../../domain/src';
import { normalizeMemory, normalizeMemorySettings, scanMemoryText } from '../../memory-engine/src';
import { formatManualCitation, tokenizeManualQuery, type ManualProductType } from '../../operation-manuals/src';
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
  const code = adapter(['code_symbol', 'code_file', 'business_dictionary'], async (query, terms) => {
    const sources = new Map(store.listKnowledgeSources().filter(item => item.status === 'active').map(item => [item.id, item]));
    const documents = new Map(store.listKnowledgeDocuments().map(item => [item.id, item]));
    const symbols: ContextCandidate[] = store.listKnowledgeSymbols().flatMap(item => {
      const source = sources.get(item.sourceId);
      if (!source) return [];
      return [{ key: item.id, kind: 'code_symbol', sourceId: item.sourceId, symbol: item.name,
        title: item.name, snippet: item.signature || item.name, locator: item.filePath + ':' + item.line,
        fileKey: item.sourceId + ':' + item.filePath, contentHash: taskContentHash([item.contentHash, item.name, item.line]), version: item.commitHash,
        projectId: item.projectId, system: source.system, trust: source.trust, updatedAt: source.updatedAt }];
    });
    const chunks = store.listKnowledgeChunks(query.projectId ? { projectId: query.projectId } : {}).flatMap((item): ContextCandidate[] => {
      const doc = documents.get(item.documentId);
      if (!doc || !['code', 'dictionary'].includes(doc.kind)) return [];
      const source = sources.get(doc.sourceId);
      if (!source || !matches(item.text + ' ' + doc.title, terms)) return [];
      return [{ key: item.id, kind: doc.kind === 'dictionary' ? 'business_dictionary' : 'code_file', sourceId: doc.sourceId,
        title: doc.title, snippet: excerpt(item.text, terms), locator: item.locator, contentHash: item.contentHash,
        fileKey: doc.sourceId + ':' + doc.locator, projectId: doc.projectId ?? source.projectId, system: doc.system ?? source.system,
        trust: source.trust, version: doc.version ?? source.version, updatedAt: doc.updatedAt }];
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
    return rows.map(row => ({ key: row.documentId + ':' + row.line, kind: 'business_dictionary', sourceId: row.documentId,
      title: row.name, snippet: row.excerpt, locator: row.name + ' · 第 ' + row.line + ' 行', contentHash: taskContentHash(row.excerpt),
      version: byId.get(row.documentId)?.remote?.version, trust: row.documentId.startsWith('builtin-') ? 'system' : 'user_confirmed',
      system: row.system, updatedAt: byId.get(row.documentId)?.createdAt }));
  });
  const manuals = adapter(['operation_manual'], async (query) => {
    const products: ManualProductType[] = query.system && ['MES5', 'MES6', 'WMS'].includes(query.system)
      ? [query.system as ManualProductType, 'COMMON'] : ['MES5', 'MES6', 'WMS', 'SRM', 'JMOM', 'PDA', 'COMMON'];
    return store.searchOperationManualChunks(products, tokenizeManualQuery(query.text), 80).filter(({ manual }) => ['ready', 'partial'].includes(manual.status)).map(({ manual, chunk }) => ({
      key: manual.id + ':' + chunk.id, kind: 'operation_manual', sourceId: manual.id,
      title: manual.name, snippet: chunk.content, locator: formatManualCitation(manual, chunk), contentHash: chunk.contentHash,
      trust: manual.bundled ? 'system' : 'user_confirmed', version: manual.manualVersion ?? manual.productVersion,
      system: ['MES5', 'MES6', 'WMS'].includes(manual.productType) ? manual.productType as ProductSystem : '通用', updatedAt: manual.updatedAt,
    }));
  });
  const cases = adapter(['diagnostic_case'], async query => store.listApprovedDiagnosticKnowledge().flatMap(item => {
    if (item.sourceCaseId === query.caseId) return [];
    const origin = store.getDiagnosticCase(item.sourceCaseId);
    if (!item.sharedAcrossProjects && (!query.projectId || query.projectId !== origin?.deliveryProjectId)) return [];
    return [{ key: item.id, kind: 'diagnostic_case', sourceId: item.id, title: item.title,
      snippet: [item.symptom, item.diagnosisPath, item.rootCause, item.resolution, item.verification].join('\n'),
      locator: '已审核案例 ' + (origin?.code ?? item.id) + ' · ' + item.title, trust: 'user_confirmed',
      contentHash: item.anonymizedContentHash, version: item.productVersionRange,
      system: item.product === 'OTHER' ? '通用' : item.product, updatedAt: item.updatedAt }];
  }));
  const project = adapter(['project_knowledge'], async (query, terms) => {
    const local: ContextCandidate[] = query.projectId ? store.listProjectKnowledge(query.projectId).filter(item => item.confirmed)
    .map(item => ({ key: item.id, kind: 'project_knowledge', sourceId: item.id, title: item.title, snippet: excerpt(item.content, terms),
      locator: '项目知识 ' + item.id + ' · ' + item.title, projectId: item.projectId, contentHash: taskContentHash(item.content),
      trust: 'user_confirmed', updatedAt: item.updatedAt })) : [];
    if (query.workMode === 'delivery') return local;
    const managed: ContextCandidate[] = store.listDocuments('requirement').filter(item => item.enabled && matches(item.name + '\n' + item.content, terms))
      .map(item => ({ key: item.id, kind: 'project_knowledge', sourceId: item.id, title: item.name,
        snippet: excerpt(item.content, terms), locator: '研发资料 ' + item.name, contentHash: item.digest,
        trust: 'user_confirmed', system: item.system, version: item.remote?.version, updatedAt: item.createdAt }));
    return [...local, ...managed];
  });
  const memory = adapter(['memory'], async query => {
    const settings = normalizeMemorySettings(store.getMemorySettings());
    return store.listMemories().flatMap(item => {
      const normalized = normalizeMemory(item);
      const active = normalized.status === 'active' && scanMemoryText(normalized.title + '\n' + normalized.content).safe;
      const allowed = item.projectId ? settings.projectInjectionEnabled && item.projectId === query.projectId
        : settings.globalInjectionEnabled ;
      if (!active || !allowed) return [];
      return [{ key: item.id, kind: 'memory', sourceId: item.id, title: item.title, snippet: item.content,
        locator: '记忆 ' + item.id + ' · ' + item.title, contentHash: taskContentHash(item.content), projectId: item.projectId,
        trust: normalized.memorySource === 'session_extraction' ? 'inferred' : 'user_confirmed', updatedAt: item.updatedAt ?? item.createdAt }];
    });
  });
  const evidence = adapter(['verification', 'evidence'], async (query: ContextQuery) => {
    const scope = query.caseId ? { caseId: query.caseId } : query.sessionId ? { sessionId: query.sessionId }
      : query.projectId ? { projectId: query.projectId } : undefined;
    if (!scope) return [];
    return store.listEvidence(scope).map(item => ({ key: item.id,
      kind: ['test_report', 'build_log'].includes(item.kind) ? 'verification' : 'evidence',
      sourceId: item.id, title: item.title, snippet: [item.title, item.kind === 'test_report' ? '测试报告' : item.kind === 'build_log' ? '构建日志' : item.kind, item.createdAt].join(' · '),
      locator: item.locator ?? item.id, contentHash: item.contentHash, projectId: item.projectId, trust: 'system', updatedAt: item.createdAt }));
  });
  return [code, dictionary, manuals, cases, project, memory, evidence];
}
