import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GitConnector } from '../packages/git-connector/src';
import { SessionGitService, writeJsonFileSafely } from '../apps/desktop/src/main/session-git';
import type { Session } from '../packages/domain/src';

const exec = promisify(execFile);
const git = async (cwd: string, args: string[]) => (await exec('git', args, { cwd, windowsHide: true, encoding: 'utf8' })).stdout.trim();
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-session-git-'));
  const repo = path.join(root, '项目 A');
  await mkdir(repo);
  await git(repo, ['init', '-b', 'main']);
  await git(repo, ['config', 'user.name', '会话隔离测试']);
  await git(repo, ['config', 'user.email', 'test@example.invalid']);
  await git(repo, ['config', 'core.autocrlf', 'false']);
  const lines = Array.from({ length: 100 }, (_, i) => `原始第 ${i + 1} 行`);
  await writeFile(path.join(repo, '共同文件.txt'), lines.join('\n') + '\n');
  await writeFile(path.join(repo, '删除.txt'), '待删除\n');
  await git(repo, ['add', '.']); await git(repo, ['commit', '-m', '创建基线']);
  const connector = new GitConnector(path.join(root, 'workspaces'));
  await mkdir(path.join(root, 'workspaces'));
  const project = await connector.register(repo);
  const service = new SessionGitService(connector, path.join(root, 'ledger'));
  const session = (id: string): Session => ({ id, projectId: project.id, title: id, workspacePath: project.path, branch: 'main', status: 'idle', model: '', createdAt: new Date().toISOString() });
  return { root, repo, lines, connector, service, session };
}

test('没有归属记录的历史会话不会显示项目原有修改；同项目允许多个会话并发执行', async () => {
  const f = await fixture();
  try {
    await writeFile(path.join(f.repo, '原有.txt'), '原有修改');
    assert.deepEqual((await f.service.prepare(f.session('a'))).diffs, []);
    await f.service.begin(f.session('a'));
    await f.service.begin(f.session('b'));
    await f.service.finish(f.session('a'));
    await f.service.finish(f.session('b'));
    assert.deepEqual((await f.service.prepare(f.session('a'))).diffs, []);
    assert.deepEqual((await f.service.prepare(f.session('b'))).diffs, []);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('异常退出遗留活动快照时，新一轮会话会封存上一轮并继续执行', async () => {
  const f = await fixture();
  try {
    const session = f.session('crashed');
    await f.service.begin(session);
    await writeFile(path.join(f.repo, '异常退出后保留.txt'), '上一轮任务留下的文件\n');

    // 模拟进程在 begin 后直接退出，新的服务实例只能从账本恢复。
    const reopened = new SessionGitService(f.connector, path.join(f.root, 'ledger'));
    await reopened.begin(session);
    await writeFile(path.join(f.repo, '新一轮任务.txt'), '新任务修改\n');
    await reopened.finish(session);

    const prepared = await reopened.prepare(session);
    assert.deepEqual(prepared.diffs.map(file => file.path).sort(), ['异常退出后保留.txt', '新一轮任务.txt']);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('归属核验时 Git 元数据不可用会明确报错，恢复仓库后继续保留原修改', async () => {
  const f = await fixture();
  try {
    const session = f.session('git-unavailable');
    const metadata = path.join(f.repo, '.git');
    const backup = path.join(f.root, 'metadata');
    const changedFile = path.join(f.repo, '任务修改.txt');
    await f.service.begin(session);
    await writeFile(changedFile, '核验失败前的修改\n');

    await rename(metadata, backup);
    await assert.rejects(f.service.finish(session), /rev-parse.*无法识别为 Git 仓库/);
    assert.equal(await readFile(changedFile, 'utf8'), '核验失败前的修改\n');

    await rename(backup, metadata);
    await f.service.begin(session);
    await f.service.finish(session);
    assert.deepEqual((await f.service.prepare(session)).diffs.map(file => file.path), ['任务修改.txt']);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('会话修改的大文本文件仍展示差异，但标记超限以阻止不完整校验和提交', async () => {
  const f = await fixture();
  try {
    const filename = path.join(f.repo, '大型源码.cs');
    const prefix = `// ${'基线内容\n'.repeat(70000)}`;
    await writeFile(filename, `${prefix}旧值\n`);
    await git(f.repo, ['add', '大型源码.cs']); await git(f.repo, ['commit', '-m', '添加大文件基线']);
    const session = f.session('large-file');
    await f.service.begin(session);
    await writeFile(filename, `${prefix}新值\n`);
    await f.service.finish(session);

    const prepared = await f.service.prepare(session);
    assert.equal(prepared.diffs.length, 1);
    assert.equal(prepared.diffs[0].path, '大型源码.cs');
    assert.match(prepared.diffs[0].diff, /新值/);
    assert.equal(prepared.diffs[0].truncated, true);
    assert.equal(prepared.files.has('大型源码.cs'), false);
    await assert.rejects(
      f.connector.commitSessionChanges(f.repo, prepared, { message: '需要完整校验时应拦截', beforeCommit: async () => {} }, true),
      /没有可完整校验的本会话文本变更/,
    );
    const hash = await f.connector.commitSessionChanges(f.repo, prepared, { message: '允许提交超 512KiB 的大文本文件' }, true);
    assert.match(hash, /^[a-f0-9]{40,64}$/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('分会话采集新增、删除和修改；切换与重开后不混入其他会话或任务外修改', async () => {
  const f = await fixture();
  try {
    const a = f.session('a'), b = f.session('b');
    await writeFile(path.join(f.repo, '原有.txt'), '原有未跟踪');
    await f.service.begin(a);
    await writeFile(path.join(f.repo, 'A.txt'), 'A 会话新增');
    await rm(path.join(f.repo, '删除.txt'));
    await f.service.finish(a);
    await f.service.begin(b); await writeFile(path.join(f.repo, 'B.txt'), 'B 会话新增'); await f.service.finish(b);
    await writeFile(path.join(f.repo, '任务之外.txt'), '不属于任何任务');
    const reopened = new SessionGitService(f.connector, path.join(f.root, 'ledger'));
    assert.deepEqual((await reopened.prepare(a)).diffs.map(file => file.path).sort(), ['A.txt', '删除.txt'].sort());
    assert.deepEqual((await reopened.prepare(b)).diffs.map(file => file.path), ['B.txt']);
    assert.deepEqual((await reopened.prepare(f.session('unknown'))).diffs, []);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('任务执行中的原生文件修改可实时读取，保留原有暂存且不混入其他会话', async () => {
  const f = await fixture();
  try {
    const a = f.session('a'), b = f.session('b');
    await f.service.begin(b);
    await writeFile(path.join(f.repo, 'B.txt'), '其他会话代码');
    await f.service.finish(b);
    await writeFile(path.join(f.repo, '原有暂存.txt'), '任务外代码');
    await git(f.repo, ['add', '原有暂存.txt']);
    const before = await git(f.repo, ['diff', '--cached']);
    await f.service.begin(a);
    assert.deepEqual((await f.service.prepare(a)).diffs, []);
    await writeFile(path.join(f.repo, 'A.txt'), '执行中的第一版');
    assert.deepEqual((await f.service.prepare(a)).diffs.map(file => file.path), ['A.txt']);
    await writeFile(path.join(f.repo, 'A.txt'), '执行中的第二版');
    assert.match((await f.service.prepare(a)).diffs[0].diff, /执行中的第二版/);
    assert.deepEqual((await f.service.prepare(b)).diffs.map(file => file.path), ['B.txt']);
    assert.equal(await git(f.repo, ['diff', '--cached']), before);
    await f.service.finish(a);
    assert.match((await f.service.prepare(a)).diffs[0].diff, /执行中的第二版/);
    assert.equal(await git(f.repo, ['diff', '--cached']), before);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('同会话多轮修改合并净差异，重复结束通知不重复记账或释放其他会话任务', async () => {
  const f = await fixture();
  try {
    const a = f.session('a'), b = f.session('b');
    await f.service.begin(a); await writeFile(path.join(f.repo, 'A.txt'), '第一轮\n');
    await Promise.all([f.service.finish(a), f.service.finish(a)]);
    await f.service.begin(a); await writeFile(path.join(f.repo, 'A.txt'), '第二轮\n'); await f.service.finish(a);
    const prepared = await f.service.prepare(a);
    assert.equal(prepared.diffs.length, 1); assert.match(prepared.diffs[0].diff, /第二轮/); assert.doesNotMatch(prepared.diffs[0].diff, /第一轮/);
    await f.service.begin(b); await f.service.finish(a);
    await writeFile(path.join(f.repo, 'B.txt'), 'B 仍在执行\n');
    assert.deepEqual((await f.service.prepare(b)).diffs.map(file => file.path), ['B.txt']);
    await f.service.finish(b);
    const hash = await f.service.commit(a, await f.service.prepare(a), { message: '合并本会话多轮净修改' });
    assert.equal(await git(f.repo, ['show', `${hash}:A.txt`]), '第二轮');
    await f.service.remove(a, [f.repo]);
    assert.equal(await git(f.repo, ['for-each-ref', '--format=%(refname)', 'refs/jinggong/sessions/a/']), '');
    assert.equal(await readFile(path.join(f.repo, 'A.txt'), 'utf8'), '第二轮\n');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('仅提交本会话文件，保留项目无关已暂存内容、未跟踪文件和其他会话修改', async () => {
  const f = await fixture();
  try {
    const a = f.session('a'), b = f.session('b');
    await writeFile(path.join(f.repo, '原有暂存.txt'), '保留暂存');
    await git(f.repo, ['add', '原有暂存.txt']);
    const stagedBefore = await git(f.repo, ['diff', '--cached', '--binary']);
    await f.service.begin(a); await writeFile(path.join(f.repo, 'A.txt'), 'A 代码'); await f.service.finish(a);
    await f.service.begin(b); await writeFile(path.join(f.repo, 'B.txt'), 'B 代码'); await f.service.finish(b);
    const hash = await f.service.commit(a, await f.service.prepare(a), { message: '提交会话 A 代码' });
    assert.equal(await git(f.repo, ['show', `${hash}:A.txt`]), 'A 代码');
    assert.equal(await git(f.repo, ['diff', '--cached', '--binary']), stagedBefore);
    assert.equal(await git(f.repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', hash]), 'A.txt');
    assert.equal(await readFile(path.join(f.repo, 'B.txt'), 'utf8'), 'B 代码');
    assert.deepEqual((await f.service.prepare(a)).diffs, []);
    assert.deepEqual((await f.service.prepare(b)).diffs.map(file => file.path), ['B.txt']);
    assert.deepEqual((await f.service.state(a)).commits.map(commit => commit.hash), [hash]);
    assert.equal((await f.service.state(a)).dirty, false);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('开发模式允许用户主动提交敏感命名文件', async () => {
  const f = await fixture();
  try {
    const session = f.session('sensitive-names');
    await f.service.begin(session);
    await writeFile(path.join(f.repo, '.env'), 'APP_MODE=development\n');
    await f.service.finish(session);

    const hash = await f.service.commit(session, await f.service.prepare(session), { message: '提交开发配置文件' });
    assert.equal(await git(f.repo, ['show', `${hash}:.env`]), 'APP_MODE=development');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('提交并推送时可首次创建远程同名分支', async () => {
  const f = await fixture();
  try {
    const remote = path.join(f.root, 'remote.git');
    await git(f.root, ['init', '--bare', remote]);
    await git(f.repo, ['remote', 'add', 'origin', remote]);
    const session = f.session('first-push');
    await f.service.begin(session);
    await writeFile(path.join(f.repo, 'first-push.txt'), '首次发布\\n');
    await f.service.finish(session);
    const hash = await f.service.commit(session, await f.service.prepare(session), { message: '首次提交并推送' });
    await f.service.push(session, 'origin');
    assert.equal(await git(remote, ['rev-parse', 'refs/heads/main']), hash);
    assert.equal(await git(f.repo, ['rev-parse', 'refs/remotes/origin/main']), hash);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('同一文件已有修改时按补丁提交本会话独立行，原有修改保留且不进入提交', async () => {
  const f = await fixture();
  try {
    const a = f.session('a');
    const before = [...f.lines]; before[4] = '任务前已有的修改';
    await writeFile(path.join(f.repo, '共同文件.txt'), before.join('\n') + '\n');
    await f.service.begin(a);
    const after = [...before]; after[89] = '仅本会话修改';
    await writeFile(path.join(f.repo, '共同文件.txt'), after.join('\n') + '\n');
    await f.service.finish(a);
    const prepared = await f.service.prepare(a);
    assert.match(prepared.diffs[0].diff, /仅本会话修改/);
    assert.doesNotMatch(prepared.diffs[0].diff, /任务前已有的修改/);
    await assert.rejects(f.service.assertFile(a, '共同文件.txt'), /会话以外/);
    const hash = await f.service.commit(a, prepared, { message: '仅提交本会话独立行' });
    const content = await git(f.repo, ['show', `${hash}:共同文件.txt`]);
    assert.match(content, /仅本会话修改/); assert.doesNotMatch(content, /任务前已有的修改/);
    assert.equal(await readFile(path.join(f.repo, '共同文件.txt'), 'utf8'), after.join('\n') + '\n');
    assert.match(await git(f.repo, ['diff']), /任务前已有的修改/);
    assert.equal(await git(f.repo, ['diff', '--cached']), '');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('已撤回修改不允许以旧快照提交，失败时 HEAD 和真实暂存区不变', async () => {
  const f = await fixture();
  try {
    const a = f.session('a');
    await f.service.begin(a); await writeFile(path.join(f.repo, 'A.txt'), 'A 代码'); await f.service.finish(a);
    const prepared = await f.service.prepare(a), head = await git(f.repo, ['rev-parse', 'HEAD']);
    await rm(path.join(f.repo, 'A.txt'));
    await assert.rejects(f.service.commit(a, prepared, { message: '不应提交旧代码' }), /覆盖或撤回/);
    assert.equal(await git(f.repo, ['rev-parse', 'HEAD']), head);
    assert.equal(await git(f.repo, ['diff', '--cached']), '');
    await f.service.forgetFile(a, 'A.txt');
    assert.deepEqual((await f.service.prepare(a)).diffs, []);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('已有暂存内容与本会话同文件重叠时停止提交，不污染索引或分支', async () => {
  const f = await fixture();
  try {
    const a = f.session('a'), before = [...f.lines]; before[4] = '原有已暂存';
    await writeFile(path.join(f.repo, '共同文件.txt'), before.join('\n') + '\n');
    await git(f.repo, ['add', '共同文件.txt']);
    const cached = await git(f.repo, ['diff', '--cached']), head = await git(f.repo, ['rev-parse', 'HEAD']);
    await f.service.begin(a);
    before[89] = '本会话'; await writeFile(path.join(f.repo, '共同文件.txt'), before.join('\n') + '\n'); await f.service.finish(a);
    await assert.rejects(f.service.commit(a, await f.service.prepare(a), { message: '隔离提交' }), /已有暂存内容重叠/);
    assert.equal(await git(f.repo, ['rev-parse', 'HEAD']), head);
    assert.equal(await git(f.repo, ['diff', '--cached']), cached);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('本会话提交可以单独推送到本地远程，项目无关脏文件无需提交', async () => {
  const f = await fixture();
  try {
    const remote = path.join(f.root, 'remote.git'); await git(f.root, ['init', '--bare', remote]);
    await git(f.repo, ['remote', 'add', 'origin', remote]); await git(f.repo, ['push', '-u', 'origin', 'main']);
    const a = f.session('a');
    await writeFile(path.join(f.repo, '原有.txt'), '不可推送');
    await f.service.begin(a); await writeFile(path.join(f.repo, 'A.txt'), 'A 代码'); await f.service.finish(a);
    const hash = await f.service.commit(a, await f.service.prepare(a), { message: '会话独立提交' });
    await f.service.push(a, 'origin');
    assert.equal(await git(remote, ['rev-parse', 'main']), hash);
    assert.equal(await git(f.repo, ['rev-parse', 'refs/remotes/origin/main']), hash);
    assert.equal(await git(f.repo, ['rev-list', '--count', 'refs/remotes/origin/main..HEAD']), '0');
    assert.equal(await git(remote, ['ls-tree', '--name-only', 'main', '--', '原有.txt']), '');
    assert.equal(await readFile(path.join(f.repo, '原有.txt'), 'utf8'), '不可推送');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('待推送范围含另一会话提交时拒绝推送，远程保持原样', async () => {
  const f = await fixture();
  try {
    const remote = path.join(f.root, 'remote.git'); await git(f.root, ['init', '--bare', remote]);
    await git(f.repo, ['remote', 'add', 'origin', remote]); await git(f.repo, ['push', '-u', 'origin', 'main']);
    const remoteHead = await git(remote, ['rev-parse', 'main']);
    for (const id of ['b', 'a']) {
      const session = f.session(id); await f.service.begin(session); await writeFile(path.join(f.repo, `${id}.txt`), id); await f.service.finish(session);
      await f.service.commit(session, await f.service.prepare(session), { message: `提交会话 ${id}` });
    }
    await assert.rejects(f.service.push(f.session('a'), 'origin'), /其他会话或外部提交/);
    assert.equal(await git(remote, ['rev-parse', 'main']), remoteHead);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('依赖任务前未跟踪文件时可准备整文件提交，保留无关暂存及其他会话文件', async () => {
  const f = await fixture();
  try {
    const a = f.session('a');
    await writeFile(path.join(f.repo, '依赖.txt'), '任务前已有内容\n');
    await writeFile(path.join(f.repo, '无关.txt'), '不能进入提交\n');
    await git(f.repo, ['add', '无关.txt']);
    const cached = await git(f.repo, ['diff', '--cached']);
    await f.service.begin(a);
    await writeFile(path.join(f.repo, '依赖.txt'), '任务前已有内容\n本会话增加内容\n');
    await f.service.finish(a);
    await assert.rejects(f.service.prepare(a), /依赖任务前已有代码/);
    const prepared = await f.service.prepareCommit(a);
    assert.deepEqual(prepared.dependencyFiles, ['依赖.txt']);
    assert.deepEqual(await f.service.diff(a), prepared.diffs);
    const hash = await f.service.commit(a, prepared, { message: '连同依赖提交会话文件' });
    assert.equal(await git(f.repo, ['show', `${hash}:依赖.txt`]), '任务前已有内容\n本会话增加内容');
    assert.equal(await git(f.repo, ['-c', 'core.quotepath=false', 'show', '--format=', '--name-only', hash]), '依赖.txt');
    assert.equal(await git(f.repo, ['diff', '--cached']), cached);
    assert.equal((await f.service.state(a)).dirty, false);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('原有同文件修改重叠且已暂存时可连同已采集的依赖版本提交', async () => {
  const f = await fixture();
  try {
    const a = f.session('a');
    await writeFile(path.join(f.repo, '共同文件.txt'), '任务前已修改并暂存\n');
    await git(f.repo, ['add', '共同文件.txt']);
    await f.service.begin(a);
    await writeFile(path.join(f.repo, '共同文件.txt'), '本会话继续修改原有代码\n');
    await f.service.finish(a);
    const prepared = await f.service.prepareCommit(a);
    assert.deepEqual(prepared.dependencyFiles, ['共同文件.txt']);
    const hash = await f.service.commit(a, prepared, { message: '提交依赖原有代码的修复' });
    assert.equal(await git(f.repo, ['show', `${hash}:共同文件.txt`]), '本会话继续修改原有代码');
    assert.equal(await git(f.repo, ['diff', '--cached']), '');
    assert.equal(await git(f.repo, ['status', '--porcelain']), '');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('整文件依赖提交拒绝未知暂存版本及撤回后的旧快照，不丢失已有暂存和文件内容', async () => {
  const f = await fixture();
  try {
    const a = f.session('a');
    await writeFile(path.join(f.repo, '依赖.txt'), '原有依赖\n');
    await f.service.begin(a); await writeFile(path.join(f.repo, '依赖.txt'), '会话修复版本\n'); await f.service.finish(a);
    const prepared = await f.service.prepareCommit(a), head = await git(f.repo, ['rev-parse', 'HEAD']);
    await writeFile(path.join(f.repo, '依赖.txt'), '任务后独立暂存版本\n'); await git(f.repo, ['add', '依赖.txt']);
    await writeFile(path.join(f.repo, '依赖.txt'), '会话修复版本\n');
    const cached = await git(f.repo, ['diff', '--cached']);
    await assert.rejects(f.service.commit(a, prepared, { message: '不得覆盖未知暂存' }), /快照之外的暂存修改/);
    assert.equal(await git(f.repo, ['rev-parse', 'HEAD']), head);
    assert.equal(await git(f.repo, ['diff', '--cached']), cached);
    await writeFile(path.join(f.repo, '依赖.txt'), '修复已撤回\n');
    await assert.rejects(f.service.commit(a, prepared, { message: '不得提交旧快照' }), /覆盖或撤回/);
    assert.equal(await git(f.repo, ['rev-parse', 'HEAD']), head);
    assert.equal(await git(f.repo, ['diff', '--cached']), cached);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('远程分支前进时推送前自动拉取合并并保留无关未跟踪文件，随后可顺利推送', async () => {
  const f = await fixture();
  try {
    const remote = path.join(f.root, 'remote.git');
    const peer = path.join(f.root, 'peer');
    await git(f.root, ['init', '--bare', '-b', 'main', remote]);
    await git(f.repo, ['remote', 'add', 'origin', remote]);
    await git(f.repo, ['push', '-u', 'origin', 'main']);
    await git(f.root, ['-c', 'core.autocrlf=false', 'clone', '-b', 'main', remote, peer]);
    await git(peer, ['config', 'user.name', '协作者']);
    await git(peer, ['config', 'user.email', 'peer@example.invalid']);
    await writeFile(path.join(peer, '远程新文件.txt'), '协作者提交\n');
    await git(peer, ['add', '.']);
    await git(peer, ['commit', '-m', '协作者远程提交']);
    await git(peer, ['push', 'origin', 'main']);
    const remoteHead = await git(remote, ['rev-parse', 'refs/heads/main']);

    await writeFile(path.join(f.repo, '无关笔记.txt'), '本地未跟踪文件\n');
    const a = f.session('a');
    await f.service.begin(a);
    await writeFile(path.join(f.repo, 'A.txt'), '本会话代码\n');
    await f.service.finish(a);
    const localCommit = await f.service.commit(a, await f.service.prepare(a), { message: '本会话提交' });

    const pullResult = await f.service.pullBeforePush(a, 'origin');
    assert.equal(pullResult.pulled, true);
    assert.equal(pullResult.remoteHead, remoteHead);
    assert.ok(pullResult.mergedCommit);
    assert.equal(await readFile(path.join(f.repo, '远程新文件.txt'), 'utf8'), '协作者提交\n');
    assert.equal(await readFile(path.join(f.repo, '无关笔记.txt'), 'utf8'), '本地未跟踪文件\n');

    await f.service.push(a, 'origin');
    const pushedHead = await git(remote, ['rev-parse', 'refs/heads/main']);
    assert.equal(pushedHead, pullResult.mergedCommit);
    assert.equal(await git(f.repo, ['rev-parse', 'refs/remotes/origin/main']), pushedHead);
    assert.equal(await git(f.repo, ['rev-list', '--count', 'refs/remotes/origin/main..HEAD']), '0');
    assert.equal(await git(remote, ['show', `${localCommit}:A.txt`]), '本会话代码');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('远程分支与本会话提交同文件冲突时推送前拉取自动中止合并并保留原 HEAD', async () => {
  const f = await fixture();
  try {
    const remote = path.join(f.root, 'remote.git');
    const peer = path.join(f.root, 'peer');
    await git(f.root, ['init', '--bare', '-b', 'main', remote]);
    await git(f.repo, ['remote', 'add', 'origin', remote]);
    await git(f.repo, ['push', '-u', 'origin', 'main']);
    await git(f.root, ['-c', 'core.autocrlf=false', 'clone', '-b', 'main', remote, peer]);
    await git(peer, ['config', 'user.name', '协作者']);
    await git(peer, ['config', 'user.email', 'peer@example.invalid']);
    await writeFile(path.join(peer, '共同文件.txt'), '远程冲突修改\n');
    await git(peer, ['add', '.']);
    await git(peer, ['commit', '-m', '远程冲突提交']);
    await git(peer, ['push', 'origin', 'main']);

    const a = f.session('a');
    await f.service.begin(a);
    await writeFile(path.join(f.repo, '共同文件.txt'), '本地冲突修改\n');
    await f.service.finish(a);
    const localCommit = await f.service.commit(a, await f.service.prepare(a), { message: '本地冲突提交' });

    await assert.rejects(f.service.pullBeforePush(a, 'origin'), /冲突|中止合并/);
    assert.equal(await git(f.repo, ['rev-parse', 'HEAD']), localCommit);
    assert.equal(await git(f.repo, ['status', '--porcelain']), '');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('Windows 重命名触发 EPERM 时自动重试并在持续失败时回退覆写且清理临时文件', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-session-git-eperm-'));
  try {
    const target = path.join(root, 'ledger.json');
    await writeFile(target, '{"version":1,"old":true}', 'utf8');

    // 场景 1：前两次 rename 报 EPERM，第三次成功
    let transientAttempts = 0;
    await writeJsonFileSafely(target, '{"version":1,"step":1}', {
      delaysMs: [1, 1, 1],
      rename: (async (src: string, dst: string) => {
        transientAttempts += 1;
        if (transientAttempts <= 2) {
          const err = new Error('EPERM: operation not permitted') as NodeJS.ErrnoException;
          err.code = 'EPERM';
          throw err;
        }
        await rename(src, dst);
      }) as typeof rename,
    });
    assert.equal(transientAttempts, 3);
    assert.equal(await readFile(target, 'utf8'), '{"version":1,"step":1}');
    assert.deepEqual(await readdir(root), ['ledger.json']);

    // 场景 2：rename 持续报 EPERM，回退直接覆写目标文件并清理 .tmp
    let persistentAttempts = 0;
    await writeJsonFileSafely(target, '{"version":1,"step":2}', {
      delaysMs: [1, 1],
      rename: (async () => {
        persistentAttempts += 1;
        const err = new Error('EPERM: operation not permitted') as NodeJS.ErrnoException;
        err.code = 'EPERM';
        throw err;
      }) as typeof rename,
    });
    assert.equal(persistentAttempts, 3);
    assert.equal(await readFile(target, 'utf8'), '{"version":1,"step":2}');
    assert.deepEqual(await readdir(root), ['ledger.json']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
