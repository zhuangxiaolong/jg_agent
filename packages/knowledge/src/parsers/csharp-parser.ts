import { createHash } from 'node:crypto';
import type { CodeIndexSymbol, KnowledgeRelation } from '../../../domain/src';
import type { ParsedSymbolsResult } from './ts-parser';

function stableId(prefix: string, parts: string[]): string {
  return `${prefix}:${createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 24)}`;
}

function lineNumber(content: string, offset: number): number {
  return content.slice(0, offset).split('\n').length;
}

/** C#（MES5/MES6）语义解析器：提取类/方法及 SugarTable/Table、ClassCategory、ServiceTypeMap 制造域关系。 */
export function parseCSharpFile(input: {
  relativePath: string;
  content: string;
  contentHash: string;
  projectId: string;
  sourceId: string;
  commitHash?: string;
}): ParsedSymbolsResult {
  const symbols: CodeIndexSymbol[] = [];
  const relations: KnowledgeRelation[] = [];
  const now = new Date().toISOString();

  const addSymbol = (kind: CodeIndexSymbol['kind'], name: string, line: number, signature?: string): string => {
    const id = stableId('sym', [input.sourceId, input.relativePath, kind, name, String(line)]);
    if (!symbols.some(item => item.id === id) && symbols.length < 1000) {
      symbols.push({
        id,
        sourceId: input.sourceId,
        projectId: input.projectId,
        filePath: input.relativePath,
        language: 'csharp',
        kind,
        name,
        line,
        ...(signature ? { signature: signature.trim().slice(0, 500) } : {}),
        contentHash: input.contentHash,
        ...(input.commitHash ? { commitHash: input.commitHash } : {}),
      });
    }
    return id;
  };

  const addRelation = (fromId: string, toId: string, relation: KnowledgeRelation['relation'], evidence: string) => {
    const id = stableId('rel', [fromId, relation, toId]);
    if (!relations.some(item => item.id === id)) {
      relations.push({ id, fromId, toId, relation, trust: 'untrusted_project_data', evidence, createdAt: now });
    }
  };

  // 1. 提取基础 C# 类/接口/结构/枚举/方法
  const classEntries: Array<{ id: string; name: string; offset: number; line: number }> = [];
  for (const match of input.content.matchAll(/\b(?:public\s+|internal\s+|abstract\s+|sealed\s+|static\s+|partial\s+)*class\s+([A-Za-z_][\w]*)/g)) {
    const name = match[1];
    const offset = match.index ?? 0;
    const line = lineNumber(input.content, offset);
    const id = addSymbol('class', name, line, match[0]);
    classEntries.push({ id, name, offset, line });
  }
  for (const [kind, pattern] of [
    ['interface', /\b(?:public\s+|internal\s+|partial\s+)*interface\s+([A-Za-z_][\w]*)/g],
    ['struct', /\b(?:public\s+|internal\s+)*struct\s+([A-Za-z_][\w]*)/g],
    ['enum', /\b(?:public\s+|internal\s+)*enum\s+([A-Za-z_][\w]*)/g],
    ['method', /\b(?:public|private|protected|internal|static|async|override|virtual|partial|\s)+\s+([A-Za-z_][\w]*)\s*\([^\n;]{0,240}\)\s*(?:=>|\{)/g],
  ] as const) {
    for (const match of input.content.matchAll(pattern)) {
      const name = match[1];
      if (!name || ['if', 'for', 'foreach', 'while', 'switch', 'catch', 'using', 'lock'].includes(name)) continue;
      addSymbol(kind, name, lineNumber(input.content, match.index ?? 0), match[0]);
    }
  }

  const findFollowingClass = (offset: number) =>
    classEntries.find(entry => entry.offset > offset && entry.offset - offset <= 600);

  // 2. MES6 [SugarTable("TABLE_NAME")] 与 MES5 [Table("TABLE_NAME")] -> entity maps-to sql-table
  for (const match of input.content.matchAll(/\[(?:SugarTable|Table)\s*\(\s*"([^"]+)"/g)) {
    const tableName = match[1].trim();
    if (!tableName) continue;
    const offset = match.index ?? 0;
    const line = lineNumber(input.content, offset);
    const tableId = addSymbol('sql-table', tableName, line, match[0]);
    const ownerClass = findFollowingClass(offset);
    if (ownerClass) {
      addRelation(ownerClass.id, tableId, 'maps-to', `${ownerClass.name} -> ${tableName}`);
    }
  }

  // 3. MES6 [ClassCategory(Module = "X", Code = "Y")] -> X:Y belongs-to class
  for (const match of input.content.matchAll(/\[ClassCategory\s*\(([^\]]+)\)\]/g)) {
    const args = match[1];
    const moduleMatch = /Module\s*=\s*"([^"]+)"/.exec(args);
    const codeMatch = /Code\s*=\s*"([^"]+)"/.exec(args);
    if (!moduleMatch || !codeMatch) continue;
    const routeKey = `${moduleMatch[1].trim()}:${codeMatch[1].trim()}`;
    const offset = match.index ?? 0;
    const line = lineNumber(input.content, offset);
    const routeId = addSymbol('unknown', routeKey, line, match[0]);
    const ownerClass = findFollowingClass(offset);
    if (ownerClass) {
      addRelation(routeId, ownerClass.id, 'belongs-to', `${routeKey} -> ${ownerClass.name}`);
    }
  }

  // 4. *ServiceTypeMap.cs 中的路由字典映射 -> route-code maps-to service-class
  if (/ServiceTypeMap\.cs$/i.test(input.relativePath)) {
    const mapPattern = /(?:\[\s*"([^"]+)"\s*\]\s*=|\{\s*"([^"]+)"\s*,)\s*typeof\s*\(\s*([A-Za-z_][\w.]*)\s*\)/g;
    for (const match of input.content.matchAll(mapPattern)) {
      const routeCode = (match[1] ?? match[2] ?? '').trim();
      const serviceClass = match[3].split('.').at(-1)?.trim();
      if (!routeCode || !serviceClass) continue;
      const offset = match.index ?? 0;
      const line = lineNumber(input.content, offset);
      const routeId = addSymbol('unknown', `route:${routeCode}`, line, match[0]);
      const targetId = addSymbol('class', serviceClass, line, `typeof(${serviceClass})`);
      addRelation(routeId, targetId, 'maps-to', `ServiceTypeMap ${routeCode} -> ${serviceClass}`);
    }
  }

  return { symbols, relations };
}
