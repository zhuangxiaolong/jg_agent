import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estimateCost, evalCaseSchema, scoreEvalCase } from '../packages/eval/src';
test('评测用例校验、评分和费用估算保持可解释', () => {
  const item = evalCaseSchema.parse({ id: 'case', title: '修复过站', category: 'bugfix', system: 'MES6',
    workspace: { kind: 'git', repoPath: 'D:/repo', baseCommit: 'main' }, prompt: '修复', expectations: {
      mustBuild: true, expectedFiles: [{ path: 'src/a.ts', mustContain: ['pass'], mustNotContain: ['secret'] }], requiredCitations: 1,
    }, timeoutMinutes: 10 });
  const checks = scoreEvalCase({ evalCase: item, files: new Map([['src/a.ts', 'pass']]), buildPassed: true,
    citations: { text: '结论。[ref:code:one]', refs: [{ id: 'code:one', kind: 'code_file', title: 'a', locator: 'src/a.ts:1', trust: 'system' }] } });
  assert.ok(checks.every(item => item.passed));
  assert.equal(estimateCost({ inputTokens: 1_000_000, outputTokens: 500_000 }, { inputPerMillion: 2, outputPerMillion: 4 }), 4);
  assert.throws(() => evalCaseSchema.parse({ id: 'bad' }));
});
