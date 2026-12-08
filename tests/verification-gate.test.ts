import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateVerificationGate } from '../apps/desktop/src/main/verification-gate';
import type { VerificationRunRecord } from '../apps/desktop/src/main/verification-service';

test('交付门禁阻断缺失、过期、指纹变化和失败测试', () => {
  const now = '2026-12-05T08:00:00.000Z';
  const good = { runId: 'run', finishedAt: now, status: 'passed', processStatus: 'completed',
    exitCode: 0, fingerprintAfter: 'fingerprint', runType: 'build' } as VerificationRunRecord;
  const input = { now, currentFingerprint: 'fingerprint', maxAgeHours: 24 };
  assert.equal(evaluateVerificationGate({ ...input, records: [good] }).passed, true);
  assert.match(evaluateVerificationGate({ ...input, records: [] }).reasons[0], /没有/);
  assert.match(evaluateVerificationGate({ ...input, records: [good], currentFingerprint: 'changed' }).reasons[0], /过期/);
  assert.match(evaluateVerificationGate({ ...input, records: [good], now: '2026-12-07T08:00:00.000Z' }).reasons[0], /24 小时/);
  assert.match(evaluateVerificationGate({ ...input, records: [{ ...good, runType: 'test' }] }).reasons[0], /测试报告/);
  assert.equal(evaluateVerificationGate({ ...input, records: [{ ...good, exitCode: 1 }] }).passed, false);
});
