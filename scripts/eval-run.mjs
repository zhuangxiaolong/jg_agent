import path from 'node:path';
import { loadEvalCases } from '../packages/eval/src/index.ts';
import { runEvalCase } from '../packages/eval/src/runner.ts';
const args = process.argv.slice(2);
const value = key => { const index = args.indexOf(key); return index >= 0 ? args[index + 1] : undefined; };
const cases = await loadEvalCases(value('--cases') ?? 'eval/cases');
const out = path.resolve(value('--out') ?? path.join(process.env.LOCALAPPDATA ?? '.', 'JinggongAgent', 'eval'));
const baseUrl = process.env.JINGGONG_EVAL_BASE_URL;
const apiKey = process.env.JINGGONG_EVAL_API_KEY;
const model = value('--model') ?? process.env.JINGGONG_EVAL_MODEL;
if (!baseUrl || !apiKey || !model) throw new Error('请配置评测中转站、API Key 与模型环境变量');
const repeat = Number(value('--repeat') ?? 1);
if (repeat !== 1 && repeat !== 3) throw new Error('评测重复次数支持 1 或 3');
const runtime = path.resolve(value('--runtime') ?? 'apps/desktop/resources/runtime/codex/bin/codex.exe');
let passed = true;
for (const item of cases) {
  const measurements = [];
  for (let index = 0; index < repeat; index++) {
    const result = await runEvalCase(item, { output: out, runtime, baseUrl, apiKey, model, appVersion: process.env.npm_package_version ?? '开发版' });
    passed &&= result.passed;
    measurements.push(result.metrics.durationMs);
    console.log((result.passed ? '通过 ' : '失败 ') + item.id + ' · ' + result.artifacts.reportPath);
  }
  if (repeat === 3) console.log(item.id + ' · 耗时中位数 ' + measurements.sort((a, b) => a - b)[1] + ' ms');
}
process.exitCode = passed ? 0 : 1;
