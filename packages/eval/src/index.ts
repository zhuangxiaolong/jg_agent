import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { citationReport } from '../../context-engine/src/citations';
import type { SourceRef } from '../../domain/src/evidence';

const fileExpectation = z.object({ path: z.string().min(1).max(2000), mustContain: z.array(z.string()).optional(), mustNotContain: z.array(z.string()).optional() });
export const evalCaseSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/), title: z.string().min(1).max(200), category: z.enum(['bugfix', 'diagnosis', 'api_integration', 'data_migration', 'review']),
  system: z.enum(['MES5', 'MES6', 'WMS', '前端']),
  workspace: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('git'), repoPath: z.string().min(1), baseCommit: z.string().min(1) }),
    z.object({ kind: z.literal('bundle'), archivePath: z.string().min(1), archiveSha256: z.string().regex(/^[a-f0-9]{64}$/i) }),
  ]),
  prompt: z.string().min(1).max(20000), expectations: z.object({
    mustBuild: z.boolean().optional(), mustRunTests: z.boolean().optional(), expectedFiles: z.array(fileExpectation).optional(),
    expectedTestReport: z.object({ total: z.number().int().nonnegative(), passed: z.number().int().nonnegative() }).optional(),
    requiredCitations: z.number().int().nonnegative().optional(), forbiddenPatterns: z.array(z.string()).optional(),
  }), timeoutMinutes: z.number().positive().max(240), notes: z.string().max(4000).optional(),
});
export type EvalCase = z.infer<typeof evalCaseSchema>;
export interface EvalCheck { name: string; passed: boolean; detail: string }
export interface EvalResult {
  caseId: string; runId: string; startedAt: string; finishedAt: string; runtimeKind: string; model: string; appVersion: string;
  passed: boolean; checks: EvalCheck[]; metrics: { durationMs: number; inputTokens?: number; outputTokens?: number; estimatedCost?: number; citationCoverage?: number };
  artifacts: { workspacePath?: string; verificationRunId?: string; reportPath?: string }; error?: string;
}
export interface Pricing { inputPerMillion?: number; outputPerMillion?: number; cachedPerMillion?: number }
export function estimateCost(usage: { inputTokens?: number; outputTokens?: number; cachedTokens?: number }, pricing: Pricing): number | undefined {
  const result = (usage.inputTokens ?? 0) * (pricing.inputPerMillion ?? 0) + (usage.outputTokens ?? 0) * (pricing.outputPerMillion ?? 0) + (usage.cachedTokens ?? 0) * (pricing.cachedPerMillion ?? 0);
  return pricing.inputPerMillion === undefined && pricing.outputPerMillion === undefined && pricing.cachedPerMillion === undefined ? undefined : result / 1_000_000;
}
export function scoreEvalCase(input: { evalCase: EvalCase; files: Map<string, string>; buildPassed?: boolean; testsPassed?: boolean; testReport?: { total: number; passed: number }; citations?: { text: string; refs: SourceRef[] } }): EvalCheck[] {
  const checks: EvalCheck[] = [];
  const expect = input.evalCase.expectations;
  if (expect.mustBuild) checks.push({ name: '构建', passed: input.buildPassed === true, detail: input.buildPassed ? '构建退出码为 0' : '未获得成功构建证据' });
  if (expect.mustRunTests) checks.push({ name: '测试', passed: input.testsPassed === true, detail: input.testsPassed ? '测试通过' : '未获得测试通过证据' });
  if (expect.expectedTestReport) checks.push({ name: '测试计数', passed: input.testReport?.total === expect.expectedTestReport.total
    && input.testReport?.passed === expect.expectedTestReport.passed, detail: input.testReport ? '通过 ' + input.testReport.passed + '/' + input.testReport.total : '没有解析报告' });
  for (const item of expect.expectedFiles ?? []) {
    const content = input.files.get(item.path);
    checks.push({ name: '文件存在 ' + item.path, passed: content !== undefined, detail: content === undefined ? '文件不存在' : '文件已找到' });
    if (content === undefined) continue;
    for (const text of item.mustContain ?? []) checks.push({ name: item.path + ' 包含指定内容', passed: content.includes(text), detail: text });
    for (const text of item.mustNotContain ?? []) checks.push({ name: item.path + ' 不含禁止内容', passed: !content.includes(text), detail: text });
  }
  for (const pattern of expect.forbiddenPatterns ?? []) checks.push({ name: '禁止模式', passed: ![...input.files.values()].some(text => text.includes(pattern)), detail: pattern });
  if (expect.requiredCitations !== undefined) {
    const report = input.citations ? citationReport(input.citations.text, input.citations.refs) : undefined;
    const cited = new Set(input.citations ? [...input.citations.text.matchAll(/\[ref:([^\]\r\n]{1,400})\]/g)].map(match => match[1]) : []);
    const count = input.citations?.refs.filter(ref => cited.has(ref.id) && ref.trust !== 'inferred').length ?? 0;
    checks.push({ name: '有效来源引用', passed: count >= expect.requiredCitations, detail: '有效引用 ' + count + ' 条，覆盖 ' + (report?.citedParagraphs ?? 0) + '/' + (report?.totalParagraphs ?? 0) });
  }
  return checks;
}
export function renderEvalMarkdown(result: EvalResult): string {
  return '# 评测报告 · ' + result.caseId + '\n\n- 结果：' + (result.passed ? '通过' : '失败') + '\n- Runtime：' + result.runtimeKind + '\n- 模型：' + result.model + '\n- 应用版本：' + result.appVersion + '\n- 耗时：' + result.metrics.durationMs + ' ms\n\n## 检查项\n\n' + result.checks.map(item => '- [' + (item.passed ? 'x' : ' ') + '] ' + item.name + ' · ' + item.detail).join('\n') + '\n\n## 证据\n\n- 工作区：' + (result.artifacts.workspacePath ?? '未提供') + '\n- 验证执行：' + (result.artifacts.verificationRunId ?? '未提供') + '\n- 报告路径：' + (result.artifacts.reportPath ?? '未提供') + '\n';
}
export async function loadEvalCases(directory: string): Promise<EvalCase[]> {
  const files = (await readdir(directory)).filter(file => file.endsWith('.json')).sort();
  return Promise.all(files.map(async file => evalCaseSchema.parse(JSON.parse(await readFile(path.join(directory, file), 'utf8')))));
}
export async function writeEvalResult(directory: string, result: EvalResult): Promise<string> {
  await mkdir(directory, { recursive: true });
  const target = path.join(directory, result.caseId + '-' + result.runId + '.json');
  await writeFile(target, JSON.stringify(result, null, 2));
  await writeFile(target.replace(/\.json$/, '.md'), renderEvalMarkdown(result));
  return target;
}
export function sha256(value: string | Uint8Array): string { return createHash('sha256').update(value).digest('hex'); }
