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

test('同项目多个并发会话均直接复用项目主目录与当前分支，不再创建隔离 Worktree 与 agent 分支', async () => {
  const f = await setupFixture();
  try {
    const first = await allocateProjectSessionWorkspace({ git: f.connector, store: f.store, project: f.project, sessionId: 'sess-1' });
    assert.equal(first.isolated, false);
    assert.equal(sameWorkspacePath(first.workspacePath, f.project.path), true);
    assert.equal(first.branch, 'main');
    const session1: Session = { id: 'sess-1', projectId: f.project.id, title: 's1', workspacePath: first.workspacePath, branch: first.branch, baseBranch: first.baseBranch, status: 'idle', model: '', createdAt: new Date().toISOString() };
    f.sessions.push(session1);

    const second = await allocateProjectSessionWorkspace({ git: f.connector, store: f.store, project: f.project, sessionId: 'sess-2' });
    assert.equal(second.isolated, false);
    assert.equal(sameWorkspacePath(second.workspacePath, f.project.path), true);
    assert.equal(second.branch, 'main');
    assert.equal(second.baseBranch, 'main');
    const session2: Session = { id: 'sess-2', projectId: f.project.id, title: 's2', workspacePath: second.workspacePath, branch: second.branch, baseBranch: second.baseBranch, status: 'idle', model: '', createdAt: new Date().toISOString() };
    f.sessions.push(session2);

    assert.equal(isManagedWorktreeSession(session1, f.connector), false);
    assert.equal(isManagedWorktreeSession(session2, f.connector), false);
    const branches = await f.connector.listBranches(f.repo);
    assert.equal(branches.some(branch => branch.startsWith('agent/')), false);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test('即便传入不同基准分支，项目会话仍直接复用项目主目录且不创建隔离分支', async () => {
  const f = await setupFixture();
  try {
    await git(f.repo, ['checkout', '-b', 'feature/dev']);
    await writeFile(path.join(f.repo, 'feat.txt'), 'feature\n', 'utf8');
    await git(f.repo, ['add', '.']);
    await git(f.repo, ['commit', '-m', '功能分支']);
    await git(f.repo, ['checkout', 'main']);
    const project = await f.connector.register(f.repo);

    const allocated = await allocateProjectSessionWorkspace({ git: f.connector, store: f.store, project, sessionId: 'sess-branch', baseBranch: 'feature/dev' });
    assert.equal(allocated.isolated, false);
    assert.equal(sameWorkspacePath(allocated.workspacePath, f.project.path), true);
    assert.equal(allocated.branch, 'main');
    assert.equal(allocated.baseBranch, 'main');
    assert.equal(await git(f.repo, ['symbolic-ref', '--short', 'HEAD']), 'main');
    const branches = await f.connector.listBranches(f.repo);
    assert.equal(branches.includes('agent/sess-branch'), false);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test('历史遗留的隔离 Worktree 会话仍支持状态校验、合并与清理回收', async () => {
  const f = await setupFixture();
  try {
    const created = await f.connector.createWorkspace(f.project, 'sess-iso');
    const session2: Session = { id: 'sess-iso', projectId: f.project.id, title: 's2', workspacePath: created.path, branch: created.branch, baseBranch: created.baseBranch, status: 'idle', model: '', createdAt: new Date().toISOString() };
    assert.equal(isManagedWorktreeSession(session2, f.connector), true);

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

test('合并历史隔离分支存在代码冲突时自动中止并保持项目主目录干净', async () => {
  const f = await setupFixture();
  try {
    const created = await f.connector.createWorkspace(f.project, 'sess-conflict');
    const session2: Session = { id: 'sess-conflict', projectId: f.project.id, title: 's2', workspacePath: created.path, branch: created.branch, baseBranch: created.baseBranch, status: 'idle', model: '', createdAt: new Date().toISOString() };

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
