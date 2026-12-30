import type { ProductSystem } from '../../domain/src';

export type DomainGuardSeverity = 'blocker' | 'warning';
export type GuardedSystem = 'MES5' | 'MES6' | 'WMS';

export interface DomainGuardFinding {
  ruleId: string;
  severity: DomainGuardSeverity;
  system: GuardedSystem;
  filePath: string;
  line: number;
  message: string;
  suggestion: string;
  snippet: string;
}

export interface DomainGuardWaiver {
  ruleId: string;
  filePath?: string;
  reason: string;
  approvedBy?: string;
  approvedAt: string;
}

export interface DomainGuardDiffFile {
  path: string;
  status: string;
  addedLines: Array<{ line: number; text: string }>;
  fullContent?: string;
}

/** 解析统一 Git Diff 补丁中的新增行及其新文件行号。 */
export function parseDiffAddedLines(diff: string): Array<{ line: number; text: string }> {
  const added: Array<{ line: number; text: string }> = [];
  let currentLine = 0;
  for (const raw of diff.split(/\r?\n/)) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      currentLine = Number(hunk[1]);
      continue;
    }
    if (raw.startsWith('+++') || raw.startsWith('---') || raw.startsWith('diff ')) continue;
    if (raw.startsWith('+')) {
      added.push({ line: Math.max(1, currentLine), text: raw.slice(1) });
      currentLine += 1;
      continue;
    }
    if (raw.startsWith(' ')) {
      currentLine += 1;
    }
  }
  return added;
}

function normalizePath(filePath: string): string {
  return filePath.replaceAll('\\', '/');
}

function isCommentOnlyLine(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('--');
}

function isAddedFile(status: string): boolean {
  const normalized = status.trim().toUpperCase();
  return normalized === 'A' || normalized === 'ADDED' || normalized === '??' || normalized === 'UNTRACKED';
}

function resolveGuardedSystem(system: ProductSystem | string): GuardedSystem | undefined {
  const upper = system.trim().toUpperCase();
  if (upper === 'MES5' || upper === 'MES6' || upper === 'WMS') return upper;
  return undefined;
}

/** 检测循环体内新增数据库查询（按大括号深度或紧邻循环行判定）。 */
function findLoopDbQueryLines(lines: Array<{ line: number; text: string }>, fullContent?: string): Array<{ line: number; text: string }> {
  const queryPattern = /(?:\.Queryable\s*(?:<|\()|\.Ado\.|\.First(?:Async|OrDefault|OrDefaultAsync)?\s*\(|\.ToList(?:Async)?\s*\()/i;
  const loopPattern = /\b(?:for|foreach|while)\s*\(/;
  const hits: Array<{ line: number; text: string }> = [];

  if (fullContent) {
    const allLines = fullContent.split(/\r?\n/);
    const addedLineNums = new Set(lines.map(item => item.line));
    const loopBraceStack: number[] = [];
    let braceDepth = 0;
    let pendingLoopSingleStmt = false;
    for (let i = 0; i < allLines.length; i += 1) {
      const lineNum = i + 1;
      const text = allLines[i];
      const trimmed = text.trim();
      const startsLoop = !isCommentOnlyLine(text) && loopPattern.test(text);
      const opens = (text.match(/\{/g) ?? []).length;
      const closes = (text.match(/\}/g) ?? []).length;
      const inLoop = loopBraceStack.length > 0 || pendingLoopSingleStmt;

      if (addedLineNums.has(lineNum) && !isCommentOnlyLine(text) && (inLoop || startsLoop) && queryPattern.test(text)) {
        hits.push({ line: lineNum, text });
      }

      if (startsLoop) {
        if (opens > 0) {
          loopBraceStack.push(braceDepth + 1);
          pendingLoopSingleStmt = false;
        } else {
          pendingLoopSingleStmt = true;
        }
      } else if (pendingLoopSingleStmt && trimmed.length > 0 && !isCommentOnlyLine(text)) {
        if (opens > 0) {
          loopBraceStack.push(braceDepth + 1);
          pendingLoopSingleStmt = false;
        } else if (trimmed.endsWith(';')) {
          pendingLoopSingleStmt = false;
        }
      }

      braceDepth = Math.max(0, braceDepth + opens - closes);
      while (loopBraceStack.length > 0 && braceDepth < loopBraceStack[loopBraceStack.length - 1]) {
        loopBraceStack.pop();
      }
    }
    return hits;
  }

  // 无 fullContent 时在新增行序列内追踪循环作用域
  let inLoopDepth = 0;
  let sawLoop = false;
  for (const item of lines) {
    if (isCommentOnlyLine(item.text)) continue;
    if (loopPattern.test(item.text)) {
      sawLoop = true;
      if (item.text.includes('{')) inLoopDepth += 1;
    } else if (sawLoop) {
      if (item.text.includes('{')) inLoopDepth += 1;
    }
    if ((sawLoop || inLoopDepth > 0) && queryPattern.test(item.text)) {
      hits.push(item);
    }
    if (item.text.includes('}')) {
      inLoopDepth = Math.max(0, inLoopDepth - 1);
      if (inLoopDepth === 0) sawLoop = false;
    }
  }
  return hits;
}

/** MES5 / MES6 / WMS 制造域静态红线检查器。 */
export function evaluateDomainGuards(input: {
  system: ProductSystem | string;
  diffs: DomainGuardDiffFile[];
}): DomainGuardFinding[] {
  const system = resolveGuardedSystem(input.system);
  if (!system) return [];
  const findings: DomainGuardFinding[] = [];

  for (const diff of input.diffs) {
    const filePath = normalizePath(diff.path);
    const addedText = diff.addedLines.map(item => item.text).join('\n');
    const contextText = diff.fullContent ?? addedText;
    const isCSharp = /\.cs$/i.test(filePath);
    const isSql = /\.sql$/i.test(filePath);

    if (system === 'MES6') {
      // 1. MES6_NO_BASEDDD_NEW_FILE (blocker)
      if (isAddedFile(diff.status) && /(?:^|\/)BaseDDD\//i.test(filePath)) {
        findings.push({
          ruleId: 'MES6_NO_BASEDDD_NEW_FILE',
          severity: 'blocker',
          system: 'MES6',
          filePath,
          line: diff.addedLines[0]?.line ?? 1,
          message: '禁止在旧版遗留目录 BaseDDD/ 下新增文件',
          suggestion: '请将新代码放入对应业务域的 Application / Domain / Models / ViewModels / Enums 项目中。',
          snippet: (diff.addedLines[0]?.text ?? filePath).trim().slice(0, 160),
        });
      }

      // 2. MES6_COPYNEW_WITH_CACHE (blocker)
      if (isCSharp && /CopyNew\s*\(/i.test(contextText) && /\.WithCache\s*\(/i.test(contextText)) {
        const hitLine = diff.addedLines.find(item => !isCommentOnlyLine(item.text) && (/CopyNew\s*\(/i.test(item.text) || /\.WithCache\s*\(/i.test(item.text)));
        if (hitLine) {
          findings.push({
            ruleId: 'MES6_COPYNEW_WITH_CACHE',
            severity: 'blocker',
            system: 'MES6',
            filePath,
            line: hitLine.line,
            message: '禁止在同一文件/方法上下文中将 CopyNew() 与 .WithCache() 混用',
            suggestion: '移除 CopyNew() 或去掉 .WithCache()，避免缓存上下文不一致导致缓存失效与性能退化。',
            snippet: hitLine.text.trim().slice(0, 160),
          });
        }
      }

      // 3. MES6_HARDCODED_SQL_DIALECT (warning)
      if ((isCSharp || isSql) && !/\bDbType\b/.test(contextText)) {
        const dialectPattern = /\b(?:NVL\s*\(|SYSDATE\b|ROWNUM\b|GETDATE\s*\(|SELECT\s+TOP\s+\d+)/i;
        const hitLine = diff.addedLines.find(item => !isCommentOnlyLine(item.text) && dialectPattern.test(item.text));
        if (hitLine) {
          findings.push({
            ruleId: 'MES6_HARDCODED_SQL_DIALECT',
            severity: 'warning',
            system: 'MES6',
            filePath,
            line: hitLine.line,
            message: '新增代码包含硬编码数据库方言 SQL 且未按 DbType 分支',
            suggestion: '优先使用 SqlSugar Lambda；必须手写 SQL 时按 db.CurrentConnectionConfig.DbType 做方言分支。',
            snippet: hitLine.text.trim().slice(0, 160),
          });
        }
      }

      // 4. MES6_LOOP_DB_QUERY_IN_STATION (warning)
      if (isCSharp && /ProductOperation/i.test(filePath)) {
        const loopHits = findLoopDbQueryLines(diff.addedLines, diff.fullContent);
        if (loopHits.length > 0) {
          const first = loopHits[0];
          findings.push({
            ruleId: 'MES6_LOOP_DB_QUERY_IN_STATION',
            severity: 'warning',
            system: 'MES6',
            filePath,
            line: first.line,
            message: '过站核心路径 ProductOperation 的循环体内存在新增数据库查询（N+1 风险）',
            suggestion: '将循环内查询合并为批量查询（In/批量取数），避免产线实时调用串行 RTT 放大。',
            snippet: first.text.trim().slice(0, 160),
          });
        }
      }
    }

    if (system === 'MES5') {
      // 5. MES5_CSHARP9_SYNTAX (blocker)
      if (isCSharp) {
        const csharp9Hit = diff.addedLines.find(item => !isCommentOnlyLine(item.text) && (
          /\brecord\s+[A-Za-z_]\w*/.test(item.text)
          || /\binit\s*;/.test(item.text)
          || /^\s*namespace\s+[\w.]+\s*;/.test(item.text)
        ));
        if (csharp9Hit) {
          findings.push({
            ruleId: 'MES5_CSHARP9_SYNTAX',
            severity: 'blocker',
            system: 'MES5',
            filePath,
            line: csharp9Hit.line,
            message: 'MES5 (.NET Core 3.1 / C# 8) 禁止使用 C# 9+ 语法（record / init / 文件范围 namespace）',
            suggestion: '改用 C# 8 兼容的 class、get/set 属性及块级 namespace 写法。',
            snippet: csharp9Hit.text.trim().slice(0, 160),
          });
        }
      }

      // 6. MES5_MULTI_WRITE_NO_TRAN (warning)
      if (isCSharp && /Repository/i.test(filePath)) {
        const writePattern = /\.\s*(?:Execute|ExecuteAsync|Insert|InsertAsync|Update|UpdateAsync|Delete|DeleteAsync)\s*[<(]/;
        const writeHits = diff.addedLines.filter(item => !isCommentOnlyLine(item.text) && writePattern.test(item.text));
        const hasTran = /\b(?:BeginTransaction|IDbTransaction)\b/.test(contextText);
        if (writeHits.length >= 2 && !hasTran) {
          findings.push({
            ruleId: 'MES5_MULTI_WRITE_NO_TRAN',
            severity: 'warning',
            system: 'MES5',
            filePath,
            line: writeHits[0].line,
            message: 'MES5 Repository 新增多次写操作但未检测到显式事务边界（BeginTransaction / IDbTransaction）',
            suggestion: 'MES5 事务由代码手动管理，请使用 dbConnection.BeginTransaction() 或传入 IDbTransaction 保持事务一致性。',
            snippet: writeHits[0].text.trim().slice(0, 160),
          });
        }
      }
      // 7. MES5_PACKAGING_FORBIDDEN_FILES (warning)
      if (/(?:^|\/)(?:appsettings(?:\.[^/]+)?\.json|.*\.pdb|.*\.deps\.json|.*\.runtimeconfig\.json)$/i.test(filePath)) {
        if (/zip|package|release|publish/i.test(contextText)) {
          findings.push({
            ruleId: 'MES5_PACKAGING_FORBIDDEN_FILES',
            severity: 'warning',
            system: 'MES5',
            filePath,
            line: 1,
            message: 'MES5 API 打包严禁夹带 appsettings*.json、.pdb、deps.json 或 runtimeconfig.json',
            suggestion: '仅打包 MES5 标准 14 个 DLL/EXE/XML 文件（可通过 MES5 合规打包检查器核验）。',
            snippet: filePath,
          });
        }
      }
    }
  }

  return findings;
}
