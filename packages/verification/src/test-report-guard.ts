import { createHash } from 'node:crypto';
import type { VerificationStatus } from './index';

export interface TestEvidenceReportInput {
  title: string;
  projectName: string;
  runId: string;
  status: VerificationStatus;
  executedAt: string;
  /** 真实接口或用例实测记录；严禁为空或伪造样例。 */
  cases: Array<{
    name: string;
    method?: string;
    endpoint?: string;
    requestSummary?: string;
    expected: string;
    actualResponse: string;
    statusCode?: number;
    durationMs?: number;
    passed: boolean;
  }>;
  /** 数据库核对证据（测试库实际写入结果，或正式库人工执行脚本引用）。 */
  dbEvidence?: {
    env: 'test' | 'production';
    dialect: string;
    summary: string;
    rowCount?: number;
    manualScriptAttached?: boolean;
  };
  limitations?: string[];
}

export interface TestReportQualityCheck {
  valid: boolean;
  reasons: string[];
  reportSha256: string;
  totalCases: number;
  passedCases: number;
  failedCases: number;
}

const FAKE_DATA_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\b(?:TODO|TBD|PLACEHOLDER|LOREM\s+IPSUM|MOCK_DATA|FAKE_RESPONSE|SAMPLE_ONLY)\b/i, reason: '包含占位符或模拟数据标记' },
  { pattern: /(?:待补充|示例响应|样例数据|假数据|模拟返回|未实际执行)/, reason: '包含未实测或样例占位中文表述' },
];

/** 校验测试报告是否包含真实执行数据，拦截空报告、零用例与占位伪造内容。 */
export function validateRealTestReport(input: TestEvidenceReportInput): TestReportQualityCheck {
  const reasons: string[] = [];
  if (!input.title.trim()) reasons.push('测试报告缺少标题');
  if (!input.projectName.trim()) reasons.push('测试报告缺少项目名称');
  if (!input.runId.trim()) reasons.push('测试报告缺少执行 Run ID');
  if (!input.cases.length) reasons.push('测试报告至少必须包含 1 条真实执行的测试用例/接口实测记录');

  let passedCases = 0;
  let failedCases = 0;
  for (const [index, item] of input.cases.entries()) {
    const label = item.name?.trim() || `用例 #${index + 1}`;
    if (!item.actualResponse || !item.actualResponse.trim()) {
      reasons.push(`「${label}」缺少实际响应/实测输出数据`);
    } else {
      for (const rule of FAKE_DATA_PATTERNS) {
        if (rule.pattern.test(item.actualResponse)) {
          reasons.push(`「${label}」实际响应${rule.reason}，不允许作为真实测试报告`);
          break;
        }
      }
    }
    if (item.method && item.statusCode === undefined) {
      reasons.push(`「${label}」为接口实测但缺少真实 HTTP 状态码`);
    }
    if (item.passed) passedCases += 1;
    else failedCases += 1;
  }

  const reportSha256 = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  return {
    valid: reasons.length === 0,
    reasons,
    reportSha256,
    totalCases: input.cases.length,
    passedCases,
    failedCases,
  };
}

function escapeCell(value: string | number | undefined): string {
  if (value === undefined) return '—';
  return String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim() || '—';
}

/** 生成带真实请求/响应摘要、数据库核对结果与 SHA-256 指纹的强制标准测试报告 Markdown。 */
export function buildRealTestReportMarkdown(input: TestEvidenceReportInput): string {
  const check = validateRealTestReport(input);
  const verdict = !check.valid
    ? '❌ 不合格（缺少真实测试数据，禁止交付）'
    : check.failedCases > 0
      ? `⚠️ 已执行（${check.passedCases}/${check.totalCases} 通过，${check.failedCases} 失败）`
      : `✅ 通过（${check.passedCases}/${check.totalCases} 全部实测通过）`;

  const lines: string[] = [
    `# 真实测试报告：${input.title}`,
    '',
    `- **项目**：${input.projectName}`,
    `- **执行 Run ID**：\`${input.runId}\``,
    `- **执行时间**：${input.executedAt}`,
    `- **报告结论**：${verdict}`,
    `- **报告指纹 (SHA-256)**：\`${check.reportSha256}\``,
    '',
    '## 一、实测汇总',
    '',
    '| 总用例数 | 通过 | 失败 | 真实数据校验 |',
    '| ---: | ---: | ---: | :--- |',
    `| ${check.totalCases} | ${check.passedCases} | ${check.failedCases} | ${check.valid ? '通过' : '未通过'} |`,
    '',
    '## 二、真实请求与实际响应明细',
    '',
    '| 序号 | 用例 / 接口 | 方法/状态 | 耗时(ms) | 结果 | 实际响应/输出摘要 |',
    '| ---: | :--- | :--- | ---: | :--- | :--- |',
    ...input.cases.map((item, idx) => {
      const target = item.endpoint ? `${item.name} (\`${item.endpoint}\`)` : item.name;
      const methodStatus = [item.method, item.statusCode !== undefined ? String(item.statusCode) : undefined].filter(Boolean).join(' / ') || '—';
      const resp = item.actualResponse.trim().slice(0, 240);
      return `| ${idx + 1} | ${escapeCell(target)} | ${escapeCell(methodStatus)} | ${escapeCell(item.durationMs)} | ${item.passed ? '通过' : '失败'} | ${escapeCell(resp)} |`;
    }),
  ];

  if (input.dbEvidence) {
    lines.push(
      '',
      '## 三、数据库核对证据',
      '',
      `- **环境类型**：${input.dbEvidence.env === 'production' ? '正式库（只读核对/人工脚本）' : '测试库（允许实写核对）'}`,
      `- **数据库方言**：${input.dbEvidence.dialect}`,
      `- **核对摘要**：${input.dbEvidence.summary}`,
      ...(input.dbEvidence.rowCount !== undefined ? [`- **命中/影响行数**：${input.dbEvidence.rowCount}`] : []),
      ...(input.dbEvidence.manualScriptAttached ? [`- **正式库人工脚本**：已附带标准事务脚本，待授权人员复核手动执行`] : []),
    );
  }

  if (!check.valid) {
    lines.push('', '## 校验拦截原因', '', ...check.reasons.map(r => `- ${r}`));
  }

  if (input.limitations?.length) {
    lines.push('', '## 未覆盖项与限制', '', ...input.limitations.map(l => `- ${l}`));
  }

  lines.push('', '> 本报告由精工 Agent 强制真实验证引擎生成，严禁以示例或虚构响应替代真实执行结果。');
  return lines.join('\n');
}
