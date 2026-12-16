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
 * 为项目开发会话按需分配工作目录：
 * - 同项目首个会话且基准分支与项目当前分支一致时，直接复用项目主目录（零拷贝开销）；
 * - 同项目已有其他会话占用主目录，或显式选择了不同基准分支时，自动派生独立 Git Worktree 隔离。
 */
export async function allocateProjectSessionWorkspace(input: {
  git: Pick<GitConnector, 'createWorkspace'>;
  store: Pick<LocalStore, 'listSessions'>;
  project: Project;
  sessionId: string;
  baseBranch?: string;
}): Promise<AllocatedSessionWorkspace> {
  const { git, store, project, sessionId } = input;
  const requestedBase = input.baseBranch?.trim() || undefined;
  const mainOccupied = store.listSessions().some(item =>
    item.id !== sessionId
    && item.projectId === project.id
    && sameWorkspacePath(item.workspacePath, project.path),
  );
  const branchMismatch = Boolean(
    requestedBase
    && project.branch
    && project.branch !== '(detached)'
    && requestedBase !== project.branch,
  );
  if (!mainOccupied && !branchMismatch) {
    return {
      workspacePath: project.path,
      branch: project.branch,
      ...(project.branch && project.branch !== '(detached)' ? { baseBranch: project.branch } : {}),
      isolated: false,
    };
  }
  const created = await git.createWorkspace(project, sessionId, requestedBase);
  return {
    workspacePath: created.path,
    branch: created.branch,
    baseBranch: created.baseBranch ?? requestedBase ?? (project.branch !== '(detached)' ? project.branch : undefined),
    isolated: true,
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
