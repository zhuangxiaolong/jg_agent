import { tryLoadNapiAddon } from '../../rust-accel/src';

const STOP_WORDS = new Set([
  '请问', '怎么', '如何', '一下', '我们', '这个', '需要', '问题', '的',
  // 高频泛词 / 跨领域噪声词：避免仅凭“工具/功能/继续/搜索/优化/市场”等词误召回操作手册
  '工具', '功能', '继续', '工作', '搜索', '一下', '有没有', '没有', '类似', '市场', '竞品',
  '优化', '优化点', '建议', '方案', '看看', '帮我', '帮忙', '可以', '什么', '哪些', '哪里',
  '支持', '实现', '进行', '使用', '查看', '显示', '处理', '相关', '对应', '目前', '现在',
  '输出', '生成', '文档', '总结', '整理', '分析', '对比', '调研', '报告', '内容', '信息',
  'the', 'and', 'how', 'what', 'for', 'with', 'from', 'that', 'this',
]);

const WEAK_BIGRAM_EDGE = /^[的了吗呢吧啊呀哦着得地之其该某]+|[的了吗呢吧啊呀哦着得地之其该某]+$/;

const CHINESE_STOP_PATTERN = new RegExp(
  [...STOP_WORDS]
    .filter(word => /^[\p{Script=Han}]{2,}$/u.test(word))
    .sort((a, b) => b.length - a.length)
    .join('|'),
  'g',
);

function stripChineseStopWords(chunk: string): string[] {
  return chunk
    .replace(CHINESE_STOP_PATTERN, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/** 过滤无意义停用词及带虚词边界的碎片化中文 2-gram（如“的功”“是什”“有没”）。 */
export function isNoiseTerm(term: string): boolean {
  const normalized = normalizeText(term).trim();
  if (normalized.length < 2) return true;
  if (STOP_WORDS.has(normalized)) return true;
  if (/^[\p{Script=Han}]{2}$/u.test(normalized) && WEAK_BIGRAM_EDGE.test(normalized)) return true;
  return false;
}

const FTS_SPECIAL = /["*+\-():^~{}[\]\\/]/g;

export function normalizeText(value: string): string {
  return value.normalize('NFKC').toLowerCase();
}

/** 拆分驼峰与下划线标识符，保留原词并输出小写子词。 */
export function splitIdentifierTokens(raw: string): string[] {
  const out = new Set<string>();
  const lower = normalizeText(raw);
  if (lower.length >= 2 && lower.length <= 80 && !STOP_WORDS.has(lower)) {
    out.add(lower);
  }
  // 按驼峰边界拆分（处理 ProductOperation / HTTPServer / SFCS_RUNCARD）
  const camelSplit = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  for (const part of normalizeText(camelSplit).split(/[^a-z0-9$]+/)) {
    if (part.length >= 2 && part.length <= 64 && !STOP_WORDS.has(part)) {
      out.add(part);
    }
  }
  for (const part of lower.split(/[.:_-]+/)) {
    if (part.length >= 2 && part.length <= 64 && !STOP_WORDS.has(part)) {
      out.add(part);
    }
  }
  return [...out];
}

/** 生成中英文混合 + 代码标识符的 FTS5 预分词文本（空格分隔）。 */
export function tokenizeForFts(text: string, maxTokens = 1200): string {
  if (!text) return '';
  const napi = tryLoadNapiAddon();
  if (napi) {
    try {
      return napi.tokenizeForFts(text, maxTokens);
    } catch { /* 回退到纯 JS 实现 */ }
  }
  const tokens = new Set<string>();
  const rawChunks = text.normalize('NFKC').match(/[A-Za-z0-9_$][A-Za-z0-9_.$:-]*|[\p{Script=Han}]+/gu) ?? [];
  for (const chunk of rawChunks) {
    if (tokens.size >= maxTokens) break;
    if (/^[\p{Script=Han}]+$/u.test(chunk)) {
      for (const segment of stripChineseStopWords(chunk)) {
        if (tokens.size >= maxTokens) break;
        if (segment.length < 2) continue;
        const limit = Math.min(segment.length, 240);
        for (let i = 0; i < limit && tokens.size < maxTokens; i += 1) {
          if (i + 2 <= limit) {
            const bi = segment.slice(i, i + 2);
            if (!isNoiseTerm(bi)) tokens.add(bi);
          }
          if (i + 3 <= limit) {
            const tri = segment.slice(i, i + 3);
            if (!isNoiseTerm(tri)) tokens.add(tri);
          }
        }
        if (segment.length <= 12 && !isNoiseTerm(segment)) tokens.add(segment);
      }
    } else {
      for (const token of splitIdentifierTokens(chunk)) {
        if (tokens.size >= maxTokens) break;
        tokens.add(token);
      }
    }
  }
  return [...tokens].join(' ');
}

/** 提取文本中的精确符号、表名与错误码（小写空格分隔）。 */
export function extractExactSymbols(text: string, maxSymbols = 128): string {
  if (!text) return '';
  const napi = tryLoadNapiAddon();
  if (napi) {
    try {
      return napi.extractExactSymbols(text, maxSymbols);
    } catch { /* 回退到纯 JS 实现 */ }
  }
  const symbols = new Set<string>();
  const matches = text.normalize('NFKC').match(/[A-Za-z_][A-Za-z0-9_.-]{1,80}/g) ?? [];
  for (const match of matches) {
    if (symbols.size >= maxSymbols) break;
    const hasStructure = /[_.-]/.test(match) || (/[a-z]/.test(match) && /[A-Z]/.test(match)) || /[A-Z]{2,}/.test(match) || /\d/.test(match);
    if (!hasStructure) continue;
    const normalized = match.toLowerCase();
    if (!STOP_WORDS.has(normalized)) symbols.add(normalized);
  }
  return [...symbols].join(' ');
}

/** 统一上下文查询词项提取（兼容既有精确匹配与中文 2/3/4-gram）。 */
export function contextTerms(text: string): string[] {
  if (!text) return [];
  const napi = tryLoadNapiAddon();
  if (napi) {
    try {
      return napi.contextTerms(text);
    } catch { /* 回退到纯 JS 实现 */ }
  }
  const rawChunks = text.normalize('NFKC').match(/[A-Za-z0-9_$][A-Za-z0-9_.$:-]*|[\p{Script=Han}]+/gu) ?? [];
  const terms = new Set<string>();
  for (const raw of rawChunks) {
    const value = raw.toLowerCase();
    if (/^[\p{Script=Han}]+$/u.test(value)) {
      for (const segment of stripChineseStopWords(value)) {
        if (isNoiseTerm(segment)) continue;
        if (segment.length <= 64) terms.add(segment);
        for (let index = 0; index < Math.min(segment.length, 160); index += 1) {
          for (const width of [2, 3, 4]) {
            const term = segment.slice(index, index + width);
            if (term.length === width && !isNoiseTerm(term)) terms.add(term);
          }
        }
      }
    } else {
      if (isNoiseTerm(value)) continue;
      if (value.length <= 64) terms.add(value);
      for (const part of splitIdentifierTokens(raw)) {
        if (!isNoiseTerm(part)) terms.add(part);
      }
    }
  }
  return [...terms].slice(0, 120);
}

/** 构造安全的 FTS5 MATCH 查询语句，自动转义所有 FTS5 特殊字符。 */
export function buildFtsQuery(query: string, maxTerms = 32): string {
  if (!query) return '';
  const napi = tryLoadNapiAddon();
  if (napi) {
    try {
      return napi.buildFtsQuery(query, maxTerms);
    } catch { /* 回退到纯 JS 实现 */ }
  }
  const tokens = tokenizeForFts(query, 120)
    .split(/\s+/)
    .map(token => token.replace(FTS_SPECIAL, '').trim())
    .filter(token => !isNoiseTerm(token));
  const unique = [...new Set(tokens)].slice(0, maxTerms);
  if (!unique.length) return '';
  return unique.map(token => `"${token.replaceAll('"', '')}"`).join(' OR ');
}
