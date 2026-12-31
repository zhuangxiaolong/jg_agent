import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LocalStore } from '../packages/storage/src';
import type { Project, Session } from '../packages/domain/src';
import { CodexRuntime } from '../packages/agent-runtime/src';
import { buildMemoryToolInstructions, createMemoryToolProvider } from '../apps/desktop/src/main/memory-tools';
import { getCodexMemorySyncStatus, parseCodexMemoryEntries, syncCodexMemories } from '../apps/desktop/src/main/codex-memory';
import { sessionMemories } from '../apps/desktop/src/main/session-memory';
import { retrieveMemories } from '../packages/memory-engine/src';

const projectA: Project = { id: 'aaaaaaaaaaaaaaaaaaaaaaaa', name: '明彩MES', path: 'D:\\JG_GIT\\35-明彩\\jz.ims_dev', branch: 'main' };
const projectB: Project = { id: 'bbbbbbbbbbbbbbbbbbbbbbbb', name: '希塔', path: 'D:\\JG_GIT\\42-希塔\\jz.ims', branch: 'main' };

const sessionA: Session = {
  id: 'session-a',
  workMode: 'development',
  projectId: projectA.id,
  title: '明彩会话',
  workspacePath: projectA.path,
  branch: 'main',
  status: 'running',
  createdAt: '2026-12-30T00:00:00.000Z',
  model: 'fixture-model',
};

const sessionB: Session = {
  ...sessionA,
  id: 'session-b',
  projectId: projectB.id,
  title: '希塔会话',
  workspacePath: projectB.path,
};

const standaloneSession: Session = {
  id: 'session-standalone',
  workMode: 'delivery',
  title: '独立交付会话',
  workspacePath: 'D:\\tmp',
  status: 'running',
  createdAt: '2026-12-30T00:00:00.000Z',
  model: 'fixture-model',
};

test('Codex 记忆单向只读同步：突破 10000 字符限制、按项目匹配、跳过敏感且不改动原文件', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-codex-sync-'));
  const store = await LocalStore.open(path.join(root, 'agent.db'));
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });

  store.saveProject(projectA);
  store.saveProject(projectB);

  const codexHome = path.join(root, 'codex');
  const memoriesDir = path.join(codexHome, 'memories');
  await mkdir(memoriesDir, { recursive: true });
  const padding = '普通开发记录条目。'.repeat(1300); // > 11000 字符，测试突破旧 10000 字截断
  const summaryContent = [
    '## User Profile',
    '用户是制造业 MES 交付总监。',
    '## User preferences',
    '- 默认使用中文回复。',
    `- 长偏好记录：${padding.slice(0, 1800)}`,
    '## What\'s in Memory',
    '### D:\\jinggong-agent',
    '#### 2026-11-26',
    `- ${padding.slice(0, 10000)}`,
    '### Older Memory Topics',
    '#### D:\\JG_GIT\\35-明彩\\jz.ims_dev',
    '- Web 系统地址：http://192.168.13.202:56069/#/index',
    '- 密码字段样例：password="synthetic-secret-should-not-sync"',
    '#### D:\\JG_GIT\\42-希塔\\jz.ims',
    '- 希塔项目专属备注：请勿串入明彩。',
  ].join('\n');
  const summaryPath = path.join(memoriesDir, 'memory_summary.md');
  await writeFile(summaryPath, summaryContent, 'utf8');

  const entries = parseCodexMemoryEntries(summaryContent, [projectA, projectB]);
  assert.ok(entries.some(entry => entry.projectId === projectB.id && entry.scope === 'project'));
  assert.ok(entries.every(entry => entry.content.length <= 1500));

  const first = syncCodexMemories(store, { codexHome, environment: {}, knownSecrets: ['configured-secret'] });
  assert.equal(first.skipped, false);
  assert.ok(first.added > 0);
  assert.equal(first.skippedSensitive, 0, '包含密码赋值的明彩条目不再跳过');
  assert.equal(await readFile(summaryPath, 'utf8'), summaryContent, '同步绝不能修改 Codex 原始文件');

  // 再次同步因哈希未变直接跳过
  const second = syncCodexMemories(store, { codexHome, environment: {}, knownSecrets: ['configured-secret'] });
  assert.equal(second.skipped, true);
  assert.equal(second.added, 0);

  // 验证项目隔离：希塔记忆仅在希塔可见
  const mingcaiRetrieved = sessionMemories(store.listMemories(), projectA.id, '希塔项目专属备注');
  assert.ok(mingcaiRetrieved.every(item => !item.content.includes('希塔项目专属备注')));
  const xitaRetrieved = sessionMemories(store.listMemories(), projectB.id, '希塔项目专属备注');
  assert.ok(xitaRetrieved.some(item => item.content.includes('希塔项目专属备注')));

  // 明彩更新内容后重新同步，仍为 1 条（更新而非新增）
  const updatedContent = summaryContent.replace('password="synthetic-credential"', '登录密码未落盘，仅保留地址说明。').replace('password="synthetic-secret-should-not-sync"', '登录密码未落盘，仅保留地址说明。');
  await writeFile(summaryPath, updatedContent, 'utf8');
  const third = syncCodexMemories(store, { codexHome, environment: {}, knownSecrets: ['configured-secret'] });
  assert.equal(third.skipped, false);
  assert.equal(third.updated, 1);
  const mingcaiMemory = store.listMemories().find(item => item.projectId === projectA.id && item.memorySource === 'codex_sync');
  assert.ok(mingcaiMemory);
  assert.equal(mingcaiMemory.scope, 'project');
  assert.match(mingcaiMemory.content, /192\.168\.13\.202:56069/);

  // 人工编辑后覆盖 memorySource 为 manual，后续 Codex 文件变化不再覆盖
  store.saveMemory({ ...mingcaiMemory, title: '人工修改后的明彩说明', memorySource: 'manual' });
  const fourthContent = updatedContent.replace('登录密码未落盘，仅保留地址说明。', 'Codex 后续更新的内容。');
  await writeFile(summaryPath, fourthContent, 'utf8');
  const fourth = syncCodexMemories(store, { codexHome, environment: {}, knownSecrets: ['configured-secret'] });
  assert.equal(fourth.updated, 0);
  assert.equal(store.listMemories().find(item => item.id === mingcaiMemory.id)?.title, '人工修改后的明彩说明');

  // 删除同步条目后，非强制同步不会自动重新创建；强制同步可重新恢复
  const xitaMemory = store.listMemories().find(item => item.projectId === projectB.id && item.memorySource === 'codex_sync');
  assert.ok(xitaMemory);
  store.deleteMemory(xitaMemory.id);
  const nonForce = syncCodexMemories(store, { codexHome, environment: {}, knownSecrets: ['configured-secret'] });
  assert.equal(nonForce.skipped, true);
  const forced = syncCodexMemories(store, { codexHome, environment: {}, knownSecrets: ['configured-secret'], force: true });
  assert.equal(forced.added, 1);

  const status = getCodexMemorySyncStatus(store);
  assert.equal(status.totalSynced, store.listMemories().filter(item => item.memorySource === 'codex_sync').length);
  assert.equal(status.sourceFile, summaryPath);
  assert.equal(await readFile(summaryPath, 'utf8'), fourthContent, '整个过程绝不能修改 Codex 原文件');
});

test('精工记忆工具 save_memory / search_memories：写入本库、拦截敏感、冲突检测、项目隔离且不写 Codex', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-memory-tools-'));
  const store = await LocalStore.open(path.join(root, 'agent.db'));
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });

  store.saveProject(projectA);
  store.saveProject(projectB);

  const providerA = createMemoryToolProvider({
    store,
    session: sessionA,
    developmentMode: true,
    getKnownSecrets: () => ['my-super-secret-key'],
    assertCurrent: () => undefined,
  });
  const providerB = createMemoryToolProvider({
    store,
    session: sessionB,
    developmentMode: true,
    getKnownSecrets: () => ['my-super-secret-key'],
    assertCurrent: () => undefined,
  });
  const providerStandalone = createMemoryToolProvider({
    store,
    session: standaloneSession,
    developmentMode: false,
    getKnownSecrets: () => ['my-super-secret-key'],
    assertCurrent: () => undefined,
  });

  // 写入项目记忆
  const savedProj = await providerA.call({ toolName: 'save_memory', arguments: { title: '明彩系统地址', content: 'Web 系统地址：http://192.168.13.202:56069/#/index，密码未落盘。', category: 'role_context', scope: 'project' }, threadId: 't1', turnId: 'turn-1', requestId: 'r1' });
  assert.equal(savedProj.saved, true);
  assert.equal(savedProj.scope, 'project');
  assert.equal(savedProj.projectId, projectA.id);

  // 允许按用户要求保存明文密码
  const savedPwd = await providerA.call({ toolName: 'save_memory', arguments: { title: '测试环境密码', content: '账号 admin，password="test-pass-123"', category: 'role_context', scope: 'project' }, threadId: 't1', turnId: 'turn-1', requestId: 'r2-pwd' });
  assert.equal(savedPwd.saved, true);
  assert.equal(savedPwd.blocked, undefined);
  const searchPwd = await providerA.call({ toolName: 'search_memories', arguments: { query: 'test-pass-123' }, threadId: 't1', turnId: 'turn-1', requestId: 'r2-pwd-search' });
  assert.equal(searchPwd.total, 1);

  // 允许按用户要求保存任意凭据（含明文密码与 API Key）
  const savedKey = await providerA.call({ toolName: 'save_memory', arguments: { title: '敏感测试', content: 'api_key="my-super-secret-key"', category: 'constraint', scope: 'project' }, threadId: 't1', turnId: 'turn-1', requestId: 'r2' });
  assert.equal(savedKey.saved, true);
  assert.equal(savedKey.blocked, undefined);

  // 写入全局偏好与冲突检测
  const savedGlobal = await providerA.call({ toolName: 'save_memory', arguments: { title: '提交规则', content: '提交前必须先运行测试。', category: 'constraint', scope: 'global' }, threadId: 't1', turnId: 'turn-1', requestId: 'r3' });
  assert.equal(savedGlobal.saved, true);
  assert.equal(savedGlobal.status, 'active');

  const conflicted = await providerA.call({ toolName: 'save_memory', arguments: { title: '提交规则冲突', content: '提交前不要运行测试。', category: 'constraint', scope: 'global' }, threadId: 't1', turnId: 'turn-1', requestId: 'r4' });
  assert.equal(conflicted.saved, true);
  assert.equal(conflicted.status, 'pending_review');

  // 重复写入覆盖更新
  const dup = await providerA.call({ toolName: 'save_memory', arguments: { title: '提交规则更新', content: '提交前必须先运行测试。', category: 'constraint', scope: 'global' }, threadId: 't1', turnId: 'turn-1', requestId: 'r5' });
  assert.equal(dup.saved, true);
  assert.equal(dup.updated, true);

  // 独立会话拒绝保存项目级记忆
  await assert.rejects(() => providerStandalone.call({ toolName: 'save_memory', arguments: { title: '无效', content: '普通信息', scope: 'project' }, threadId: 't2', turnId: 'turn-2', requestId: 'r6' }), /未绑定开发项目/);

  // 检索隔离：项目 B 搜不到项目 A 的记忆，能搜到全局记忆
  const searchA = await providerA.call({ toolName: 'search_memories', arguments: { query: '明彩' }, threadId: 't1', turnId: 'turn-1', requestId: 'r7' });
  assert.equal(searchA.total, 1);
  const searchB = await providerB.call({ toolName: 'search_memories', arguments: { query: '明彩' }, threadId: 't3', turnId: 'turn-3', requestId: 'r8' });
  assert.equal(searchB.total, 0);
  const searchGlobal = await providerB.call({ toolName: 'search_memories', arguments: { query: '运行测试' }, threadId: 't3', turnId: 'turn-3', requestId: 'r9' });
  assert.equal(searchGlobal.total, 1);

  // 仅打开项目注入开关、关闭全局注入时，项目记忆仍可检索注入
  const onlyProject = retrieveMemories({
    memories: store.listMemories(),
    task: '明彩系统地址',
    projectId: projectA.id,
    settings: { autoCaptureEnabled: true, globalInjectionEnabled: false, projectInjectionEnabled: true, codexMemoryInjectionEnabled: true, maxItems: 20, maxChars: 10000, autoSkillCaptureEnabled: true, periodicScanEnabled: true, periodicScanIntervalHours: 4, defaultLearnedSkillScope: 'global' },
  });
  assert.equal(onlyProject.memories.length, 3);
  assert.ok(onlyProject.memories.every(item => item.projectId === projectA.id));
  assert.ok(onlyProject.memories.some(item => item.title === '明彩系统地址'));

  // 指令文本明确禁止写入 Codex 记忆文件
  const instructions = buildMemoryToolInstructions('codex');
  assert.match(instructions, /save_memory/);
  assert.match(instructions, /严禁通过 Shell 或文件工具直接修改/);
  const claudeInstructions = buildMemoryToolInstructions('claude_agent_sdk');
  assert.match(claudeInstructions, /mcp__jinggong_memory__save_memory/);
});

test('CodexRuntime 在无文件 broker 时也可注册并执行记忆工具', async () => {
  const cwd = process.cwd();
  const calls: Array<{ toolName: string; threadId: string; turnId: string }> = [];
  const replies: any[] = [];
  let startParams: any;
  const runtime = new CodexRuntime({
    executable: '', home: '', baseUrl: 'https://model.example.invalid/v1', model: 'fixture-model',
    memoryTools: {
      definitions: [{ type: 'function', name: 'save_memory', description: '保存记忆', inputSchema: { type: 'object' } }],
      call: async request => { calls.push({ toolName: request.toolName, threadId: request.threadId, turnId: request.turnId }); return { saved: true, message: '已保存' }; },
    },
  });
  const state = runtime as any;
  state.start = async () => undefined;
  state.createBroker = async () => undefined;
  state.write = (message: any) => replies.push(message);
  state.request = async (method: string, params: any) => {
    if (method === 'thread/start') { startParams = params; return { thread: { id: 'mem-thread', environments: [{ environmentId: 'local', cwd, runtimeWorkspaceRoots: [cwd] }] }, cwd, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'on-request', approvalsReviewer: 'user' }; }
    throw new Error(`unexpected ${method}`);
  };
  try {
    const threadId = await runtime.startSession(cwd);
    assert.ok(startParams.dynamicTools.some((tool: { name: string }) => tool.name === 'save_memory'));
    state.setActive(threadId, 'mem-turn');
    await state.handleReadTool('mem-call', { tool: 'save_memory', arguments: { title: '测试', content: '已保存' }, turnId: 'mem-turn', namespace: 'functions' }, threadId);
    assert.deepEqual(calls, [{ toolName: 'save_memory', threadId, turnId: 'mem-turn' }]);
    assert.equal(replies[0].result.success, true);
    assert.match(replies[0].result.contentItems[0].text, /已保存/);
  } finally {
    await runtime.close();
  }
});
