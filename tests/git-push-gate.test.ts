import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { GitConnector } from '../packages/git-connector/src';
import type { Project, Session } from '../packages/domain/src';
import { registerProjectGitIpc } from '../apps/desktop/src/main/ipc/project-git-ipc';
import type { MainIpcContext } from '../apps/desktop/src/main/ipc/context';
import { SessionGitService } from '../apps/desktop/src/main/session-git';
import { VerificationRunService } from '../apps/desktop/src/main/verification-service';

const exec = promisify(execFile);
const git = async (cwd: string, args: string[]) => (await exec('git', args, { cwd, windowsHide: true, encoding: 'utf8' })).stdout.trim();

async function createPushGateFixture(buildScript: string) {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-push-gate-'));
  const repo = path.join(root, 'repo');
  const remote = path.join(root, 'remote.git');
  const peer = path.join(root, 'peer');
  const dataRoot = path.join(root, 'data');
  await mkdir(repo, { recursive: true });
  await mkdir(path.join(root, 'workspaces'), { recursive: true });
  await mkdir(dataRoot, { recursive: true });

  await git(repo, ['init', '-b', 'main']);
  await git(repo, ['config', 'user.name', '推送门禁测试']);
  await git(repo, ['config', 'user.email', 'gate@example.invalid']);
  await git(repo, ['config', 'core.autocrlf', 'false']);
  await writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'push-gate-fixture', scripts: { build: buildScript } }, null, 2) + '\n');
  await writeFile(path.join(repo, 'app.txt'), 'baseline\n');
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-m', '基线提交']);
  await git(root, ['init', '--bare', '-b', 'main', remote]);
  await git(repo, ['remote', 'add', 'origin', remote]);
  await git(repo, ['push', '-u', 'origin', 'main']);

  await git(root, ['-c', 'core.autocrlf=false', 'clone', '-b', 'main', remote, peer]);
  await git(peer, ['config', 'user.name', '协作者']);
  await git(peer, ['config', 'user.email', 'peer@example.invalid']);
  await writeFile(path.join(peer, 'remote-peer.txt'), '远程新提交\n');
  await git(peer, ['add', '.']);
  await git(peer, ['commit', '-m', '远程分支前进']);
  await git(peer, ['push', 'origin', 'main']);

  const connector = new GitConnector(path.join(root, 'workspaces'));
  const project: Project = await connector.register(repo);
  const sessionGit = new SessionGitService(connector, path.join(dataRoot, 'session-git'));
  let session: Session & { projectId: string; branch: string } = {
    id: randomUUID(),
    projectId: project.id,
    title: '推送门禁测试会话',
    workspacePath: project.path,
    branch: 'main',
    status: 'idle',
    model: '',
    createdAt: new Date().toISOString(),
  };

  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const events: string[] = [];
  const verificationExecutions: unknown[] = [];
  const ctx = {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => { handlers.set(channel, handler); },
    getWindow: () => ({} as never),
    dataRoot,
    store: {
      listProjects: () => [project],
      getSession: (id: string) => id === session.id ? session : undefined,
      saveSession: (next: Session) => { session = next as Session & { projectId: string; branch: string }; },
      registerVerificationExecution: (record: unknown) => { verificationExecutions.push(record); },
    },
    settings: { assertCleanText: () => {} },
    git: connector,
    sessionGit,
    workspaceService: {},
    verificationService: new VerificationRunService(),
    activeVerifications: new Map(),
    verificationStarting: new Set(),
    clean: (text: string) => text,
    assertIdle: () => {},
    gitOperation: async <T>(action: () => Promise<T>) => action(),
    sessionById: () => session,
    projectDevelopmentSession: async () => session,
    sameWorkspacePath: (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase(),
    changedContents: async (s: Session) => sessionGit.prepareCommit(s),
    emit: (_id: string, _type: string, text: string) => { events.push(text); },
    publishVerification: () => {},
  } as unknown as MainIpcContext;

  registerProjectGitIpc(ctx);
  return { root, repo, remote, project, session, sessionGit, handlers, events, verificationExecutions };
}

test('git:push 先拉取远程代码并在构建通过后再推送到远端', async () => {
  const f = await createPushGateFixture('node -e "process.exit(0)"');
  try {
    await f.sessionGit.begin(f.session);
    await writeFile(path.join(f.repo, 'local-feature.txt'), '本地新功能\n');
    await f.sessionGit.finish(f.session);
    await f.sessionGit.commit(f.session, await f.sessionGit.prepare(f.session), { message: '本地功能提交' });

    const pushHandler = f.handlers.get('git:push')!;
    await pushHandler(f.session.id, 'origin');

    const localHead = await git(f.repo, ['rev-parse', 'HEAD']);
    const remoteHead = await git(f.remote, ['rev-parse', 'refs/heads/main']);
    assert.equal(remoteHead, localHead);
    assert.equal(await git(f.repo, ['rev-parse', 'refs/remotes/origin/main']), localHead);
    assert.equal(f.verificationExecutions.length, 1);
    assert.ok(f.events.some(item => item.includes('推送前已从 origin/main 拉取最新代码')));
    assert.ok(f.events.some(item => item.includes('推送前构建通过')));
    assert.ok(f.events.some(item => item.includes('已推送本会话提交到 origin/main')));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('git:push 在推送前构建失败时阻止推送到远端', async () => {
  const f = await createPushGateFixture('node -e "console.error(\'compile error\'); process.exit(1)"');
  try {
    const remoteBefore = await git(f.remote, ['rev-parse', 'refs/heads/main']);
    await f.sessionGit.begin(f.session);
    await writeFile(path.join(f.repo, 'broken.txt'), '会触发构建失败\n');
    await f.sessionGit.finish(f.session);
    await f.sessionGit.commit(f.session, await f.sessionGit.prepare(f.session), { message: '待验证提交' });

    const pushHandler = f.handlers.get('git:push')!;
    await assert.rejects(async () => { await pushHandler(f.session.id, 'origin'); }, /推送前构建未通过.*构建失败.*compile error/);

    const remoteAfter = await git(f.remote, ['rev-parse', 'refs/heads/main']);
    assert.equal(remoteAfter, remoteBefore);
    assert.equal(f.verificationExecutions.length, 1);
    assert.ok(f.events.some(item => item.includes('推送前已从 origin/main 拉取最新代码')));
    assert.ok(f.events.some(item => item.includes('推送前构建未通过')));
    assert.equal(f.events.some(item => item.includes('已推送本会话提交到')), false);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});
