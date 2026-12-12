const STOP_WORDS = new Set([
  '请问', '怎么', '如何', '一下', '我们', '这个', '需要', '问题', '的',
  'the', 'and', 'how', 'what', 'for', 'with', 'from', 'that', 'this',
]);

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
  const tokens = new Set<string>();
  const rawChunks = text.normalize('NFKC').match(/[A-Za-z0-9_$][A-Za-z0-9_.$:-]*|[\p{Script=Han}]+/gu) ?? [];
  for (const chunk of rawChunks) {
    if (tokens.size >= maxTokens) break;
    if (/^[\p{Script=Han}]+$/u.test(chunk)) {
      if (chunk.length === 1) {
        tokens.add(chunk);
        continue;
      }
      const limit = Math.min(chunk.length, 240);
      for (let i = 0; i < limit && tokens.size < maxTokens; i += 1) {
        if (i + 2 <= limit) {
          const bi = chunk.slice(i, i + 2);
          if (!STOP_WORDS.has(bi)) tokens.add(bi);
        }
        if (i + 3 <= limit) {
          const tri = chunk.slice(i, i + 3);
          if (!STOP_WORDS.has(tri)) tokens.add(tri);
        }
      }
      if (chunk.length <= 12 && !STOP_WORDS.has(chunk)) tokens.add(chunk);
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
  const rawChunks = text.normalize('NFKC').match(/[A-Za-z0-9_$][A-Za-z0-9_.$:-]*|[\p{Script=Han}]+/gu) ?? [];
  const terms = new Set<string>();
  for (const raw of rawChunks) {
    const value = raw.toLowerCase();
    if (value.length < 2 || STOP_WORDS.has(value)) continue;
    if (value.length <= 64) terms.add(value);
    if (/^[\p{Script=Han}]+$/u.test(value)) {
      for (let index = 0; index < Math.min(value.length, 160); index += 1) {
        for (const width of [2, 3, 4]) {
          const term = value.slice(index, index + width);
          if (term.length === width && !STOP_WORDS.has(term)) terms.add(term);
        }
      }
    } else {
      for (const part of splitIdentifierTokens(raw)) {
        if (part.length >= 2 && !STOP_WORDS.has(part)) terms.add(part);
      }
    }
  }
  return [...terms].slice(0, 120);
}

/** 构造安全的 FTS5 MATCH 查询语句，自动转义所有 FTS5 特殊字符。 */
export function buildFtsQuery(query: string, maxTerms = 32): string {
  const tokens = tokenizeForFts(query, 120)
    .split(/\s+/)
    .map(token => token.replace(FTS_SPECIAL, '').trim())
    .filter(token => token.length >= 2 && !STOP_WORDS.has(token));
  const unique = [...new Set(tokens)].slice(0, maxTerms);
  if (!unique.length) return '';
  return unique.map(token => `"${token.replaceAll('"', '')}"`).join(' OR ');
}
