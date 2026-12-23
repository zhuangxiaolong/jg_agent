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

test('一次性查询、定时任务与低复用价值会话不会自动沉淀为 Skill', () => {
  const now = new Date().toISOString();
  const cases: Array<{ id: string; title: string; user: string; assistant: string; tools: number }> = [
    {
      id: 'session-weather',
      title: '这7天佛山的天气怎么样',
      user: '这7天佛山的天气怎么样',
      assistant: '未来7天佛山天气预报：\n1. 12/21 周一：阴，4.1 ~ 13.2°C，降水 0mm。\n2. 12/22 周二：多云，6.0 ~ 16.5°C，降水 0mm。\n3. 12/23 周三：小雨，8.0 ~ 14.0°C，降水 2mm。',
      tools: 6,
    },
    {
      id: 'session-scheduled-news',
      title: '每天AI新闻',
      user: '【精工Agent交付定时任务】检索今天最新的 AI 新闻并汇总给我。',
      assistant: '今日 AI 资讯汇总：\n1. 核对并整理头部模型发布动态。\n2. 梳理行业开源生态更新进展。\n3. 检查关键产品价格与发布时间。',
      tools: 4,
    },
    {
      id: 'session-attachment',
      title: '分析本轮上传的附件',
      user: '分析本轮上传的附件',
      assistant: '附件内容分析完成：\n1. 核对表格字段与基础统计汇总。\n2. 检查异常空值并整理关键结论。\n3. 梳理后续待补充的数据项。',
      tools: 3,
    },
    {
      id: 'session-jira-ticket',
      title: 'CD-578 · 请处理关联的 Jira 任务 CD-578：安灯呼叫群机器人',
      user: '请处理关联的 Jira 任务 CD-578：安灯呼叫群机器人异常修复',
      assistant: '已完成 CD-578 修复：\n1. 检查机器人推送接口参数并修复空指针。\n2. 核对数据库配置表并补充单元测试。\n3. 验证构建通过并提交代码。',
      tools: 8,
    },
    {
      id: 'session-local-path',
      title: '读一下目录：C:\\Users\\Administrator\\Desktop\\汇报',
      user: '读一下目录：C:\\Users\\Administrator\\Desktop\\汇报',
      assistant: '已读取目录内容：\n1. 检查目录下全部文档与表格。\n2. 核对版本日期与命名规范。\n3. 梳理待归档清单。',
      tools: 4,
    },
    {
      id: 'session-meta-inquiry',
      title: '总结一下我最近的开发任务，看有哪些可以形成记忆或技能的',
      user: '总结一下我最近的开发任务，看有哪些可以形成记忆或技能的',
      assistant: '根据近期会话梳理结果：\n1. 检查近期的 MES5 接口修复记录。\n2. 核对可复用的排查步骤与约束。\n3. 整理待补充的回归测试清单。',
      tools: 5,
    },
    {
      id: 'session-thank-you-letter',
      title: '写个封感谢信，甲方：广东声凯乐器有限公司，WMS项目',
      user: '写个封感谢信，甲方：广东声凯乐器有限公司，WMS项目',
      assistant: '感谢信初稿如下：\n1. 核对项目背景与感谢对象信息。\n2. 梳理 WMS 上线阶段关键成果。\n3. 确认落款与日期格式。',
      tools: 4,
    },
    {
      id: 'session-single-api',
      title: 'api/Laser/GetLaserSn 要改成不按equip过滤',
      user: 'api/Laser/GetLaserSn 要改成不按equip过滤',
      assistant: '已完成接口调整：\n1. 检查 LaserController 参数定义。\n2. 修改仓储 SQL 去掉 equip 条件。\n3. 执行单元测试并验证返回结果。',
      tools: 6,
    },
  ];
  for (const item of cases) {
    const session: Session = {
      id: item.id,
      title: item.title,
      system: item.id === 'session-jira-ticket' || item.id === 'session-single-api' ? 'MES5' : undefined,
      status: 'completed',
      workspacePath: 'd:/tmp',
      model: 'test-model',
      createdAt: now,
    };
    const events: AgentEvent[] = [
      { id: `${item.id}-u`, sessionId: session.id, type: 'user', text: item.user, createdAt: now },
      ...Array.from({ length: item.tools }, (_, idx) => ({ id: `${item.id}-t-${idx}`, sessionId: session.id, type: 'tool' as const, text: `tool-${idx}`, createdAt: now })),
      { id: `${item.id}-m`, sessionId: session.id, type: 'message', text: item.assistant, createdAt: now },
      { id: `${item.id}-c`, sessionId: session.id, type: 'status', text: 'completed', createdAt: now },
    ];
    assert.equal(evaluateSessionForAutoSkill(session, events), null, `预期不沉淀低价值会话：${item.title}`);
  }
});

test('删除自动沉淀技能后清理插件目录且不再重复沉淀同一会话', async t => {
  const f = await createFixture();
  t.after(async () => { f.store.close(); await rm(f.root, { recursive: true, force: true }); });

  const session: Session = {
    id: 'session-delete-learned',
    projectId: f.projectId,
    title: 'WMS 库存盘点差异排查流程',
    system: 'WMS',
    status: 'completed',
    workspacePath: f.root,
    model: 'test-model',
    createdAt: new Date().toISOString(),
  };
  f.store.saveSession(session);
  appendTurn(
    f.store,
    session.id,
    'd1',
    '请帮我把这套 WMS 库存盘点差异排查步骤沉淀为可复用技能。',
    '已整理 WMS 库存盘点差异排查流程：\n1. 核对库位库存表与出入库流水表的汇总差异。\n2. 检查未过账盘点单与锁定库存事务状态。\n3. 执行差异修复脚本并验证库存余额一致性。',
    3
  );

  const first = await f.service.handleSessionCompleted(session);
  assert.equal(first.skillPublished, true);
  const skillsBefore = await f.pluginManager.listSkills();
  assert.equal(skillsBefore.length, 1);

  await f.pluginManager.deleteSkill(skillsBefore[0].id);
  assert.equal((await f.pluginManager.listSkills()).length, 0);
  assert.equal((await f.pluginManager.listPlugins()).length, 0);

  const second = await f.service.handleSessionCompleted(session);
  assert.equal(second.skillPublished, false);
  assert.equal((await f.pluginManager.listSkills()).length, 0);
});

test('自动学习状态汇总与手动触发扫描在定期扫描关闭时仍可生效', async t => {
  const f = await createFixture();
  t.after(async () => { f.store.close(); await rm(f.root, { recursive: true, force: true }); });

  const session: Session = {
    id: 'session-manual-scan',
    projectId: f.projectId,
    title: '开发约定记录',
    system: 'MES6',
    status: 'completed',
    workspacePath: f.root,
    model: 'test-model',
    createdAt: new Date().toISOString(),
  };
  f.store.saveSession(session);
  appendTurn(
    f.store,
    session.id,
    'm1',
    '帮我记住：以后如果遇到 Oracle 锁表，先查 v$locked_object 再定位会话。',
    '已收到并按该排查顺序处理。',
    0
  );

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

  const forced = await f.service.runPeriodicScan({ force: true });
  assert.equal(forced.scannedCount, 1);
  assert.equal(forced.memoriesSaved, 1);
  assert.equal(forced.skillsPublished, 0);

  const status = f.service.getStatusSummary();
  assert.equal(status.scannedSessionsCount, 1);
  assert.equal(status.totalMemoriesSaved, 1);
  assert.equal(status.activeMemoriesCount, 1);
  assert.equal(status.learnedSkillsCount, 0);
  assert.equal(status.periodicTimerActive, false);
  assert.ok(status.lastScanAt);
});
