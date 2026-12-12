import { dialog, shell } from 'electron';
import { existsSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { WorkspaceAccess, WorkspaceRepositoryRole } from '../../../../../packages/workspace/src';
import { appendJiraCommitUrl } from '../commit-message';
import { commitSchema, gitFileSchema, idSchema, projectIdSchema, projectNameSchema } from '../security';
import type { MainIpcContext } from './context';

const workspaceRoleSchema = z.enum(['frontend', 'backend', 'common', 'service', 'test', 'deployment', 'docs', 'other']);
const workspaceAccessSchema = z.enum(['read', 'write']);

export function registerProjectGitIpc(ctx: MainIpcContext): void {
  const {
    handle, getWindow, store, settings, git, sessionGit, workspaceService,
    assertIdle, gitOperation, sessionById, projectDevelopmentSession,
    sameWorkspacePath, changedContents, emit,
  } = ctx;

  handle('workspace:list', () => workspaceService.list());
  handle('workspace:create', async (input: unknown) => {
    assertIdle();
    const value = z.object({ name: z.string().trim().min(1).max(100), description: z.string().max(4000).optional(), system: z.string().max(100).optional(), instructions: z.string().max(20000).optional(), alias: z.string().max(64).optional(), role: workspaceRoleSchema.optional(), access: workspaceAccessSchema.optional() }).parse(input) as { name: string; description?: string; system?: string; instructions?: string; alias?: string; role?: WorkspaceRepositoryRole; access?: WorkspaceAccess };
    return workspaceService.create(value);
  });
  handle('workspace:add-repository', async (idValue: unknown, input: unknown) => {
    assertIdle();
    const id = idSchema.parse(idValue);
    const value = z.object({ alias: z.string().max(64).optional(), role: workspaceRoleSchema.optional(), access: workspaceAccessSchema.optional(), description: z.string().max(2000).optional() }).parse(input) as { alias?: string; role?: WorkspaceRepositoryRole; access?: WorkspaceAccess; description?: string };
    const selected = await dialog.showOpenDialog(getWindow(), { title: '选择要加入的 Git 仓库', properties: ['openDirectory'] });
    if (selected.canceled || !selected.filePaths[0]) return null;
    return workspaceService.addRepository(id, { ...value, selectedPath: selected.filePaths[0] });
  });
  handle('workspace:update', (idValue: unknown, input: unknown) => {
    assertIdle();
    return workspaceService.update(idSchema.parse(idValue), z.object({ name: z.string().trim().min(1).max(100), description: z.string().max(4000).optional(), system: z.string().max(100).optional(), instructions: z.string().max(20000).optional() }).parse(input));
  });
  handle('workspace:update-repository', (idValue: unknown, repositoryIdValue: unknown, input: unknown) => {
    assertIdle();
    return workspaceService.updateRepository(idSchema.parse(idValue), idSchema.parse(repositoryIdValue), z.object({ alias: z.string().trim().min(1).max(64), role: workspaceRoleSchema, access: workspaceAccessSchema, description: z.string().max(2000).optional() }).parse(input));
  });
  handle('workspace:set-primary', (idValue: unknown, repositoryIdValue: unknown) => {
    assertIdle();
    return workspaceService.setPrimaryRepository(idSchema.parse(idValue), idSchema.parse(repositoryIdValue));
  });
  handle('workspace:remove-repository', (idValue: unknown, repositoryIdValue: unknown) => {
    assertIdle();
    return workspaceService.removeRepository(idSchema.parse(idValue), idSchema.parse(repositoryIdValue));
  });
  handle('workspace:delete', (idValue: unknown) => {
    assertIdle();
    return workspaceService.delete(idSchema.parse(idValue));
  });
  handle('workspace:refresh-repository', (idValue: unknown, repositoryIdValue: unknown) => workspaceService.refreshRepository(idSchema.parse(idValue), idSchema.parse(repositoryIdValue)));

  handle('project:select', async () => {
    const selected = await dialog.showOpenDialog(getWindow(), { title: '选择本地 Git 项目根目录', properties: ['openDirectory'] });
    if (selected.canceled) return null;
    const registered = await git.register(selected.filePaths[0]);
    const existing = store.listProjects().find(item => item.id === registered.id);
    const project = { ...registered, name: existing?.name ?? registered.name, collapsed: existing?.collapsed ?? true };
    settings.assertCleanText(project.name + '\n' + project.path);
    store.saveProject(project);
    return project;
  });
  handle('project:branches', async (value: unknown) => {
    const id = projectIdSchema.parse(value);
    const project = store.listProjects().find(item => item.id === id);
    if (!project) throw new Error('项目未授权');
    return git.listBranches(project.path);
  });
  handle('project:rename', (value: unknown, nameValue: unknown) => {
    assertIdle();
    const id = projectIdSchema.parse(value), name = projectNameSchema.parse(nameValue);
    settings.assertCleanText(name);
    return store.renameProject(id, name);
  });
  handle('project:collapse', (value: unknown, collapsed: unknown) => {
    if (typeof collapsed !== 'boolean') throw new Error('项目收放状态无效');
    return store.setProjectCollapsed(projectIdSchema.parse(value), collapsed);
  });
  handle('project:delete', async (value: unknown) => {
    assertIdle();
    store.deleteProject(projectIdSchema.parse(value));
  });

  const sessionProject = (value: unknown) => {
    const session = sessionById(value);
    const project = store.listProjects().find(item => item.id === session.projectId);
    if (!project) throw new Error('该操作需要关联的本机项目');
    return { session, project };
  };
  const projectGitTarget = (value: unknown) => {
    if (typeof value === 'string') return sessionProject(value);
    const input = z.object({ projectId: projectIdSchema }).strict().parse(value);
    const project = store.listProjects().find(item => item.id === input.projectId);
    if (!project) throw new Error('项目未授权，请重新选择');
    return { session: undefined, project };
  };
  handle('git:state', async (value: unknown) => sessionGit.state(await projectDevelopmentSession(value)));
  handle('git:project-state', async (value: unknown) => git.projectState(projectGitTarget(value).project));
  handle('git:project-files', async (value: unknown) => git.files(projectGitTarget(value).project.path, true));
  handle('git:project-file-read', async (value: unknown, fileValue: unknown) => git.readFile(projectGitTarget(value).project.path, gitFileSchema.parse(fileValue), true));
  handle('git:project-file-open', async (value: unknown, fileValue: unknown) => {
    const { project } = projectGitTarget(value);
    const file = gitFileSchema.parse(fileValue);
    const filename = await git.pathForFile(project.path, file, true);
    const stat = await lstat(filename).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('只能打开项目中的普通文件');
    const error = await shell.openPath(filename);
    if (error) throw new Error(`无法打开文件：${error}`);
  });
  handle('git:project-file-reveal', async (value: unknown, fileValue: unknown) => {
    const { project } = projectGitTarget(value);
    const file = gitFileSchema.parse(fileValue);
    const filename = await git.pathForFile(project.path, file, true);
    if (existsSync(filename)) shell.showItemInFolder(filename);
    else {
      let directory = path.dirname(filename);
      while (!existsSync(directory) && !sameWorkspacePath(directory, project.path)) directory = path.dirname(directory);
      const error = await shell.openPath(directory);
      if (error) throw new Error('无法使用资源管理器打开文件所在目录');
    }
  });
  const projectGitOperation = (operation: 'fetch' | 'pull' | 'push', value: unknown, remoteValue: unknown) => gitOperation(async () => {
    const { session, project } = projectGitTarget(value);
    if (typeof remoteValue !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(remoteValue)) throw new Error('无效远程名称');
    const remote = remoteValue;
    const state = await git.projectState(project);
    if (!state.remotes.includes(remote)) throw new Error('所选 Git 远程不存在');
    if (operation !== 'fetch' && state.branch === '(detached)') throw new Error('项目处于分离 HEAD 状态，请先切换到本地分支');
    if (operation !== 'fetch' && state.dirty) throw new Error('请先提交或整理项目仓库变更，再拉取或推送项目分支');
    const label = operation === 'fetch' ? '获取' : operation === 'pull' ? '拉取' : '推送';
    if (operation === 'push') {
      const confirmation = await dialog.showMessageBox(getWindow(), {
        type: 'question', title: `确认${label}项目代码`,
        message: `${label}项目“${project.name}”的当前分支？`,
        detail: `项目目录：${project.path}\n项目当前分支：${state.branch}\n远程：${remote}/${state.branch}\n\n推送项目当前同名分支，不强制覆盖远程提交。`,
        buttons: ['取消', `确认${label}`], defaultId: 0, cancelId: 0,
      });
      if (confirmation.response !== 1) throw new Error(`已取消项目${label}`);
    }
    const latestBinding = projectGitTarget(value);
    if (latestBinding.project.id !== project.id || latestBinding.project.path !== project.path) throw new Error('确认期间会话关联项目已变化，请重新检查');
    const latest = await git.projectState(latestBinding.project);
    if (latest.branch !== state.branch || latest.commits[0]?.hash !== state.commits[0]?.hash || !latest.remotes.includes(remote) || (operation !== 'fetch' && latest.dirty)) throw new Error('确认期间项目分支、HEAD 或工作区已变化，请重新检查');
    if (operation === 'fetch') await git.fetchProject(latestBinding.project, remote);
    else if (operation === 'pull') await git.pullProject(latestBinding.project, remote);
    else await git.pushProject(latestBinding.project, remote);
    const currentProject = await git.register(project.path);
    store.saveProject({ ...latestBinding.project, branch: currentProject.branch });
    if (session) emit(session.id, 'tool', `已${label}项目 ${project.name} 的${operation === 'fetch' ? `远程 ${remote} 分支信息` : `分支 ${state.branch}（${remote}）`}`);
  });
  handle('git:project-fetch', (value: unknown, remote: unknown) => projectGitOperation('fetch', value, remote));
  handle('git:project-pull', (value: unknown, remote: unknown) => projectGitOperation('pull', value, remote));
  handle('git:project-push', (value: unknown, remote: unknown) => projectGitOperation('push', value, remote));
  handle('git:message', async (value: unknown) => {
    const session = await projectDevelopmentSession(value);
    const message = appendJiraCommitUrl(await git.generateCommitMessage(session.workspacePath, await sessionGit.diff(session), true), session.jiraIssue);
    settings.assertCleanText(message);
    return message;
  });
  handle('git:commit', (value: unknown, input: unknown) => gitOperation(async () => {
    const session = await projectDevelopmentSession(value);
    const options = commitSchema.parse(input);
    const message = appendJiraCommitUrl(options.message, session.jiraIssue ?? (options.jiraUrl ? { url: options.jiraUrl } : undefined));
    settings.assertCleanText(message + '\n' + (options.authorName ?? '') + '\n' + (options.authorEmail ?? ''));
    const initial = await changedContents(session);
    if (!initial.diffs.length) throw new Error('当前没有需要提交的代码变更');
    const latest = await changedContents(session);
    if (latest.head !== initial.head || latest.tree !== initial.tree || JSON.stringify(latest.diffs) !== JSON.stringify(initial.diffs) || JSON.stringify(latest.dependencyFiles) !== JSON.stringify(initial.dependencyFiles)) throw new Error('提交前文件已变化，请重新检查后提交');
    const hash = await sessionGit.commit(session, latest, { message, authorName: options.authorName, authorEmail: options.authorEmail });
    emit(session.id, 'tool', `已提交 ${hash.slice(0, 12)}：${message}`);
    return hash;
  }));
  handle('git:push', (value: unknown, remote: unknown) => gitOperation(async () => {
    const session = await projectDevelopmentSession(value);
    if (typeof remote !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(remote)) throw new Error('无效远程名称');
    const state = await sessionGit.state(session);
    if (!state.remotes.includes(remote)) throw new Error('所选 Git 远程不存在');
    if (state.dirty) throw new Error('请先检查并提交本会话变更，再推送');
    await sessionGit.push(session, remote);
    emit(session.id, 'tool', `已推送本会话提交到 ${remote}/${state.branch}`);
  }));
  handle('git:pull', (value: unknown, remote: unknown) => gitOperation(async () => {
    const session = await projectDevelopmentSession(value);
    if (typeof remote !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(remote)) throw new Error('无效远程名称');
    const state = await git.state(session.workspacePath, true);
    if (!state.remotes.includes(remote)) throw new Error('所选 Git 远程不存在');
    if (state.dirty) throw new Error('请先提交或整理工作区变更，再拉取分支');
    await git.pull(session.workspacePath, remote, true);
    const latest = store.getSession(session.id)!;
    store.saveSession({ ...latest, runtimeThreadId: undefined, runtimeCapabilitiesVersion: undefined });
    emit(session.id, 'tool', `已从 ${remote}/${state.branch} 拉取当前分支`);
  }));
  handle('git:file-stage', (value: unknown, fileValue: unknown) => gitOperation(async () => {
    const session = await projectDevelopmentSession(value);
    const file = gitFileSchema.parse(fileValue);
    await sessionGit.assertFile(session, file);
    await git.stage(session.workspacePath, file, true);
    emit(session.id, 'tool', `已暂存文件：${file}`);
  }));
  handle('git:file-unstage', (value: unknown, fileValue: unknown) => gitOperation(async () => {
    const session = await projectDevelopmentSession(value);
    const file = gitFileSchema.parse(fileValue);
    await sessionGit.assertFile(session, file);
    await git.unstage(session.workspacePath, file, true);
    emit(session.id, 'tool', `已取消暂存文件：${file}`);
  }));
  handle('git:file-discard', (value: unknown, fileValue: unknown) => gitOperation(async () => {
    const session = await projectDevelopmentSession(value);
    const file = gitFileSchema.parse(fileValue);
    await sessionGit.assertFile(session, file);
    const confirmation = await dialog.showMessageBox(getWindow(), { type: 'warning', title: '撤销文件变更', message: `确认撤销“${file}”的全部未提交修改？`, detail: '已修改文件将恢复到当前会话分支 HEAD；未跟踪文件将被删除。此操作不可在精工Agent中恢复。', buttons: ['取消', '确认撤销'], defaultId: 0, cancelId: 0 });
    if (confirmation.response !== 1) throw new Error('已取消撤销');
    await git.discard(session.workspacePath, file, true);
    await sessionGit.forgetFile(session, file);
    emit(session.id, 'tool', `已撤销文件变更：${file}`);
  }));
  handle('git:file-open', async (value: unknown, fileValue: unknown) => {
    const session = await projectDevelopmentSession(value);
    const file = gitFileSchema.parse(fileValue);
    const opened = await shell.openPath(await git.filePath(session.workspacePath, file, true));
    if (opened) throw new Error(`无法打开文件：${opened}`);
  });
}
