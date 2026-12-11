import { performance } from 'node:perf_hooks';
import { stableTaskJson } from '../../agent-orchestrator/src';
import type { ContextHit, ContextQuery, ContextResult } from '../../domain/src/context';
import type { WorkMode } from '../../domain/src';
import type { SourceKind, SourceRef } from '../../domain/src/evidence';

export type ContextCandidate = Omit<ContextHit, 'id' | 'ref' | 'score' | 'scoreReasons' | 'locators'> & {
  key: string;
  updatedAt?: string;
  symbol?: string;
  fileKey?: string;
};
export type ContextSearchQuery = ContextQuery & { workMode?: WorkMode };
export interface ContextAdapter {
  kinds: SourceKind[];
  search(query: ContextSearchQuery, terms: string[], signal: AbortSignal): Promise<ContextCandidate[]>;
}
interface Related { fromId: string; toId: string }
const weights: Record<SourceRef['trust'], number> = { system: 0.30, user_confirmed: 0.25, untrusted_project_data: 0.05, inferred: 0 };
const stopWords = new Set(['请问', '怎么', '如何', '一下', '我们', '这个', '需要', '问题', '的', 'the', 'and', 'how', 'what']);
const order = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
const normalize = (value: string) => value.normalize('NFKC').toLowerCase();

export function contextTerms(text: string): string[] {
  const chunks = normalize(text).match(/[a-z0-9_$][a-z0-9_.$:-]*|[\p{Script=Han}]+/gu) ?? [];
  const terms = new Set<string>();
  for (const value of chunks) {
    if (value.length < 2 || stopWords.has(value)) continue;
    if (value.length <= 64) terms.add(value);
    if (/^[\p{Script=Han}]+$/u.test(value)) {
      for (let index = 0; index < Math.min(value.length, 160); index++) {
        for (const width of [2, 3, 4]) {
          const term = value.slice(index, index + width);
          if (term.length === width && !stopWords.has(term)) terms.add(term);
        }
      }
    } else for (const part of value.split(/[.:]/)) if (part.length >= 2 && !stopWords.has(part)) terms.add(part);
  }
  return [...terms].slice(0, 120);
}

function scopeReason(item: ContextCandidate, query: ContextQuery): string | undefined {
  if (query.system && query.system !== '通用' && item.system && item.system !== '通用' && item.system !== query.system) return '超出当前产品范围';
  if (item.projectId && item.projectId !== query.projectId) return '超出当前项目范围';
}

function rank(candidates: ContextCandidate[], query: ContextQuery, terms: string[], relations: Related[], today: number): Pick<ContextResult, 'hits' | 'excluded'> {
  const excluded: ContextResult['excluded'] = [];
  const selectedKinds = query.kinds ? new Set(query.kinds) : undefined;
  const searchable = candidates.filter(item => !selectedKinds || selectedKinds.has(item.kind)).flatMap(item => {
    const lexical = normalize(item.title + '\n' + item.snippet + '\n' + item.locator);
    const matched = terms.filter(term => lexical.includes(term));
    const exact = !!item.symbol && terms.includes(normalize(item.symbol));
    const scope = scopeReason(item, query);
    if (scope && (matched.length || exact) && excluded.length < 100) excluded.push({ kind: item.kind, title: '受项目或产品范围限制的来源', reason: scope });
    if (scope) return [];
    return [{ item, matched, exact }];
  });
  const hitSymbols = new Set(searchable.filter(entry => entry.item.kind === 'code_symbol' && entry.matched.length).map(entry => entry.item.key));
  const neighbors = new Set<string>();
  for (const link of relations) {
    if (hitSymbols.has(link.fromId)) neighbors.add(link.toId);
    if (hitSymbols.has(link.toId)) neighbors.add(link.fromId);
  }
  const ranked = searchable.flatMap(({ item, matched, exact }) => {
    const linked = neighbors.has(item.key);
    if (!matched.length && !exact && !linked) return [];
    const age = Math.max(0, today - Date.parse(item.updatedAt ?? ''));
    const recency = Number.isFinite(age) ? 0.1 / (1 + age / 2592000000) : 0;
    const lexical = Math.min(0.4, matched.length / Math.max(1, Math.min(terms.length, 8)) * 0.4);
    const score = Number((weights[item.trust] + lexical + Number(exact) * 0.2 + recency + Number(linked) * 0.1).toFixed(6));
    const scoreReasons = [
      '来源信任权重 ' + weights[item.trust].toFixed(2),
      ...(matched.length ? ['词项命中 ' + matched.slice(0, 8).join('、')] : []),
      ...(exact ? ['符号、表名或错误码精确命中'] : []),
      ...(recency ? ['更新时间加权'] : []),
      ...(linked ? ['知识关系一跳'] : []),
    ];
    const id = item.kind + ':' + encodeURIComponent(item.key);
    const ref = { id, kind: item.kind, title: item.title, locator: item.locator, trust: item.trust, version: item.version, contentHash: item.contentHash };
    const { fileKey, key: _key, symbol: _symbol, updatedAt: _updatedAt, ...hit } = item;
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

async function searchAdapter(adapter: ContextAdapter, input: ContextSearchQuery, terms: string[]): Promise<ContextCandidate[]> {
  const controller = new AbortController();
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error('来源检索超时')); }, 300);
    });
    const hits = await Promise.race([Promise.resolve().then(() => adapter.search(input, terms, controller.signal)), timeout]);
    if (performance.now() - started > 300) throw new Error('来源检索超时');
    return hits;
  } finally { clearTimeout(timer); controller.abort(); }
}

export class ContextEngine {
  private readonly cache = new Map<string, ContextResult>();
  private revision = '';
  constructor(private readonly adapters: ContextAdapter[], private readonly changes: () => string, private readonly relations: () => Related[] = () => []) {}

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
    const results = await Promise.allSettled(adapters.map(adapter => searchAdapter(adapter, input, terms)));
    const raw = results.flatMap(item => item.status === 'fulfilled' ? item.value : []);
    const ranked = rank(raw, input, terms, raw.some(item => item.kind === 'code_symbol') ? this.relations() : [], Date.parse(day));
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') ranked.excluded.push({ kind: adapters[index].kinds[0], title: '来源检索', reason: (result.reason as Error)?.message === '来源检索超时' ? '来源检索超时' : '来源暂时无法读取' });
    }
    const maxItems = Math.min(100, Math.max(0, input.maxItems ?? 24));
    const maxChars = Math.min(100000, Math.max(0, input.maxChars ?? 24000));
    let chars = 0;
    const hits: ContextHit[] = [];
    for (const hit of ranked.hits) {
      if (hits.length >= maxItems || chars >= maxChars) break;
      const snippet = hit.snippet.slice(0, maxChars - chars);
      chars += snippet.length;
      if (snippet.length) hits.push({ ...hit, snippet });
    }
    const result = { hits, excluded: ranked.excluded, stats: { elapsedMs: performance.now() - started, scanned: raw.length, returned: hits.length, chars } };
    if (!ranked.excluded.some(item => item.title === '来源检索') && this.revision === revision) {
      if (this.cache.size >= 50) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(cacheKey, structuredClone(result));
    }
    return result;
  }
}
