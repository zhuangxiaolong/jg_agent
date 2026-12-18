import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LocalStore, SCHEMA_VERSION } from '../packages/storage/src';
import {
  BUILTIN_LOOP_TEMPLATES,
  buildCustomLoopTemplate,
  cloneLoopTemplate,
} from '../packages/agent-orchestrator/src';
import { LoopRunner } from '../apps/desktop/src/main/loop-runner';

test('v33 升级到 v34 自动建表并预置 4 条精工内置 LOOP 蓝图', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'jg-loop-mig-'));
  const dbPath = path.join(dir, 'loop.db');
  try {
    const init = await LocalStore.open(dbPath);
    init.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec('DROP TABLE IF EXISTS loop_runs; DROP TABLE IF EXISTS loop_templates; PRAGMA user_version = 33;');
    raw.close();

    const upgraded = await LocalStore.open(dbPath);
    try {
      assert.ok(SCHEMA_VERSION >= 34);
      const templates = upgraded.listLoopTemplates();
      assert.equal(templates.length, BUILTIN_LOOP_TEMPLATES.length);
      assert.ok(templates.some(t => t.id === 'builtin-mes-bugfix' && t.builtin));
      assert.ok(templates.some(t => t.id === 'builtin-delivery-doc' && t.builtin));
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('LOOP 执行闭环：人工关口拦截、打回返工、放行、脚本门禁与任意节点重跑', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'jg-loop-run-'));
  const store = await LocalStore.open(path.join(dir, 'loop-run.db'));
  try {
    const prompts: string[] = [];
    let scriptCalls = 0;
    const runner = new LoopRunner({
      store,
      dataRoot: dir,
      agentExecutor: async ({ nodeDef, prompt }) => {
        prompts.push(`${nodeDef.id}:${prompt}`);
        return {
          summary: `${nodeDef.title} 完成`,
          markdown: `# ${nodeDef.title}\n执行结果 OK`,
          runtimeKind: 'codex',
          model: 'gpt-5',
          toolTraces: [{ id: 'tr-1', toolName: 'read_file', summary: '读取核心文件', status: 'completed', timestamp: new Date().toISOString() }],
          logs: [],
        };
      },
      scriptExecutor: async ({ command }) => {
        scriptCalls += 1;
        if (scriptCalls === 1) {
          return { exitCode: 1, stdout: 'compile error', stderr: 'CS0103', command, summary: '脚本执行失败（退出码 1）' };
        }
        return { exitCode: 0, stdout: 'Build succeeded', stderr: '', command, summary: '脚本执行通过（退出码 0）' };
      },
    });

    // 1. 启动 MES 缺陷修复 LOOP，应先跑完 locate 然后停在 plan-gate
    const started = runner.startRun({
      templateId: 'builtin-mes-bugfix',
      goal: '修复过站接口空指针异常',
      workMode: 'development',
      jiraKey: 'MES-9901',
    });
    const atPlanGate = await runner.waitForIdle(started.id);
    assert.equal(atPlanGate.status, 'waiting_gate');
    assert.equal(atPlanGate.currentNodeId, 'plan-gate');
    const pendingGates = runner.listPendingGates();
    assert.equal(pendingGates.length, 1);
    assert.equal(pendingGates[0].nodeId, 'plan-gate');

    // 2. 驳回并打回到 locate 节点，校验返工意见透传与 reworkCount 递增
    runner.resolveGate({
      runId: started.id,
      nodeId: 'plan-gate',
      action: 'reject',
      targetNodeId: 'locate',
      comment: '请补充事务边界影响分析',
      reviewer: '庄老师',
    });
    const backAtPlanGate = await runner.waitForIdle(started.id);
    assert.equal(backAtPlanGate.status, 'waiting_gate');
    assert.equal(backAtPlanGate.reworkCount, 1);
    assert.ok(prompts.some(p => p.startsWith('locate:') && p.includes('请补充事务边界影响分析')));

    // 3. 放行 plan-gate，运行 implement -> verify（第 1 次脚本故意失败）
    runner.resolveGate({
      runId: started.id,
      nodeId: 'plan-gate',
      action: 'approve',
      comment: '方案可行',
      reviewer: '庄老师',
    });
    const failedAtVerify = await runner.waitForIdle(started.id);
    assert.equal(failedAtVerify.status, 'failed');
    assert.equal(failedAtVerify.nodes.find(n => n.nodeId === 'verify')?.status, 'failed');

    // 4. 从 verify 节点重跑（第 2 次脚本通过）-> review -> 停在 accept-gate
    runner.retryNode(started.id, 'verify');
    const atAcceptGate = await runner.waitForIdle(started.id);
    assert.equal(atAcceptGate.status, 'waiting_gate');
    assert.equal(atAcceptGate.currentNodeId, 'accept-gate');

    // 5. 最终人工验收放行 -> completed
    runner.resolveGate({
      runId: started.id,
      nodeId: 'accept-gate',
      action: 'approve',
      comment: '验证通过，同意交付',
      reviewer: '庄老师',
    });
    const finished = await runner.waitForIdle(started.id);
    assert.equal(finished.status, 'completed');
    assert.equal(runner.listPendingGates().length, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('自定义 LOOP 模板复制、保存与重启恢复 running 为 paused', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'jg-loop-recover-'));
  const dbPath = path.join(dir, 'recover.db');
  let store: LocalStore | undefined;
  try {
    store = await LocalStore.open(dbPath);
    const source = store.getLoopTemplate('builtin-frontend-sprint')!;
    const cloned = cloneLoopTemplate(source, '二战区前端标准流程');
    store.saveLoopTemplate(cloned);
    const updated = buildCustomLoopTemplate({
      id: cloned.id,
      name: '二战区前端标准流程 v2',
      category: 'frontend',
      description: '增加代码审查说明',
      workModes: ['development'],
      maxReworkRounds: 4,
      nodes: cloned.nodes,
    }, cloned);
    store.saveLoopTemplate(updated);
    assert.equal(store.getLoopTemplate(cloned.id)?.version, 2);

    // 模拟意外退出时仍处于 running 状态的 LOOP 运行
    store.saveLoopRun({
      id: 'loop-run-crash',
      templateId: updated.id,
      templateName: updated.name,
      templateVersion: updated.version,
      title: '崩溃恢复测试',
      goal: '测试重启恢复',
      workMode: 'development',
      status: 'running',
      currentNodeId: 'ui-analysis',
      reworkCount: 0,
      maxReworkRounds: 4,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [
        {
          id: 'n1', runId: 'loop-run-crash', nodeId: 'ui-analysis', nodeTitle: '页面分析', kind: 'agent',
          order: 0, status: 'running', attempt: 1, logs: [], toolTraces: [], artifacts: [],
        },
      ],
    });
    store.close();
    store = undefined;

    const reopened = await LocalStore.open(dbPath);
    try {
      const recovered = reopened.getLoopRun('loop-run-crash');
      assert.equal(recovered?.status, 'paused');
      assert.equal(recovered?.nodes[0].status, 'pending');
    } finally {
      reopened.close();
    }
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
