import { createHash } from 'node:crypto';
import type {
  ReviewCoverageEntry,
  ReviewCoverageSummary,
  ReviewEvidenceEntry,
  ReviewFindingSeverity,
  ReviewFindingV2,
  ReviewOutcome,
  ReviewResultV2,
  ReviewSnapshotFile,
} from '../../../../packages/domain/src';

export interface ObservedReadEvidence {
  hash: string;
  segments: Array<{ startLine: number; endLine: number; content: string }>;
}

export interface ReviewParseResult {
  result?: ReviewResultV2;
  error?: string;
}

const ALLOWED_TOP_KEYS = new Set(['schemaVersion', 'outcome', 'summary', 'coverage', 'findings', 'unresolved']);
const ALLOWED_COVERAGE_KEYS = new Set(['path', 'lineStart', 'lineEnd']);
const ALLOWED_FINDING_KEYS = new Set(['title', 'severity', 'category', 'detail', 'impact', 'evidence', 'suggestion', 'verification']);
const ALLOWED_EVIDENCE_KEYS = new Set(['path', 'lineStart', 'lineEnd']);
const VALID_OUTCOMES = new Set<ReviewOutcome>(['completed', 'partial', 'blocked', 'failed']);
const VALID_SEVERITIES = new Set<ReviewFindingSeverity>(['info', 'low', 'medium', 'high', 'critical']);
const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

function isCleanText(value: unknown, maxLength: number, allowEmpty = false): value is string {
  if (typeof value !== 'string') return false;
  if (!allowEmpty && !value.trim()) return false;
  return value.length <= maxLength && !CONTROL_CHAR_RE.test(value);
}

export function normalizeReviewRelativePath(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim() || value.length > 500) return undefined;
  const trimmed = value.trim().normalize('NFC');
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[a-zA-Z]:/.test(trimmed)) return undefined;
  const rawSegments = trimmed.replaceAll('\\', '/').split('/');
  const segments: string[] = [];
  for (const segment of rawSegments) {
    if (segment === '.') continue;
    if (segment === '..' || !segment) return undefined;
    segments.push(segment);
  }
  return segments.length ? segments.join('/') : undefined;
}

export function reviewEvidenceKey(normalizedPath: string): string {
  const normalized = normalizedPath.normalize('NFC').replaceAll('\\', '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function normalizeRelativePath(value: unknown): string | undefined {
  return normalizeReviewRelativePath(value);
}

function verifyObservedRange(
  rawPath: unknown,
  lineStart: unknown,
  lineEnd: unknown,
  observedEvidence: ReadonlyMap<string, ObservedReadEvidence>,
  includeExcerptHash: boolean,
): { entry?: ReviewEvidenceEntry; error?: string } {
  const normalized = normalizeRelativePath(rawPath);
  if (!normalized) return { error: `非法文件路径：${String(rawPath)}` };
  const hasStart = lineStart !== undefined;
  const hasEnd = lineEnd !== undefined;
  if (hasStart !== hasEnd) return { error: `行范围不完整：${normalized}` };
  if (hasStart) {
    if (!Number.isSafeInteger(lineStart) || (lineStart as number) < 1) return { error: `起始行号无效：${normalized}` };
    if (!Number.isSafeInteger(lineEnd) || (lineEnd as number) < (lineStart as number)) return { error: `结束行号无效：${normalized}` };
  }
  const key = reviewEvidenceKey(normalized);
  const trusted = observedEvidence.get(key);
  if (!trusted) return { error: `文件未被本轮审查实际读取，无法作为可信证据：${normalized}` };
  const entry: ReviewEvidenceEntry = { path: normalized, sha256: trusted.hash };
  if (hasStart) {
    const start = lineStart as number;
    const end = lineEnd as number;
    const segment = trusted.segments.find(range => start >= range.startLine && end <= range.endLine);
    if (!segment) return { error: `行范围 [${start}, ${end}] 超出本轮实际读取内容：${normalized}` };
    entry.lineStart = start;
    entry.lineEnd = end;
    if (includeExcerptHash) {
      const excerpt = segment.content.split('\n').slice(start - segment.startLine, end - segment.startLine + 1).join('\n');
      entry.excerptHash = createHash('sha256').update(excerpt, 'utf8').digest('hex');
    }
  }
  return { entry };
}

function extractJsonObject(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced?.[1]) return fenced[1].trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) return trimmed.slice(start, end + 1);
  return trimmed;
}

/**
 * 解析并核验独立审查输出的 ReviewResultV2。
 * - 拒绝模型自报 Hash、测试通过或未知字段。
 * - 零问题通过（outcome=completed 且 findings=[]）必须具备至少一条真实已读 coverage 证据。
 * - 每条 finding 由平台绑定真实 SHA-256、excerptHash 及稳定 ID。
 */
export interface ReviewVerificationOptions {
  /** 应审文件清单（来自平台快照）；提供后强制计算覆盖率与未覆盖文件 */ 
  expectedFiles?: readonly ReviewSnapshotFile[];
  /** 是否存在快照截断或不可读文件 */
  snapshotTruncated?: boolean;
}

export function parseAndVerifyReviewResultV2(
  text: string,
  observedEvidence: ReadonlyMap<string, ObservedReadEvidence>,
  snapshotId: string,
  options?: ReviewVerificationOptions,
): ReviewParseResult {
  let value: unknown;
  try {
    value = JSON.parse(extractJsonObject(text));
  } catch {
    return { error: '审查输出不是合法 JSON 对象' };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { error: '审查输出必须是单个 JSON 对象' };
  }
  const input = value as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!ALLOWED_TOP_KEYS.has(key)) return { error: `审查输出包含不允许的字段：${key}` };
  }
  if (input.schemaVersion !== 2) return { error: `不支持的 schemaVersion：${String(input.schemaVersion)}` };
  if (typeof input.outcome !== 'string' || !VALID_OUTCOMES.has(input.outcome as ReviewOutcome)) {
    return { error: `无效的审查结果状态：${String(input.outcome)}` };
  }
  const outcome = input.outcome as ReviewOutcome;
  if (!isCleanText(input.summary, 5000)) return { error: '审查 summary 缺失、超长或包含控制字符' };
  if (!Array.isArray(input.coverage) || input.coverage.length > 200) return { error: 'coverage 必须是长度不超过 200 的数组' };
  if (!Array.isArray(input.findings) || input.findings.length > 100) return { error: 'findings 必须是长度不超过 100 的数组' };
  if (!Array.isArray(input.unresolved) || input.unresolved.length > 50 || !input.unresolved.every(item => isCleanText(item, 1000))) {
    return { error: 'unresolved 必须是有效字符串数组' };
  }

  const coverage: ReviewCoverageEntry[] = [];
  for (const item of input.coverage) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return { error: 'coverage 项必须是对象' };
    const record = item as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!ALLOWED_COVERAGE_KEYS.has(key)) return { error: `coverage 项包含不允许的字段：${key}` };
    }
    const verified = verifyObservedRange(record.path, record.lineStart, record.lineEnd, observedEvidence, false);
    if (!verified.entry) return { error: verified.error ?? 'coverage 证据核验失败' };
    coverage.push(verified.entry);
  }

  const findings: ReviewFindingV2[] = [];
  for (let i = 0; i < input.findings.length; i += 1) {
    const item = input.findings[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) return { error: `findings[${i}] 必须是对象` };
    const record = item as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!ALLOWED_FINDING_KEYS.has(key)) return { error: `findings[${i}] 包含不允许的字段：${key}` };
    }
    if (!isCleanText(record.title, 300)) return { error: `findings[${i}].title 无效` };
    if (!isCleanText(record.detail, 3000)) return { error: `findings[${i}].detail 无效` };
    if (typeof record.severity !== 'string' || !VALID_SEVERITIES.has(record.severity as ReviewFindingSeverity)) {
      return { error: `findings[${i}].severity 无效` };
    }
    if (record.category !== undefined && !isCleanText(record.category, 80)) return { error: `findings[${i}].category 无效` };
    if (record.impact !== undefined && !isCleanText(record.impact, 1500)) return { error: `findings[${i}].impact 无效` };
    if (record.suggestion !== undefined && !isCleanText(record.suggestion, 2000)) return { error: `findings[${i}].suggestion 无效` };
    if (record.verification !== undefined && !isCleanText(record.verification, 1500)) return { error: `findings[${i}].verification 无效` };
    if (!Array.isArray(record.evidence) || record.evidence.length === 0 || record.evidence.length > 20) {
      return { error: `findings[${i}].evidence 必须包含 1–20 条可核验证据` };
    }

    const evidence: ReviewEvidenceEntry[] = [];
    for (const ev of record.evidence) {
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return { error: `findings[${i}].evidence 项必须是对象` };
      const evRecord = ev as Record<string, unknown>;
      for (const key of Object.keys(evRecord)) {
        if (!ALLOWED_EVIDENCE_KEYS.has(key)) return { error: `findings[${i}].evidence 项包含不允许的字段：${key}` };
      }
      const verified = verifyObservedRange(evRecord.path, evRecord.lineStart, evRecord.lineEnd, observedEvidence, true);
      if (!verified.entry) return { error: verified.error ?? `findings[${i}] 证据核验失败` };
      evidence.push(verified.entry);
    }

    const idSeed = `${snapshotId}|${record.severity}|${record.title}|${evidence.map(e => `${e.path}:${e.lineStart ?? ''}-${e.lineEnd ?? ''}`).join(',')}`;
    const id = `F-${createHash('sha256').update(idSeed, 'utf8').digest('hex').slice(0, 10)}`;
    findings.push({
      id,
      title: record.title.trim(),
      severity: record.severity as ReviewFindingSeverity,
      ...(record.category ? { category: (record.category as string).trim() } : {}),
      detail: record.detail.trim(),
      ...(record.impact ? { impact: (record.impact as string).trim() } : {}),
      evidence,
      ...(record.suggestion ? { suggestion: (record.suggestion as string).trim() } : {}),
      ...(record.verification ? { verification: (record.verification as string).trim() } : {}),
    });
  }

  const unresolved = [...(input.unresolved as string[])];
  let finalOutcome: ReviewOutcome = outcome;
  let coverageSummary: ReviewCoverageSummary | undefined;

  if (options?.expectedFiles && options.expectedFiles.length > 0) {
    const coveredKeys = new Set(coverage.map(item => reviewEvidenceKey(item.path)));
    const missingFiles: string[] = [];
    const unreadableFiles: string[] = [];
    let coveredCount = 0;
    for (const file of options.expectedFiles) {
      const normalized = file.path.normalize('NFC').replaceAll('\\', '/');
      const key = reviewEvidenceKey(normalized);
      if (file.error || (file.status !== 'D' && !file.sha256)) {
        unreadableFiles.push(normalized);
        continue;
      }
      if (coveredKeys.has(key) || (file.status === 'D' && file.beforeSha256)) {
        coveredCount += 1;
      } else {
        missingFiles.push(normalized);
      }
    }
    coverageSummary = {
      expectedCount: options.expectedFiles.length,
      coveredCount,
      missingFiles,
      unreadableFiles,
    };
    if (finalOutcome === 'completed' && (missingFiles.length > 0 || unreadableFiles.length > 0 || options.snapshotTruncated)) {
      finalOutcome = 'partial';
      if (missingFiles.length > 0) {
        unresolved.push(`仍有 ${missingFiles.length}/${options.expectedFiles.length} 个变更文件未被本轮审查实际读取覆盖：${missingFiles.slice(0, 10).join(', ')}${missingFiles.length > 10 ? ' 等' : ''}`);
      }
      if (unreadableFiles.length > 0) {
        unresolved.push(`有 ${unreadableFiles.length} 个变更文件未能读取快照证据：${unreadableFiles.slice(0, 10).join(', ')}${unreadableFiles.length > 10 ? ' 等' : ''}`);
      }
      if (options.snapshotTruncated) {
        unresolved.push('本次变更数量超过单次审查上限，存在未展开文件');
      }
    }
  }

  if (finalOutcome === 'completed' && coverage.length === 0) {
    return { error: '完整审查（outcome=completed）必须提供至少一条实际已读的 coverage 证据' };
  }

  return {
    result: {
      schemaVersion: 2,
      outcome: finalOutcome,
      summary: input.summary.trim(),
      coverage,
      ...(coverageSummary ? { coverageSummary } : {}),
      findings,
      unresolved,
    },
  };
}

export function buildReviewResultInstructions(): string {
  return [
    '【独立只读代码审查模式】',
    '你是独立的代码审查者。你只有只读工具权限，严禁试图修改文件、删除文件或执行命令。',
    '请先调用 search_project_files / list_project_files / read_project_file 实际读取变更源码及必要上下文，再给出结论。',
    '最终答复必须是单个合法 JSON 对象（不要包含 Markdown 代码围栏或额外说明文字），且仅允许以下字段：',
    '- schemaVersion: 固定为 2',
    '- outcome: "completed" | "partial" | "blocked" | "failed"',
    '- summary: 简要中文审查结论',
    '- coverage: 数组，每项仅含 { path, lineStart?, lineEnd? }，列出本轮实际完整读取并审查过的文件路径（必须来自 read_project_file 返回值；零发现时必须非空）',
    '- findings: 数组，每项含 { title, severity ("info"|"low"|"medium"|"high"|"critical"), category?, detail, impact?, evidence: [{ path, lineStart?, lineEnd? }], suggestion?, verification? }',
    '- unresolved: 字符串数组，列出未覆盖范围或待确认事项',
    '严禁自报任何 SHA-256、hash、测试通过状态、费用或人工批准字段。',
  ].join('\n');
}
