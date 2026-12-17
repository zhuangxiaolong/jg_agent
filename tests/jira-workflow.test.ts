import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type { AgentEvent, Session } from '../packages/domain/src';
import { GitConnector } from '../packages/git-connector/src';
import { JiraConnector } from '../packages/jira-connector/src';
import { JiraTestImages, jiraAttachmentPathsSchema, jiraAttachmentSourcesSchema, sessionMarkdownFiles, sessionTestResult } from '../apps/desktop/src/main/jira-workflow';
import { SessionGitService } from '../apps/desktop/src/main/session-git';
import { LocalStore } from '../packages/storage/src';

const execFileAsync = promisify(execFile);

test('拖入附件只接受有限数量的本机绝对文件路径', () => {
  const filename = path.join(tmpdir(), '中文报告.md');
  assert.deepEqual(jiraAttachmentPathsSchema.parse([filename]), [filename]);
  assert.equal(jiraAttachmentPathsSchema.parse(Array(20).fill(filename)).length, 20);
  for (const value of [[], [null], [''], ['relative.md'], ['https://example.invalid/report.md'], [filename + '\0.md'], Array(21).fill(filename)]) {
    assert.equal(jiraAttachmentPathsSchema.safeParse(value).success, false);
  }
});

test('测试结果支持剪贴板图片与文件载荷', async () => {
  const png = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF1sAAAAASUVORK5CYII=', 'base64'));
  assert.equal(jiraAttachmentSourcesSchema.safeParse([{ kind: 'clipboard', name: '粘贴截图.png', mimeType: 'image/png', bytes: png }]).success, true);
  const manager = new JiraTestImages();
  const images = await manager.add([{ kind: 'clipboard', name: '粘贴截图.png', mimeType: 'image/png', bytes: png }, { kind: 'clipboard', name: '测试结果.txt', mimeType: 'text/plain', bytes: Uint8Array.from(Buffer.from('构建通过')) }]);
  assert.equal(images[0].name, '粘贴截图.png');
  assert.match(images[0].preview!, /^data:image\/png;base64,/);
  assert.equal(images[1].name, '测试结果.txt');
  assert.equal(images[1].preview, undefined);
});

test('真实HTTP混合上传图片、MD和二进制附件，流转失败后重试复用附件，评论和状态同一请求', async () => {
  const requests: { method: string; path: string; body: string; bytes: Buffer }[] = []; let rejectTransition = true;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const bytes = Buffer.concat(chunks), body = bytes.toString(), pathname = new URL(request.url!, 'http://localhost').pathname;
    requests.push({ method: request.method!, path: pathname, body, bytes });
    const json = (value: unknown, status = 200) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(value)); };
    if (request.method === 'GET') return json({ transitions: [{ id: '101', name: '提交测试', to: { name: '待测试' } }] });
    if (pathname.endsWith('attachments')) { assert.equal(request.headers['x-atlassian-token'], 'no-check'); return json([{ id: '1', filename: /filename="([^"]+)"/.exec(body)![1] }]); }
    if (pathname.endsWith('transitions') && rejectTransition) return json({ errors: { resolution: '请选择解决结果' } }, 400);
    response.writeHead(204); response.end();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-jira-flow-')), filename = path.join(root, 'test.png');
  await writeFile(filename, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF1sAAAAASUVORK5CYII=', 'base64'));
  const markdown = '# 测试报告\n- 结论：本地合成验证通过。\n', binary = Buffer.from([0, 1, 255, 13, 10, 128]);
  await writeFile(path.join(root, '测试报告.MD'), markdown); await writeFile(path.join(root, 'data.custom'), binary);
  const connector = new JiraConnector({ baseUrl: `http://127.0.0.1:${(server.address() as any).port}`, account: 'fixture', password: 'synthetic-only' });
  const manager = new JiraTestImages(), images = await manager.add([filename, path.join(root, '测试报告.MD'), path.join(root, 'data.custom')]);
  assert.match(images[0].preview!, /^data:image\/png;base64,/); assert.equal(images[1].preview, undefined); assert.equal(images[2].preview, undefined);
  const input = { key: 'TEST-1', transitionId: '101', comment: '测试：真实合成接口失败用例', imageIds: images.map(item => item.id), assignee: { id: 'tester', displayName: '测试人员', field: 'name' as const } };
  try {
    await assert.rejects(manager.submit(connector, 'scope', input), /附件 test.png 已上传.*经办人已设为.*状态流转未确认成功.*resolution.*请选择解决结果/);
    const uploads = requests.filter(item => item.path.endsWith('attachments'));
    assert.equal(uploads.length, 3);
    assert.match(uploads[1].body, /Content-Type: text\/markdown/); assert.ok(uploads[1].body.includes(markdown));
    assert.match(uploads[2].body, /Content-Type: application\/octet-stream/); assert.ok(uploads[2].bytes.includes(binary));
    rejectTransition = false;
    assert.match(await manager.submit(connector, 'scope', input), /任务已流转至“待测试”/);
    assert.equal(requests.filter(item => item.path.endsWith('attachments')).length, 3, '同任务重试不重复上传已有附件');
    const payload = JSON.parse(requests.filter(item => item.method === 'POST' && item.path.endsWith('transitions')).at(-1)!.body);
    assert.equal(payload.transition.id, '101'); assert.match(payload.update.comment[0].add.body, /真实合成接口失败用例[\s\S]*\[\^test.png\]/);
    assert.match(payload.update.comment[0].add.body, /\[\^测试报告.MD\]/); assert.match(payload.update.comment[0].add.body, /\[\^data.custom\]/);
    await assert.rejects(manager.submit(connector, 'scope', input), /附件已失效/);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('普通附件保留数量和大小限制，伪造图片仍拒绝，目录不可作为附件', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-jira-attachments-'));
  try {
    const manager = new JiraTestImages(), filename = path.join(root, '报告.md');
    await writeFile(filename, '# 普通 MD 附件');
    await assert.rejects(manager.add(Array(21).fill(filename)), /最多选择 20 个附件/);
    await assert.rejects(manager.add([root]), /普通文件/);
    const fake = path.join(root, 'fake.png'); await writeFile(fake, '不是图片');
    await assert.rejects(manager.add([fake]));
    const large = path.join(root, 'large.md'); await writeFile(large, Buffer.alloc(8 * 1024 * 1024 + 1));
    await assert.rejects(manager.add([large]), /8 MiB/);
    assert.equal((await manager.add([filename]))[0].name, '报告.md');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Jira 自动带入仅识别当前会话变更中的 Markdown 文件与图片，不混入仓库历史 MD', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-jira-session-markdown-'));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF1sAAAAASUVORK5CYII=', 'base64');
  const session: Session = { id: randomUUID(), title: '测试报告', workspacePath: root, status: 'completed', model: '', createdAt: new Date().toISOString() };
  try {
    const report = path.join(root, '测试报告.MD'), frontend = path.join(root, '前端对接.md'), shot = path.join(root, '测试截图.png'), txt = path.join(root, '说明.txt'), old = path.join(root, '历史报告.md');
    await writeFile(report, '# 测试结果\n构建通过');
    await writeFile(frontend, '# 前端对接\n接口调用示例');
    await writeFile(shot, png);
    await writeFile(txt, '普通文本');
    await writeFile(old, '不在会话创建后修改的历史文件');
    await utimes(old, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    if (process.platform !== 'win32') await symlink(report, path.join(root, '链接.md'));

    const files = await sessionMarkdownFiles(session);
    assert.deepEqual(files.map(filename => path.basename(filename)).sort(), ['前端对接.md', '测试截图.png', '测试报告.MD'].sort());

    const manager = new JiraTestImages();
    const added = await manager.addSessionMarkdown(session);
    assert.deepEqual(added.map(file => file.name).sort(), ['前端对接.md', '测试截图.png', '测试报告.MD'].sort());
    const addedShot = added.find(file => file.name === '测试截图.png')!;
    assert.match(addedShot.preview!, /^data:image\/png;base64,/);
    assert.equal(addedShot.canReveal, true);
    assert.equal(await manager.resolveOpenPath(addedShot.id), path.resolve(shot));
    assert.equal(await manager.resolveRevealPath(addedShot.id), path.resolve(shot));

    // 重复点击“带入最新测试结果”时，未变更的会话 MD/图片仍能被识别并返回（便于前端移除后重新带入）
    const repeated = await manager.addSessionMarkdown(session);
    assert.deepEqual(repeated.map(file => file.name).sort(), ['前端对接.md', '测试截图.png', '测试报告.MD'].sort());

    // 子目录（如 Doc/）中的 MD 文件也会被自动识别，且忽略 bin/obj 等构建目录
    await mkdir(path.join(root, 'Doc'), { recursive: true });
    await mkdir(path.join(root, 'bin'), { recursive: true });
    await writeFile(path.join(root, 'Doc', 'LJMES-359接口测试报告.md'), '# 接口测试报告');
    await writeFile(path.join(root, 'bin', 'ignore.md'), '# 构建输出应忽略');
    const nested = await sessionMarkdownFiles(session);
    assert.ok(nested.some(file => path.basename(file) === 'LJMES-359接口测试报告.md'));
    assert.ok(!nested.some(file => path.basename(file) === 'ignore.md'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Git 仓库与 SessionGit 归属下仅带入当前会话产生的 MD 与图片，排除仓库既有 MD 文件', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-jira-git-artifacts-'));
  const repo = path.join(root, 'repo');
  const sessionGitDir = path.join(root, 'session-git');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF1sAAAAASUVORK5CYII=', 'base64');
  try {
    await mkdir(repo, { recursive: true });
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo, windowsHide: true });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repo, windowsHide: true });
    await execFileAsync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo, windowsHide: true });
    await writeFile(path.join(repo, 'README.md'), '# 历史项目文档');
    await writeFile(path.join(repo, 'CD-535_旧任务.md'), '# 旧任务文档');
    await execFileAsync('git', ['add', '.'], { cwd: repo, windowsHide: true });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo, windowsHide: true });

    // 模拟在会话创建之前就存在的无关未跟踪 MD（例如其他会话遗留）
    await writeFile(path.join(repo, '其他会话遗留.md'), '# 不应带入');
    const session: Session = { id: randomUUID(), projectId: 'proj-1', title: 'CD-567', workspacePath: repo, branch: 'main', status: 'completed', model: '', createdAt: new Date().toISOString() };
    // 模拟 worktree 检出后既有已跟踪文件 mtime 更新到会话创建时间之后
    const future = new Date(Date.now() + 2000);
    await utimes(path.join(repo, 'README.md'), future, future);
    await utimes(path.join(repo, 'CD-535_旧任务.md'), future, future);

    // 1) 无 SessionGit 记录时，Git 仓库仍排除未修改的既有已跟踪 MD
    await writeFile(path.join(repo, 'CD-567_接口文档.md'), '# 本会话接口文档');
    await writeFile(path.join(repo, 'CD-567_截图.png'), png);
    const withoutService = await sessionMarkdownFiles(session);
    assert.ok(withoutService.some(file => path.basename(file) === 'CD-567_接口文档.md'));
    assert.ok(withoutService.some(file => path.basename(file) === 'CD-567_截图.png'));
    assert.ok(!withoutService.some(file => path.basename(file) === 'README.md'));
    assert.ok(!withoutService.some(file => path.basename(file) === 'CD-535_旧任务.md'));

    // 2) 有 SessionGit 归属记录时，只带入本会话区间内修改/新增的 MD 与图片，连其他会话遗留未跟踪文件也排除
    const workspacesDir = path.join(root, 'workspaces');
    await mkdir(workspacesDir, { recursive: true });
    const git = new GitConnector(workspacesDir);
    const sessionGit = new SessionGitService(git, sessionGitDir);
    const trackedSession: Session = { ...session, id: randomUUID() };
    await sessionGit.begin(trackedSession);
    await writeFile(path.join(repo, 'CD-567_仅本会话.md'), '# 仅本会话');
    await writeFile(path.join(repo, 'CD-567_仅本会话.png'), png);
    await sessionGit.finish(trackedSession);

    const withService = await sessionMarkdownFiles(trackedSession, { sessionGit });
    assert.deepEqual(withService.map(file => path.basename(file)).sort(), ['CD-567_仅本会话.md', 'CD-567_仅本会话.png'].sort());
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('剪贴板附件支持临时文件打开查看，右键定位文件夹返回清晰提示', async () => {
  const png = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF1sAAAAASUVORK5CYII=', 'base64'));
  const manager = new JiraTestImages();
  const [item] = await manager.add([{ kind: 'clipboard', name: '剪贴板截图.png', mimeType: 'image/png', bytes: png }]);
  assert.equal(item.canReveal, undefined);
  const tempPath = await manager.resolveOpenPath(item.id);
  assert.ok(tempPath.endsWith('剪贴板截图.png'));
  await assert.rejects(manager.resolveRevealPath(item.id), /剪贴板/);
});

test('自动带入50字内摘要限定最新一轮，不复制工具日志或声称测试通过', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-test-records-')), store = await LocalStore.open(path.join(root, 'store.db'));
  const id = randomUUID(), now = new Date().toISOString();
  try {
    store.saveProject({ id: 'project', name: '测试项目', path: 'D:\\fixture', branch: 'main' });
    store.saveSession({ id, projectId: 'project', title: '测试任务', workspacePath: 'D:\\fixture-worktree', branch: 'agent/test', status: 'running', model: '', createdAt: now, jiraIssue: { id: '1', key: 'TEST-1', summary: '测试', description: '', status: '进行中', issueType: '任务', url: 'https://jira.example.invalid/browse/TEST-1', fetchedAt: now, attachments: [] } });
    for (const [type, text] of [['user', '旧任务'], ['message', '旧轮结果不应带入'], ['user', '本轮任务'], ['delta', '本轮结果'], ['tool', '执行命令完成：dotnet build\n退出码：0\nBuild succeeded.']] as const) store.appendEvent({ id: randomUUID(), sessionId: id, type, text, createdAt: now });
    const result = sessionTestResult(store, 'TEST-1');
    assert.equal(result.sessionId, id);
    assert.ok(result.testResult.includes('本轮结果')); assert.ok(!result.testResult.includes('Build succeeded')); assert.ok(!result.testResult.includes('旧轮结果')); assert.ok(result.testResult.includes('会话未完成，记录待核验'));
    assert.ok(Array.from(result.testResult).length <= 50);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test('会话摘要保留最终验证结论和限制，所有自动内容不超过50个字符', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-jira-summary-')), store = await LocalStore.open(path.join(root, 'store.db'));
  const id = randomUUID(), now = new Date().toISOString();
  const session: Session = { id, title: '测试摘要', workspacePath: root, status: 'completed', model: '', createdAt: now, jiraIssue: { id: '1', key: 'TEST-1', summary: '测试', description: '', status: '进行中', issueType: '任务', url: 'https://jira.example.invalid/browse/TEST-1', fetchedAt: now, attachments: [] } };
  const cases: { name: string; status?: Session['status']; events: [AgentEvent['type'], string][]; expected: RegExp; excluded?: RegExp }[] = [
    { name: '长回复优先保留测试失败，不带Markdown和代码块', events: [['message', '# 已完成修改\n' + '实现细节。'.repeat(100) + '\n## 测试结果\n- **构建通过**；**测试失败：2项断言不符。**\n```text\n机密日志\n```']], expected: /测试失败：2项断言不符/, excluded: /实现细节|机密日志|[#*`]/ },
    { name: '长句不截掉后半句未执行的限制', events: [['message', '构建通过，' + '相关情况说明'.repeat(25) + '，测试未执行：环境缺少数据库。']], expected: /测试未执行/, excluded: /相关情况说明/ },
    { name: '构建通过不能掩盖测试受阻', events: [['message', '构建通过。\n测试受阻：缺少运行环境。']], expected: /测试受阻/ },
    { name: '限制句未重复测试关键词时仍保留未执行', events: [['message', '构建通过。\n未执行接口冒烟：缺少数据库。']], expected: /未执行接口冒烟/, excluded: /构建通过/ },
    { name: '超长命令末尾的未执行不会被截断', events: [['message', '测试命令 dotnet test D:/very/long/project/path/ProductionManagement/IMES.ProductionManagement.Domain.Tests.csproj 未执行：缺少数据库。']], expected: /未执行：缺少数据库/, excluded: /D:\// },
    { name: '明确标记未核验，模型自述不升级为已验证通过', events: [['message', '构建通过，测试通过。']], expected: /^会话摘要（待核验）：构建通过，测试通过。$/ },
    { name: '最终重测结论覆盖本轮早期失败', events: [['message', '测试失败：旧错误。'], ['tool', '命令执行完成：npm test\n退出码：0'], ['message', '测试通过：12项。']], expected: /测试通过：12项/, excluded: /旧错误|测试失败/ },
    { name: '流式回复无换行拼接且跳过应用追加核验消息', events: [['delta', '构建通过；测'], ['delta', '试未'], ['delta', '执行。'], ['status', 'completed'], ['message', '### 代码变更已核验\n工作区检测到2个文件变更。\n构建、测试：无法判定。']], expected: /测试未执行/, excluded: /工作区|文件变更|无法判定/ },
    { name: '最后的流式回复优先于之前完整消息', events: [['message', '准备执行测试。'], ['tool', '命令执行完成'], ['delta', '测试'], ['delta', '失败：1项。']], expected: /测试失败：1项/, excluded: /准备执行/ },
    { name: '没有实际回复时不把工具日志作为测试结论', events: [['tool', '命令执行完成：npm test\n退出码：0\n通过'.repeat(1000)]], expected: /暂无测试结论/, excluded: /退出码|命令执行|通过/ },
    { name: '会话失败保留状态提示', status: 'failed', events: [['message', '测试未执行。']], expected: /^会话失败，记录待核验：测试未执行/ },
    { name: '会话中断保留状态提示', status: 'interrupted', events: [['message', '验证未完成。']], expected: /^会话中断，记录待核验/ },
    { name: 'Unicode截断不拆开表情代理对', events: [['message', '已修复' + '😀'.repeat(100)]], expected: /…$/ },
    { name: '没有本轮回复时不复用上一轮结果', events: [], expected: /暂无测试结论/, excluded: /旧轮结果/ },
    { name: 'Markdown链接仅保留可读结论', events: [['message', '- [测试失败：接口超时](file:///D:/fixture/test-results/report.md)']], expected: /测试失败：接口超时/, excluded: /file:|fixture|\[|\]/ },
  ];
  try {
    for (const item of cases) await t.test(item.name, () => {
      store.saveSession({ ...session, status: item.status ?? 'completed' });
      store.appendEvent({ id: randomUUID(), sessionId: id, type: 'user', text: item.name, createdAt: now });
      for (const [type, text] of item.events) store.appendEvent({ id: randomUUID(), sessionId: id, type, text, createdAt: now });
      const { testResult, sessionId } = sessionTestResult(store, 'TEST-1');
      assert.equal(sessionId, id); assert.match(testResult, item.expected);
      if (item.excluded) assert.doesNotMatch(testResult, item.excluded);
      assert.ok(Array.from(testResult).length <= 50, testResult);
      assert.doesNotMatch(testResult, /[\r\n]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    });
    const missing = sessionTestResult(store, 'TEST-2');
    assert.equal(missing.sessionId, undefined); assert.match(missing.testResult, /暂无关联会话/);
    assert.ok(Array.from(missing.testResult).length <= 50);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});
