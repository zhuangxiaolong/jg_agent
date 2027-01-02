import { execFile, type ExecFileException } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, realpath, lstat, open, readdir, unlink, readFile, mkdtemp, rm, writeFile, copyFile, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { FileDiff, GitState, Project } from '../../domain/src/index';

export interface GitFileEntry { path: string; status?: string }
export interface GitPullBeforePushResult { pulled: boolean; mergedCommit?: string; remoteHead?: string; upToDate: boolean }
export interface SessionGitChange { before: string; after: string; excluded?: string[] }
export interface SessionGitPrepared { head: string; tree: string; diffs: FileDiff[]; files: Map<string, string | null>; dependencyFiles?: string[]; dependencyTrees?: string[] }

export class SessionGitConflictError extends Error {}

const MAX_FILES = 500;
const MAX_DIFF_BYTES = 512 * 1024;
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;

export interface GitWorkspaceMetadata {
  path: string; branch: string; head: string; repositoryId: string; dirty: boolean;
  unmergedFiles: string[]; unsafeIndexFiles: string[]; truncated: boolean; stateHash: string;
}
export interface GitWorkspaceChange extends FileDiff {
  layer: 'committed' | 'staged' | 'unstaged' | 'untracked'; previousPath?: string;
  contentHash: string; unsafeReasons: string[]; truncated: boolean; binary: boolean;
}
export interface GitWorkspaceChanges {
  baseCommit: string; head: string; baseIsAncestor: boolean; changes: GitWorkspaceChange[];
  truncated: boolean; fingerprint: string;
}
export interface GitIncomingPathRisk { path: string; reason: string }

type TransportFailure = 'authentication' | 'certificate' | 'network' | 'repository' | 'unknown';
class GitOperationError extends Error {
  constructor(message: string, readonly transportFailure: TransportFailure) { super(message); }
}

/** 补齐启动器进程可能尚未继承的 Git 路径，保留用户已有的 PATH 顺序。 */
export function addWindowsGitToPath(environment: NodeJS.ProcessEnv = process.env): void {
  if (process.platform !== 'win32') return;
  const pathKey = Object.keys(environment).find(key => key.toLowerCase() === 'path') ?? 'Path';
  const currentPath = environment[pathKey];
  const entries = currentPath ? currentPath.split(delimiter) : [];
  const seen = new Set(entries.map(entry => entry.toLowerCase()));
  for (const root of [environment.ProgramW6432, environment.ProgramFiles, environment['ProgramFiles(x86)'], environment.LOCALAPPDATA && resolve(environment.LOCALAPPDATA, 'Programs')]) {
    if (!root || !isAbsolute(root)) continue;
    const directory = resolve(root, 'Git', 'cmd');
    if (seen.has(directory.toLowerCase()) || !existsSync(resolve(directory, 'git.exe'))) continue;
    seen.add(directory.toLowerCase());
    entries.push(directory);
  }
  if (entries.length) environment[pathKey] = entries.join(delimiter);
}

function gitFailureMessage(command: string, cwd: string | undefined, error: ExecFileException, stderr: string): string {
  const failure = `Git 操作失败（${command}）`;
  if (error.code === 'ENOENT') {
    if (cwd && !existsSync(cwd)) return `${failure}。会话绑定的项目目录已不可访问，请确认目录位置后重新关联本机项目。`;
    return `${failure}。未找到 Git，请安装 Git for Windows，将 Git 加入 PATH 后重启精工 Agent。`;
  }
  if (error.killed) return `${failure}。Git 执行超时，请检查项目所在磁盘或网络目录是否可用后重试。`;
  if (command === 'rev-parse' || command === 'symbolic-ref') {
    if (/dubious ownership|unsafe repository/i.test(stderr)) return `${failure}。当前 Windows 用户未被 Git 信任访问此仓库，请核对目录所有者。确认仓库可信后，可在当前用户的 Git 配置中仅信任该仓库目录（safe.directory）。`;
    if (/not a git repository/i.test(stderr)) return `${failure}。会话绑定的目录无法识别为 Git 仓库，请检查 .git 是否完整。若项目已移动，请重新关联本机的 Git 仓库根目录。`;
    if (/needed a single revision|ambiguous argument ['"]HEAD|bad revision ['"]HEAD/i.test(stderr)) return `${failure}。Git 无法解析当前 HEAD，请确认仓库已有提交且当前分支可用。`;
    if (/^unknown option:/im.test(stderr)) return `${failure}。当前 Git 不支持客户端所需的命令选项，请更新 Git for Windows 后重试。`;
  }
  return `${failure}。请检查 Git 安装、仓库状态、目录权限和可用空间。`;
}

function transportFailure(stderr: string, timedOut: boolean): TransportFailure {
  if (/certificate|SSL peer|SSL:|TLS.*(?:failed|error)|schannel.*(?:failed|error)|CERT_[A-Z_]+|SEC_E_UNTRUSTED_ROOT/i.test(stderr)) return 'certificate';
  if (/authentication failed|could not read (?:Username|Password)|terminal prompts disabled|HTTP (?:Basic: Access denied|401|403)|requested URL returned error: (?:401|403)|invalid (?:username|password|credentials)|authorization failed|permission denied/i.test(stderr)) return 'authentication';
  if (/repository.*not found|requested URL returned error: 404|does not appear to be a git repository/i.test(stderr)) return 'repository';
  if (timedOut || /could not resolve|failed to connect|couldn't connect|connection (?:refused|reset|timed out)|operation timed out|unable to access.*(?:resolve|connect)|proxy.*(?:failed|error)|(?:HTTP |requested URL returned error: )(?:502|503|504)/i.test(stderr)) return 'network';
  return 'unknown';
}

function httpTransportError(operation: '获取' | '拉取' | '推送', error: unknown): Error {
  const detail: Record<TransportFailure, string> = {
    authentication: 'Git 凭据认证未通过。请先在 Git Credential Manager 或本机 Git 中登录并确认仓库权限，再重试；程序会复用系统或用户已配置的凭据管理器。',
    certificate: '服务器证书校验失败，请检查 Git 的证书信任配置与系统时间。',
    network: '无法连接远程仓库或网络超时，请检查网络、远程地址和 Git 代理配置。',
    repository: '远程仓库不存在或当前账号无访问权限，请检查仓库地址和账号权限。',
    unknown: '请检查远程仓库状态、网络和本机 Git 认证配置；程序会复用系统或用户已配置的凭据管理器。',
  };
  return new Error(`HTTP(S) ${operation}失败：${detail[error instanceof GitOperationError ? error.transportFailure : 'unknown']}`);
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? resolve(left).toLowerCase() === resolve(right).toLowerCase() : resolve(left) === resolve(right);
}

function inside(root: string, target: string): boolean {
  const part = relative(root, target);
  return part.length > 0 && part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part);
}

function isSensitiveTaskPath(file: string): boolean {
  return file.split(/[\\/]/).some(part => /^(?:\.env(?:\.|$)|\.git$|\.ssh$|\.aws$|secrets$)/i.test(part) || /\.(?:pem|pfx|p12|key)$/i.test(part));
}

/** 受管会话与已登记项目分别校验身份；主进程按操作类型执行校验与确认。 */
export class GitConnector {
  constructor(private readonly rootWorkspaces: string, private readonly gitExecutable = 'git') {}

  private run(cwd: string | undefined, args: string[], options: { maxBytes?: number; allowTruncate?: boolean; allowMissing?: boolean; strictText?: boolean; indexFile?: string } = {}): Promise<{ text: string; truncated: boolean; code: number }> {
    const fixedArgs = ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', '-c', 'diff.external=', '-c', `core.hooksPath=${resolve(this.rootWorkspaces, '.disabled-hooks')}`, '-c', 'commit.gpgsign=false', '-c', 'status.renames=false', '-c', 'protocol.ext.allow=never', ...args];
    const environment = { ...process.env };
    for (const key of Object.keys(environment)) if (/^GIT_/i.test(key)) delete environment[key];
    if (options.indexFile) environment.GIT_INDEX_FILE = options.indexFile;
    environment.GIT_TERMINAL_PROMPT = '0';
    environment.GIT_PAGER = 'cat';
    environment.GCM_INTERACTIVE = 'never';
    environment.GCM_GUI_PROMPT = 'false';
    return new Promise((resolveResult, reject) => {
      execFile(this.gitExecutable, fixedArgs, { cwd, encoding: 'buffer', windowsHide: true, timeout: 30000, maxBuffer: options.maxBytes ?? 8 * 1024 * 1024, env: environment }, (error, stdout, stderr) => {
        if (error) {
          if (options.allowTruncate && (error as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            resolveResult({ text: stdout.toString('utf8'), truncated: true, code: 0 });
          } else if (options.allowMissing && (error as { code?: unknown }).code === 1) {
            resolveResult({ text: '', truncated: false, code: 1 });
          } else {
            // 不转发包含远程地址、认证信息或仓库配置内容的 stderr。
            const command = args.find(value => !value.startsWith('-')) ?? (args[0] === '--version' ? 'version' : '命令');
            const errorText = stderr.toString('utf8');
            reject(new GitOperationError(gitFailureMessage(command, cwd, error, errorText), transportFailure(errorText, Boolean(error.killed))));
          }
        } else {
          try {
            if (options.strictText && stdout.includes(0)) throw new Error('binary');
            const text = options.strictText ? new TextDecoder('utf-8', { fatal: true }).decode(stdout) : stdout.toString('utf8');
            resolveResult({ text, truncated: false, code: 0 });
          } catch { reject(new Error('当前提交规则仅支持 UTF-8 文本文件；二进制或编码不受支持的文件请人工审核后提交')); }
        }
      });
    });
  }

  async version(): Promise<string> { return (await this.run(undefined, ['--version'])).text.trim(); }

  private async filterOverrides(cwd: string): Promise<string[]> {
    const configured = (await this.run(cwd, ['config', '--null', '--name-only', '--get-regexp', '^filter\.'], { allowMissing: true })).text;
    const names = new Set<string>();
    for (const key of configured.split('\0').filter(Boolean)) {
      const match = /^filter\.(.+)\.(?:clean|smudge|process|required)$/i.exec(key);
      if (!match) continue;
      if (!/^[a-zA-Z0-9_.-]+$/.test(match[1])) throw new Error('仓库 Git filter 名称含不支持的字符，请先由管理员审核配置。');
      names.add(match[1]);
    }
    return [...names].flatMap(name => ['-c', `filter.${name}.clean=`, '-c', `filter.${name}.smudge=`, '-c', `filter.${name}.process=`, '-c', `filter.${name}.required=false`]);
  }

  async register(path: string): Promise<Project> {
    const canonical = await realpath(path);
    if (!(await lstat(canonical)).isDirectory()) throw new Error('请选择 Git 仓库根目录。');
    const top = (await this.run(canonical, ['rev-parse', '--show-toplevel'])).text.trim();
    if (!samePath(canonical, await realpath(top))) throw new Error('请选择 Git 仓库根目录，不能选择仓库内的子目录。');
    await this.run(canonical, ['rev-parse', '--verify', 'HEAD^{commit}']);
    const branch = (await this.run(canonical, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowMissing: true })).text.trim() || '(detached)';
    const identity = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    return { id: createHash('sha256').update(identity).digest('hex').slice(0, 24), name: basename(canonical), path: canonical, branch };
  }

  async listBranches(projectPath: string): Promise<string[]> {
    const current = await this.register(projectPath);
    const raw = (await this.run(current.path, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).text;
    return raw.split(/\r?\n/).map(value => value.trim()).filter(value => value && value !== 'HEAD');
  }

  managedWorkspaceLocation(id: string): { path: string; branch: string } {
    if (!SAFE_ID.test(id)) throw new Error('无效的工作区标识。');
    return { path: resolve(this.rootWorkspaces, id), branch: `agent/${id}` };
  }

  async createWorkspace(project: Project, sessionId: string, baseBranch?: string, baseCommit?: string): Promise<{ path: string; branch: string; baseBranch?: string }> {
    if (!SAFE_ID.test(sessionId)) throw new Error('无效的工作区标识。');
    const current = await this.register(project.path);
    if (current.id !== project.id) throw new Error('仓库位置已变化，请重新选择。');
    await mkdir(this.rootWorkspaces, { recursive: true });
    const root = await realpath(this.rootWorkspaces);
    const path = resolve(root, sessionId);
    if (!inside(root, path)) throw new Error('工作区路径超出应用目录。');
    const branch = `agent/${sessionId}`;
    const selectedBase = baseCommit ? undefined : baseBranch?.trim() || current.branch;
    let base: string;
    if (baseCommit) {
      if (!/^[a-f0-9]{40,64}$/i.test(baseCommit)) throw new Error('评测基准必须使用完整 Git 提交哈希');
      base = (await this.run(current.path, ['rev-parse', '--verify', baseCommit + '^{commit}'])).text.trim();
    } else if (!selectedBase || selectedBase === '(detached)') {
      base = (await this.run(current.path, ['rev-parse', '--verify', 'HEAD^{commit}'])).text.trim();
    } else {
      // 先由 Git 校验分支名，再只解析本地 refs/heads，避免把远程或任意修订表达式当成基准。
      await this.run(current.path, ['check-ref-format', '--branch', selectedBase]);
      base = (await this.run(current.path, ['rev-parse', '--verify', `refs/heads/${selectedBase}^{commit}`])).text.trim();
    }
    const hookDirectory = resolve(root, '.disabled-hooks');
    await mkdir(hookDirectory, { recursive: true });
    const overrides = ['-c', `core.hooksPath=${hookDirectory}`, ...await this.filterOverrides(current.path)];
    const branchArgs = baseCommit ? ['--detach'] : ['--no-track', '-b', branch];
    await this.run(current.path, [...overrides, 'worktree', 'add', ...branchArgs, path, base]);
    return { path: await realpath(path), branch: baseCommit ? '(detached)' : branch, ...(selectedBase && selectedBase !== '(detached)' ? { baseBranch: selectedBase } : {}) };
  }

  async switchWorkspaceBaseBranch(workspacePath: string, baseBranch: string): Promise<{ branch: string; baseBranch: string }> {
    const workspace = await this.workspace(workspacePath);
    const selectedBase = baseBranch.trim();
    if (!selectedBase || selectedBase === '(detached)') throw new Error('请选择有效的本地基准分支。');
    await this.run(workspace, ['check-ref-format', '--branch', selectedBase]);
    const base = (await this.run(workspace, ['rev-parse', '--verify', `refs/heads/${selectedBase}^{commit}`])).text.trim();
    const state = await this.state(workspace);
    if (state.dirty) throw new Error('当前工作区有未提交变更，请先在 Git 面板处理后再切换分支。');
    await this.run(workspace, ['reset', '--hard', base]);
    return { branch: state.branch, baseBranch: selectedBase };
  }

  private async workspace(path: string, allowProjectRoot = false): Promise<string> {
    for (const candidate of [resolve(this.rootWorkspaces), resolve(path)]) {
      let ancestor = candidate;
      while (true) {
        if ((await lstat(ancestor)).isSymbolicLink()) throw new Error('工作区及祖先目录不允许目录联接或符号链接');
        const parent = dirname(ancestor);
        if (parent === ancestor) break;
        ancestor = parent;
      }
    }
    const root = await realpath(this.rootWorkspaces);
    // 受管目录中可能存在旧版本创建的 NTFS 工作目录链接；祖先链接已在上方
    // 拒绝，这里保留用户传入的受管目录路径，避免 realpath 把它还原到旧缓存根。
    const canonical = resolve(path);
    // 原始 workspace API 只接受受管隔离工作区。项目会话直接使用项目根目录时，
    // 由主进程在完成项目绑定校验后显式传入 allowProjectRoot。
    if (!inside(root, canonical) || !samePath(dirname(canonical), root) || !SAFE_ID.test(basename(canonical))) {
      if (!allowProjectRoot) throw new Error('仅允许对受管隔离工作区执行此操作；项目根目录请使用项目 Git 操作');
      const registered = await this.register(canonical);
      return registered.path;
    }
    const branch = (await this.run(canonical, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).text.trim();
    // 历史版本可能把同一份受管 Worktree 复制到新的应用目录，Git 的
    // worktree 元数据仍记录旧路径；只要目录本身在受管根目录、分支身份
    // 与会话 ID 一致，Git 的 diff/status 仍然针对当前工作目录读取。
    if (branch !== `agent/${basename(canonical)}`) throw new Error('工作区身份已变化，请检查后重新创建会话。');
    return canonical;
  }

  private async safeFile(workspace: string, file: string): Promise<string> {
    const path = resolve(workspace, file);
    if (!inside(workspace, path) || file.split(/[\\/]/).some(part => part.toLowerCase() === '.git')) throw new Error('文件路径超出工作区。');
    // 删除文件检查最近仍存在的父目录；不跟随指向工作区以外的目录链接。
    let ancestor = dirname(path);
    while (true) {
      try {
        const stat = await lstat(ancestor);
        if (stat.isSymbolicLink()) throw new Error('文件目录链接超出工作区。');
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        ancestor = dirname(ancestor);
      }
    }
    return path;
  }

  async diff(workspacePath: string, allowProjectRoot = false): Promise<FileDiff[]> {
    const workspace = await this.workspace(workspacePath, allowProjectRoot);
    const overrides = await this.filterOverrides(workspace);
    const tracked = (await this.run(workspace, [...overrides, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-status', '-z', 'HEAD', '--'])).text.split('\0');
    const staged = new Set((await this.run(workspace, [...overrides, 'diff', '--cached', '--name-only', '-z', '--'])).text.split('\0').filter(Boolean));
    const files: { path: string; status: string; untracked: boolean; staged?: boolean }[] = [];
    for (let index = 0; index + 1 < tracked.length; index += 2) {
      if (tracked[index] && tracked[index + 1]) files.push({ path: tracked[index + 1], status: tracked[index][0], untracked: false, staged: staged.has(tracked[index + 1]) });
    }
    const untracked = (await this.run(workspace, ['ls-files', '--others', '--exclude-standard', '-z', '--'])).text.split('\0').filter(Boolean);
    files.push(...untracked.map(path => ({ path, status: 'A', untracked: true })));
    files.sort((a, b) => a.path.localeCompare(b.path));
    const result: FileDiff[] = [];
    for (const file of files.slice(0, MAX_FILES)) {
      const absolute = await this.safeFile(workspace, file.path);
      if (file.untracked) {
        const info = await lstat(absolute);
        if (info.isSymbolicLink() || !info.isFile()) {
          result.push({ path: file.path, status: file.status, diff: '符号链接或特殊文件，不读取链接目标。', binary: true });
          continue;
        }
        const handle = await open(absolute, 'r');
        let bytes: Buffer;
        try {
          bytes = Buffer.alloc(Math.min(info.size, MAX_DIFF_BYTES));
          const read = await handle.read(bytes, 0, bytes.length, 0);
          bytes = bytes.subarray(0, read.bytesRead);
        } finally { await handle.close(); }
        let text: string;
        try {
          if (bytes.includes(0)) throw new Error('binary');
          text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
          result.push({ path: file.path, status: file.status, diff: '新增二进制文件，内容不以内联文本展示。', binary: true, truncated: info.size > MAX_DIFF_BYTES });
          continue;
        }
        const lines = text.split('\n');
        if (lines.at(-1) === '') lines.pop();
        const header = `diff --git a/${file.path} b/${file.path}\nnew file mode 100644\n--- /dev/null\n+++ b/${file.path}\n`;
        const body = lines.length ? `@@ -0,0 +1,${lines.length} @@\n${lines.map(line => `+${line}`).join('\n')}\n${text.endsWith('\n') ? '' : '\\ No newline at end of file\n'}` : '';
        result.push({ path: file.path, status: file.status, diff: header + body, truncated: info.size > MAX_DIFF_BYTES, staged: false });
      } else {
        const patch = await this.run(workspace, [...overrides, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', 'HEAD', '--', file.path], { maxBytes: MAX_DIFF_BYTES, allowTruncate: true });
        result.push({ path: file.path, status: file.status, diff: patch.text, binary: /(?:^|\n)Binary files .+ differ(?:\n|$)/.test(patch.text), truncated: patch.truncated, staged: file.staged });
      }
    }
    if (files.length > MAX_FILES) result.push({ path: '（其余变更未展开）', status: '!', diff: `共有 ${files.length} 个变更文件，当前展示前 ${MAX_FILES} 个。`, truncated: true });
    return result;
  }

  private async temporaryIndex<T>(work: (indexFile: string, directory: string) => Promise<T>): Promise<T> {
    const directory = await mkdtemp(resolve(tmpdir(), 'jinggong-session-index-'));
    let operationFailed = false;
    try { return await work(resolve(directory, 'index'), directory); }
    catch (error) { operationFailed = true; throw error; }
    finally {
      try {
        // Windows Defender、文件索引器或刚结束的 Git 子进程可能短暂占用 index.lock。
        // fs.rm 的有限重试可跨过短暂占用，避免把正常快照操作误报为 EBUSY。
        await rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
      } catch (error) {
        // 临时目录清理是收尾工作，不能把已完成的 Git 操作反报为失败；原操作失败时也保留原始错误。
        const code = (error as NodeJS.ErrnoException).code;
        const result = operationFailed ? '保留原始操作错误' : '不影响已完成的操作';
        console.warn(`[git-connector] 会话临时索引目录清理失败${code ? `（${code}）` : ''}，${result}`);
      }
    }
  }

  /** 仅写独立索引和内部快照引用，保留项目真实索引、分支及工作目录。 */
  async sessionSnapshot(workspacePath: string, ref: string, allowProjectRoot = false): Promise<string> {
    if (!/^refs\/jinggong\/sessions\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/.test(ref)) throw new Error('会话快照引用无效');
    const workspace = await this.workspace(workspacePath, allowProjectRoot);
    return this.temporaryIndex(async indexFile => {
      const options = { indexFile };
      const overrides = await this.mutationOverrides(workspace);
      await this.run(workspace, ['read-tree', 'HEAD'], options);
      await this.run(workspace, [...overrides, '-c', 'submodule.recurse=false', 'add', '--all', '--', '.'], options);
      const tree = (await this.run(workspace, ['write-tree'], options)).text.trim();
      await this.run(workspace, ['update-ref', ref, tree]);
      return tree;
    });
  }

  /** 将本会话每轮补丁应用到 HEAD 的独立索引，不收集真实暂存区和其他会话内容。 */
  async prepareSessionChanges(workspacePath: string, changes: SessionGitChange[], includeDependencies = false, allowProjectRoot = false): Promise<SessionGitPrepared> {
    const workspace = await this.workspace(workspacePath, allowProjectRoot);
    const head = (await this.run(workspace, ['rev-parse', 'HEAD'])).text.trim();
    return this.temporaryIndex(async (indexFile, directory) => {
      const options = { indexFile };
      await this.run(workspace, ['read-tree', head], options);
      for (let i = 0; i < changes.length; i++) {
        const change = changes[i];
        if (![change.before, change.after].every(value => /^[a-f0-9]{40,64}$/.test(value))) throw new Error('会话变更快照无效');
        if (change.before === change.after) continue;
        const paths = (await this.run(workspace, ['diff', '--no-renames', '--name-only', '-z', change.before, change.after, '--'])).text.split('\0').filter(file => file && !change.excluded?.includes(file));
        if (!paths.length) continue;
        if (paths.length > MAX_FILES) throw new Error('单轮会话变更超过文件上限');
        if (includeDependencies) {
          for (const file of paths) await this.copyTreeEntry(workspace, indexFile, change.after, file);
          continue;
        }
        const patch = await this.run(workspace, ['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-renames', change.before, change.after, '--', ...paths], { maxBytes: 8 * 1024 * 1024 });
        if (!patch.text) continue;
        const filename = resolve(directory, `${i}.patch`);
        await writeFile(filename, patch.text, 'utf8');
        try { await this.run(workspace, ['apply', '--cached', '--3way', '--whitespace=nowarn', filename], options); }
        catch { throw new SessionGitConflictError('本会话修改依赖任务前已有代码或存在重叠，无法安全独立提交；当前展示任务前后快照差异，请先核对依赖及重叠修改'); }
      }
      const tree = (await this.run(workspace, ['write-tree'], options)).text.trim();
      const listing = (await this.run(workspace, ['diff', '--no-renames', '--name-status', '-z', head, tree, '--'])).text.split('\0');
      const diffs: FileDiff[] = [], files = new Map<string, string | null>();
      const staged = new Set((await this.run(workspace, ['diff', '--cached', '--name-only', '-z', '--'])).text.split('\0'));
      if (listing.length > MAX_FILES * 2 + 1) throw new Error('本会话变更超过检查上限，请拆分后提交');
      for (let i = 0; i + 1 < listing.length; i += 2) {
        const status = listing[i], file = listing[i + 1];
        if (!status || !file) continue;
        await this.safeFile(workspace, file);
        const patch = await this.run(workspace, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', head, tree, '--', file], { maxBytes: MAX_DIFF_BYTES, allowTruncate: true });
        const binary = /(?:^|\n)Binary files .+ differ(?:\n|$)/.test(patch.text);
        let oversized = false;
        if (status[0] === 'D') files.set(file, null);
        else if (!binary && !patch.truncated) {
          const entry = (await this.run(workspace, ['ls-tree', '-z', tree, '--', file])).text;
          const blob = /^(100644|100755) blob ([a-f0-9]{40,64})\t/.exec(entry);
          if (!blob) throw new Error('会话修改包含链接、子模块或特殊文件，无法安全处理');
          const size = Number((await this.run(workspace, ['cat-file', '-s', blob[2]])).text.trim());
          // 差异面板只需 patch；大文件内容留空，交由提交前的显式容量门禁拦截。
          if (!Number.isSafeInteger(size) || size < 0) throw new Error('Git 文件快照大小无效');
          if (size <= MAX_DIFF_BYTES) files.set(file, (await this.run(workspace, ['cat-file', 'blob', blob[2]], { maxBytes: MAX_DIFF_BYTES, strictText: true })).text);
          else oversized = true;
        }
        diffs.push({ path: file, status: status[0], diff: patch.text, binary, truncated: patch.truncated || oversized, staged: staged.has(file) });
      }
      return { head, tree, diffs, files, ...(includeDependencies ? { dependencyFiles: diffs.map(file => file.path), dependencyTrees: [...new Set(changes.flatMap(change => [change.before, change.after]))] } : {}) };
    });
  }

  private async copyTreeEntry(workspace: string, indexFile: string, tree: string, file: string): Promise<void> {
    const entry = (await this.run(workspace, ['ls-tree', tree, '--', file])).text;
    if (!entry) { await this.run(workspace, ['update-index', '--force-remove', '--', file], { indexFile }); return; }
    const blob = /^(100644|100755) blob ([a-f0-9]{40,64})\t/.exec(entry);
    if (!blob) throw new Error('会话修改包含链接、子模块或特殊文件，无法安全处理');
    await this.run(workspace, ['update-index', '--add', '--cacheinfo', blob[1], blob[2], file], { indexFile });
  }

  /** 分离失败时仍可只读展示已采集补丁，不把项目全量修改归入会话。 */
  async previewSessionChanges(workspacePath: string, changes: SessionGitChange[], readOnlyReason: string, allowProjectRoot = false): Promise<FileDiff[]> {
    const workspace = await this.workspace(workspacePath, allowProjectRoot);
    const result = new Map<string, FileDiff>();
    for (const change of changes) {
      if (![change.before, change.after].every(value => /^[a-f0-9]{40,64}$/.test(value))) throw new Error('会话变更快照无效');
      const listing = (await this.run(workspace, ['diff', '--no-renames', '--name-status', '-z', change.before, change.after, '--'])).text.split('\0');
      for (let i = 0; i + 1 < listing.length; i += 2) {
        const status = listing[i], file = listing[i + 1];
        if (!status || !file || change.excluded?.includes(file)) continue;
        await this.safeFile(workspace, file);
        if (!result.has(file) && result.size >= MAX_FILES) throw new Error('本会话变更超过检查上限，请拆分后查看');
        const previous = result.get(file);
        if (previous?.truncated) continue;
        const patch = await this.run(workspace, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', change.before, change.after, '--', file], { maxBytes: MAX_DIFF_BYTES, allowTruncate: true });
        // 不连续轮次分别展示，避免把轮次之间的外部修改合并进会话。
        const combined = previous ? `${previous.diff}\n${patch.text}` : patch.text;
        const bytes = Buffer.from(combined, 'utf8');
        result.set(file, { path: file, status: previous ? 'M' : status[0], diff: bytes.subarray(0, MAX_DIFF_BYTES).toString('utf8'),
          binary: previous?.binary || /(?:^|\n)Binary files .+ differ(?:\n|$)/.test(patch.text),
          truncated: patch.truncated || bytes.length > MAX_DIFF_BYTES, readOnlyReason });
      }
    }
    return [...result.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  async assertSessionFile(workspacePath: string, prepared: SessionGitPrepared, file: string, allowProjectRoot = false): Promise<void> {
    if (!prepared.diffs.some(item => item.path === file)) throw new Error('该文件不属于本次会话变更');
    const workspace = await this.workspace(workspacePath, allowProjectRoot);
    const expected = (await this.run(workspace, ['ls-tree', prepared.tree, '--', file])).text;
    const ref = `refs/jinggong/sessions/check-${randomUUID()}/current`;
    try {
      const current = await this.sessionSnapshot(workspace, ref, allowProjectRoot);
      if ((await this.run(workspace, ['ls-tree', current, '--', file])).text !== expected) throw new Error('此文件包含会话以外的修改，不能整文件暂存或撤销；请使用本会话提交入口');
    } finally { await this.run(workspace, ['update-ref', '-d', ref]); }
  }

  /** 固定本会话 tree 创建提交，真实索引通过双树合并保留无关暂存内容。 */
  async commitSessionChanges(workspacePath: string, prepared: SessionGitPrepared, input: { message: string; authorName?: string; authorEmail?: string; beforeCommit?: (files: Map<string, string | null>) => Promise<void>; onCommitCreated?: (hash: string) => Promise<void> }, allowProjectRoot = false): Promise<string> {
    const workspace = await this.workspace(workspacePath, allowProjectRoot);
    if (!prepared.diffs.length) throw new Error('没有可提交的本会话变更');
    if (input.beforeCommit && prepared.diffs.some(item => item.binary || item.truncated)) throw new Error('没有可完整校验的本会话文本变更');
    if (!input.message.trim() || input.message.length > 4000 || input.message.includes('\0')) throw new Error('提交说明无效');
    for (const file of prepared.diffs) await this.validateCommitPath(workspace, file.path);
    const branch = (await this.run(workspace, ['symbolic-ref', '--quiet', 'HEAD'])).text.trim();
    if (!branch.startsWith('refs/heads/')) throw new Error('请先检出项目分支');
    const index = resolve(workspace, (await this.run(workspace, ['rev-parse', '--git-path', 'index'])).text.trim());
    const lockPath = `${index}.lock`;
    const lock = await open(lockPath, 'wx');
    try {
      return await this.temporaryIndex(async (indexFile, directory) => {
        const currentIndex = resolve(directory, 'current-index');
        await this.run(workspace, ['read-tree', 'HEAD'], { indexFile: currentIndex });
        await this.run(workspace, [...await this.mutationOverrides(workspace), 'add', '--all', '--', '.'], { indexFile: currentIndex });
        const patchFile = resolve(directory, 'session.patch');
        await writeFile(patchFile, (await this.run(workspace, ['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-renames', prepared.head, prepared.tree, '--'])).text);
        try { await this.run(workspace, ['apply', '--cached', '--reverse', '--check', patchFile], { indexFile: currentIndex }); }
        catch { throw new Error('本会话修改已被后续编辑覆盖或撤回，请先核对代码，未创建提交'); }
        await copyFile(index, indexFile);
        // 依赖文件的已知暂存版本随整文件提交；未知的暂存修改仍保留并拒绝覆盖。
        for (const file of prepared.dependencyFiles ?? []) {
          const staged = (await this.run(workspace, ['ls-files', '--stage', '-z', '--', file], { indexFile })).text;
          const entry = staged ? /^(100644|100755) ([a-f0-9]{40,64}) 0\t[^\0]+\0$/.exec(staged) : null;
          if (staged && !entry) throw new Error('依赖文件的暂存状态异常，请先核对暂存内容');
          const stagedId = entry ? `${entry[1]} ${entry[2]}` : '';
          let known = false;
          for (const tree of [prepared.head, prepared.tree, ...(prepared.dependencyTrees ?? [])]) {
            const value = (await this.run(workspace, ['ls-tree', tree, '--', file])).text;
            const blob = /^(100644|100755) blob ([a-f0-9]{40,64})\t/.exec(value);
            if (stagedId === (blob ? `${blob[1]} ${blob[2]}` : '')) { known = true; break; }
          }
          if (!known) throw new Error('依赖文件含任务快照之外的暂存修改，请先核对该文件；原暂存内容已保留');
          await this.copyTreeEntry(workspace, indexFile, prepared.head, file);
        }
        const overrides = await this.mutationOverrides(workspace);
        const author: string[] = [];
        if (input.authorName !== undefined || input.authorEmail !== undefined) {
          if (!input.authorName?.trim() || /[\x00-\x1f<>]/.test(input.authorName) || !input.authorEmail || !/^[^\s<>@]+@[^\s<>@]+$/.test(input.authorEmail)) throw new Error('提交人姓名或邮箱格式无效');
          author.push('-c', `user.name=${input.authorName.trim()}`, '-c', `user.email=${input.authorEmail.trim()}`);
        }
        await input.beforeCommit?.(prepared.files);
        const hash = (await this.run(workspace, [...overrides, ...author, 'commit-tree', prepared.tree, '-p', prepared.head, '-m', input.message.trim()])).text.trim();
        try { await this.run(workspace, ['read-tree', '-i', '-m', prepared.head, hash], { indexFile }); }
        catch { throw new Error('本会话与已有暂存内容重叠，未创建分支提交；请先核对该文件的暂存内容'); }
        await lock.writeFile(await readFile(indexFile));
        await lock.close();
        await input.onCommitCreated?.(hash);
        if ((await this.run(workspace, ['symbolic-ref', '--quiet', 'HEAD'])).text.trim() !== branch) throw new Error('确认期间项目分支已变化');
        await this.run(workspace, ['update-ref', '--create-reflog', '-m', '精工 Agent 本会话提交', branch, hash, prepared.head]);
        try { await rename(lockPath, index); }
        catch {
          await this.run(workspace, ['update-ref', branch, prepared.head, hash]);
          throw new Error('无法保存索引，已回退本次分支提交，原项目文件保持不变');
        }
        return hash;
      });
    } finally { await lock.close().catch(() => {}); await unlink(lockPath).catch(() => {}); }
  }

  async containsSessionCommit(workspacePath: string, hash: string, allowProjectRoot = false): Promise<boolean> {
    if (!/^[a-f0-9]{40,64}$/.test(hash)) throw new Error('会话提交标识无效');
    return (await this.run(await this.workspace(workspacePath, allowProjectRoot), ['merge-base', '--is-ancestor', hash, 'HEAD'], { allowMissing: true })).code === 0;
  }

  async listTreeDiffFiles(workspacePath: string, before: string, after: string, allowProjectRoot = false): Promise<{ path: string; status: string }[]> {
    if (![before, after].every(value => /^[a-f0-9]{40,64}$/.test(value))) throw new Error('会话变更快照无效');
    if (before === after) return [];
    const workspace = await this.workspace(workspacePath, allowProjectRoot);
    const listing = (await this.run(workspace, ['diff', '--no-renames', '--name-status', '-z', before, after, '--'])).text.split('\0');
    const files: { path: string; status: string }[] = [];
    for (let i = 0; i + 1 < listing.length; i += 2) {
      const status = listing[i], file = listing[i + 1];
      if (status && file) files.push({ path: file, status: status[0] });
    }
    return files;
  }

  /** 读取指定 Git 树对象中的文件内容（用于跨 Runtime 独立审查固定版本取证）。 */
  async readTreeFile(workspacePath: string, treeRef: string, filePath: string, allowProjectRoot = false): Promise<{ exists: boolean; content?: string; truncated?: boolean; sha256?: string; binary?: boolean }> {
    if (!/^[a-f0-9]{40,64}$/.test(treeRef)) throw new Error('Git 快照引用无效');
    const normalized = filePath.replaceAll('\\', '/');
    if (!normalized || normalized.startsWith('/') || normalized.split('/').some(seg => seg === '..' || !seg)) {
      throw new Error('文件路径无效');
    }
    const workspace = await this.workspace(workspacePath, allowProjectRoot);
    const result = await this.run(workspace, ['show', `${treeRef}:${normalized}`], { allowMissing: true, maxBytes: MAX_DIFF_BYTES, allowTruncate: true });
    if (result.code !== 0) return { exists: false };
    const raw = Buffer.from(result.text, 'utf8');
    const binary = raw.includes(0);
    const sha256 = createHash('sha256').update(raw).digest('hex');
    if (binary) return { exists: true, binary: true, sha256, truncated: result.truncated };
    return { exists: true, content: result.text, sha256, truncated: result.truncated };
  }

  async listCommitFiles(workspacePath: string, hash: string, allowProjectRoot = false): Promise<{ path: string; status: string }[]> {
    if (!/^[a-f0-9]{40,64}$/.test(hash)) throw new Error('会话提交标识无效');
    const workspace = await this.workspace(workspacePath, allowProjectRoot);
    const result = await this.run(workspace, ['diff-tree', '--no-commit-id', '--name-status', '-r', '--root', '-z', hash, '--'], { allowMissing: true });
    if (result.code !== 0) return [];
    const listing = result.text.split('\0');
    const files: { path: string; status: string }[] = [];
    for (let i = 0; i + 1 < listing.length; i += 2) {
      const status = listing[i], file = listing[i + 1];
      if (status && file) files.push({ path: file, status: status[0] });
    }
    return files;
  }

  async removeSessionSnapshots(workspacePath: string, sessionId: string, allowProjectRoot = false): Promise<void> {
    if (!SAFE_ID.test(sessionId)) throw new Error('会话标识无效');
    const workspace = await this.workspace(workspacePath, allowProjectRoot);
    const prefix = `refs/jinggong/sessions/${sessionId}/`;
    const refs = (await this.run(workspace, ['for-each-ref', '--format=%(refname)', prefix])).text.trim().split(/\r?\n/).filter(Boolean);
    for (const ref of refs) {
      if (!ref.startsWith(prefix)) throw new Error('会话快照引用范围异常');
      await this.run(workspace, ['update-ref', '-d', ref]);
    }
  }

  async pullBeforeSessionPush(workspacePath: string, remote: string, commits: string[], allowProjectRoot = false): Promise<GitPullBeforePushResult> {
    const workspace = await this.workspace(workspacePath, allowProjectRoot);
    const current = await this.state(workspace, allowProjectRoot);
    return this.pullBeforePushRepository(workspace, remote, current, () => this.workspace(workspace, allowProjectRoot), commits);
  }

  /** 只允许推送属于本会话的待发布提交，不要求无关工作区修改被提交。 */
  async pushSessionCommits(workspacePath: string, remote: string, commits: string[], allowProjectRoot = false): Promise<void> {
    const workspace = await this.workspace(workspacePath, allowProjectRoot), current = await this.state(workspace, allowProjectRoot);
    const { url, transport } = await this.remoteTarget(workspace, remote, current.remotes, '推送');
    const branch = `refs/heads/${current.branch}`;
    const head = (await this.run(workspace, ['rev-parse', '--verify', branch])).text.trim();
    const remoteHead = (await this.run(workspace, [...transport, 'ls-remote', '--heads', url, branch])).text.split(/\s/)[0];
    let outgoing: string[];
    try {
      if (/^[a-f0-9]{40,64}$/.test(remoteHead)) {
        outgoing = (await this.run(workspace, ['rev-list', `${remoteHead}..${head}`])).text.trim().split(/\r?\n/).filter(Boolean);
      } else {
        const firstSessionCommit = commits.find(hash => /^[a-f0-9]{40,64}$/.test(hash));
        if (!firstSessionCommit) throw new Error('会话没有可核验的提交记录');
        const base = (await this.run(workspace, ['rev-parse', '--verify', `${firstSessionCommit}^`])).text.trim();
        outgoing = (await this.run(workspace, ['rev-list', `${base}..${head}`])).text.trim().split(/\r?\n/).filter(Boolean);
      }
    }
    catch { throw new Error('远程分支已变化，请先获取远程更新再核验会话提交'); }
    if (!outgoing.length) throw new Error('本会话没有需要推送的提交');
    if (outgoing.some(hash => !commits.includes(hash))) throw new Error('待推送提交包含其他会话或外部提交，已停止推送；请先核对项目提交历史');
    try { await this.run(workspace, [...await this.mutationOverrides(workspace), ...transport, 'push', '--no-verify', '--no-follow-tags', '--recurse-submodules=no', url, `${head}:${branch}`]); }
    catch (error) { if (/^https?:/i.test(url)) throw httpTransportError('推送', error); throw error; }
    await this.updateRemoteTrackingRef(workspace, remote, current.branch, head, 'update by push');
  }

  private async changedFile(workspacePath: string, file: string, allowProjectRoot = false): Promise<{ workspace: string; path: string; tracked: boolean; inHead: boolean }> {
    const workspace = await this.workspace(workspacePath, allowProjectRoot);
    if (!file || /[\x00-\x1f\x7f]/.test(file) || isAbsolute(file) || file.split(/[\\/]/).some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) throw new Error('文件路径无效');
    const actual = (await this.diff(workspace, allowProjectRoot)).find(item => item.path === file);
    if (!actual) throw new Error('所选文件已不在当前变更中，请刷新 Git 状态');
    const target = await this.safeFile(workspace, file);
    const info = await lstat(target).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
    if (info && (info.isSymbolicLink() || (info.isFile() && info.nlink > 1) || !info.isFile())) throw new Error('不能操作符号链接、目录联接、硬链接或特殊文件');
    const tracked = (await this.run(workspace, ['ls-files', '--error-unmatch', '--', file], { allowMissing: true })).code === 0;
    const inHead = (await this.run(workspace, ['ls-tree', '-r', '--name-only', 'HEAD', '--', file], { allowMissing: true })).text.trim() === file;
    return { workspace, path: file, tracked, inHead };
  }

  /** 返回指定文件当前相对 HEAD 的完整 Diff，供右键“对比”使用。 */
  async fileDiff(workspacePath: string, file: string, allowProjectRoot = false): Promise<FileDiff> {
    const target = await this.changedFile(workspacePath, file, allowProjectRoot);
    const result = (await this.diff(target.workspace, allowProjectRoot)).find(item => item.path === target.path);
    if (!result) throw new Error('所选文件已不在当前变更中，请刷新 Git 状态');
    return result;
  }

  /** 返回当前变更文件的受控绝对路径，供主进程交给系统编辑器打开。 */
  async filePath(workspacePath: string, file: string, allowProjectRoot = false): Promise<string> {
    const target = await this.changedFile(workspacePath, file, allowProjectRoot);
    return this.safeFile(target.workspace, target.path);
  }

  /** 返回项目内受 Git 管理或未忽略的文件，供右侧项目文件树使用。 */
  async files(workspacePath: string, allowProjectRoot = false): Promise<GitFileEntry[]> {
    const workspace = await this.workspace(workspacePath, allowProjectRoot);
    const listed = (await this.run(workspace, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])).text.split('\0').filter(Boolean);
    const changed = await this.diff(workspace, allowProjectRoot);
    const status = new Map(changed.map(file => [file.path, file.status]));
    return [...new Set(listed)].slice(0, MAX_FILES * 20).map(file => ({ path: file, ...(status.has(file) ? { status: status.get(file) } : {}) }));
  }

  /** 读取项目内 UTF-8 文本文件，供右侧快速预览使用。 */
  async readFile(workspacePath: string, file: string, allowProjectRoot = false): Promise<{ path: string; absolutePath: string; content: string }> {
    const workspace = await this.workspace(workspacePath, allowProjectRoot);
    if (!file || /[\x00-\x1f\x7f]/.test(file) || isAbsolute(file) || file.split(/[\\/]/).some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) throw new Error('文件路径无效');
    const target = await this.safeFile(workspace, file);
    const info = await lstat(target);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error('只能预览普通文件');
    if (info.size > 512 * 1024) throw new Error('文件超过 512 KiB，暂不以内联方式预览');
    const value = await readFile(target, 'utf8');
    if (value.includes('\0')) throw new Error('二进制文件不以内联方式预览');
    return { path: file, absolutePath: target, content: value };
  }

  async pathForFile(workspacePath: string, file: string, allowProjectRoot = false): Promise<string> {
    const workspace = await this.workspace(workspacePath, allowProjectRoot);
    if (!file || /[\x00-\x1f\x7f]/.test(file) || isAbsolute(file) || file.split(/[\\/]/).some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) throw new Error('文件路径无效');
    return this.safeFile(workspace, file);
  }

  /** 将单个变更文件加入 Git 暂存区。 */
  async stage(workspacePath: string, file: string, allowProjectRoot = false): Promise<void> {
    const target = await this.changedFile(workspacePath, file, allowProjectRoot);
    await this.validateCommitPath(target.workspace, target.path);
    await this.run(target.workspace, [...await this.mutationOverrides(target.workspace), 'add', '--', target.path]);
  }

  /** 从 Git 暂存区移除单个文件，但保留工作区内容。 */
  async unstage(workspacePath: string, file: string, allowProjectRoot = false): Promise<void> {
    const target = await this.changedFile(workspacePath, file, allowProjectRoot);
    await this.validateCommitPath(target.workspace, target.path);
    const staged = (await this.run(target.workspace, ['diff', '--cached', '--name-only', '-z', '--', target.path])).text.split('\0').filter(Boolean);
    if (!staged.includes(target.path)) throw new Error('所选文件当前未暂存');
    await this.run(target.workspace, [...await this.mutationOverrides(target.workspace), 'restore', '--staged', '--', target.path]);
  }

  /** 丢弃单个文件相对 HEAD 的全部修改；未跟踪文件会被删除。 */
  async discard(workspacePath: string, file: string, allowProjectRoot = false): Promise<void> {
    const target = await this.changedFile(workspacePath, file, allowProjectRoot);
    if (target.inHead) {
      await this.validateCommitPath(target.workspace, target.path);
      await this.run(target.workspace, [...await this.mutationOverrides(target.workspace), 'restore', '--source=HEAD', '--staged', '--worktree', '--', target.path]);
      return;
    }
    if (target.tracked) await this.run(target.workspace, [...await this.mutationOverrides(target.workspace), 'reset', 'HEAD', '--', target.path]);
    const info = await lstat(resolve(target.workspace, target.path));
    if (info.isSymbolicLink() || (info.isFile() && info.nlink > 1) || !info.isFile()) throw new Error('不能删除符号链接、目录联接、硬链接或特殊文件');
    await unlink(resolve(target.workspace, target.path));
  }

  async state(workspacePath: string, allowProjectRoot = false): Promise<GitState> {
    const workspace = await this.workspace(workspacePath, allowProjectRoot);
    return this.repositoryState(workspace);
  }

  private async repositoryState(workspace: string): Promise<GitState> {
    const branch = (await this.run(workspace, ['branch', '--show-current'])).text.trim() || '(detached)';
    const upstream = branch === '(detached)'
      ? undefined
      : (await this.run(workspace, ['for-each-ref', '--format=%(upstream:short)', `refs/heads/${branch}`])).text.trim() || undefined;
    const raw = (await this.run(workspace, ['log', '-50', '--format=%H%x00%h%x00%an%x00%aI%x00%s%x00'])).text;
    const fields = raw.split('\0');
    const commits: GitState['commits'] = [];
    for (let index = 0; index + 4 < fields.length; index += 5) {
      const hash = fields[index].trim();
      if (/^[a-f0-9]{40,64}$/.test(hash)) commits.push({ hash, shortHash: fields[index + 1], author: fields[index + 2], date: fields[index + 3], message: fields[index + 4] });
    }
    const remotes = (await this.run(workspace, ['remote'])).text.split(/\r?\n/).filter(Boolean);
    const dirty = Boolean((await this.run(workspace, [...await this.filterOverrides(workspace), 'status', '--porcelain=v1', '-z', '--untracked-files=all'])).text);
    return { branch, upstream, commits, remotes, dirty };
  }

  private async projectRepository(project: Project): Promise<Project> {
    let ancestor = resolve(project.path);
    while (true) {
      if ((await lstat(ancestor)).isSymbolicLink()) throw new Error('项目及祖先目录不允许目录联接或符号链接');
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    const current = await this.register(project.path);
    if (current.id !== project.id || !samePath(current.path, project.path)) throw new Error('项目仓库身份已变化，请重新选择项目');
    return current;
  }

  /** 项目仓库操作独立校验已登记项目，不放宽受管工作区的身份检查。 */
  async projectState(project: Project): Promise<GitState> {
    const current = await this.projectRepository(project);
    return this.repositoryState(current.path);
  }

  async fetchProject(project: Project, remote: string): Promise<void> {
    const current = await this.projectRepository(project);
    const state = await this.repositoryState(current.path);
    const { url, transport } = await this.remoteTarget(current.path, remote, state.remotes, '获取');
    const overrides = await this.mutationOverrides(current.path);
    await this.projectRepository(project);
    try {
      await this.run(current.path, [...overrides, ...transport, 'fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--no-auto-maintenance', '--refmap=', url, `refs/heads/*:refs/remotes/${remote}/*`]);
    } catch (error) {
      if (/^https?:/i.test(url)) throw httpTransportError('获取', error);
      throw error;
    }
  }

  async pushProject(project: Project, remote: string): Promise<void> {
    const current = await this.projectRepository(project);
    const state = await this.repositoryState(current.path);
    if (state.branch === '(detached)') throw new Error('项目处于分离 HEAD 状态，请先切换到本地分支');
    if (state.dirty) throw new Error('请先提交或处理项目未提交变更，再推送项目分支');
    const { url, transport } = await this.remoteTarget(current.path, remote, state.remotes, '推送');
    const overrides = await this.mutationOverrides(current.path);
    await this.projectRepository(project);
    const latest = await this.repositoryState(current.path);
    if (latest.dirty || latest.branch !== state.branch || latest.commits[0]?.hash !== state.commits[0]?.hash) throw new Error('推送检查期间项目分支或 HEAD 已变化，请确认后重试');
    const branch = `refs/heads/${state.branch}`;
    const head = (await this.run(current.path, ['rev-parse', '--verify', `${branch}^{commit}`])).text.trim();
    try {
      await this.run(current.path, [...overrides, ...transport, 'push', '--no-verify', '--no-follow-tags', '--recurse-submodules=no', url, `${head}:${branch}`]);
    } catch (error) {
      if (/^https?:/i.test(url)) throw httpTransportError('推送', error);
      throw error;
    }
    await this.updateRemoteTrackingRef(current.path, remote, state.branch, head, 'update by push');
  }

  async pullBeforeProjectPush(project: Project, remote: string): Promise<GitPullBeforePushResult> {
    const current = await this.projectRepository(project);
    const state = await this.repositoryState(current.path);
    if (state.branch === '(detached)') throw new Error('项目处于分离 HEAD 状态，请先切换到本地分支');
    if (state.dirty) throw new Error('请先提交或处理项目未提交变更，再拉取并推送项目分支');
    return this.pullBeforePushRepository(current.path, remote, state, () => this.projectRepository(project));
  }

  async pullProject(project: Project, remote: string): Promise<void> {
    const current = await this.projectRepository(project);
    const state = await this.repositoryState(current.path);
    if (state.branch === '(detached)') throw new Error('项目处于分离 HEAD 状态，请先切换到本地分支');
    await this.pullRepository(current.path, remote, state, () => this.projectRepository(project));
  }

  /** 返回不含远程地址的仓库身份，任务工作区用它校验跨项目误配。 */
  async repositoryIdentity(projectPath: string): Promise<string> {
    const project = await this.register(projectPath);
    return this.commonRepositoryIdentity(project.path);
  }

  private async commonRepositoryIdentity(workspace: string): Promise<string> {
    const value = (await this.run(workspace, ['rev-parse', '--git-common-dir'])).text.trim();
    const canonical = await realpath(resolve(workspace, value));
    return createHash('sha256').update(process.platform === 'win32' ? canonical.toLowerCase() : canonical).digest('hex');
  }

  /** 只读取受管工作区身份、完整HEAD与冲突状态，不修改索引或分支。 */
  async inspectWorkspace(workspacePath: string, options: { allowProjectRoot?: boolean } = {}): Promise<GitWorkspaceMetadata> {
    if (options.allowProjectRoot) await mkdir(this.rootWorkspaces, { recursive: true });
    const workspace = await this.workspace(workspacePath, options.allowProjectRoot);
    const overrides = await this.filterOverrides(workspace);
    const head = (await this.run(workspace, ['rev-parse', '--verify', 'HEAD^{commit}'])).text.trim();
    const branch = (await this.run(workspace, ['branch', '--show-current'])).text.trim();
    const raw = await this.run(workspace, [...overrides, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], { maxBytes: 1024 * 1024, allowTruncate: true });
    const unmerged = await this.run(workspace, ['ls-files', '--unmerged', '-z', '--'], { maxBytes: 1024 * 1024, allowTruncate: true });
    const indexFlags = await this.run(workspace, ['ls-files', '-v', '-z', '--'], { maxBytes: 1024 * 1024, allowTruncate: true });
    const unmergedFiles = [...new Set(unmerged.text.split('\0').filter(Boolean).map(item => item.slice(item.indexOf('\t') + 1)))].sort();
    const unsafeIndexFiles = indexFlags.text.split('\0').filter(item => /^[a-zS] /.test(item)).map(item => item.slice(2)).sort();
    const repositoryId = await this.commonRepositoryIdentity(workspace);
    return { path: workspace, branch, head, repositoryId, dirty: Boolean(raw.text), unmergedFiles, unsafeIndexFiles,
      truncated: raw.truncated || unmerged.truncated || indexFlags.truncated,
      stateHash: createHash('sha256').update(JSON.stringify({ head, branch, raw: raw.text, unmerged: unmerged.text, unsafeIndexFiles, repositoryId })).digest('hex') };
  }

  /** 同时保留冻结基准以来的提交成果、暂存、未暂存和未跟踪变更。 */
  async changesSince(workspacePath: string, baseCommit: string, options: { allowProjectRoot?: boolean; rejectSensitivePaths?: boolean } = {}): Promise<GitWorkspaceChanges> {
    if (!/^[a-f0-9]{40,64}$/.test(baseCommit)) throw new Error('任务基准提交必须为完整SHA');
    const workspace = await this.workspace(workspacePath, options.allowProjectRoot);
    await this.run(workspace, ['rev-parse', '--verify', `${baseCommit}^{commit}`]);
    const head = (await this.run(workspace, ['rev-parse', '--verify', 'HEAD^{commit}'])).text.trim();
    const baseIsAncestor = (await this.run(workspace, ['merge-base', '--is-ancestor', baseCommit, head], { allowMissing: true })).code === 0;
    const overrides = await this.filterOverrides(workspace);
    const sources: Array<{ layer: GitWorkspaceChange['layer']; args: string[]; names: string[] }> = [
      { layer: 'committed', args: [baseCommit, head], names: [] },
      { layer: 'staged', args: ['--cached', 'HEAD'], names: [] },
      { layer: 'unstaged', args: [], names: [] },
    ];
    const entries: Array<{ layer: GitWorkspaceChange['layer']; path: string; status: string; previousPath?: string; args: string[] }> = [];
    let truncated = false;
    for (const source of sources) {
      const listing = await this.run(workspace, [...overrides, 'diff', '--no-ext-diff', '--no-textconv', '--find-renames=50%', '--name-status', '-z', ...source.args, '--'], { maxBytes: 1024 * 1024, allowTruncate: true });
      truncated ||= listing.truncated;
      const fields = listing.text.split('\0');
      for (let index = 0; index + 1 < fields.length && fields[index];) {
        const status = fields[index++];
        const previous = fields[index++];
        const renamed = /^[RC]/.test(status);
        const file = renamed ? fields[index++] : previous;
        if (!file) { truncated = true; break; }
        entries.push({ layer: source.layer, path: file, status: status[0], ...(renamed ? { previousPath: previous } : {}), args: source.args });
      }
    }
    const untracked = await this.run(workspace, ['ls-files', '--others', '--exclude-standard', '-z', '--'], { maxBytes: 1024 * 1024, allowTruncate: true });
    truncated ||= untracked.truncated;
    entries.push(...untracked.text.split('\0').filter(Boolean).map(path => ({ layer: 'untracked' as const, path, status: 'A', args: [] })));
    if (entries.length > MAX_FILES) truncated = true;
    const changes: GitWorkspaceChange[] = [];
    let remainingBytes = 2 * 1024 * 1024;
    for (const entry of entries.slice(0, MAX_FILES)) {
      const unsafeReasons: string[] = [];
      for (const file of [entry.previousPath, entry.path].filter((value): value is string => Boolean(value))) {
        try { await this.validateCommitPath(workspace, file); }
        catch (error) { unsafeReasons.push(error instanceof Error ? error.message : '变更路径检查失败'); }
        if (options.rejectSensitivePaths && isSensitiveTaskPath(file)) unsafeReasons.push('变更包含敏感文件路径，未读取变更正文');
      }
      let patch = '', binary = false, clipped = false;
      if (unsafeReasons.length) patch = '路径存在安全风险，未读取变更正文。';
      else if (remainingBytes <= 0) { patch = '变更正文超过本次检查上限，未读取其余正文。'; clipped = true; }
      else if (entry.layer === 'untracked') {
        const absolute = await this.safeFile(workspace, entry.path);
        const info = await lstat(absolute);
        const handle = await open(absolute, 'r');
        let bytes: Buffer;
        try {
          bytes = Buffer.alloc(Math.min(info.size, MAX_DIFF_BYTES, remainingBytes));
          const read = await handle.read(bytes, 0, bytes.length, 0);
          bytes = bytes.subarray(0, read.bytesRead);
        } finally { await handle.close(); }
        clipped = info.size > bytes.length;
        try {
          if (bytes.includes(0)) throw new Error('binary');
          const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
          const lines = text.split('\n');
          if (lines.at(-1) === '') lines.pop();
          const header = `diff --git a/${entry.path} b/${entry.path}\nnew file mode 100644\n--- /dev/null\n+++ b/${entry.path}\n`;
          patch = header + (lines.length ? `@@ -0,0 +1,${lines.length} @@\n${lines.map(line => `+${line}`).join('\n')}\n${text.endsWith('\n') ? '' : '\\ No newline at end of file\n'}` : '');
        } catch { binary = true; patch = `新增二进制文件，内容哈希：${createHash('sha256').update(bytes).digest('hex')}`; }
      } else {
        const value = await this.run(workspace, [...overrides, 'diff', '--no-ext-diff', '--no-textconv', '--find-renames=50%', ...entry.args, '--', ...[entry.previousPath, entry.path].filter((value): value is string => Boolean(value))], { maxBytes: Math.max(1, Math.min(MAX_DIFF_BYTES, remainingBytes)), allowTruncate: true });
        patch = value.text; clipped = value.truncated;
        binary = /(?:^|\n)Binary files .+ differ(?:\n|$)/.test(patch);
      }
      remainingBytes -= Buffer.byteLength(patch);
      truncated ||= clipped;
      changes.push({ path: entry.path, status: entry.status, layer: entry.layer, ...(entry.previousPath ? { previousPath: entry.previousPath } : {}), diff: patch, binary, truncated: clipped,
        contentHash: createHash('sha256').update(patch).digest('hex'), unsafeReasons });
    }
    return { baseCommit, head, baseIsAncestor, changes, truncated,
      fingerprint: createHash('sha256').update(JSON.stringify({ baseCommit, head, baseIsAncestor, truncated, changes: changes.map(({ diff: _diff, ...item }) => item) })).digest('hex') };
  }

  /** 检查集成可能触达的目标路径，包含被status忽略的同名文件；仅检查，不覆盖。 */
  async inspectIncomingPaths(workspacePath: string, files: string[], options: { allowProjectRoot?: boolean } = {}): Promise<GitIncomingPathRisk[]> {
    const workspace = await this.workspace(workspacePath, options.allowProjectRoot);
    if (files.length > MAX_FILES) return [{ path: '（完整清单）', reason: '目标路径检查数量超过上限' }];
    const risks: GitIncomingPathRisk[] = [];
    for (const file of [...new Set(files)]) {
      try { await this.validateCommitPath(workspace, file); }
      catch (error) { risks.push({ path: file, reason: error instanceof Error ? error.message : '目标路径检查失败' }); continue; }
      let current = workspace;
      for (const part of file.split(/[\\/]/)) {
        current = resolve(current, part);
        const info = await lstat(current).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
        if (!info) break;
        const leaf = samePath(current, resolve(workspace, file));
        if ((!leaf && !info.isDirectory()) || (leaf && !info.isFile())) { risks.push({ path: file, reason: '目标路径存在文件/目录祖先重叠' }); break; }
        if (leaf) {
          const tracked = (await this.run(workspace, ['ls-tree', '-z', 'HEAD', '--', file])).text;
          if (!tracked) {
            risks.push({ path: file, reason: '目标存在未跟踪或被忽略的同名文件，不能覆盖' });
          }
        }
      }
    }
    return risks;
  }

  async removeWorkspace(workspacePath: string): Promise<void> {
    const workspace = await this.workspace(workspacePath);
    const current = await this.state(workspace);
    if (current.dirty) throw new Error('会话工作区有未提交改动，请先提交或导出后再删除会话');
    const commonDirValue = (await this.run(workspace, ['rev-parse', '--git-common-dir'])).text.trim();
    const commonDir = resolve(workspace, commonDirValue);
    const repoRoot = dirname(commonDir);
    await this.run(repoRoot, ['worktree', 'remove', workspace]);
    if (current.branch && current.branch.startsWith('agent/')) {
      // 仅在隔离分支没有未合并提交时顺手清理分支引用，避免丢失用户提交。
      await this.run(repoRoot, ['branch', '-d', current.branch], { allowMissing: true }).catch(() => {});
    }
  }

  async mergeWorkspaceToProject(workspacePath: string, projectPath: string): Promise<{ sourceBranch: string; targetBranch: string; mergedCommit: string; fastForward: boolean; commitCount: number }> {
    const workspace = await this.workspace(workspacePath);
    const project = await this.register(projectPath);
    const [worktreeRepoId, projectRepoId] = await Promise.all([this.commonRepositoryIdentity(workspace), this.commonRepositoryIdentity(project.path)]);
    if (worktreeRepoId !== projectRepoId) throw new Error('隔离工作区与目标项目不属于同一 Git 仓库');
    const sourceState = await this.state(workspace);
    if (sourceState.dirty) throw new Error('隔离工作区有未提交变更，请先提交后再合并到项目分支');
    if (!sourceState.branch || sourceState.branch === '(detached)') throw new Error('隔离工作区当前不在有效分支上');
    const targetState = await this.projectState(project);
    if (!targetState.branch || targetState.branch === '(detached)') throw new Error('项目主目录处于分离 HEAD 状态，请先切换到本地分支');
    if (targetState.dirty) throw new Error('项目主目录有未提交变更，请先提交或整理后再合并隔离分支');
    if (targetState.branch === sourceState.branch) throw new Error('项目主目录与隔离工作区处于同一分支，无需合并');
    const sourceHead = (await this.run(workspace, ['rev-parse', '--verify', `refs/heads/${sourceState.branch}^{commit}`])).text.trim();
    const targetHead = (await this.run(project.path, ['rev-parse', '--verify', `refs/heads/${targetState.branch}^{commit}`])).text.trim();
    const outgoing = (await this.run(project.path, ['rev-list', `${targetHead}..${sourceHead}`])).text.trim().split(/\r?\n/).filter(Boolean);
    if (!outgoing.length) throw new Error(`当前隔离分支（${sourceState.branch}）没有需要合并到 ${targetState.branch} 的新提交`);
    const fastForward = (await this.run(project.path, ['merge-base', '--is-ancestor', targetHead, sourceHead], { allowMissing: true })).code === 0;
    const overrides = [...await this.mutationOverrides(project.path), '-c', 'submodule.recurse=false', '-c', 'merge.verifySignatures=false', '-c', 'gc.auto=0'];
    try {
      await this.run(project.path, [...overrides, 'merge', '--no-edit', '--no-autostash', '--no-gpg-sign', '--no-overwrite-ignore', '--no-stat', '--quiet', ...(fastForward ? ['--ff-only'] : ['-m', `合并会话隔离分支 ${sourceState.branch}`]), sourceHead]);
    } catch {
      await this.run(project.path, [...overrides, 'merge', '--abort'], { allowMissing: true }).catch(() => {});
      throw new Error(`合并隔离分支 ${sourceState.branch} 到 ${targetState.branch} 存在代码冲突，已中止合并并保持项目目录原样；请人工处理冲突`);
    }
    const mergedCommit = (await this.run(project.path, ['rev-parse', '--verify', 'HEAD^{commit}'])).text.trim();
    return { sourceBranch: sourceState.branch, targetBranch: targetState.branch, mergedCommit, fastForward, commitCount: outgoing.length };
  }

  async generateCommitMessage(workspacePath: string, sessionDiffs?: FileDiff[], allowProjectRoot = false): Promise<string> {
    const diffs = sessionDiffs ?? await this.diff(workspacePath, allowProjectRoot);
    const actual = diffs.filter((item) => item.status !== '!');
    if (!actual.length) throw new Error('当前隔离工作区没有可提交变更');
    const counts = { A: 0, D: 0, M: 0 };
    for (const item of actual) counts[item.status === 'A' ? 'A' : item.status === 'D' ? 'D' : 'M']++;
    const names = actual.slice(0, 3).map((item) => basename(item.path)).join('、');
    return `更新${names}${actual.length > 3 ? '等文件' : ''}（新增${counts.A}、修改${counts.M}、删除${counts.D}）`;
  }

  private async mutationOverrides(workspace: string): Promise<string[]> {
    const hookDirectory = resolve(this.rootWorkspaces, '.disabled-hooks');
    await mkdir(hookDirectory, { recursive: true });
    if ((await lstat(hookDirectory)).isSymbolicLink() || (await readdir(hookDirectory)).length) throw new Error('安全 Hook 目录状态异常，操作已拒绝');
    return ['-c', `core.hooksPath=${hookDirectory}`, '-c', 'commit.gpgsign=false', ...await this.filterOverrides(workspace)];
  }

  private async validateCommitPath(workspace: string, file: string, rejectSensitive = false): Promise<void> {
    if (!file || isAbsolute(file) || /[:\x00-\x1f]/.test(file)) throw new Error('提交文件路径无效');
    const segments = file.split(/[\\/]/);
    if (segments.some((part) => !part || part === '.' || part === '..')) throw new Error('提交文件路径无效');
    if (rejectSensitive && isSensitiveTaskPath(file)) throw new Error('提交包含敏感文件路径，已拒绝');
    let current = workspace;
    for (const part of segments) {
      current = resolve(current, part);
      const info = await lstat(current).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
      if (!info) break;
      if (info.isSymbolicLink() || (info.isFile() && info.nlink > 1)) throw new Error('提交包含符号链接、目录联接或硬链接，已拒绝');
      if (current === resolve(workspace, file) && !info.isFile()) throw new Error('提交目标必须为普通文件，禁止子模块或特殊文件');
    }
    await this.safeFile(workspace, file);
  }

  async commit(workspacePath: string, input: { message: string; authorName?: string; authorEmail?: string; files?: string[]; beforeCommit?: (files: Map<string, string | null>) => Promise<void> }, allowProjectRoot = false): Promise<string> {
    const workspace = await this.workspace(workspacePath, allowProjectRoot);
    const branchName = (await this.run(workspace, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowMissing: true })).text.trim();
    if (!branchName || branchName === '(detached)') throw new Error('项目处于分离 HEAD 状态，请先切换到本地分支');
    if (!input.message?.trim() || input.message.length > 4000 || /\x00/.test(input.message)) throw new Error('提交说明为空或超过长度限制');
    const overrides = await this.mutationOverrides(workspace);
    const raw = (await this.run(workspace, [...overrides, 'status', '--porcelain=v1', '-z', '--untracked-files=all'])).text;
    const entries = raw.split('\0').filter(Boolean);
    if (entries.some((item) => /[U]/.test(item.slice(0, 2)))) throw new Error('请先处理工作区合并冲突');
    const changed = entries.map((item) => item.slice(3));
    const files = input.files ?? changed;
    if (!files.length || files.length > MAX_FILES || new Set(files).size !== files.length || files.some((file) => !changed.includes(file))) throw new Error('提交文件清单为空、超限或与实际变更不一致');
    for (const file of files) await this.validateCommitPath(workspace, file, true);
    const stagedBefore = (await this.run(workspace, ['diff', '--cached', '--name-only', '-z', '--'])).text.split('\0').filter(Boolean);
    if (stagedBefore.some((file) => !files.includes(file))) throw new Error('暂存区包含本次文件清单以外的变更，请先人工处理');
    const author = [];
    if (input.authorName !== undefined || input.authorEmail !== undefined) {
      if (!input.authorName?.trim() || !input.authorEmail?.trim() || /[\x00-\x1f<>]/.test(input.authorName) || !/^[^\s<>@]+@[^\s<>@]+$/.test(input.authorEmail)) throw new Error('提交人姓名或邮箱格式无效');
      author.push('-c', `user.name=${input.authorName.trim()}`, '-c', `user.email=${input.authorEmail.trim()}`);
    }
    await this.run(workspace, [...overrides, 'add', '--all', '--', ...files]);
    // 项目会话直接使用所选项目目录，提交必须落到项目当前分支；历史隔离工作区的
    // 当前分支本身就是 agent/<sessionId>，因此仍保持原有提交链路。
    const branch = `refs/heads/${branchName}`;
    const oldHead = (await this.run(workspace, ['rev-parse', '--verify', `${branch}^{commit}`])).text.trim();
    const tree = (await this.run(workspace, [...overrides, 'write-tree'])).text.trim();
    const stagedAfter = (await this.run(workspace, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', oldHead, tree, '--'])).text.split('\0').filter(Boolean);
    if (!stagedAfter.length) throw new Error('当前文件清单没有可提交变更');
    if (stagedAfter.some((file) => !files.includes(file))) throw new Error('暂存区发生并发变化，已停止提交');
    for (const file of stagedAfter) await this.validateCommitPath(workspace, file, true);
    const stagedContent = new Map<string, string | null>();
    for (const file of stagedAfter) {
      const entry = (await this.run(workspace, ['ls-tree', '-z', tree, '--', file])).text;
      if (!entry) { stagedContent.set(file, null); continue; }
      const metadata = /^(100644|100755) blob ([a-f0-9]{40,64})\t/.exec(entry);
      if (!metadata) throw new Error('提交快照包含链接、子模块或特殊文件，已拒绝');
      const size = Number((await this.run(workspace, ['cat-file', '-s', metadata[2]])).text.trim());
      if (!Number.isSafeInteger(size) || size > MAX_DIFF_BYTES) throw new Error('提交规则校验的单个文本文件不能超过 512 KiB；尚未创建提交');
      stagedContent.set(file, (await this.run(workspace, ['cat-file', 'blob', metadata[2]], { maxBytes: MAX_DIFF_BYTES + 1, strictText: true })).text);
    }
    await input.beforeCommit?.(stagedContent);
    if ((await this.run(workspace, [...overrides, 'write-tree'])).text.trim() !== tree) throw new Error('规则检查期间暂存区发生并发变化，已停止提交');
    await this.workspace(workspace, allowProjectRoot);
    // 固定 tree 创建对象，再以旧提交 SHA 为条件原子更新指定 agent 分支。
    const hash = (await this.run(workspace, [...overrides, ...author, 'commit-tree', tree, '-p', oldHead, '-m', input.message.trim()])).text.trim();
    await this.run(workspace, [...overrides, 'update-ref', '--create-reflog', '-m', '精工 Agent 提交', branch, hash, oldHead]);
    return hash;
  }

  private async credentialOverrides(workspace: string): Promise<string[]> {
    const configured = (await this.run(workspace, ['config', '--null', '--show-scope', '--get-regexp', String.raw`^credential(\..*)?\.helper$`], { allowMissing: true })).text.split('\0');
    const keys = new Set(['credential.helper']);
    const trusted: Array<{ key: string; value: string }> = [];
    for (let index = 0; index + 1 < configured.length; index += 2) {
      const scope = configured[index], item = configured[index + 1], separator = item.indexOf('\n');
      if (separator < 0) throw new Error('Git 凭据管理器配置格式无效，请检查本机 Git 配置');
      const key = item.slice(0, separator), value = item.slice(separator + 1);
      if (!/^credential(?:\..*)?\.helper$/i.test(key) || /[\x00-\x1f\x7f]/.test(key)) throw new Error('Git 凭据管理器配置名称无效，请先由管理员审核');
      keys.add(key);
      if (scope === 'system' || scope === 'global') trusted.push({ key, value });
    }
    // 先清除通用及 URL 专用 helper，再按原顺序恢复可信配置，仓库不能注入任意凭据脚本。
    return [...[...keys].flatMap(key => ['-c', `${key}=`]), ...trusted.flatMap(({ key, value }) => ['-c', `${key}=${value}`])];
  }

  private async remoteTarget(workspace: string, remote: string, remotes: string[], operation: '推送' | '拉取' | '获取'): Promise<{ url: string; transport: string[] }> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(remote)) throw new Error('远程仓库名称无效');
    if (!remotes.includes(remote)) throw new Error('所选远程仓库不存在');
    const rewrites = (await this.run(workspace, ['config', '--name-only', '--get-regexp', '^url\.'], { allowMissing: true })).text;
    if (rewrites.trim()) throw new Error(`Git 配置含 URL 重写规则，${operation}前需由管理员移除或审核`);
    const pushUrls = operation === '推送' ? (await this.run(workspace, ['config', '--get-all', `remote.${remote}.pushurl`], { allowMissing: true })).text.trim() : '';
    const configured = pushUrls || (await this.run(workspace, ['config', '--get-all', `remote.${remote}.url`], { allowMissing: true })).text.trim();
    const urls = configured.split(/\r?\n/).filter(Boolean);
    if (urls.length !== 1 || /[\x00-\x20]/.test(urls[0].replaceAll(' ', '')) || urls[0].startsWith('-')) throw new Error('远程仓库必须配置单一受支持地址');
    const url = urls[0];
    let local = false;
    if (isAbsolute(url) && !/^[/\\]{2}/.test(url)) {
      const target = await realpath(url);
      if ((await lstat(url)).isSymbolicLink() || (await this.run(target, ['rev-parse', '--is-bare-repository'])).text.trim() !== 'true') throw new Error(`本地${operation}目标必须为真实 Bare 仓库`);
      local = true;
    } else if (/^[A-Za-z0-9._-]+@[A-Za-z0-9][A-Za-z0-9.-]*:[^\s]+$/.test(url)) {
      // Git 标准 SSH scp 地址，协议固定为 SSH。
    } else {
      let parsed: URL;
      try { parsed = new URL(url); } catch { throw new Error('仅支持 HTTPS、SSH 或本地 Bare 仓库'); }
      // 内网 Git 服务常使用 HTTP。允许不带嵌入式凭据的 HTTP/HTTPS，认证仍由
      // Git 的外部凭据管理器或 SSH Agent 负责；URL 本身不能携带账号、口令、查询参数或片段。
      if (!['http:', 'https:', 'ssh:'].includes(parsed.protocol) || parsed.password || (['http:', 'https:'].includes(parsed.protocol) && parsed.username) || parsed.search || parsed.hash) throw new Error('远程地址协议不受支持或包含凭据');
    }
    const credentials = /^https?:/i.test(url) ? await this.credentialOverrides(workspace) : ['-c', 'credential.helper='];
    return { url, transport: ['-c', 'core.sshCommand=ssh', '-c', 'core.askPass=', ...credentials, '-c', 'protocol.allow=never', '-c', 'protocol.http.allow=always', '-c', 'protocol.https.allow=always', '-c', 'protocol.ssh.allow=always', '-c', `protocol.file.allow=${local ? 'always' : 'never'}`] };
  }

  private async updateRemoteTrackingRef(workspace: string, remote: string, branchName: string, targetCommit: string, reason: string): Promise<void> {
    if (!branchName || branchName === '(detached)' || !/^[a-f0-9]{40,64}$/.test(targetCommit)) return;
    await this.run(workspace, ['update-ref', '--create-reflog', '-m', reason, `refs/remotes/${remote}/${branchName}`, targetCommit]);
  }

  async push(workspacePath: string, remote: string, allowProjectRoot = false): Promise<void> {
    const workspace = await this.workspace(workspacePath, allowProjectRoot);
    const current = await this.state(workspace, allowProjectRoot);
    if (current.dirty) throw new Error('请先提交或处理未提交变更，再推送当前 agent 分支');
    const { url, transport } = await this.remoteTarget(workspace, remote, current.remotes, '推送');
    const overrides = await this.mutationOverrides(workspace);
    await this.workspace(workspace, allowProjectRoot);
    const branch = `refs/heads/${current.branch}`;
    const head = (await this.run(workspace, ['rev-parse', '--verify', `${branch}^{commit}`])).text.trim();
    try {
      await this.run(workspace, [...overrides, ...transport, 'push', '--no-verify', '--no-follow-tags', '--recurse-submodules=no', url, `${head}:${branch}`]);
    } catch (error) {
      if (/^https?:/i.test(url)) throw httpTransportError('推送', error);
      throw error;
    }
    await this.updateRemoteTrackingRef(workspace, remote, current.branch, head, 'update by push');
  }

  async pull(workspacePath: string, remote: string, allowProjectRoot = false): Promise<void> {
    const workspace = await this.workspace(workspacePath, allowProjectRoot);
    const current = await this.state(workspace, allowProjectRoot);
    await this.pullRepository(workspace, remote, current, () => this.workspace(workspace, allowProjectRoot));
  }

  private async pullBeforePushRepository(workspace: string, remote: string, current: GitState, validateIdentity: () => Promise<unknown>, sessionCommits?: string[]): Promise<GitPullBeforePushResult> {
    if (!current.branch || current.branch === '(detached)') throw new Error('项目处于分离 HEAD 状态，请先切换到本地分支');
    const { url, transport } = await this.remoteTarget(workspace, remote, current.remotes, '拉取');
    const overrides = [...await this.mutationOverrides(workspace), '-c', 'submodule.recurse=false', '-c', 'merge.verifySignatures=false', '-c', 'gc.auto=0'];
    const branch = `refs/heads/${current.branch}`;
    const oldHead = (await this.run(workspace, ['rev-parse', '--verify', `${branch}^{commit}`])).text.trim();
    const network = async (args: string[]) => {
      try { return await this.run(workspace, [...overrides, ...transport, ...args]); }
      catch (error) {
        if (/^https?:/i.test(url)) throw httpTransportError('拉取', error);
        throw error;
      }
    };
    const advertised = (await network(['ls-remote', '--heads', url, branch])).text.trim();
    if (!advertised) {
      if (sessionCommits && !sessionCommits.some(hash => /^[a-f0-9]{40,64}$/.test(hash))) throw new Error('会话没有可核验的提交记录');
      return { pulled: false, upToDate: true };
    }
    if (!new RegExp(`^[a-f0-9]{40,64}\t${branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`).test(advertised)) throw new Error('远程同名分支响应异常，已停止推送前拉取');
    const temporary = `refs/jinggong-pull/${randomUUID()}`;
    try {
      await network(['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--no-auto-maintenance', '--refmap=', url, `${branch}:${temporary}`]);
      const target = (await this.run(workspace, ['rev-parse', '--verify', `${temporary}^{commit}`])).text.trim();
      await this.updateRemoteTrackingRef(workspace, remote, current.branch, target, 'update by fetch');
      if (target === oldHead) {
        if (sessionCommits) throw new Error('本会话没有需要推送的提交');
        return { pulled: false, remoteHead: target, upToDate: true };
      }
      if ((await this.run(workspace, ['merge-base', '--is-ancestor', target, oldHead], { allowMissing: true })).code === 0) {
        if (sessionCommits) {
          const outgoing = (await this.run(workspace, ['rev-list', `${target}..${oldHead}`])).text.trim().split(/\r?\n/).filter(Boolean);
          if (!outgoing.length) throw new Error('本会话没有需要推送的提交');
          if (outgoing.some(hash => !sessionCommits.includes(hash))) throw new Error('待推送提交包含其他会话或外部提交，已停止推送；请先核对项目提交历史');
        }
        return { pulled: false, remoteHead: target, upToDate: true };
      }
      const mergeBase = (await this.run(workspace, ['merge-base', oldHead, target], { allowMissing: true })).text.trim();
      if (!mergeBase) throw new Error('本地分支与远程同名分支无共同祖先，无法自动拉取合并；请人工处理后再推送');
      if (sessionCommits) {
        const localUnpushed = (await this.run(workspace, ['rev-list', `${mergeBase}..${oldHead}`])).text.trim().split(/\r?\n/).filter(Boolean);
        if (localUnpushed.some(hash => !sessionCommits.includes(hash))) throw new Error('待推送提交包含其他会话或外部提交，已停止拉取与推送；请先核对项目提交历史');
      }
      const changed = (await this.run(workspace, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', mergeBase, target, '--'])).text.split('\0').filter(Boolean);
      for (const file of changed) {
        await this.safeFile(workspace, file);
        let candidate = workspace;
        for (const segment of file.split('/')) {
          candidate = resolve(candidate, segment);
          const info = await lstat(candidate).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
          if (!info) break;
          if (info.isSymbolicLink() || (info.isFile() && info.nlink > 1)) throw new Error('拉取涉及符号链接、目录联接或硬链接，已拒绝覆盖');
        }
        const entry = (await this.run(workspace, ['ls-tree', '-z', target, '--', file])).text;
        if (entry && !/^(100644|100755) blob [a-f0-9]{40,64}\t/.test(entry)) throw new Error('远程变更包含链接、子模块或特殊文件，请人工审核后拉取');
      }
      await validateIdentity();
      if (mergeBase === oldHead) {
        try {
          await this.run(workspace, [...overrides, 'merge', '--ff-only', '--no-edit', '--no-autostash', '--no-gpg-sign', '--no-overwrite-ignore', '--no-stat', '--quiet', target]);
        } catch {
          throw new Error('推送前快进拉取失败，请检查本地未提交或被忽略文件、工作区锁与目录权限；请人工确认后重试');
        }
        if (sessionCommits) throw new Error('已拉取远程最新代码，本会话没有需要推送的提交');
        return { pulled: true, remoteHead: target, upToDate: false };
      }
      try {
        await this.run(workspace, [...overrides, 'merge', '--no-edit', '--no-autostash', '--no-gpg-sign', '--no-overwrite-ignore', '--no-stat', '--quiet', '-m', `合并远程分支 ${remote}/${current.branch}`, target]);
      } catch {
        await this.run(workspace, [...overrides, 'merge', '--abort'], { allowMissing: true }).catch(() => {});
        throw new Error(`推送前拉取 ${remote}/${current.branch} 失败（存在代码冲突或与本地未提交修改重叠），已中止合并并取消推送；请先人工处理冲突后再推送`);
      }
      const newHead = (await this.run(workspace, ['rev-parse', '--verify', `${branch}^{commit}`])).text.trim();
      return { pulled: true, ...(newHead !== oldHead && newHead !== target ? { mergedCommit: newHead } : {}), remoteHead: target, upToDate: false };
    } finally {
      await this.run(workspace, ['update-ref', '-d', temporary], { allowMissing: true }).catch(() => {});
    }
  }

  private async pullRepository(workspace: string, remote: string, current: GitState, validateIdentity: () => Promise<unknown>): Promise<void> {
    if (current.dirty) throw new Error('请先提交或处理未提交变更，再拉取当前分支');
    const { url, transport } = await this.remoteTarget(workspace, remote, current.remotes, '拉取');
    const overrides = [...await this.mutationOverrides(workspace), '-c', 'submodule.recurse=false', '-c', 'merge.verifySignatures=false', '-c', 'gc.auto=0'];
    const branch = `refs/heads/${current.branch}`;
    const oldHead = (await this.run(workspace, ['rev-parse', '--verify', `${branch}^{commit}`])).text.trim();
    const temporary = `refs/jinggong-pull/${randomUUID()}`;
    const network = async (args: string[]) => {
      try { return await this.run(workspace, [...overrides, ...transport, ...args]); }
      catch (error) {
        if (/^https?:/i.test(url)) throw httpTransportError('拉取', error);
        throw error;
      }
    };
    const advertised = (await network(['ls-remote', '--heads', url, branch])).text.trim();
    if (!advertised) throw new Error('远程仓库不存在与当前分支同名的分支，请先推送该分支或由人工确认');
    if (!new RegExp(`^[a-f0-9]{40,64}\\t${branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`).test(advertised)) throw new Error('远程同名分支响应异常，已停止拉取');
    try {
      // 显式 URL 与独立临时 ref 避免应用仓库自定义 fetch refspec 或改动其他分支。
      await network(['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--no-auto-maintenance', '--refmap=', url, `${branch}:${temporary}`]);
      const target = (await this.run(workspace, ['rev-parse', '--verify', `${temporary}^{commit}`])).text.trim();
      if (target === oldHead) {
        await this.updateRemoteTrackingRef(workspace, remote, current.branch, target, 'update by fetch');
        return;
      }
      if ((await this.run(workspace, ['merge-base', '--is-ancestor', oldHead, target], { allowMissing: true })).code !== 0) {
        if ((await this.run(workspace, ['merge-base', '--is-ancestor', target, oldHead], { allowMissing: true })).code === 0) {
          await this.updateRemoteTrackingRef(workspace, remote, current.branch, target, 'update by fetch');
          return;
        }
        throw new Error('远程同名分支与本地已分叉，无法仅快进拉取；请人工处理，未合并或覆盖本地提交');
      }
      const changed = (await this.run(workspace, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', oldHead, target, '--'])).text.split('\0').filter(Boolean);
      for (const file of changed) {
        await this.safeFile(workspace, file);
        let candidate = workspace;
        for (const segment of file.split('/')) {
          candidate = resolve(candidate, segment);
          const info = await lstat(candidate).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
          if (!info) break;
          if (info.isSymbolicLink() || (info.isFile() && info.nlink > 1)) throw new Error('拉取涉及符号链接、目录联接或硬链接，已拒绝覆盖');
        }
        const entry = (await this.run(workspace, ['ls-tree', '-z', target, '--', file])).text;
        if (entry && !/^(100644|100755) blob [a-f0-9]{40,64}\t/.test(entry)) throw new Error('远程变更包含链接、子模块或特殊文件，请人工审核后拉取');
      }
      await validateIdentity();
      const latest = await this.repositoryState(workspace);
      if (latest.dirty || latest.branch !== current.branch || latest.commits[0]?.hash !== oldHead) throw new Error('拉取检查期间工作区、分支或 HEAD 已变化，请确认后重试');
      // Git 自身仅快进更新工作树、索引与 HEAD；禁止合并提交和自动暂存。
      try {
        await this.run(workspace, [...overrides, 'merge', '--ff-only', '--no-edit', '--no-autostash', '--no-gpg-sign', '--no-overwrite-ignore', '--no-stat', '--quiet', target]);
      } catch {
        throw new Error('无法完成快进拉取，请检查本地未提交或被忽略文件、工作区锁与目录权限；请人工确认后重试');
      }
      await this.updateRemoteTrackingRef(workspace, remote, current.branch, target, 'update by fetch');
    } finally {
      await this.run(workspace, ['update-ref', '-d', temporary]);
    }
  }
}
