import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStore } from '../packages/storage/src';
import { DiagnosticOrchestrator } from '../apps/desktop/src/main/diagnostic-orchestrator';
import { diagnosticStages } from '../packages/domain/src/diagnostic-stages';

test('诊断七阶段按顺序持久化，重启后可继续且重跑使下游待复核', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jg-diagnostic-stages-'));
  const file = join(root, 'stages.db');
  let store = await LocalStore.open(file);
  try {
    const date = new Date().toISOString();
    store.saveDiagnosticBundle({ cases: [{ id: 'case', code: 'CASE', title: '工单异常', symptom: '未通过验证',
      issueCategory: 'defect', status: 'new', product: 'MES6', priority: 'medium', planRevision: 0, createdAt: date, updatedAt: date }] });
    const ref = { id: 'case:one', title: '工单异常', kind: 'diagnostic_case' as const, locator: 'CASE', trust: 'user_confirmed' as const };
    let service = new DiagnosticOrchestrator(store);
    assert.throws(() => service.begin('case', 'plan', {}, 'ai', [ref]), /先完成/);
    for (const stage of diagnosticStages.slice(0, 2)) {
      const run = service.begin('case', stage, {}, 'human', [ref]);
      store.saveDiagnosticBundle({ stageRuns: [service.complete(run, { confirmed: true })] });
    }
    service.begin('case', 'plan', {}, 'ai', [ref]);
    assert.throws(() => service.begin('case', 'plan', {}, 'ai', [ref]), /正在运行/);
    store.close();
    store = await LocalStore.open(file);
    store.recoverDiagnosticStageRuns();
    service = new DiagnosticOrchestrator(store);
    assert.equal(service.latest('case').find(run => run.stage === 'plan')?.status, 'cancelled');
    for (const stage of diagnosticStages.slice(2)) {
      const run = service.begin('case', stage, { stage }, 'human', [ref]);
      store.saveDiagnosticBundle({ stageRuns: [service.complete(run, { verified: true }, stage === 'knowledge' ? '本例暂缓沉淀' : undefined)] });
    }
    assert.equal(service.latest('case').length, 7);
    assert.ok(service.latest('case').every(item => item.status === 'succeeded' && item.outputHash && item.sourceRefs.length));
    assert.equal(service.latest('case').find(item => item.stage === 'knowledge')?.skipReason, '本例暂缓沉淀');
    const replan = service.begin('case', 'plan', {}, 'ai', [ref]);
    store.saveDiagnosticBundle({ stageRuns: [service.fail(replan, 'cancelled', '人工取消')] });
    assert.equal(service.latest('case').find(item => item.stage === 'triage')?.revision, 1);
    assert.ok(service.latest('case').slice(3).every(item => item.status === 'stale'));
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});
