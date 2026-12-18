import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentEvent, Session } from '../packages/domain/src';
import { LocalStore } from '../packages/storage/src';
import { PluginManagerService } from '../apps/desktop/src/main/plugin-manager';
import { AutoLearningService, evaluateSessionForAutoSkill } from '../apps/desktop/src/main/auto-learning';

async function createFixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-auto-learning-'));
  const store = await LocalStore.open(path.join(root, 'agent.db'));
  const dataRoot = path.join(root, 'data');
  const projectId = 'a'.repeat(24);
  store.saveProject({ id: projectId, name: 'MES5 测试项目', path: root, branch: 'main' });
  const pluginManager = new PluginManagerService({
    store,
    dataRoot,
    executable: process.execPath,
    environment: home => ({ ...process.env, CODEX_HOME: home }),
  });
  const service = new AutoLearningService({
    store,
    dataRoot,
    pluginManager,
    getKnownSecrets: () => ['known-secret-value-12345'],
    redact: text => text,
  });
  return { root, store, dataRoot, projectId, pluginManager, service };
}

function appendTurn(store: LocalStore, sessionId: string, prefix: string, userText: string, assistantText: string, tools = 0) {
  const now = new Date().toISOString();
  store.appendEvent({ id: `${prefix}-u`, sessionId, type: 'user', text: userText, createdAt: now });
  for (let index = 0; index < tools; index++) {
    store.appendEvent({ id: `${prefix}-t-${index}`, sessionId, type: 'tool', text: `tool-${index}`, createdAt: now });
  }
  store.appendEvent({ id: `${prefix}-m`, sessionId, type: 'message', text: assistantText, createdAt: now });
  store.appendEvent({ id: `${prefix}-c`, sessionId, type: 'status', text: 'completed', createdAt: now });
}

test('会话完成后自动提取记忆并静默发布全局 Skill，且重复触发不产生重复 Skill', async t => {
  const f = await createFixture();
  t.after(async () => { f.store.close(); await rm(f.root, { recursive: true, force: true }); });

  const session: Session = {
    id: 'session-auto-1',
    projectId: f.projectId,
    title: 'MES5 接口联调验收流程',
    system: 'MES5',
    status: 'completed',
    workspacePath: f.root,
    branch: 'agent/mes5',
    model: 'test-model',
    createdAt: new Date().toISOString(),
  };
  f.store.saveSession(session);
  appendTurn(
    f.store,
    session.id,
    't1',
    '请记住：以后接口开发完必须补齐实测数据。帮我整理这套接口联调验证流程并形成可复用技能。',
    '已整理 MES5 接口联调验收流程：\n1. 核对控制器路由、DTO 参数与数据库表字段一致性。\n2. 启动 WebApi 执行真实请求，验证正常与异常分支返回结构。\n3. 补充回归测试并确认构建通过后再输出前端对接文档。',
    2
  );

  const first = await f.service.handleSessionCompleted(session);
  assert.equal(first.memoriesSaved, 1);
  assert.equal(first.skillPublished, true);
  assert.ok(first.publishedPluginId);

  const plugins = await f.pluginManager.listPlugins();
  const learned = plugins.find(item => item.id === first.publishedPluginId);
  assert.ok(learned);
  assert.equal(learned.origin, 'learned');
  assert.equal(learned.trustStatus, 'trusted');
  assert.equal(learned.enabled, true);
  assert.deepEqual(learned.systemScope, ['MES5']);

  const skills = await f.pluginManager.listSkills(learned.id);
  assert.equal(skills.length, 1);
  assert.equal(f.store.getSkillScope(skills[0].id)?.scope, 'global');

  const second = await f.service.handleSessionCompleted(session);
  assert.equal(second.skillPublished, false);
  assert.equal((await f.pluginManager.listPlugins()).length, 1);
});

test('定期静默扫描自动补扫历史多轮会话并遵守默认范围与开关', async t => {
  const f = await createFixture();
  t.after(async () => { f.store.close(); await rm(f.root, { recursive: true, force: true }); });

  const session: Session = {
    id: 'session-periodic-1',
    projectId: f.projectId,
    title: '工单报废数量一致性排查',
    system: 'MES5',
    status: 'completed',
    workspacePath: f.root,
    branch: 'agent/check',
    model: 'test-model',
    createdAt: new Date().toISOString(),
  };
  f.store.saveSession(session);
  appendTurn(f.store, session.id, 'r1', '请记住：排查工单数量异常时必须先核对采集过站与报废明细。', '第一步：核对工单主表与过站明细表中的待处理数量与报废数量。\n第二步：检查补投开关配置及接口返回字段计算逻辑。', 2);
  appendTurn(f.store, session.id, 'r2', '再确认下修复步骤。', '1. 补齐工单数量汇总事务校验。\n2. 对比接口返回字段与数据库字段口径。\n3. 执行完整单元测试并验证回归。', 1);

  const trivial: Session = {
    id: 'session-trivial',
    projectId: f.projectId,
    title: '打招呼',
    status: 'completed',
    workspacePath: f.root,
    branch: 'agent/hi',
    model: 'test-model',
    createdAt: new Date().toISOString(),
  };
  f.store.saveSession(trivial);
  appendTurn(f.store, trivial.id, 'hi', '你好', '你好，有什么可以帮你？', 0);

  f.store.saveMemorySettings({
    autoCaptureEnabled: true,
    globalInjectionEnabled: true,
    projectInjectionEnabled: true,
    codexMemoryInjectionEnabled: true,
    maxItems: 20,
    maxChars: 10000,
    autoSkillCaptureEnabled: true,
    periodicScanEnabled: true,
    periodicScanIntervalHours: 4,
    defaultLearnedSkillScope: 'project',
  });

  const summary = await f.service.runPeriodicScan();
  assert.equal(summary.scannedCount, 2);
  assert.equal(summary.memoriesSaved, 1);
  assert.equal(summary.skillsPublished, 1);

  const skills = await f.pluginManager.listSkills();
  assert.equal(skills.length, 1);
  assert.equal(f.store.getSkillScope(skills[0].id)?.scope, 'project');
  assert.equal(f.store.getSkillScope(skills[0].id)?.projectId, f.projectId);

  const repeat = await f.service.runPeriodicScan();
  assert.equal(repeat.scannedCount, 0);
  assert.equal(repeat.skillsPublished, 0);

  f.store.saveMemorySettings({
    autoCaptureEnabled: true,
    globalInjectionEnabled: true,
    projectInjectionEnabled: true,
    codexMemoryInjectionEnabled: true,
    maxItems: 20,
    maxChars: 10000,
    autoSkillCaptureEnabled: true,
    periodicScanEnabled: false,
    periodicScanIntervalHours: 4,
    defaultLearnedSkillScope: 'global',
  });
  const disabled = await f.service.runPeriodicScan();
  assert.equal(disabled.skippedReason, 'disabled');
});

test('包含凭据的会话内容不会发布为自动 Skill', () => {
  const now = new Date().toISOString();
  const session: Session = {
    id: 'session-secret',
    projectId: 'p1',
    title: '包含密钥的流程',
    status: 'completed',
    workspacePath: 'd:/tmp',
    model: 'test-model',
    createdAt: now,
  };
  const events: AgentEvent[] = [
    { id: '1', sessionId: session.id, type: 'user', text: '总结这个发布流程并形成技能，使用 sk-abcdefghijklmnop1234', createdAt: now },
    { id: '2', sessionId: session.id, type: 'message', text: '1. 配置 Authorization: Bearer abcdefghijklmnopqrstuvwxyz\n2. 执行发布脚本并核对结果。\n3. 验证接口健康检查。', createdAt: now },
    { id: '3', sessionId: session.id, type: 'status', text: 'completed', createdAt: now },
  ];
  const draft = evaluateSessionForAutoSkill(session, events);
  assert.equal(draft, null);
});
