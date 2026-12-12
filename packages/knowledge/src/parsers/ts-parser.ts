import { createHash } from 'node:crypto';
import ts from 'typescript';
import type { CodeIndexSymbol, KnowledgeRelation } from '../../../domain/src';

function stableId(prefix: string, parts: string[]): string {
  return `${prefix}:${createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 24)}`;
}

export interface ParsedSymbolsResult {
  symbols: CodeIndexSymbol[];
  relations: KnowledgeRelation[];
}

/** 使用 TypeScript Compiler API 进行纯语法 AST 解析（无需全量类型检查，单文件 < 5ms）。 */
export function parseTypeScriptFile(input: {
  relativePath: string;
  content: string;
  contentHash: string;
  language: string;
  projectId: string;
  sourceId: string;
  commitHash?: string;
}): ParsedSymbolsResult {
  const scriptKind = input.relativePath.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : input.relativePath.endsWith('.jsx')
      ? ts.ScriptKind.JSX
      : input.relativePath.endsWith('.js') || input.relativePath.endsWith('.mjs') || input.relativePath.endsWith('.cjs')
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(input.relativePath, input.content, ts.ScriptTarget.Latest, true, scriptKind);
  const symbols: CodeIndexSymbol[] = [];
  const relations: KnowledgeRelation[] = [];
  const now = new Date().toISOString();
  const fileSymbolId = stableId('file', [input.sourceId, input.relativePath]);

  const addSymbol = (kind: CodeIndexSymbol['kind'], name: string, node: ts.Node) => {
    if (!name || symbols.length >= 1000) return undefined;
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    const firstLine = node.getText(sourceFile).split(/\r?\n/)[0]?.trim().slice(0, 500);
    const id = stableId('sym', [input.sourceId, input.relativePath, kind, name, String(line + 1)]);
    symbols.push({
      id,
      sourceId: input.sourceId,
      projectId: input.projectId,
      filePath: input.relativePath,
      language: input.language,
      kind,
      name,
      line: line + 1,
      ...(firstLine ? { signature: firstLine } : {}),
      contentHash: input.contentHash,
      ...(input.commitHash ? { commitHash: input.commitHash } : {}),
    });
    return id;
  };

  const visit = (node: ts.Node) => {
    if (ts.isClassDeclaration(node) && node.name) {
      addSymbol('class', node.name.text, node);
    } else if (ts.isInterfaceDeclaration(node)) {
      addSymbol('interface', node.name.text, node);
    } else if (ts.isTypeAliasDeclaration(node)) {
      addSymbol('struct', node.name.text, node);
    } else if (ts.isEnumDeclaration(node)) {
      addSymbol('enum', node.name.text, node);
    } else if (ts.isFunctionDeclaration(node) && node.name) {
      addSymbol('function', node.name.text, node);
    } else if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) {
      addSymbol('method', node.name.text, node);
    } else if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const target = node.moduleSpecifier.text;
      if (target) {
        relations.push({
          id: stableId('rel', [fileSymbolId, 'references', target]),
          fromId: fileSymbolId,
          toId: `module:${target}`,
          relation: 'references',
          trust: 'untrusted_project_data',
          evidence: `${input.relativePath} imports ${target}`,
          createdAt: now,
        });
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return { symbols, relations };
}
