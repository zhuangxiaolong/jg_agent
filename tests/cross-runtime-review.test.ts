import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  defaultCrossRuntimeReviewConfig,
  isSameRuntimeAndModel,
  normalizeCrossRuntimeReviewConfig,
} from '../packages/domain/src';
import {
  parseAndVerifyReviewResultV2,
  type ObservedReadEvidence,
} from '../apps/desktop/src/main/review-result-service';

function makeEvidence(filePath: string, content: string): Map<string, ObservedReadEvidence> {
  const hash = createHash('sha256').update(content, 'utf8').digest('hex');
  const lines = content.split('\n');
  const key = process.platform === 'win32' ? filePath.toLowerCase() : filePath;
  return new Map([[key, { hash, segments: [{ startLine: 1, endLine: lines.length, content }] }]]);
}

test('normalizeCrossRuntimeReviewConfig 支持多 Runtime 与边界收敛', () => {
  const def = defaultCrossRuntimeReviewConfig();
  assert.equal(def.enabled, false);
  assert.equal(def.runtimeKind, undefined);

  const normalized = normalizeCrossRuntimeReviewConfig({
    enabled: true,
    providerId: 'relay-claude',
    runtimeKind: 'claude_agent_sdk',
    model: 'claude-sonnet-4-5',
    maxRepairRounds: 99,
    onReviewIncomplete: 'warn_only',
  });
  assert.equal(normalized.enabled, true);
  assert.equal(normalized.providerId, 'relay-claude');
  assert.equal(normalized.runtimeKind, 'claude_agent_sdk');
  assert.equal(normalized.model, 'claude-sonnet-4-5');
  assert.equal(normalized.maxRepairRounds, 5);
  assert.equal(normalized.onReviewIncomplete, 'warn_only');

  const codex = normalizeCrossRuntimeReviewConfig({
    enabled: true,
    providerId: 'relay-codex',
    runtimeKind: 'codex',
    model: 'gpt-5-codex',
  });
  assert.equal(codex.runtimeKind, 'codex');

  assert.equal(
    isSameRuntimeAndModel({ runtimeKind: 'codex', model: 'gpt-5-codex' }, { runtimeKind: 'codex', model: 'gpt-5-codex' }),
    true,
  );
  assert.equal(
    isSameRuntimeAndModel({ runtimeKind: 'codex', model: 'gpt-5-codex' }, { runtimeKind: 'claude_agent_sdk', model: 'claude-sonnet-4-5' }),
    false,
  );
});

test('parseAndVerifyReviewResultV2 支持零发现但要求有效 coverage', () => {
  const evidence = makeEvidence('src/demo.ts', 'line1\nline2\nline3');
  const noCoverage = parseAndVerifyReviewResultV2(
    JSON.stringify({
      schemaVersion: 2,
      outcome: 'completed',
      summary: '未发现问题',
      coverage: [],
      findings: [],
      unresolved: [],
    }),
    evidence,
    'snap-1',
  );
  assert.equal(noCoverage.result, undefined);
  assert.match(noCoverage.error ?? '', /coverage/);

  const valid = parseAndVerifyReviewResultV2(
    JSON.stringify({
      schemaVersion: 2,
      outcome: 'completed',
      summary: '未发现阻断问题',
      coverage: [{ path: 'src/demo.ts', lineStart: 1, lineEnd: 3 }],
      findings: [],
      unresolved: [],
    }),
    evidence,
    'snap-1',
  );
  assert.equal(valid.error, undefined);
  assert.equal(valid.result?.outcome, 'completed');
  assert.equal(valid.result?.coverage.length, 1);
  assert.equal(valid.result?.coverage[0].sha256.length, 64);
});

test('parseAndVerifyReviewResultV2 核验 finding 证据并拒绝未读取文件或自报 hash', () => {
  const evidence = makeEvidence('src/service.ts', 'const a = 1;\nconst b = 2;\nreturn a + b;');
  const forged = parseAndVerifyReviewResultV2(
    JSON.stringify({
      schemaVersion: 2,
      outcome: 'completed',
      summary: '发现 1 项问题',
      coverage: [{ path: 'src/service.ts', lineStart: 1, lineEnd: 3 }],
      findings: [{
        title: '空值风险',
        severity: 'high',
        detail: '缺少参数校验',
        evidence: [{ path: 'src/other.ts', lineStart: 1, lineEnd: 1 }],
      }],
      unresolved: [],
    }),
    evidence,
    'snap-2',
  );
  assert.equal(forged.result, undefined);
  assert.match(forged.error ?? '', /未/);

  const valid = parseAndVerifyReviewResultV2(
    JSON.stringify({
      schemaVersion: 2,
      outcome: 'completed',
      summary: '发现 1 项高风险问题',
      coverage: [{ path: 'src/service.ts', lineStart: 1, lineEnd: 3 }],
      findings: [{
        title: '边界检查缺失',
        severity: 'high',
        category: 'validation',
        detail: '未检查输入合法性',
        evidence: [{ path: 'src/service.ts', lineStart: 1, lineEnd: 2 }],
        suggestion: '补充参数校验',
      }],
      unresolved: [],
    }),
    evidence,
    'snap-2',
  );
  assert.equal(valid.error, undefined);
  assert.equal(valid.result?.findings.length, 1);
  assert.match(valid.result?.findings[0].id ?? '', /^F-[a-f0-9]{10}$/);
  assert.equal(valid.result?.findings[0].evidence[0].excerptHash?.length, 64);
});
