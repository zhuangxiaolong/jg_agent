import { createHash } from 'node:crypto';
import type { DatabaseDialect, ProjectDatabaseEnv } from '../../domain/src/environment-vault';

export type SqlStatementKind = 'select' | 'insert' | 'update' | 'delete' | 'merge' | 'ddl' | 'transaction' | 'exec' | 'unknown';

export interface SqlGuardResult {
  allowed: boolean;
  env: ProjectDatabaseEnv;
  dialect: DatabaseDialect;
  statementKind: SqlStatementKind;
  /** 是否需要导出 SQL 脚本交由用户在正式库手动执行。 */
  requiresManualExecution: boolean;
  /** 经行上限注入后的安全查询 SQL（仅 select 自动注入）。 */
  normalizedSql: string;
  /** 若需人工执行正式库变更，附带带核对注释的可执行脚本。 */
  manualScript?: string;
  reason: string;
  warnings: string[];
}

function stripSqlComments(sql: string): string {
  return sql
    .replace(/--[^\r\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .trim();
}

function splitStatements(sql: string): string[] {
  return sql
    .split(';')
    .map(part => part.trim())
    .filter(Boolean);
}

export function classifySqlStatement(rawSql: string): SqlStatementKind {
  const cleaned = stripSqlComments(rawSql).replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'unknown';
  const upper = cleaned.toUpperCase();
  if (/^(?:SELECT|WITH|EXPLAIN|SHOW|DESCRIBE|DESC)\b/.test(upper)) return 'select';
  if (/^INSERT\b/.test(upper)) return 'insert';
  if (/^UPDATE\b/.test(upper)) return 'update';
  if (/^DELETE\b/.test(upper)) return 'delete';
  if (/^MERGE\b/.test(upper)) return 'merge';
  if (/^(?:CREATE|ALTER|DROP|TRUNCATE|RENAME|GRANT|REVOKE)\b/.test(upper)) return 'ddl';
  if (/^(?:BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT)\b/.test(upper)) return 'transaction';
  if (/^(?:EXEC|EXECUTE|CALL|DECLARE)\b/.test(upper)) return 'exec';
  return 'unknown';
}

function hasRowLimit(sql: string, dialect: DatabaseDialect): boolean {
  const upper = stripSqlComments(sql).toUpperCase();
  if (dialect === 'oracle') {
    return /\bROWNUM\s*<=?\s*\d+/i.test(upper) || /\bFETCH\s+FIRST\s+\d+\s+ROWS\s+ONLY\b/i.test(upper);
  }
  if (dialect === 'sqlserver') {
    return /\bSELECT\s+(?:DISTINCT\s+)?TOP\s*\(?\s*\d+/i.test(upper) || /\bFETCH\s+NEXT\s+\d+\s+ROWS\s+ONLY\b/i.test(upper);
  }
  return /\bLIMIT\s+\d+/i.test(upper);
}

function injectRowLimit(sql: string, dialect: DatabaseDialect, maxRows: number): string {
  const safeMax = Math.max(1, Math.min(2000, Math.floor(maxRows || 200)));
  const trimmed = sql.trim().replace(/;+\s*$/, '');
  if (!/^SELECT\b/i.test(stripSqlComments(trimmed)) || hasRowLimit(trimmed, dialect)) {
    return trimmed;
  }
  if (dialect === 'oracle') {
    return `SELECT * FROM (${trimmed}) jg_limited WHERE ROWNUM <= ${safeMax}`;
  }
  if (dialect === 'sqlserver') {
    return trimmed.replace(/^(\s*SELECT\s+(?:DISTINCT\s+)?)/i, `$1TOP (${safeMax}) `);
  }
  return `${trimmed} LIMIT ${safeMax}`;
}

export function buildManualProductionSqlScript(input: {
  sql: string;
  dialect: DatabaseDialect;
  databaseName?: string;
  purpose?: string;
  operatorHint?: string;
}): string {
  const hash = createHash('sha256').update(input.sql.trim()).digest('hex').slice(0, 12);
  const now = new Date().toISOString();
  const statement = input.sql.trim().replace(/;+\s*$/, '') + ';';
  const beginHint = input.dialect === 'sqlserver'
    ? 'BEGIN TRANSACTION;'
    : input.dialect === 'postgresql'
      ? 'BEGIN;'
      : input.dialect === 'mysql'
        ? 'START TRANSACTION;'
        : '-- Oracle 默认开启事务，请先确认 AUTOCOMMIT OFF';
  const rollbackHint = input.dialect === 'oracle'
    ? '-- 核对无误后执行 COMMIT; 有异常执行 ROLLBACK;'
    : '-- 核对受影响行数无误后执行 COMMIT; 有异常执行 ROLLBACK;';
  return [
    `-- ============================================================`,
    `-- 精工 Agent 正式库人工执行 SQL 脚本（禁止 Agent 自动直连写入）`,
    `-- 数据库类型：${input.dialect.toUpperCase()}${input.databaseName ? ` | 目标库：${input.databaseName}` : ''}`,
    `-- 变更说明：${input.purpose?.trim() || '请补充本次正式库数据修复/变更说明'}`,
    `-- 脚本指纹：${hash} | 生成时间：${now}`,
    input.operatorHint ? `-- 执行提示：${input.operatorHint}` : `-- 执行提示：执行前请先备份目标记录，并在低峰期由授权 DBA/PM 复核后执行`,
    `-- ============================================================`,
    '',
    '-- 【步骤 1】执行前先用 SELECT 核对影响行数与原始值（请按实际主键/条件调整）',
    '',
    '-- 【步骤 2】开启事务并执行变更语句',
    beginHint,
    '',
    statement,
    '',
    '-- 【步骤 3】执行后立即核对影响行数与业务字段状态',
    rollbackHint,
    '',
  ].join('\n');
}

/**
 * 数据库执行环境守卫：
 * - 测试库（test）：允许 SELECT / INSERT / UPDATE / DELETE / MERGE，但对无 WHERE 的 UPDATE/DELETE 与 DDL 给出强警告；
 * - 正式库（production）：只放行带行数限制的 SELECT/EXPLAIN；所有写入/DDL 均拒绝自动执行，并输出标准人工执行脚本。
 */
export function evaluateDatabaseSqlGuard(input: {
  sql: string;
  env: ProjectDatabaseEnv;
  dialect: DatabaseDialect;
  maxRows?: number;
  databaseName?: string;
  purpose?: string;
}): SqlGuardResult {
  const maxRows = Math.max(1, Math.min(2000, Math.floor(input.maxRows ?? 200)));
  const raw = input.sql.trim();
  if (!raw) {
    return {
      allowed: false,
      env: input.env,
      dialect: input.dialect,
      statementKind: 'unknown',
      requiresManualExecution: false,
      normalizedSql: '',
      reason: 'SQL 语句为空',
      warnings: [],
    };
  }

  const statements = splitStatements(raw);
  const warnings: string[] = [];
  if (statements.length > 1) {
    warnings.push(`检测到 ${statements.length} 条 SQL 语句，请逐条核对影响范围。`);
  }

  const kinds = statements.map(classifySqlStatement);
  const hasWrite = kinds.some(k => ['insert', 'update', 'delete', 'merge', 'ddl', 'exec', 'transaction'].includes(k));
  const primaryKind: SqlStatementKind = hasWrite
    ? kinds.find(k => ['ddl', 'delete', 'update', 'merge', 'insert', 'exec', 'transaction'].includes(k)) ?? 'unknown'
    : kinds[0] ?? 'unknown';

  const hasUnsafeUpdateOrDelete = statements.some(stmt => {
    const kind = classifySqlStatement(stmt);
    return (kind === 'update' || kind === 'delete') && !/\bWHERE\b/i.test(stripSqlComments(stmt));
  });

  if (input.env === 'production') {
    if (hasWrite || primaryKind === 'unknown') {
      const manualScript = buildManualProductionSqlScript({
        sql: raw,
        dialect: input.dialect,
        databaseName: input.databaseName,
        purpose: input.purpose,
      });
      return {
        allowed: false,
        env: 'production',
        dialect: input.dialect,
        statementKind: primaryKind,
        requiresManualExecution: true,
        normalizedSql: raw,
        manualScript,
        reason: hasWrite
          ? '正式库禁止 Agent 自动执行写入/DDL 语句；已生成带事务保护与核对步骤的人工执行脚本，请由授权人员复核后手动执行。'
          : '正式库仅允许明确识别的只读查询（SELECT/EXPLAIN）。',
        warnings: hasUnsafeUpdateOrDelete
          ? [...warnings, '检测到无 WHERE 条件的 UPDATE/DELETE，高危！请务必补齐精确主键/条件后再人工执行。']
          : warnings,
      };
    }

    const normalizedSql = statements.length === 1 ? injectRowLimit(statements[0], input.dialect, maxRows) : raw;
    if (normalizedSql !== raw.replace(/;+\s*$/, '')) {
      warnings.push(`已自动注入正式库只读查询行数上限（最多 ${maxRows} 行）。`);
    }
    return {
      allowed: true,
      env: 'production',
      dialect: input.dialect,
      statementKind: 'select',
      requiresManualExecution: false,
      normalizedSql,
      reason: '正式库只读查询已放行（已受行数上限保护）。',
      warnings,
    };
  }

  // 测试库：允许读写，高危无 WHERE 或 DROP/TRUNCATE 给予明确告警
  if (hasUnsafeUpdateOrDelete) {
    warnings.push('测试库检测到无 WHERE 条件的 UPDATE/DELETE，请确认是否会污染测试数据。');
  }
  if (kinds.includes('ddl')) {
    warnings.push('测试库检测到 DDL 表结构变更，请同步更新迁移脚本与影响分析。');
  }
  const normalizedSql = primaryKind === 'select' && statements.length === 1
    ? injectRowLimit(statements[0], input.dialect, maxRows)
    : raw;

  return {
    allowed: true,
    env: 'test',
    dialect: input.dialect,
    statementKind: primaryKind,
    requiresManualExecution: false,
    normalizedSql,
    reason: hasWrite ? '测试库允许写入/变更操作，请执行后通过 SELECT 核对落账结果。' : '测试库只读查询已放行。',
    warnings,
  };
}
