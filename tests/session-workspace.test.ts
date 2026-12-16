import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { GitConnector } from '../packages/git-connector/src';
import type { Session } from '../packages/domain/src';
import { SessionGitService } from '../apps/desktop/src/main/session-git';
import { allocateProjectSessionWorkspace, assertCleanSessionWorktree, isManagedWorktreeSession, removeSessionWorktree, sameWorkspacePath } from '../apps/desktop/src/main/session-workspace';

const exec = promisify(execFile);
const git = async (cwd: string, args: string[]) => (await exec('git', args, { cwd, windowsHide: true, encoding: 'utf8' })).stdout.trim();

async function setupFixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-session-worktree-'));
  const repo = path.join(root, 'repo');
  const workspaces = path.join(root, 'workspaces');
  await mkdir(repo, { recursive: true });
  await mkdir(workspaces, { recursive: true });
  await git(repo, ['init', '-b', 'main']);
  await git(repo, ['config', 'user.name', 'Worktree 测试']);
  await git(repo, ['config', 'user.email', 'worktree@example.invalid']);
  await git(repo, ['config', 'core.autocrlf', 'false']);
  await writeFile(path.join(repo, 'app.txt'), 'baseline\n', 'utf8');
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-m', '初始化基线']);
  const connector = new GitConnector(workspaces);
  const project = await connector.register(repo);
  const sessions: Session[] = [];
  const store = { listSessions: () => sessions };
  const sessionGit = new SessionGitService(connector, path.join(root, 'ledger'));
  return { root, repo, connector, project, sessions, store, sessionGit };
}

test('同项目首个会话复用主目录，第二个并发会话自动派生独立 Worktree 且并发修改互不串味', async () => {
  const f = await setupFixture();
  try {
    const first = await allocateProjectSessionWorkspace({ git: f.connector, store: f.store, project: f.project, sessionId: 'sess-1' });
    assert.equal(first.isolated, false);
    assert.equal(sameWorkspacePath(first.workspacePath, f.project.path), true);
    assert.equal(first.branch, 'main');
    const session1: Session = { id: 'sess-1', projectId: f.project.id, title: 's1', workspacePath: first.workspacePath, branch: first.branch, baseBranch: first.baseBranch, status: 'idle', model: '', createdAt: new Date().toISOString() };
    f.sessions.push(session1);

    const second = await allocateProjectSessionWorkspace({ git: f.connector, store: f.store, project: f.project, sessionId: 'sess-2' });
    assert.equal(second.isolated, true);
    assert.equal(sameWorkspacePath(second.workspacePath, f.project.path), false);
    assert.equal(second.branch, 'agent/sess-2');
    assert.equal(second.baseBranch, 'main');
    const session2: Session = { id: 'sess-2', projectId: f.project.id, title: 's2', workspacePath: second.workspacePath, branch: second.branch, baseBranch: second.baseBranch, status: 'idle', model: '', createdAt: new Date().toISOString() };
    f.sessions.push(session2);

    assert.equal(isManagedWorktreeSession(session1, f.connector), false);
    assert.equal(isManagedWorktreeSession(session2, f.connector), true);

    await f.sessionGit.begin(session1);
    await f.sessionGit.begin(session2);
    await writeFile(path.join(session1.workspacePath, 's1.txt'), 'from-s1\n', 'utf8');
    await writeFile(path.join(session2.workspacePath, 's2.txt'), 'from-s2\n', 'utf8');
    await f.sessionGit.finish(session1);
    await f.sessionGit.finish(session2);

    assert.deepEqual((await f.sessionGit.prepare(session1)).diffs.map(d => d.path), ['s1.txt']);
    assert.deepEqual((await f.sessionGit.prepare(session2)).diffs.map(d => d.path), ['s2.txt']);
    assert.equal(existsSync(path.join(session1.workspacePath, 's2.txt')), false);
    assert.equal(existsSync(path.join(session2.workspacePath, 's1.txt')), false);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test('指定非当前基准分支时自动创建独立 Worktree，不改动主目录分支', async () => {
  const f = await setupFixture();
  try {
    await git(f.repo, ['checkout', '-b', 'feature/dev']);
    await writeFile(path.join(f.repo, 'feat.txt'), 'feature\n', 'utf8');
    await git(f.repo, ['add', '.']);
    await git(f.repo, ['commit', '-m', '功能分支']);
    await git(f.repo, ['checkout', 'main']);
    const project = await f.connector.register(f.repo);

    const allocated = await allocateProjectSessionWorkspace({ git: f.connector, store: f.store, project, sessionId: 'sess-branch', baseBranch: 'feature/dev' });
    assert.equal(allocated.isolated, true);
    assert.equal(allocated.branch, 'agent/sess-branch');
    assert.equal(allocated.baseBranch, 'feature/dev');
    assert.equal(await readFile(path.join(allocated.workspacePath, 'feat.txt'), 'utf8'), 'feature\n');
    assert.equal(await git(f.repo, ['symbolic-ref', '--short', 'HEAD']), 'main');
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test('隔离 Worktree 提交后可安全合并回项目主分支，冲突自动中止，清理会话同时回收 Worktree 与分支', async () => {
  const f = await setupFixture();
  try {
    const session1: Session = { id: 'sess-main', projectId: f.project.id, title: 's1', workspacePath: f.project.path, branch: 'main', baseBranch: 'main', status: 'idle', model: '', createdAt: new Date().toISOString() };
    f.sessions.push(session1);
    const allocated = await allocateProjectSessionWorkspace({ git: f.connector, store: f.store, project: f.project, sessionId: 'sess-iso' });
    const session2: Session = { id: 'sess-iso', projectId: f.project.id, title: 's2', workspacePath: allocated.workspacePath, branch: allocated.branch, baseBranch: allocated.baseBranch, status: 'idle', model: '', createdAt: new Date().toISOString() };

    await f.sessionGit.begin(session2);
    await writeFile(path.join(session2.workspacePath, 'iso.txt'), 'isolated-code\n', 'utf8');
    await f.sessionGit.finish(session2);
    await assert.rejects(assertCleanSessionWorktree(session2, f.connector), /未提交改动/);

    const prepared = await f.sessionGit.prepare(session2);
    const hash = await f.sessionGit.commit(session2, prepared, { message: '隔离分支提交' });
    assert.match(hash, /^[0-9a-f]{40}$/);

    const merged = await f.connector.mergeWorkspaceToProject(session2.workspacePath, f.project.path);
    assert.equal(merged.sourceBranch, 'agent/sess-iso');
    assert.equal(merged.targetBranch, 'main');
    assert.equal(merged.fastForward, true);
    assert.equal(merged.commitCount, 1);
    assert.equal(await readFile(path.join(f.repo, 'iso.txt'), 'utf8'), 'isolated-code\n');

    const removed = await removeSessionWorktree(session2, f.connector);
    assert.equal(removed, true);
    assert.equal(existsSync(session2.workspacePath), false);
    const branches = await f.connector.listBranches(f.repo);
    assert.equal(branches.includes('agent/sess-iso'), false);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test('合并隔离分支存在代码冲突时自动中止并保持项目主目录干净', async () => {
  const f = await setupFixture();
  try {
    const session1: Session = { id: 'sess-main', projectId: f.project.id, title: 's1', workspacePath: f.project.path, branch: 'main', baseBranch: 'main', status: 'idle', model: '', createdAt: new Date().toISOString() };
    f.sessions.push(session1);
    const allocated = await allocateProjectSessionWorkspace({ git: f.connector, store: f.store, project: f.project, sessionId: 'sess-conflict' });
    const session2: Session = { id: 'sess-conflict', projectId: f.project.id, title: 's2', workspacePath: allocated.workspacePath, branch: allocated.branch, baseBranch: allocated.baseBranch, status: 'idle', model: '', createdAt: new Date().toISOString() };

    await writeFile(path.join(f.repo, 'app.txt'), 'main-change\n', 'utf8');
    await git(f.repo, ['add', 'app.txt']);
    await git(f.repo, ['commit', '-m', '主分支修改']);

    await f.sessionGit.begin(session2);
    await writeFile(path.join(session2.workspacePath, 'app.txt'), 'iso-change\n', 'utf8');
    await f.sessionGit.finish(session2);
    await f.sessionGit.commit(session2, await f.sessionGit.prepare(session2), { message: '隔离分支冲突修改' });

    await assert.rejects(f.connector.mergeWorkspaceToProject(session2.workspacePath, f.project.path), /存在代码冲突，已中止合并/);
    assert.equal((await f.connector.projectState(f.project)).dirty, false);
    assert.equal(await readFile(path.join(f.repo, 'app.txt'), 'utf8'), 'main-change\n');
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
