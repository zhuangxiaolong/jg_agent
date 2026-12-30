import { dialog, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { taskContentHash } from '../../../../../packages/agent-orchestrator/src';
import type { Project, Session } from '../../../../../packages/domain/src';
import { discoverGitRepositories, evaluateFdeGuardrail, type WorkspaceAccess, type WorkspaceRepositoryRole } from '../../../../../packages/workspace/src';
import { auditMes5PackageFiles, buildRealTestReportMarkdown, evaluateDatabaseSqlGuard, inspectMes5BuildOutput, validateRealTestReport, type TestEvidenceReportInput } from '../../../../../packages/verification/src';
import { generateThreeDocsFromSurvey } from '../../../../../packages/delivery/src';
import { appendJiraCommitUrl } from '../commit-message';
import { commitSchema, gitFileSchema, idSchema, projectIdSchema, projectNameSchema } from '../security';
import { verificationProfile } from '../verification-service';
import { isManagedWorktreeSession } from '../session-workspace';
import type { MainIpcContext } from './context';

const workspaceRoleSchema = z.enum(['frontend', 'backend', 'common', 'service', 'test', 'deployment', 'docs', 'other']);
const workspaceAccessSchema = z.enum(['read', 'write']);

/** 从构建验证日志中提取关键错误摘要，避免用户只看到退出码无法定位原因。 */
async function summarizeBuildFailure(evidenceDirectory: string): Promise<string> {
  const parts: string[] = [];
  for (const name of ['stderr.log', 'stdout.log']) {
    const text = await readFile(path.join(evidenceDirectory, name), 'utf8').catch(() => '');
    if (text.trim()) parts.push(text);
  }
  if (!parts.length) return '';
  const lines = parts.join('\n').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const errorLines: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    if (!/(?:^|[:\s])(?:error(?:\s+[A-Z]+\d+)?\s*:|MSB\d+:|CS\d+:|TS\d+:|ERR!)/i.test(line)) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    errorLines.push(line);
    if (errorLines.length >= 2) break;
  }
  const selected = errorLines.length ? errorLines.join('；') : lines.slice(-2).join('；');
  return selected.length > 260 ? `${selected.slice(0, 259)}…` : selected;
}

export function registerProjectGitIpc(ctx: MainIpcContext): void {
  const {
    handle, getWindow, dataRoot, store, settings, git, sessionGit, workspaceService,
    verificationService, activeVerifications, verificationStarting,
    clean, assertIdle, gitOperation, sessionById, projectDevelopmentSession,
    sameWorkspacePath, changedContents, emit, publishVerification,
  } = ctx;

  const verifyBuildBeforePush = async (project: Pick<Project, 'id' | 'name'>, workspacePath: string, branch: string, session?: Session): Promise<void> => {
    if (activeVerifications.size || verificationStarting.size) throw new Error('当前已有验证任务正在执行，请等待结束后再推送');
    let profile: Awaited<ReturnType<typeof verificationProfile>>;
    try {
      profile = await verificationProfile('build', workspacePath);
    } catch (error) {
      throw new Error(`推送前构建验证未通过：${clean(error instanceof Error ? error.message : String(error))}`);
    }
    const sessionId = session?.id ?? randomUUID();
    const runId = randomUUID();
    const controller = new AbortController();
    const promise = verificationService.execute({
      runId, projectId: project.id, projectName: project.name, sessionId,
      workspacePath, evidenceRoot: path.join(dataRoot, 'verification'),
      runType: profile.runType, executable: profile.executable, args: profile.args,
      branch, ...(session?.jiraIssue?.key ? { jiraIssueKey: session.jiraIssue.key } : {}),
      timeoutMs: profile.timeoutMs, signal: controller.signal, environment: profile.environment,
    });
    if (session) {
      activeVerifications.set(session.id, { runId, controller, promise });
      publishVerification({ runId, sessionId: session.id, state: 'started', processStatus: 'running' });
      emit(session.id, 'tool', `推送前正在执行构建验证：${profile.executable} ${profile.args.join(' ')}`);
    }
    try {
      const result = await promise;
      if (session) {
        store.registerVerificationExecution({
          runId: result.record.runId, sessionId: result.record.sessionId, projectId: project.id, kind: 'build_log',
          recordHash: taskContentHash(result.record), manifestHash: taskContentHash(result.manifest), createdAt: new Date().toISOString(),
        });
        publishVerification({ runId, sessionId: session.id, state: 'completed', status: result.record.status, processStatus: result.record.processStatus, exitCode: result.record.exitCode });
      }
      if (result.record.status !== 'passed') {
        const detail = result.record.status === 'failed' ? clean(await summarizeBuildFailure(result.evidenceDirectory)) : '';
        const reason = result.record.status === 'failed'
          ? `构建失败（退出码 ${result.record.exitCode ?? '未知'}）${detail ? `：${detail}` : ''}`
          : result.record.processStatus === 'timed_out'
            ? '构建超时'
            : result.record.processStatus === 'cancelled'
              ? '构建已取消'
              : result.record.exitCode === 0 && result.record.fingerprintBefore !== result.record.fingerprintAfter
                ? '构建过程中工作区文件发生变化，无法确认构建一致性'
                : `构建未确认通过（${result.record.status}）`;
        if (session) emit(session.id, 'tool', `推送前构建未通过：${reason}，已取消推送`);
        throw new Error(`推送前构建未通过：${reason}，已取消推送。请修复后重试`);
      }
      if (session) emit(session.id, 'tool', `推送前构建通过（耗时 ${result.record.durationMs} ms）`);
    } catch (error) {
      if (session && !(error instanceof Error && error.message.startsWith('推送前构建未通过：'))) {
        publishVerification({ runId, sessionId: session.id, state: 'completed', status: 'indeterminate', processStatus: 'launch_failed', exitCode: null });
      }
      throw error;
    } finally {
      if (session) {
        const current = activeVerifications.get(session.id);
        if (current?.runId === runId) activeVerifications.delete(session.id);
      }
    }
  };

  handle('workspace:list', () => workspaceService.list());
  handle('workspace:discover-repositories', async (input?: unknown) => {
    const options = z.object({
      rootPath: z.string().trim().min(1).max(1000).optional(),
      workspaceId: idSchema.optional(),
    }).optional().parse(input);
    let targetPath = options?.rootPath;
    if (!targetPath) {
      const selected = await dialog.showOpenDialog(getWindow(), {
        title: '选择多仓库工作区根目录（自动扫描 Git 仓库）',
        properties: ['openDirectory'],
      });
      if (selected.canceled || !selected.filePaths[0]) return null;
      targetPath = selected.filePaths[0];
    }
    const existingPaths = options?.workspaceId
      ? workspaceService.getById(options.workspaceId).repositories.map(item => item.rootPath)
      : [];
    return discoverGitRepositories(targetPath, { existingPaths });
  });
  handle('workspace:create', async (input: unknown) => {
    const repoSelectionSchema = z.object({
      selectedPath: z.string().trim().min(1).max(1000),
      alias: z.string().max(64).optional(),
      role: workspaceRoleSchema.optional(),
      access: workspaceAccessSchema.optional(),
      description: z.string().max(2000).optional(),
    });
    const value = z.object({
      name: z.string().trim().min(1).max(100),
      description: z.string().max(4000).optional(),
      system: z.string().max(100).optional(),
      instructions: z.string().max(20000).optional(),
      alias: z.string().max(64).optional(),
      role: workspaceRoleSchema.optional(),
      access: workspaceAccessSchema.optional(),
      repositories: z.array(repoSelectionSchema).max(100).optional(),
    }).parse(input) as {
      name: string;
      description?: string;
      system?: string;
      instructions?: string;
      alias?: string;
      role?: WorkspaceRepositoryRole;
      access?: WorkspaceAccess;
      repositories?: Array<{ selectedPath: string; alias?: string; role?: WorkspaceRepositoryRole; access?: WorkspaceAccess; description?: string }>;
    };
    return workspaceService.create(value);
  });
  handle('workspace:add-repositories', async (idValue: unknown, reposValue: unknown) => {
    const id = idSchema.parse(idValue);
    const repositories = z.array(z.object({
      selectedPath: z.string().trim().min(1).max(1000),
      alias: z.string().max(64).optional(),
      role: workspaceRoleSchema.optional(),
      access: workspaceAccessSchema.optional(),
      description: z.string().max(2000).optional(),
    })).min(1).max(100).parse(reposValue) as Array<{ selectedPath: string; alias?: string; role?: WorkspaceRepositoryRole; access?: WorkspaceAccess; description?: string }>;
    return workspaceService.addRepositories(id, repositories);
  });
  handle('workspace:add-repository', async (idValue: unknown, input: unknown) => {
    const id = idSchema.parse(idValue);
    const value = z.object({ alias: z.string().max(64).optional(), role: workspaceRoleSchema.optional(), access: workspaceAccessSchema.optional(), description: z.string().max(2000).optional() }).parse(input) as { alias?: string; role?: WorkspaceRepositoryRole; access?: WorkspaceAccess; description?: string };
    const selected = await dialog.showOpenDialog(getWindow(), { title: '选择要加入的 Git 仓库', properties: ['openDirectory'] });
    if (selected.canceled || !selected.filePaths[0]) return null;
    return workspaceService.addRepository(id, { ...value, selectedPath: selected.filePaths[0] });
  });
  handle('workspace:update', (idValue: unknown, input: unknown) => {
    return workspaceService.update(idSchema.parse(idValue), z.object({ name: z.string().trim().min(1).max(100), description: z.string().max(4000).optional(), system: z.string().max(100).optional(), instructions: z.string().max(20000).optional() }).parse(input));
  });
  handle('workspace:update-repository', (idValue: unknown, repositoryIdValue: unknown, input: unknown) => {
    return workspaceService.updateRepository(idSchema.parse(idValue), idSchema.parse(repositoryIdValue), z.object({ alias: z.string().trim().min(1).max(64), role: workspaceRoleSchema, access: workspaceAccessSchema, description: z.string().max(2000).optional() }).parse(input));
  });
  handle('workspace:set-primary', (idValue: unknown, repositoryIdValue: unknown) => {
    return workspaceService.setPrimaryRepository(idSchema.parse(idValue), idSchema.parse(repositoryIdValue));
  });
  handle('workspace:remove-repository', (idValue: unknown, repositoryIdValue: unknown) => {
    return workspaceService.removeRepository(idSchema.parse(idValue), idSchema.parse(repositoryIdValue));
  });
  handle('workspace:delete', (idValue: unknown) => {
    return workspaceService.delete(idSchema.parse(idValue));
  });
  handle('workspace:refresh-repository', (idValue: unknown, repositoryIdValue: unknown) => workspaceService.refreshRepository(idSchema.parse(idValue), idSchema.parse(repositoryIdValue)));
  const workspaceRepo = (workspaceIdValue: unknown, repositoryIdValue: unknown) => {
    const workspace = workspaceService.getById(idSchema.parse(workspaceIdValue));
    const repository = workspace.repositories.find(item => item.id === idSchema.parse(repositoryIdValue));
    if (!repository) throw new Error('仓库不属于此工作区');
    return { workspace, repository };
  };
  handle('workspace:git-state', async (workspaceIdValue: unknown, repositoryIdValue: unknown) => {
    const { repository } = workspaceRepo(workspaceIdValue, repositoryIdValue);
    return git.state(repository.rootPath, true);
  });
  handle('workspace:git-diff', async (workspaceIdValue: unknown, repositoryIdValue: unknown) => {
    const { repository } = workspaceRepo(workspaceIdValue, repositoryIdValue);
    return git.diff(repository.rootPath, true);
  });
  handle('workspace:git-files', async (workspaceIdValue: unknown, repositoryIdValue: unknown) => {
    const { repository } = workspaceRepo(workspaceIdValue, repositoryIdValue);
    return git.files(repository.rootPath, true);
  });
  handle('workspace:git-file-read', async (workspaceIdValue: unknown, repositoryIdValue: unknown, fileValue: unknown) => {
    const { repository } = workspaceRepo(workspaceIdValue, repositoryIdValue);
    return git.readFile(repository.rootPath, gitFileSchema.parse(fileValue), true);
  });
  handle('workspace:git-stage', (workspaceIdValue: unknown, repositoryIdValue: unknown, fileValue: unknown) => gitOperation(async () => {
    const { repository } = workspaceRepo(workspaceIdValue, repositoryIdValue);
    if (repository.access !== 'write') throw new Error('该仓库为只读模式，请在工作区设置中开启写入权限');
    await git.stage(repository.rootPath, gitFileSchema.parse(fileValue), true);
  }));
  handle('workspace:git-unstage', (workspaceIdValue: unknown, repositoryIdValue: unknown, fileValue: unknown) => gitOperation(async () => {
    const { repository } = workspaceRepo(workspaceIdValue, repositoryIdValue);
    if (repository.access !== 'write') throw new Error('该仓库为只读模式，请在工作区设置中开启写入权限');
    await git.unstage(repository.rootPath, gitFileSchema.parse(fileValue), true);
  }));
  handle('workspace:git-discard', (workspaceIdValue: unknown, repositoryIdValue: unknown, fileValue: unknown) => gitOperation(async () => {
    const { repository } = workspaceRepo(workspaceIdValue, repositoryIdValue);
    if (repository.access !== 'write') throw new Error('该仓库为只读模式，请在工作区设置中开启写入权限');
    const file = gitFileSchema.parse(fileValue);
    const confirmation = await dialog.showMessageBox(getWindow(), { type: 'warning', title: '撤销文件变更', message: `确认撤销仓库“${repository.alias}”中“${file}”的未提交修改？`, detail: '已修改文件将恢复到当前分支 HEAD；未跟踪文件将被删除。', buttons: ['取消', '确认撤销'], defaultId: 0, cancelId: 0 });
    if (confirmation.response !== 1) throw new Error('已取消撤销');
    await git.discard(repository.rootPath, file, true);
  }));
  handle('workspace:git-discard-all', (workspaceIdValue: unknown, repositoryIdValue: unknown) => gitOperation(async () => {
    const { repository } = workspaceRepo(workspaceIdValue, repositoryIdValue);
    if (repository.access !== 'write') throw new Error('该仓库为只读模式，请在工作区设置中开启写入权限');
    const diffs = await git.diff(repository.rootPath, true);
    if (!diffs.length) return 0;
    const confirmation = await dialog.showMessageBox(getWindow(), { type: 'warning', title: '一键撤销全部变更', message: `确认撤销仓库“${repository.alias}”中的全部 ${diffs.length} 个未提交修改？`, detail: '所有已修改文件将恢复到当前分支 HEAD，所有未跟踪文件将被删除。此操作不可在精工Agent中恢复。', buttons: ['取消', '确认全部撤销'], defaultId: 0, cancelId: 0 });
    if (confirmation.response !== 1) throw new Error('已取消全部撤销');
    for (const diff of diffs) {
      await git.discard(repository.rootPath, diff.path, true);
    }
    return diffs.length;
  }));
  handle('workspace:git-commit', (workspaceIdValue: unknown, repositoryIdValue: unknown, messageValue: unknown) => gitOperation(async () => {
    const { repository } = workspaceRepo(workspaceIdValue, repositoryIdValue);
    if (repository.access !== 'write') throw new Error('该仓库为只读模式，请在工作区设置中开启写入权限');
    const commitMsg = z.string().trim().min(1).max(2000).parse(messageValue);
    settings.assertCleanText(commitMsg);
    const diffs = await git.diff(repository.rootPath, true);
    if (!diffs.length) throw new Error('当前仓库没有需要提交的代码变更');
    return git.commit(repository.rootPath, { message: commitMsg, files: diffs.map(d => d.path) });
  }));
  handle('workspace:git-pull', (workspaceIdValue: unknown, repositoryIdValue: unknown, remoteValue: unknown) => gitOperation(async () => {
    const { repository } = workspaceRepo(workspaceIdValue, repositoryIdValue);
    const remote = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/).parse(remoteValue || 'origin');
    const state = await git.state(repository.rootPath, true);
    if (state.dirty) throw new Error('请先提交或整理当前仓库变更，再拉取代码');
    await git.pull(repository.rootPath, remote, true);
  }));
  handle('workspace:git-push', (workspaceIdValue: unknown, repositoryIdValue: unknown, remoteValue: unknown) => gitOperation(async () => {
    const { repository } = workspaceRepo(workspaceIdValue, repositoryIdValue);
    if (repository.access !== 'write') throw new Error('该仓库为只读模式，请在工作区设置中开启写入权限');
    const remote = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/).parse(remoteValue || 'origin');
    const state = await git.state(repository.rootPath, true);
    if (/^(?:main|master|prod|production)$/i.test(state.branch)) {
      throw new Error(`FDE 分支保护：禁止直接推送主分支 ${state.branch}，请切到功能/交付分支后推送评审`);
    }
    if (state.dirty) throw new Error('请先提交当前仓库变更，再推送');
    await git.push(repository.rootPath, remote, true);
  }));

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
  const targetWorkspacePath = (value: unknown) => {
    const target = projectGitTarget(value);
    return target.session?.workspacePath ?? target.project.path;
  };
  handle('git:state', async (value: unknown) => sessionGit.state(await projectDevelopmentSession(value)));
  handle('git:project-state', async (value: unknown) => git.projectState(projectGitTarget(value).project));
  handle('git:project-files', async (value: unknown) => git.files(targetWorkspacePath(value), true));
  handle('git:project-file-read', async (value: unknown, fileValue: unknown) => git.readFile(targetWorkspacePath(value), gitFileSchema.parse(fileValue), true));
  handle('git:project-file-open', async (value: unknown, fileValue: unknown) => {
    const rootPath = targetWorkspacePath(value);
    const file = gitFileSchema.parse(fileValue);
    const filename = await git.pathForFile(rootPath, file, true);
    const stat = await lstat(filename).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('只能打开项目中的普通文件');
    const error = await shell.openPath(filename);
    if (error) throw new Error(`无法打开文件：${error}`);
  });
  handle('git:project-file-reveal', async (value: unknown, fileValue: unknown) => {
    const rootPath = targetWorkspacePath(value);
    const file = gitFileSchema.parse(fileValue);
    const filename = await git.pathForFile(rootPath, file, true);
    if (existsSync(filename)) shell.showItemInFolder(filename);
    else {
      let directory = path.dirname(filename);
      while (!existsSync(directory) && !sameWorkspacePath(directory, rootPath)) directory = path.dirname(directory);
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
        detail: `项目目录：${project.path}\n项目当前分支：${state.branch}\n远程：${remote}/${state.branch}\n\n推送前将先拉取远程代码并执行项目构建验证，构建通过后再推送同名分支（不强制覆盖远程提交）。`,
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
    else {
      const pullResult = await git.pullBeforeProjectPush(latestBinding.project, remote);
      if (pullResult.pulled && session) emit(session.id, 'tool', `推送前已从 ${remote}/${state.branch} 拉取最新代码${pullResult.mergedCommit ? `（合并提交 ${pullResult.mergedCommit.slice(0, 12)}）` : ''}`);
      await verifyBuildBeforePush(latestBinding.project, latestBinding.project.path, state.branch, session);
      await git.pushProject(latestBinding.project, remote);
    }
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
    const project = store.listProjects().find(item => item.id === session.projectId);
    if (!project) throw new Error('该操作需要关联的本机项目');
    const changedDiffs = await sessionGit.diff(session);
    const guardrail = evaluateFdeGuardrail(changedDiffs.map(item => item.path));
    if (session.workMode === 'delivery' && guardrail.blockedForFde) {
      throw new Error(`FDE 红灯硬门禁拦截：${guardrail.headline}（涉及：${guardrail.blockedPaths.slice(0, 5).join('、')}）。请转交开发组 3 分钟快审后再推送。`);
    }
    const pullResult = await sessionGit.pullBeforePush(session, remote);
    if (pullResult.pulled) {
      const latest = store.getSession(session.id);
      if (latest) store.saveSession({ ...latest, runtimeThreadId: undefined, runtimeCapabilitiesVersion: undefined });
      emit(session.id, 'tool', `推送前已从 ${remote}/${state.branch} 拉取最新代码${pullResult.mergedCommit ? `（合并提交 ${pullResult.mergedCommit.slice(0, 12)}）` : ''}`);
    }
    await verifyBuildBeforePush(project, session.workspacePath, state.branch, session);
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
  handle('git:merge-to-base', (value: unknown) => gitOperation(async () => {
    const session = await projectDevelopmentSession(value);
    if (!isManagedWorktreeSession(session, git)) throw new Error('当前会话直接使用项目主目录，无需合并隔离分支');
    const project = store.listProjects().find(item => item.id === session.projectId);
    if (!project) throw new Error('该操作需要关联的本机项目');
    const sourceState = await git.state(session.workspacePath);
    if (sourceState.dirty) throw new Error('隔离工作区有未提交变更，请先提交后再合并到项目分支');
    const targetState = await git.projectState(project);
    if (!targetState.branch || targetState.branch === '(detached)') throw new Error('项目主目录处于分离 HEAD 状态，请先切换到本地分支');
    if (targetState.dirty) throw new Error('项目主目录有未提交变更，请先提交或整理后再合并隔离分支');
    const confirmation = await dialog.showMessageBox(getWindow(), {
      type: 'question',
      title: '确认合并隔离分支到项目主分支',
      message: `将隔离分支 ${sourceState.branch} 合并到项目“${project.name}”当前分支 ${targetState.branch}？`,
      detail: `隔离工作区：${session.workspacePath}\n项目主目录：${project.path}\n目标分支：${targetState.branch}\n\n若存在代码冲突将自动中止合并，项目主目录保持原样。`,
      buttons: ['取消', '确认合并'],
      defaultId: 0,
      cancelId: 0,
    });
    if (confirmation.response !== 1) throw new Error('已取消合并');
    const result = await git.mergeWorkspaceToProject(session.workspacePath, project.path);
    emit(session.id, 'tool', `已将隔离分支 ${result.sourceBranch}（${result.commitCount} 个提交）${result.fastForward ? '快进' : ''}合并到项目分支 ${result.targetBranch}（${result.mergedCommit.slice(0, 12)}）`);
    return result;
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

  // FDE 四级证据持久化与项目环境保险箱 / 数据库分级策略 / 强制真实测试报告
  handle('fde:evidence-get', (sessionIdValue: unknown) => {
    const session = sessionById(sessionIdValue);
    return store.getFdeEvidence(session.id) ?? null;
  });
  handle('fde:evidence-save', (sessionIdValue: unknown, input: unknown) => {
    const session = sessionById(sessionIdValue);
    const payload = z.object({
      evidence: z.array(z.object({
        key: z.enum(['compile', 'api', 'database', 'field']),
        label: z.string().min(1).max(80),
        status: z.enum(['passed', 'pending_token', 'pending', 'failed']),
        detail: z.string().max(1000),
      })).max(8),
      testReportSha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
      testReportValidated: z.boolean().optional(),
      testReportSummary: z.string().max(2000).optional(),
      manualSqlScript: z.string().max(50000).optional(),
    }).parse(input);
    return store.saveFdeEvidence({
      sessionId: session.id,
      ...(session.projectId ? { projectId: session.projectId } : {}),
      ...payload,
      updatedAt: new Date().toISOString(),
    });
  });
  handle('fde:guardrail-check', async (sessionIdValue: unknown) => {
    const session = await projectDevelopmentSession(sessionIdValue);
    const diffs = await sessionGit.diff(session);
    return evaluateFdeGuardrail(diffs.map(item => item.path));
  });
  handle('fde:env-vault-get', (projectIdValue: unknown) => {
    const projectId = projectIdSchema.parse(projectIdValue);
    return store.getEnvironmentVault(projectId);
  });
  handle('fde:env-vault-save', (projectIdValue: unknown, input: unknown) => {
    const projectId = projectIdSchema.parse(projectIdValue);
    const parsed = z.object({
      databases: z.array(z.object({
        id: z.string().min(1).max(120),
        name: z.string().min(1).max(120),
        dialect: z.enum(['oracle', 'sqlserver', 'postgresql', 'mysql']),
        env: z.enum(['test', 'production']),
        host: z.string().min(1).max(255),
        port: z.number().int().min(1).max(65535).optional(),
        database: z.string().max(128).optional(),
        username: z.string().max(128).optional(),
        hasPassword: z.boolean(),
        readonly: z.boolean(),
        maxRows: z.number().int().min(1).max(2000),
        timeoutMs: z.number().int().min(1000).max(120000),
        notes: z.string().max(1000).optional(),
      })).max(20),
      apis: z.array(z.object({
        id: z.string().min(1).max(120),
        name: z.string().min(1).max(120),
        env: z.enum(['dev', 'test', 'production']),
        baseUrl: z.string().url().max(500),
        loginPath: z.string().max(255).optional(),
        username: z.string().max(128).optional(),
        hasPassword: z.boolean(),
        hasToken: z.boolean(),
        tokenHeader: z.string().max(80).optional(),
        notes: z.string().max(1000).optional(),
      })).max(20),
    }).parse(input);
    return store.saveEnvironmentVault({ projectId, ...parsed, updatedAt: new Date().toISOString() });
  });
  handle('fde:sql-guard', (input: unknown) => {
    const parsed = z.object({
      sql: z.string().min(1).max(50000),
      env: z.enum(['test', 'production']),
      dialect: z.enum(['oracle', 'sqlserver', 'postgresql', 'mysql']),
      maxRows: z.number().int().min(1).max(2000).optional(),
      databaseName: z.string().max(128).optional(),
      purpose: z.string().max(500).optional(),
    }).parse(input);
    return evaluateDatabaseSqlGuard(parsed);
  });
  handle('fde:test-report-validate', (input: unknown) => {
    const parsed = input as TestEvidenceReportInput;
    const check = validateRealTestReport(parsed);
    const markdown = buildRealTestReportMarkdown(parsed);
    return { check, markdown };
  });
  handle('fde:mes5-package-audit', (input: unknown) => {
    const parsed = z.object({
      repoRoot: z.string().min(1).max(1000),
      candidateFiles: z.array(z.string().max(260)).max(200).optional(),
    }).parse(input);
    return parsed.candidateFiles
      ? auditMes5PackageFiles({ outputDir: parsed.repoRoot, candidateFiles: parsed.candidateFiles })
      : inspectMes5BuildOutput(parsed.repoRoot);
  });
  handle('fde:three-docs-generate', (input: unknown) => {
    const parsed = z.object({
      projectName: z.string().min(1).max(200),
      surveyDate: z.string().min(1).max(40),
      attendees: z.array(z.string().max(80)).max(100).optional(),
      rawNotes: z.string().min(1).max(100000),
      prefix: z.string().max(16).optional(),
    }).parse(input);
    return generateThreeDocsFromSurvey(parsed);
  });
}
