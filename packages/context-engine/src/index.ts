import { performance } from 'node:perf_hooks';
import { stableTaskJson } from '../../agent-orchestrator/src';
import type { ContextHit, ContextQuery, ContextResult } from '../../domain/src/context';
import type { WorkMode } from '../../domain/src';
import type { SourceKind, SourceRef } from '../../domain/src/evidence';
import { allocateContextBudget } from './budget';
import { contextTerms, normalizeText } from './tokenizer';

export { buildFtsQuery, contextTerms, extractExactSymbols, splitIdentifierTokens, tokenizeForFts } from './tokenizer';
export { allocateContextBudget } from './budget';

export type ContextCandidate = Omit<ContextHit, 'id' | 'ref' | 'score' | 'scoreReasons' | 'locators'> & {
  key: string;
  updatedAt?: string;
  symbol?: string;
  fileKey?: string;
  bm25Score?: number;
};
export type ContextSearchQuery = ContextQuery & { workMode?: WorkMode; maxItemChars?: number };
export interface ContextAdapter {
  kinds: SourceKind[];
  search(query: ContextSearchQuery, terms: string[], signal: AbortSignal): Promise<ContextCandidate[]>;
}
interface Related { fromId: string; toId: string }
const weights: Record<SourceRef['trust'], number> = { system: 0.30, user_confirmed: 0.25, untrusted_project_data: 0.05, inferred: 0 };
const order = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;

function scopeReason(item: ContextCandidate, query: ContextQuery): string | undefined {
  if (query.system && query.system !== '通用' && item.system && item.system !== '通用' && item.system !== query.system) return '超出当前产品范围';
  if (item.projectId && item.projectId !== query.projectId) return '超出当前项目范围';
}

function rank(candidates: ContextCandidate[], query: ContextQuery, terms: string[], relations: Related[], today: number): Pick<ContextResult, 'hits' | 'excluded'> {
  const excluded: ContextResult['excluded'] = [];
  const selectedKinds = query.kinds ? new Set(query.kinds) : undefined;
  const searchable = candidates.filter(item => !selectedKinds || selectedKinds.has(item.kind)).flatMap(item => {
    const lexical = normalizeText(item.title + '\n' + item.snippet + '\n' + item.locator);
    const matched = terms.filter(term => lexical.includes(term));
    const exact = !!item.symbol && terms.includes(normalizeText(item.symbol));
    const hasBm25 = typeof item.bm25Score === 'number' && Number.isFinite(item.bm25Score);
    const scope = scopeReason(item, query);
    if (scope && (matched.length || exact || hasBm25) && excluded.length < 100) {
      excluded.push({ kind: item.kind, title: '受项目或产品范围限制的来源', reason: scope });
    }
    if (scope) return [];
    return [{ item, matched, exact, hasBm25 }];
  });
  const hitSymbols = new Set(searchable.filter(entry => entry.item.kind === 'code_symbol' && (entry.matched.length || entry.exact || entry.hasBm25)).map(entry => entry.item.key));
  const neighbors = new Set<string>();
  for (const link of relations) {
    if (hitSymbols.has(link.fromId)) neighbors.add(link.toId);
    if (hitSymbols.has(link.toId)) neighbors.add(link.fromId);
  }
  const ranked = searchable.flatMap(({ item, matched, exact, hasBm25 }) => {
    const linked = neighbors.has(item.key);
    if (!matched.length && !exact && !linked && !hasBm25) return [];
    const age = Math.max(0, today - Date.parse(item.updatedAt ?? ''));
    const recency = Number.isFinite(age) ? 0.08 / (1 + age / 2592000000) : 0;
    const bm25Norm = hasBm25 ? (1 / (1 + Math.max(0, Math.abs(item.bm25Score!)))) * 0.45 : 0;
    const lexical = matched.length ? Math.min(0.4, matched.length / Math.max(1, Math.min(terms.length, 8)) * 0.4) : 0;
    const textScore = hasBm25 ? Math.max(bm25Norm, lexical) : lexical;
    const score = Number((weights[item.trust] + textScore + Number(exact) * 0.2 + recency + Number(linked) * 0.12).toFixed(6));
    const scoreReasons = [
      '来源信任权重 ' + weights[item.trust].toFixed(2),
      ...(hasBm25 ? ['FTS5 BM25 召回'] : []),
      ...(matched.length ? ['词项命中 ' + matched.slice(0, 8).join('、')] : []),
      ...(exact ? ['符号、表名或错误码精确命中'] : []),
      ...(recency ? ['更新时间加权'] : []),
      ...(linked ? ['知识关系一跳'] : []),
    ];
    const id = item.kind + ':' + encodeURIComponent(item.key);
    const ref = { id, kind: item.kind, title: item.title, locator: item.locator, trust: item.trust, version: item.version, contentHash: item.contentHash };
    const { fileKey, key: _key, symbol: _symbol, updatedAt: _updatedAt, bm25Score: _bm25, ...hit } = item;
    return [{ hit: { ...hit, id, ref, score, scoreReasons, locators: [item.locator] }, fileKey }];
  }).sort((left, right) => right.hit.score - left.hit.score || order(left.hit.id, right.hit.id));
  const codeFiles = new Set(ranked.filter(entry => entry.hit.kind === 'code_symbol').map(entry => entry.fileKey));
  const dedup = new Map<string, ContextHit>();
  for (const { hit, fileKey } of ranked) {
    if (hit.kind === 'code_file' && fileKey && codeFiles.has(fileKey)) continue;
    const previous = dedup.get(hit.contentHash);
    if (previous) {
      if (!previous.locators.includes(hit.locator)) previous.locators.push(hit.locator);
    } else dedup.set(hit.contentHash, hit);
  }
  return { hits: [...dedup.values()], excluded };
}

async function searchAdapter(adapter: ContextAdapter, input: ContextSearchQuery, terms: string[], timeoutMs: number): Promise<ContextCandidate[]> {
  const controller = new AbortController();
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error('来源检索超时')); }, timeoutMs);
    });
    const hits = await Promise.race([Promise.resolve().then(() => adapter.search(input, terms, controller.signal)), timeout]);
    if (performance.now() - started > timeoutMs) throw new Error('来源检索超时');
    return hits;
  } finally { clearTimeout(timer); controller.abort(); }
}

export class ContextEngine {
  private readonly cache = new Map<string, ContextResult>();
  private revision = '';
  private readonly timeoutMs: number;
  constructor(
    private readonly adapters: ContextAdapter[],
    private readonly changes: () => string,
    private readonly relations: () => Related[] = () => [],
    options: { timeoutMs?: number } = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 300;
  }

  async query(input: ContextSearchQuery): Promise<ContextResult> {
    const started = performance.now();
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const revision = this.changes() + ':' + day;
    if (this.revision !== revision) { this.cache.clear(); this.revision = revision; }
    const cacheKey = stableTaskJson(input);
    const cached = this.cache.get(cacheKey);
    if (cached) return { ...structuredClone(cached), stats: { ...cached.stats, elapsedMs: performance.now() - started } };
    const terms = contextTerms(input.text);
    const adapters = terms.length ? this.adapters.filter(adapter => !input.kinds || adapter.kinds.some(kind => input.kinds!.includes(kind))) : [];
    const results = await Promise.allSettled(adapters.map(adapter => searchAdapter(adapter, input, terms, this.timeoutMs)));
    const raw = results.flatMap(item => item.status === 'fulfilled' ? item.value : []);
    const ranked = rank(raw, input, terms, raw.some(item => item.kind === 'code_symbol') ? this.relations() : [], Date.parse(day));
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') ranked.excluded.push({ kind: adapters[index].kinds[0], title: '来源检索', reason: (result.reason as Error)?.message === '来源检索超时' ? '来源检索超时' : '来源暂时无法读取' });
    }
    const { hits, chars } = allocateContextBudget(ranked.hits, {
      maxItems: input.maxItems ?? 24,
      maxChars: input.maxChars ?? 24000,
      maxItemChars: input.maxItemChars,
      workMode: input.workMode,
    });
    const result = { hits, excluded: ranked.excluded, stats: { elapsedMs: performance.now() - started, scanned: raw.length, returned: hits.length, chars } };
    if (!ranked.excluded.some(item => item.title === '来源检索') && this.revision === revision) {
      if (this.cache.size >= 50) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(cacheKey, structuredClone(result));
    }
    return result;
  }
}
