import type { WorkMode } from '../../domain/src';
import type { ContextHit } from '../../domain/src/context';
import type { SourceKind } from '../../domain/src/evidence';

const DEV_QUOTAS: Partial<Record<SourceKind, number>> = {
  code_symbol: 0.20,
  business_dictionary: 0.15,
  diagnostic_case: 0.15,
  memory: 0.10,
};

const DELIVERY_QUOTAS: Partial<Record<SourceKind, number>> = {
  operation_manual: 0.25,
  business_dictionary: 0.20,
  diagnostic_case: 0.20,
  project_knowledge: 0.15,
};

/** 按 SourceKind 保底配额 + 全局 score 降序填充，避免单一来源占满上下文预算。 */
export function allocateContextBudget(
  rankedHits: ContextHit[],
  options: { maxItems: number; maxChars: number; maxItemChars?: number; workMode?: WorkMode },
): { hits: ContextHit[]; chars: number } {
  const maxItems = Math.min(100, Math.max(0, options.maxItems));
  const maxChars = Math.min(100000, Math.max(0, options.maxChars));
  const maxItemChars = options.maxItemChars !== undefined ? Math.max(1, options.maxItemChars) : maxChars;
  if (!maxItems || !maxChars || !rankedHits.length) return { hits: [], chars: 0 };

  // 预算极小（如单元测试 maxItems <= 3 或 maxChars < 400）时直接按全局分数截断
  if (maxItems <= 3 || maxChars < 400) {
    const hits: ContextHit[] = [];
    let chars = 0;
    for (const hit of rankedHits) {
      if (hits.length >= maxItems || chars >= maxChars) break;
      const snippet = hit.snippet.slice(0, Math.min(maxItemChars, maxChars - chars));
      if (!snippet.length) continue;
      chars += snippet.length;
      hits.push({ ...hit, snippet });
    }
    return { hits, chars };
  }

  const quotas = options.workMode === 'delivery' ? DELIVERY_QUOTAS : DEV_QUOTAS;
  const selectedIds = new Set<string>();
  const picked: ContextHit[] = [];
  let usedChars = 0;

  // 第一阶段：为有命中的高优先级来源分配保底字符配额
  for (const [kind, ratio] of Object.entries(quotas) as Array<[SourceKind, number]>) {
    if (picked.length >= maxItems || usedChars >= maxChars) break;
    const kindBudget = Math.floor(maxChars * ratio);
    if (kindBudget <= 0) continue;
    let kindUsed = 0;
    for (const hit of rankedHits) {
      if (hit.kind !== kind || selectedIds.has(hit.id)) continue;
      if (picked.length >= maxItems || usedChars >= maxChars || kindUsed >= kindBudget) break;
      const remaining = Math.min(maxItemChars, maxChars - usedChars, kindBudget - kindUsed);
      if (remaining <= 0) break;
      const snippet = hit.snippet.slice(0, remaining);
      if (!snippet.length) continue;
      selectedIds.add(hit.id);
      picked.push({ ...hit, snippet });
      usedChars += snippet.length;
      kindUsed += snippet.length;
    }
  }

  // 第二阶段：剩余预算按全局 score 降序填充
  for (const hit of rankedHits) {
    if (picked.length >= maxItems || usedChars >= maxChars) break;
    if (selectedIds.has(hit.id)) continue;
    const snippet = hit.snippet.slice(0, Math.min(maxItemChars, maxChars - usedChars));
    if (!snippet.length) continue;
    selectedIds.add(hit.id);
    picked.push({ ...hit, snippet });
    usedChars += snippet.length;
  }

  // 保持最终输出按 score 降序排列
  picked.sort((left, right) => right.score - left.score || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return { hits: picked, chars: usedChars };
}
