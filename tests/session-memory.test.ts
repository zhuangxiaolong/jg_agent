import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LocalStore } from '../packages/storage/src';
import type { AgentEvent, Session } from '../packages/domain/src';
import { rememberCompletedSession, sessionMemories } from '../apps/desktop/src/main/session-memory';
import { indexSessionHistoryTurns, sessionHistoryCandidates, sessionHistoryContext } from '../apps/desktop/src/main/session-history';
import { ContextOptimizer, ContextRetrievalPlanner, defaultPerformanceSettings } from '../packages/performance/src';
import { DEFAULT_UPDATE_URL, updateFeed } from '../packages/domain/src/updates';

test('自动记忆只摘录本轮用户明确长期规则，排除普通任务和模型回答', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-memory-'));
  const filename = path.join(root, 'agent.db'); let store = await LocalStore.open(filename);
  try {
    store.saveProject({ id: 'project', name: '项目', branch: 'main', path: root });
    const session: Session = { id: 'session', projectId: 'project', title: '验证构建', status: 'completed', workspacePath: root, branch: 'agent/test', model: 'model', createdAt: new Date().toISOString() };
    store.saveSession(session);
    const event = (id: string, type: AgentEvent['type'], text: string) => store.appendEvent({ id, type, text, sessionId: session.id, createdAt: new Date().toISOString() });
    event('u1', 'user', '请记住：提交代码前必须先运行相关测试。'); event('m1', 'message', 'password="synthetic-credential"'); event('c1', 'status', 'completed');
    const first = rememberCompletedSession(store, session);
    assert.equal(first.length, 1); assert.match(first[0].content, /提交代码前必须先运行相关测试/);
    assert.equal(first[0].status, 'active'); assert.equal(first[0].evidence?.length, 1);
    rememberCompletedSession(store, session); assert.equal(store.listMemories().length, 1);
    assert.equal(store.listMemories()[0].evidence?.length, 1, '重复完成不能重复添加证据');
    event('u2', 'user', '分析本次构建输出'); event('m2', 'message', 'password="synthetic-credential"'); event('c2', 'status', 'completed');
    assert.deepEqual(rememberCompletedSession(store, session), []);
    assert.equal(store.listMemories().length, 1);
    assert.doesNotMatch(JSON.stringify(store.listMemories()), /synthetic-credential/);
    store.saveMemory({ id: 'manual', title: '全局人工记忆', content: '手工录入', category: 'preference', createdAt: new Date().toISOString() });
    assert.equal(sessionMemories(store.listMemories(), 'other').length, 1);
    store.close(); store = await LocalStore.open(filename);
    assert.equal(store.listMemories().find(item => item.id !== 'manual')?.evidence?.[0].eventId, 'u1');
    assert.deepEqual(rememberCompletedSession(store, { ...session, status: 'failed' }), []);
    event('u3', 'user', '请记住：以后使用 known-configured-secret。'); event('c3', 'status', 'completed');
    assert.deepEqual(rememberCompletedSession(store, session, { knownSecrets: ['known-configured-secret'] }), []);
    store.saveMemorySettings({ autoCaptureEnabled: false, globalInjectionEnabled: true, projectInjectionEnabled: true, codexMemoryInjectionEnabled: true, maxItems: 20, maxChars: 10000, autoSkillCaptureEnabled: true, periodicScanEnabled: true, periodicScanIntervalHours: 4, defaultLearnedSkillScope: 'global' });
    event('u4', 'user', '请记住：以后提交前必须复核变更。'); event('c4', 'status', 'completed');
    assert.deepEqual(rememberCompletedSession(store, session, { enabled: store.getMemorySettings()?.autoCaptureEnabled }), []);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test('普通独立会话与项目会话均不兜底生成长期记忆', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-no-project-memory-'));
  const filename = path.join(root, 'agent.db'); let store = await LocalStore.open(filename);
  try {
    store.saveProject({ id: 'project', name: '项目', branch: 'main', path: root });
    const standalone = { id: 'standalone', projectId: undefined, title: '通用问答', status: 'completed' as const, workspacePath: root, branch: '', model: 'model', createdAt: new Date().toISOString() } as unknown as Session;
    const projectSession: Session = { id: 'project-session', projectId: 'project', title: '项目分析', status: 'completed', workspacePath: root, branch: 'agent/project', model: 'model', createdAt: new Date().toISOString() };
    store.saveSession(standalone); store.saveSession(projectSession);
    const addCompletedTurn = (sessionId: string, prefix: string, task: string, result: string) => {
      const createdAt = new Date().toISOString();
      store.appendEvent({ id: `${prefix}-user`, sessionId, type: 'user', text: task, createdAt });
      store.appendEvent({ id: `${prefix}-result`, sessionId, type: 'message', text: result, createdAt });
      store.appendEvent({ id: `${prefix}-done`, sessionId, type: 'status', text: 'completed', createdAt });
    };
    addCompletedTurn(standalone.id, 'standalone', '一般问题', '一般回答');
    addCompletedTurn(projectSession.id, 'project', '项目问题', '项目回答');
    rememberCompletedSession(store, standalone);
    rememberCompletedSession(store, projectSession);

    const memories = store.listMemories();
    assert.deepEqual(memories, []);
    assert.deepEqual(sessionMemories(memories), []);
    assert.deepEqual(sessionMemories(memories, 'project'), []);

    store.close(); store = await LocalStore.open(filename);
    assert.equal(store.getSession(standalone.id)?.projectId, undefined);
    assert.deepEqual(store.listMemories(), []);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test('新交付会话召回旧版流式回答、原始统计口径和最新成功结果', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-session-history-'));
  const filename = path.join(root, 'agent.db');
  let store = await LocalStore.open(filename);
  try {
    const createdAt = '2026-12-03T12:00:00.000Z';
    const session: Session = { id: 'current', workMode: 'delivery', title: '新会话', status: 'idle', workspacePath: root, model: '', createdAt };
    store.saveSession(session);
    store.saveSession({ ...session, id: 'previous', title: '根据验收签字日期和验收收款时间统计今年的验收项目' });
    store.saveSession({ ...session, id: 'development', workMode: 'development', title: '验收项目' });
    const deliveryProject = store.createDeliveryTaskProject('其他交付项目');
    store.saveSession({ ...session, id: 'other-project', deliveryProjectId: deliveryProject.id, title: '验收项目' });
    store.saveSession({ ...session, id: 'imported', imported: true, title: '验收项目' });
    store.saveSession({ ...session, id: 'sensitive', title: '验收项目' });
    store.saveSession({ ...session, id: 'unrelated', title: '项目报价' });
    let eventCount = 0;
    const event = (sessionId: string, type: AgentEvent['type'], text: string) =>
      store.appendEvent({ id: String(++eventCount), sessionId, type, text, createdAt });
    event('previous', 'user', '验收签字日期或验收收款时间在今年内的都算。请统计今年验收的项目。');
    event('previous', 'message', '验收项目共 15 个。');
    event('previous', 'status', 'completed');
    event('previous', 'user', '你重读一下');
    event('previous', 'delta', '2026 年验');
    event('previous', 'delta', '收项目共 16 个，包含天津同星智能硬件。');
    event('previous', 'status', 'completed');
    event('previous', 'user', '再统计验收项目');
    event('previous', 'delta', '验收项目共 99 个。');
    event('previous', 'status', 'failed');
    for (const id of ['current', 'development', 'other-project', 'imported', 'sensitive', 'unrelated']) {
      event(id, 'user', id === 'unrelated' ? '项目报价是多少' : '今年验收项目');
      event(id, 'message', id === 'sensitive' ? '验收项目 99 个。synthetic-credential' : id === 'unrelated' ? '项目报价 80 元。' : '验收项目 99 个。');
      event(id, 'status', 'completed');
    }
    store.close();
    store = await LocalStore.open(filename);
    for (const s of store.listSessions()) indexSessionHistoryTurns(store, s, ['synthetic-credential']);
    const query = '你知道我今年已验收了多少项目吗';
    const hits = sessionHistoryCandidates(store, session, query, ['synthetic-credential']);
    assert.equal(hits.length, 2);
    assert.ok(hits.some(hit => hit.sourceId.startsWith('previous/')));
    assert.ok(hits.some(hit => hit.sourceId.startsWith('development/')), '应支持跨工作模式复用通用历史会话');
    assert.ok(hits.every(hit => !hit.sourceId.startsWith('other-project/') && !hit.sourceId.startsWith('imported/') && !hit.sourceId.startsWith('sensitive/')));
    const context = sessionHistoryContext(hits);
    assert.match(context, /2026 年验收项目共 16 个/);
    assert.match(context, /验收签字日期或验收收款时间在今年内/);
    assert.doesNotMatch(context, /15 个|synthetic-credential/);
    const settings = defaultPerformanceSettings();
    const request = { sessionId: session.id, workspaceId: session.id, query };
    const planner = new ContextRetrievalPlanner();
    const plan = planner.plan(request, hits, settings);
    const bundle = new ContextOptimizer().build({ requiredText: '', candidates: plan.candidates, budgetTokens: 6000 });
    assert.equal(bundle.stats.sourceCounts?.session_history, 2);
    assert.match(bundle.text, /2026 年验收项目共 16 个/);
    assert.doesNotMatch(JSON.stringify(store.listMemories()), /验收项目/);
    assert.equal(planner.plan(request, hits, { ...settings, contextSources: { ...settings.contextSources, session_history: false } }).candidates.length, 0);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test('项目收放、输入框尺寸和更新地址持久化；旧完成已读请求不能清除新完成标记', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-v062-'));
  const filename = path.join(root, 'agent.db'); let store = await LocalStore.open(filename);
  try {
    store.saveProject({ id: 'project', name: '项目', path: root, branch: 'main' });
    assert.equal(store.listProjects()[0].collapsed ?? true, true);
    store.setProjectCollapsed('project', false); store.renameProject('project', '改名');
    store.saveSession({ id: 'session', projectId: 'project', title: '完成会话', status: 'completed', workspacePath: root, branch: 'agent/test', model: '', createdAt: new Date().toISOString(), unreadCompletionId: 'new' });
    store.markSessionRead('session', 'old'); assert.equal(store.getSession('session')?.unreadCompletionId, 'new');
    store.saveLayout({ ...store.getLayout(), composerHeight: 240 });
    assert.throws(() => store.saveLayout({ ...store.getLayout(), composerHeight: 500 }), /尺寸/);
    store.saveUpdateUrl(updateFeed('https://updates.example.invalid/agent').url);
    store.close(); store = await LocalStore.open(filename);
    assert.equal(store.listProjects()[0].collapsed, false);
    assert.equal(store.getSession('session')?.unreadCompletionId, 'new');
    assert.equal(store.getLayout().composerHeight, 240);
    assert.equal(store.getUpdateUrl(), 'https://updates.example.invalid/agent/');
    store.markSessionRead('session', 'new'); store.close(); store = await LocalStore.open(filename);
    assert.equal(store.getSession('session')?.unreadCompletionId, undefined);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test('更新地址识别 GitHub 仓库及 HTTPS 清单目录，拒绝凭据与危险协议', () => {
  assert.deepEqual(updateFeed(DEFAULT_UPDATE_URL + '.git'), { url: DEFAULT_UPDATE_URL, feed: { provider: 'github', owner: 'zhuangxiaolong', repo: 'jg_agent' } });
  assert.deepEqual(updateFeed('https://updates.example.invalid/agent'), { url: 'https://updates.example.invalid/agent/', feed: { provider: 'generic', url: 'https://updates.example.invalid/agent/' } });
  for (const value of ['http://updates.example.invalid', 'file:///C:/test', 'https://name:password@example.invalid', 'https://example.invalid/?token=secret', 'https://github.com/owner/repo/releases']) assert.throws(() => updateFeed(value));
});
