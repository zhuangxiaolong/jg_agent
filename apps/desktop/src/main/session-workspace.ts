import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { Project, Session } from '../../../../packages/domain/src';
import type { GitConnector } from '../../../../packages/git-connector/src';
import type { LocalStore } from '../../../../packages/storage/src';

export interface AllocatedSessionWorkspace {
  workspacePath: string;
  branch?: string;
  baseBranch?: string;
  isolated: boolean;
}

function normalizeForCompare(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function tryRealpath(target: string): string {
  try {
    return realpathSync.native ? realpathSync.native(target) : realpathSync(target);
  } catch {
    return target;
  }
}

function canonicalParentPath(target: string): string {
  const resolved = path.resolve(target);
  const parent = path.dirname(resolved);
  if (parent === resolved) return tryRealpath(resolved);
  return path.join(tryRealpath(parent), path.basename(resolved));
}

export function sameWorkspacePath(left: string, right: string): boolean {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  if (normalizeForCompare(resolvedLeft) === normalizeForCompare(resolvedRight)) return true;
  if (normalizeForCompare(canonicalParentPath(resolvedLeft)) === normalizeForCompare(canonicalParentPath(resolvedRight))) return true;
  return normalizeForCompare(tryRealpath(resolvedLeft)) === normalizeForCompare(tryRealpath(resolvedRight));
}

export function isManagedWorktreeSession(session: Pick<Session, 'id' | 'projectId' | 'workspacePath' | 'branch'>, git: Pick<GitConnector, 'managedWorkspaceLocation'>): boolean {
  if (!session.projectId || !session.workspacePath) return false;
  try {
    const managed = git.managedWorkspaceLocation(session.id);
    return sameWorkspacePath(session.workspacePath, managed.path);
  } catch {
    return false;
  }
}

/**
 * 为项目开发会话分配工作目录：
 * 始终直接使用项目主目录与当前分支，不再自动创建独立 Git Worktree 或隔离分支。
 */
export async function allocateProjectSessionWorkspace(input: {
  git: Pick<GitConnector, 'createWorkspace'>;
  store: Pick<LocalStore, 'listSessions'>;
  project: Project;
  sessionId: string;
  baseBranch?: string;
}): Promise<AllocatedSessionWorkspace> {
  const { project } = input;
  return {
    workspacePath: project.path,
    branch: project.branch,
    ...(project.branch && project.branch !== '(detached)' ? { baseBranch: project.branch } : {}),
    isolated: false,
  };
}

export async function assertCleanSessionWorktree(session: Session, git: Pick<GitConnector, 'managedWorkspaceLocation' | 'state'>): Promise<void> {
  if (!isManagedWorktreeSession(session, git) || !existsSync(session.workspacePath)) return;
  const state = await git.state(session.workspacePath);
  if (state.dirty) throw new Error('会话隔离工作区有未提交改动，请先提交或撤销后再继续');
}

export async function removeSessionWorktree(session: Pick<Session, 'id' | 'projectId' | 'workspacePath' | 'branch'>, git: Pick<GitConnector, 'managedWorkspaceLocation' | 'removeWorkspace'>): Promise<boolean> {
  if (!isManagedWorktreeSession(session, git) || !existsSync(session.workspacePath)) return false;
  await git.removeWorkspace(session.workspacePath);
  return true;
}
