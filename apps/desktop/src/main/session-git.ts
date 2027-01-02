import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Session, GitState } from '../../../../packages/domain/src';
import { GitConnector, SessionGitConflictError, type GitPullBeforePushResult, type SessionGitChange, type SessionGitPrepared } from '../../../../packages/git-connector/src';

interface SessionGitRecord {
  version: 1; workspace: string; branch: string; changes: SessionGitChange[]; commits: string[];
  active?: { before: string; key: string }; pendingCommit?: string;
}

const TRANSIENT_FS_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SAVE_RETRY_DELAYS_MS = [20, 40, 80, 120, 160, 200];
const READ_RETRY_DELAYS_MS = [20, 50, 100, 150];

function isTransientFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && TRANSIENT_FS_ERROR_CODES.has(code);
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function writeJsonFileSafely(
  filename: string,
  payload: string,
  ops: {
    mkdir?: typeof mkdir;
    writeFile?: typeof writeFile;
    rename?: typeof rename;
    unlink?: typeof unlink;
    delaysMs?: number[];
  } = {},
): Promise<void> {
  const mkdirFn = ops.mkdir ?? mkdir;
  const writeFileFn = ops.writeFile ?? writeFile;
  const renameFn = ops.rename ?? rename;
  const unlinkFn = ops.unlink ?? unlink;
  const delays = ops.delaysMs ?? SAVE_RETRY_DELAYS_MS;
  await mkdirFn(path.dirname(filename), { recursive: true });
  const temporary = `${filename}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    await writeFileFn(temporary, payload, 'utf8');
    let lastRenameError: unknown;
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      try {
        await renameFn(temporary, filename);
        renamed = true;
        return;
      } catch (error) {
        lastRenameError = error;
        if (!isTransientFsError(error)) throw error;
        if (attempt < delays.length) await delay(delays[attempt]);
      }
    }
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      try {
        await writeFileFn(filename, payload, 'utf8');
        return;
      } catch (error) {
        if (!isTransientFsError(error) || attempt === delays.length) {
          throw error ?? lastRenameError;
        }
        await delay(delays[attempt]);
      }
    }
  } finally {
    if (!renamed) {
      await unlinkFn(temporary).catch(() => {});
    }
  }
}

/** 归属仅采集在本会话任务执行区间内产生的补丁；历史未采集修改不推断归属。 */
export class SessionGitService {
  private active = new Map<string, string>();
  private finishing = new Map<string, Promise<void>>();
  private writeQueues = new Map<string, Promise<void>>();
  constructor(private git: GitConnector, private root: string) {}
  private key(session: Session): string { return path.resolve(session.workspacePath).toLowerCase(); }
  private filename(session: Session): string {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(session.id)) throw new Error('会话标识无效');
    return path.join(this.root, `${session.id}-${createHash('sha256').update(this.key(session)).digest('hex').slice(0, 16)}.json`);
  }
  private async readRecordFile(filename: string): Promise<SessionGitRecord | null> {
    for (let attempt = 0; attempt <= READ_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        return JSON.parse(await readFile(filename, 'utf8')) as SessionGitRecord;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        const retryable = isTransientFsError(error) || error instanceof SyntaxError;
        if (retryable && attempt < READ_RETRY_DELAYS_MS.length) {
          await delay(READ_RETRY_DELAYS_MS[attempt]);
          continue;
        }
        throw new Error('会话 Git 归属记录无法读取，已停止处理');
      }
    }
    throw new Error('会话 Git 归属记录无法读取，已停止处理');
  }
  private async load(session: Session): Promise<SessionGitRecord> {
    const loaded = await this.readRecordFile(this.filename(session));
    if (!loaded) {
      return { version: 1, workspace: session.workspacePath, branch: (await this.git.state(session.workspacePath, true)).branch, changes: [], commits: [] };
    }
    const record = loaded;
    if (record.version !== 1 || path.resolve(record.workspace).toLowerCase() !== this.key(session) || !Array.isArray(record.changes) || !Array.isArray(record.commits)) throw new Error('会话项目已切换或归属记录异常，请新建会话后处理该项目');
    if (record.pendingCommit) {
      if (await this.git.containsSessionCommit(session.workspacePath, record.pendingCommit, true)) record.changes = [];
      record.pendingCommit = undefined;
      await this.save(session, record);
    }
    return record;
  }
  private async save(session: Session, record: SessionGitRecord): Promise<void> {
    const filename = this.filename(session);
    const payload = JSON.stringify(record);
    const previous = this.writeQueues.get(filename) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(() => writeJsonFileSafely(filename, payload));
    this.writeQueues.set(filename, next);
    try {
      await next;
    } finally {
      if (this.writeQueues.get(filename) === next) this.writeQueues.delete(filename);
    }
  }
  async begin(session: Session): Promise<void> {
    if (!session.projectId) return;
    const key = this.key(session);
    if (this.active.get(session.id) === key) throw new Error('当前会话已有任务正在执行，请等待结束后发送');
    this.active.set(session.id, key);
    try {
      const record = await this.load(session);
      if (record.active) {
        // 活动快照只可能在应用异常退出后遗留。先把当前目录封存为上一轮的变更，
        // 再建立本轮快照，既保留文件也避免后续任务永久卡在“无法确定归属”。
        const recoveredAfter = await this.git.sessionSnapshot(session.workspacePath, `refs/jinggong/sessions/${session.id}/${record.active.key}-recovered-after`, true);
        if (record.active.before !== recoveredAfter) {
          const previous = record.changes.at(-1);
          if (previous?.after === record.active.before && !previous.excluded?.length) previous.after = recoveredAfter;
          else record.changes.push({ before: record.active.before, after: recoveredAfter });
        }
        record.active = undefined;
        await this.save(session, record);
      }
      if ((await this.git.state(session.workspacePath, true)).branch !== record.branch) throw new Error('项目分支已切换，请新建会话后继续，避免混入其他分支修改');
      const token = randomUUID();
      const before = await this.git.sessionSnapshot(session.workspacePath, `refs/jinggong/sessions/${session.id}/${token}-before`, true);
      record.active = { before, key: token };
      await this.save(session, record);
    } catch (error) { this.active.delete(session.id); throw error; }
  }
  async finish(session: Session): Promise<void> {
    const pending = this.finishing.get(session.id);
    if (pending) return pending;
    if (!session.projectId || this.active.get(session.id) !== this.key(session)) return;
    const operation = (async () => { try {
      const record = await this.load(session);
      if (!record.active) return;
      const after = await this.git.sessionSnapshot(session.workspacePath, `refs/jinggong/sessions/${session.id}/${record.active.key}-after`, true);
      if (record.active.before !== after) {
        const previous = record.changes.at(-1);
        if (previous?.after === record.active.before && !previous.excluded?.length) previous.after = after;
        else record.changes.push({ before: record.active.before, after });
      }
      record.active = undefined;
      await this.save(session, record);
    } finally { this.active.delete(session.id); this.finishing.delete(session.id); } })();
    this.finishing.set(session.id, operation);
    return operation;
  }
  private async changes(session: Session): Promise<SessionGitChange[]> {
    const record = await this.load(session);
    if ((await this.git.state(session.workspacePath, true)).branch !== record.branch) throw new Error('项目分支已切换，不能将其他分支差异当作本会话变更');
    const changes = [...record.changes];
    if (record.active) {
      if (this.active.get(session.id) !== this.key(session)) throw new Error('上次任务未完成归属核验，请新建会话继续，原修改已保留');
      const after = await this.git.sessionSnapshot(session.workspacePath, `refs/jinggong/sessions/${session.id}/live`, true);
      changes.push({ before: record.active.before, after });
    }
    return changes;
  }
  async prepare(session: Session): Promise<SessionGitPrepared> {
    return this.git.prepareSessionChanges(session.workspacePath, await this.changes(session), false, true);
  }
  async prepareCommit(session: Session): Promise<SessionGitPrepared> {
    const changes = await this.changes(session);
    try { return await this.git.prepareSessionChanges(session.workspacePath, changes, false, true); }
    catch (error) {
      if (!(error instanceof SessionGitConflictError)) throw error;
      return this.git.prepareSessionChanges(session.workspacePath, changes, true, true);
    }
  }
  async diff(session: Session) {
    return (await this.prepareCommit(session)).diffs;
  }
  /** 返回本会话最近一次已记录的变更快照树引用（用于跨 Runtime 独立审查固定本轮增量）。 */
  async latestChange(session: Session): Promise<SessionGitChange | undefined> {
    if (!session.projectId) return undefined;
    const record = await this.readRecordFile(this.filename(session));
    if (!record || record.version !== 1 || path.resolve(record.workspace).toLowerCase() !== this.key(session)) return undefined;
    const last = record.changes.at(-1);
    return last ? { ...last } : undefined;
  }
  async state(session: Session): Promise<GitState> {
    const diffs = await this.diff(session), record = await this.load(session);
    const state = await this.git.state(session.workspacePath, true);
    return { ...state, dirty: diffs.length > 0, changesBlockedReason: diffs.find(file => file.readOnlyReason)?.readOnlyReason, commits: state.commits.filter(commit => record.commits.includes(commit.hash)) };
  }
  async commit(session: Session, prepared: SessionGitPrepared, input: Parameters<GitConnector['commitSessionChanges']>[2]): Promise<string> {
    const record = await this.load(session);
    if (record.active) throw new Error('请等待本会话任务完成后提交');
    const hash = await this.git.commitSessionChanges(session.workspacePath, prepared, { ...input, onCommitCreated: async hash => {
      record.pendingCommit = hash; record.commits.push(hash); await this.save(session, record);
    } }, true);
    record.pendingCommit = undefined; record.changes = [];
    await this.save(session, record);
    return hash;
  }
  async pullBeforePush(session: Session, remote: string): Promise<GitPullBeforePushResult> {
    const record = await this.load(session);
    if (record.active || (await this.prepare(session)).diffs.length) throw new Error('请先提交本会话修改，再拉取并推送本会话提交');
    const result = await this.git.pullBeforeSessionPush(session.workspacePath, remote, record.commits, true);
    if (result.mergedCommit && !record.commits.includes(result.mergedCommit)) {
      record.commits.push(result.mergedCommit);
      await this.save(session, record);
    }
    return result;
  }
  async push(session: Session, remote: string): Promise<void> {
    const record = await this.load(session);
    if (record.active || (await this.prepare(session)).diffs.length) throw new Error('请先提交本会话修改，再推送本会话提交');
    await this.git.pushSessionCommits(session.workspacePath, remote, record.commits, true);
  }
  async assertFile(session: Session, file: string): Promise<void> {
    await this.git.assertSessionFile(session.workspacePath, await this.prepare(session), file, true);
  }
  async forgetFile(session: Session, file: string): Promise<void> {
    const record = await this.load(session);
    for (const change of record.changes) change.excluded = [...new Set([...(change.excluded ?? []), file])];
    await this.save(session, record);
  }
  /** 返回本会话归属记录中实际新增或修改过的文件（含已提交与未提交），不混入仓库既有文件。 */
  async touchedFiles(session: Session): Promise<{ tracked: boolean; files: string[] }> {
    if (!session.projectId) return { tracked: false, files: [] };
    const record = await this.readRecordFile(this.filename(session));
    if (!record) return { tracked: false, files: [] };
    if (record.version !== 1 || path.resolve(record.workspace).toLowerCase() !== this.key(session)) return { tracked: false, files: [] };
    const files = new Set<string>();
    for (const commit of record.commits ?? []) {
      const entries = await this.git.listCommitFiles(session.workspacePath, commit, true).catch(() => []);
      for (const entry of entries) {
        if (entry.status === 'D') files.delete(entry.path);
        else files.add(entry.path);
      }
    }
    const changes = [...(record.changes ?? [])];
    if (record.active && this.active.get(session.id) === this.key(session)) {
      const after = await this.git.sessionSnapshot(session.workspacePath, `refs/jinggong/sessions/${session.id}/live`, true).catch(() => undefined);
      if (after) changes.push({ before: record.active.before, after });
    }
    for (const change of changes) {
      const entries = await this.git.listTreeDiffFiles(session.workspacePath, change.before, change.after, true).catch(() => []);
      for (const entry of entries) {
        if (change.excluded?.includes(entry.path)) continue;
        if (entry.status === 'D') files.delete(entry.path);
        else files.add(entry.path);
      }
    }
    return { tracked: true, files: [...files] };
  }
  async remove(session: Session, authorizedPaths: string[]): Promise<void> {
    this.filename(session);
    const allowed = await Promise.all(authorizedPaths.map(value => realpath(value).catch(() => path.resolve(value))));
    const names = await readdir(this.root).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return []; throw error; });
    for (const name of names.filter(name => name.startsWith(`${session.id}-`) && /^[a-zA-Z0-9_-]+-[a-f0-9]{16}\.json$/.test(name))) {
      const filename = path.join(this.root, name), record = JSON.parse(await readFile(filename, 'utf8')) as SessionGitRecord;
      if (allowed.some(value => path.resolve(value).toLowerCase() === path.resolve(record.workspace).toLowerCase())) await this.git.removeSessionSnapshots(record.workspace, session.id, true);
      await unlink(filename).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
    }
    for (const name of names.filter(name => name.startsWith(`${session.id}-`) && name.endsWith('.tmp'))) {
      await unlink(path.join(this.root, name)).catch(() => {});
    }
  }
}
