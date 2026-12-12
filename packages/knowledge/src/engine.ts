import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { CodeIndexSymbol, KnowledgeChunk, KnowledgeRelation } from '../../domain/src';
import { assertSafeDescendant, checkedRoot, enumerateRepositoryFiles, isSafeIndexPath, normalizeRelativePath } from './file-scanner';
import { parseCSharpFile } from './parsers/csharp-parser';
import { parseTypeScriptFile } from './parsers/ts-parser';

export { isSafeIndexPath, normalizeRelativePath, enumerateRepositoryFiles } from './file-scanner';
export { parseTypeScriptFile } from './parsers/ts-parser';
export { parseCSharpFile } from './parsers/csharp-parser';

const SENSITIVE_CONTENT = /(?:BEGIN (?:RSA |OPENSSH )?PRIVATE KEY|Bearer\s+[A-Za-z0-9._~+/-]{12,}|(?:api[_-]?key|password|token|secret)\s*[:=]\s*["'][^"']{8,}["'])/i;

export interface ScannedCodeFile { relativePath: string; absolutePath: string; language: string; content: string; contentHash: string; size?: number; mtimeMs?: number; }
export interface CodeScanResult {
  files: ScannedCodeFile[];
  symbols: CodeIndexSymbol[];
  relations: KnowledgeRelation[];
  skipped: Array<{ path: string; reason: string }>;
  errors: Array<{ path: string; error: string }>;
}

function languageFor(filename: string): string {
  const extension = path.extname(filename).toLowerCase();
  if (['.cs', '.csproj', '.fs', '.fsproj', '.vb', '.sln'].includes(extension)) return 'csharp';
  if (['.ts', '.tsx'].includes(extension)) return 'typescript';
  if (['.js', '.jsx', '.mjs', '.cjs', '.vue'].includes(extension)) return 'javascript';
  if (extension === '.sql') return 'sql';
  if (extension === '.py') return 'python';
  if (['.java', '.kt'].includes(extension)) return 'jvm';
  if (extension === '.go') return 'go';
  if (extension === '.rs') return 'rust';
  return 'text';
}

function lineNumber(content: string, offset: number): number { return content.slice(0, offset).split('\n').length; }

function parseGenericSymbols(file: ScannedCodeFile, projectId: string, sourceId: string, commitHash?: string): { symbols: CodeIndexSymbol[]; relations: KnowledgeRelation[] } {
  if (file.language === 'typescript' || (file.language === 'javascript' && !file.relativePath.endsWith('.vue'))) {
    return parseTypeScriptFile({ ...file, projectId, sourceId, commitHash });
  }
  if (file.language === 'csharp' && file.relativePath.toLowerCase().endsWith('.cs')) {
    return parseCSharpFile({ ...file, projectId, sourceId, commitHash });
  }
  const output: CodeIndexSymbol[] = [];
  const add = (kind: CodeIndexSymbol['kind'], name: string, offset: number, signature?: string) => output.push({
    id: randomUUID(), sourceId, projectId, filePath: file.relativePath, language: file.language, kind, name,
    line: lineNumber(file.content, offset), ...(signature ? { signature: signature.trim().slice(0, 500) } : {}),
    contentHash: file.contentHash, ...(commitHash ? { commitHash } : {}),
  });
  const patterns: Array<[CodeIndexSymbol['kind'], RegExp]> = [
    ['class', /\b(?:public\s+|internal\s+|export\s+|abstract\s+|partial\s+)*class\s+([A-Za-z_$][\w$]*)/g],
    ['interface', /\b(?:public\s+|export\s+)*interface\s+([A-Za-z_$][\w$]*)/g],
    ['struct', /\bstruct\s+([A-Za-z_$][\w$]*)/g],
    ['enum', /\benum\s+([A-Za-z_$][\w$]*)/g],
    ['function', /\b(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g],
    ['sql-table', /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`\[]?([A-Za-z0-9_.-]+)/gi],
    ['sql-view', /\bCREATE\s+(?:OR\s+REPLACE\s+)?VIEW\s+["`\[]?([A-Za-z0-9_.-]+)/gi],
  ];
  for (const [kind, pattern] of patterns) {
    for (const match of file.content.matchAll(pattern)) {
      const name = match[1];
      if (!name || output.some(item => item.kind === kind && item.name === name && item.line === lineNumber(file.content, match.index ?? 0))) continue;
      add(kind, name, match.index ?? 0, match[0]);
      if (output.length >= 1000) return { symbols: output, relations: [] };
    }
  }
  return { symbols: output, relations: [] };
}

/** 单文件增量扫描与语义解析。 */
export async function scanCodeFile(
  rootPath: string,
  relativePath: string,
  projectId: string,
  sourceId: string,
  commitHash?: string,
): Promise<{ file?: ScannedCodeFile; symbols: CodeIndexSymbol[]; relations: KnowledgeRelation[]; skippedReason?: string }> {
  const normalized = normalizeRelativePath(relativePath);
  if (!isSafeIndexPath(normalized)) return { symbols: [], relations: [], skippedReason: '文件类型、路径或文件名不在代码索引范围' };
  const root = await checkedRoot(rootPath);
  const safe = await assertSafeDescendant(root, normalized);
  if (!safe) return { symbols: [], relations: [], skippedReason: '文件不存在或包含符号链接' };
  if (safe.size > 512 * 1024) return { symbols: [], relations: [], skippedReason: '单文件超过 512 KiB' };
  const content = (await readFile(safe.absolutePath)).toString('utf8');
  if (SENSITIVE_CONTENT.test(content)) return { symbols: [], relations: [], skippedReason: '检测到疑似凭据内容' };
  const file: ScannedCodeFile = {
    relativePath: normalized,
    absolutePath: safe.absolutePath,
    language: languageFor(normalized),
    content,
    contentHash: createHash('sha256').update(content).digest('hex'),
    size: safe.size,
    mtimeMs: safe.mtimeMs,
  };
  const parsed = parseGenericSymbols(file, projectId, sourceId, commitHash);
  return { file, symbols: parsed.symbols, relations: parsed.relations };
}

export async function scanCodeRepository(rootPath: string, projectId: string, sourceId: string, commitHash?: string): Promise<CodeScanResult> {
  const enumerated = await enumerateRepositoryFiles(rootPath, { maxFiles: 3000, maxFileBytes: 512 * 1024 });
  const files: ScannedCodeFile[] = [];
  const symbols: CodeIndexSymbol[] = [];
  const relations: KnowledgeRelation[] = [];
  const skipped = [...enumerated.skipped];
  const errors: CodeScanResult['errors'] = [];
  let totalBytes = 0;
  for (const meta of enumerated.files) {
    if (totalBytes >= 64 * 1024 * 1024) break;
    try {
      const content = (await readFile(meta.absolutePath)).toString('utf8');
      totalBytes += Buffer.byteLength(content, 'utf8');
      if (SENSITIVE_CONTENT.test(content)) {
        skipped.push({ path: meta.relativePath, reason: '检测到疑似凭据内容' });
        continue;
      }
      const file: ScannedCodeFile = {
        relativePath: meta.relativePath,
        absolutePath: meta.absolutePath,
        language: languageFor(meta.relativePath),
        content,
        contentHash: createHash('sha256').update(content).digest('hex'),
        size: meta.size,
        mtimeMs: meta.mtimeMs,
      };
      files.push(file);
      const parsed = parseGenericSymbols(file, projectId, sourceId, commitHash);
      symbols.push(...parsed.symbols);
      relations.push(...parsed.relations);
    } catch (error) {
      errors.push({ path: meta.relativePath, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { files, symbols, relations, skipped, errors };
}

export function tokenizeKnowledge(text: string): string[] {
  return [...new Set(text.toLowerCase().split(/[^\p{L}\p{N}_-]+/u).map(item => item.trim()).filter(item => item.length >= 2))].slice(0, 500);
}

export function chunkKnowledgeText(documentId: string, locator: string, text: string, maxCharacters = 1800): KnowledgeChunk[] {
  if (!Number.isSafeInteger(maxCharacters) || maxCharacters < 200 || maxCharacters > 10000) throw new Error('知识片段长度必须在 200–10000 字符之间');
  const paragraphs = text.replace(/\r/g, '').split(/\n{2,}/).map(item => item.trim()).filter(Boolean);
  const chunks: KnowledgeChunk[] = []; let current = '';
  const flush = () => { if (!current) return; const ordinal = chunks.length; chunks.push({ id: randomUUID(), documentId, ordinal, text: current, contentHash: createHash('sha256').update(current).digest('hex'), locator: `${locator}#chunk-${ordinal + 1}`, tokenTerms: tokenizeKnowledge(current) }); current = ''; };
  for (const paragraph of paragraphs) {
    if (paragraph.length > maxCharacters) { flush(); for (let offset = 0; offset < paragraph.length; offset += maxCharacters) { current = paragraph.slice(offset, offset + maxCharacters); flush(); } continue; }
    if (current && current.length + paragraph.length + 2 > maxCharacters) flush();
    current = current ? `${current}\n\n${paragraph}` : paragraph;
  }
  flush();
  return chunks;
}
