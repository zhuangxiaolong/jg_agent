import { link, lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

const MAX_READ_FILE_BYTES = 16 * 1024 * 1024;
const MAX_WRITE_FILE_BYTES = 128 * 1024;
const MAX_OUTPUT_CHARS = 12000;
const MAX_SERIALIZED_CHARS = 24000;
const IGNORED_DIRECTORIES = new Set(['.git', '.codex', '.ssh', '.aws', '.azure', '.gnupg', 'node_modules', 'bin', 'obj', 'dist', 'release', 'target', '.vs', '.idea']);
const ALLOWED_EXTENSIONS = new Set(['.cs', '.csproj', '.sln', '.md', '.txt', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.yaml', '.yml', '.xml', '.props', '.targets', '.html', '.css', '.scss', '.sql', '.ps1', '.cmd', '.bat', '.ini', '.toml', '.config', '.csv', '.h', '.cpp', '.c', '.rs', '.vue']);
const SAFE_EXTENSIONLESS = new Set(['dockerfile', 'makefile', 'license', 'notice']);

export const PROJECT_READ_TOOLS = [
  { type: 'function', name: 'list_project_files', description: '列出本次项目中的代码文件（相对路径）。recursive=false 时列出当前层的文件和子目录，可逐层定位模块。', inputSchema: { type: 'object', properties: { path: { type: 'string', description: '项目内相对目录，根目录用 .' }, recursive: { type: 'boolean' }, limit: { type: 'integer', minimum: 1, maximum: 500 } }, required: ['path'], additionalProperties: false } },
  { type: 'function', name: 'search_project_files', description: '在当前已挂载项目中按关键词搜索文件名和 UTF-8 代码内容（不区分大小写），快速定位 Controller、Service、Repository、实体或业务关键词所在文件与行号。path 可传项目内相对目录（默认 .）或单个相对文件路径。自动跳过凭据与二进制文件。', inputSchema: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 200, description: '要搜索的关键词（类名、方法名、表名、字段名或业务中文词）' }, path: { type: 'string', description: '项目内相对目录或单个文件路径，默认根目录 .' }, filePattern: { type: 'string', maxLength: 100, description: '可选文件名/后缀过滤关键词（如 .cs、Controller、Maintenance）' }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, required: ['query'], additionalProperties: false } },
  { type: 'function', name: 'read_project_file', description: '读取本次项目的 UTF-8 代码文件，支持最多 16 MiB 的大文件。支持两种模式：(1) 按字符分页：offset（从 0 开始，默认 0）、length（默认 8000），truncated=true 时续读须传 nextOffset 与首段返回的 hash 作为 expectedHash；(2) 按行号范围直读：传入 startLine（从 1 开始）及可选 endLine（含，默认最多 200 行），无需先从 offset=0 读取，不可与 offset/length 混用。返回完整文件 hash、行号、totalCharacters 和 nextOffset。禁止越界、链接、凭据文件和二进制。', inputSchema: { type: 'object', properties: { path: { type: 'string', description: '项目内相对文件路径' }, offset: { type: 'integer', minimum: 0 }, length: { type: 'integer', minimum: 1, maximum: MAX_OUTPUT_CHARS }, startLine: { type: 'integer', minimum: 1, description: '按行读取起始行号（从 1 开始，不可与 offset/length 混用）' }, endLine: { type: 'integer', minimum: 1, description: '按行读取结束行号（含，须 >= startLine，不可与 offset/length 混用）' }, expectedHash: { type: 'string', pattern: '^[a-f0-9]{64}$', description: '续读时传入首段返回的完整文件 hash，防止混用不同版本代码' } }, required: ['path'], additionalProperties: false } },
] as const;
export const PROJECT_WRITE_TOOLS = [
  { type: 'function', name: 'write_project_file', description: '在已授权隔离工作区写入 UTF-8 代码文件。修改已有文件必须传入 read_project_file 返回的 hash；新文件可以省略 expectedHash。写入前执行项目强制规则。', inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' }, expectedHash: { type: 'string', pattern: '^[a-f0-9]{64}$' } }, required: ['path', 'content'], additionalProperties: false } },
  { type: 'function', name: 'delete_project_file', description: '删除已授权隔离工作区中的普通代码文件，必须传入读取到的最新 SHA256 hash；删除前执行项目规则。', inputSchema: { type: 'object', properties: { path: { type: 'string' }, expectedHash: { type: 'string', pattern: '^[a-f0-9]{64}$' } }, required: ['path', 'expectedHash'], additionalProperties: false } },
] as const;
export interface ProjectBrokerOptions { beforeWrite?: (relativePath: string, content: string | null) => Promise<void> }

function forbiddenName(name: string): boolean {
  const lower = name.toLowerCase();
  return IGNORED_DIRECTORIES.has(lower)
    || /^\.env(?:\.|$)/i.test(name)
    || /^(?:\.npmrc|\.pypirc|\.netrc|web\.config|appsettings(?:\..*)?\.json)$/i.test(name)
    || /(?:^|[._-])(?:secrets?|credentials?|auth|tokens?|passwords?)(?:[._-]|$)/i.test(name)
    || /\.(?:pem|pfx|p12|p8|key|keystore|jks|kdbx|db|sqlite|sqlite3|cer|crt)$/i.test(name);
}

function readableName(name: string): boolean {
  if (forbiddenName(name)) return false;
  return ALLOWED_EXTENSIONS.has(path.extname(name).toLowerCase()) || SAFE_EXTENSIONLESS.has(name.toLowerCase());
}

function relativeInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

async function verifyRootAncestors(directory: string): Promise<void> {
  let current = directory;
  while (true) {
    const stats = await lstat(current);
    if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error('项目根目录及祖先目录不能是符号链接或目录联接');
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

export class ProjectReadBroker {
  private readonly mutations = new Map<string, Promise<unknown>>();
  private constructor(private readonly root: string, private readonly requestedRoot: string, private readonly options: ProjectBrokerOptions, private readonly rootIdentity: { dev: number; ino: number }) {}
  static async create(cwd: string, options: ProjectBrokerOptions = {}): Promise<ProjectReadBroker> {
    const requestedRoot = path.resolve(cwd);
    const stats = await lstat(requestedRoot);
    if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error('项目目录无效');
    await verifyRootAncestors(requestedRoot);
    const root = await realpath(requestedRoot);
    const identity = await lstat(root);
    return new ProjectReadBroker(root, requestedRoot, options, { dev: identity.dev, ino: identity.ino });
  }

  async call(tool: string, input: unknown): Promise<Record<string, unknown>> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('项目文件工具参数必须为对象');
    const args = input as Record<string, unknown>;
    const allowedKeys = tool === 'list_project_files' ? ['path', 'limit', 'recursive'] : tool === 'search_project_files' ? ['query', 'path', 'filePattern', 'limit'] : tool === 'read_project_file' ? ['path', 'offset', 'length', 'startLine', 'endLine', 'expectedHash'] : tool === 'write_project_file' ? ['path', 'content', 'expectedHash'] : tool === 'delete_project_file' ? ['path', 'expectedHash'] : ['path'];
    const unknownKeys = Object.keys(args).filter((key) => !allowedKeys.includes(key));
    if (unknownKeys.length > 0) throw new Error(`项目文件工具包含未知参数：${unknownKeys.join(', ')}`);
    if (tool === 'search_project_files') return this.searchFiles(args);
    if (typeof args.path !== 'string') throw new Error('项目文件工具需要相对路径');
    if (tool === 'list_project_files') return this.listFiles(args.path, args.limit, args.recursive);
    if (tool === 'read_project_file') return this.readFile(args.path, args);
    if (tool === 'write_project_file' || tool === 'delete_project_file') {
      if (!this.options.beforeWrite) throw new Error('尚未绑定强制开发规则，禁止修改文件');
      const target = await this.checkedPath(args.path, true);
      const normalized = path.relative(this.root, target).replaceAll('\\', '/');
      const key = normalized.toLowerCase();
      const previous = this.mutations.get(key) ?? Promise.resolve();
      const mutation = previous.catch(() => undefined).then(() => this.mutateFile(tool, { ...args, path: normalized }));
      this.mutations.set(key, mutation);
      try { return await mutation; } finally { if (this.mutations.get(key) === mutation) this.mutations.delete(key); }
    }
    throw new Error('未授权的项目文件工具');
  }

  private async checkedPath(relative: string, allowMissing = false): Promise<string> {
    if (!relative || relative.length > 500 || path.isAbsolute(relative) || /[:<>|"*?\x00-\x1f]/.test(relative)) throw new Error('只允许项目内相对路径');
    const segments = relative.split(/[\\/]/).filter((segment) => segment !== '.');
    if (segments.some((segment) => !segment || segment === '..' || segment.endsWith('.') || segment.endsWith(' ') || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment) || forbiddenName(segment))) throw new Error('路径包含被禁止的目录、凭据文件或越界片段');
    let current = this.root;
    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index];
      current = path.join(current, segment);
      const stats = await lstat(current).catch((error: NodeJS.ErrnoException) => { if (allowMissing && error.code === 'ENOENT') return null; throw error; });
      if (!stats) { current = path.resolve(current, ...segments.slice(index + 1)); break; }
      if (stats.isSymbolicLink()) throw new Error('不允许读取符号链接或目录联接');
      // Windows 的大小写及 8.3 短名必须归一为磁盘实际路径，规则和写入使用同一名称。
      current = await realpath(current);
      if (!relativeInside(this.root, current) || path.relative(this.root, current).split(path.sep).some(forbiddenName)) throw new Error('实际路径包含被禁止的目录、凭据文件或超出授权目录');
    }
    const resolved = allowMissing ? current : await realpath(current);
    const rootStats = await lstat(this.requestedRoot);
    await verifyRootAncestors(this.requestedRoot);
    if (!relativeInside(this.root, resolved) || rootStats.isSymbolicLink() || rootStats.dev !== this.rootIdentity.dev || rootStats.ino !== this.rootIdentity.ino || await realpath(this.requestedRoot) !== this.root || await realpath(this.root) !== this.root) throw new Error('项目路径已变化或超出授权目录');
    return resolved;
  }

  private async listFiles(relative: string, inputLimit: unknown, recursive: unknown = true): Promise<Record<string, unknown>> {
    if (typeof recursive !== 'boolean') throw new Error('recursive 必须是布尔值');
    const limit = inputLimit === undefined ? 200 : inputLimit;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('文件数量限制必须为 1–500');
    const target = await this.checkedPath(relative);
    if (!(await lstat(target)).isDirectory()) throw new Error('文件列表需要目录路径');
    const files: string[] = [];
    const directories: string[] = [];
    let scanned = 0;
    let truncated = false;
    const walk = async (directory: string, depth: number): Promise<void> => {
      if (depth > 12 || scanned >= 5000 || files.length >= limit) { truncated = true; return; }
      const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        scanned += 1;
        if (scanned > 5000 || files.length + directories.length >= limit) { truncated = true; return; }
        if (entry.isSymbolicLink() || forbiddenName(entry.name)) continue;
        const full = path.join(directory, entry.name);
        try {
          // 每次递归都复核真实路径，不跟随目录联接或符号链接。
          const safePath = await this.checkedPath(path.relative(this.root, full));
          const stats = await lstat(safePath);
          if (stats.isDirectory()) {
            if (recursive) await walk(safePath, depth + 1);
            else directories.push(path.relative(this.root, safePath).replaceAll('\\', '/'));
          }
          else if (stats.isFile() && stats.nlink <= 1 && readableName(entry.name) && stats.size <= MAX_READ_FILE_BYTES) files.push(path.relative(this.root, safePath).replaceAll('\\', '/'));
        } catch { /* 扫描时忽略无权访问、变化中或不安全的条目。 */ }
      }
    };
    await walk(target, 0);
    const result = { files, ...(recursive ? {} : { directories }), truncated, scannedEntries: scanned, limits: { maxFiles: limit, maxEntries: 5000, maxDepth: recursive ? 12 : 0, maxFileBytes: MAX_READ_FILE_BYTES, maxSerializedChars: MAX_SERIALIZED_CHARS } };
    while (JSON.stringify(result).length > MAX_SERIALIZED_CHARS && directories.length) { directories.pop(); result.truncated = true; }
    while (JSON.stringify(result).length > MAX_SERIALIZED_CHARS && result.files.length > 0) { result.files.pop(); result.truncated = true; }
    return result;
  }

  private async verifyRootUnchanged(): Promise<void> {
    const rootStats = await lstat(this.requestedRoot);
    await verifyRootAncestors(this.requestedRoot);
    if (rootStats.isSymbolicLink() || rootStats.dev !== this.rootIdentity.dev || rootStats.ino !== this.rootIdentity.ino || await realpath(this.requestedRoot) !== this.root || await realpath(this.root) !== this.root) {
      throw new Error('项目路径已变化或超出授权目录');
    }
  }

  private async searchFiles(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const rawQuery = typeof args.query === 'string' ? args.query.trim() : '';
    if (!rawQuery || rawQuery.length > 200) throw new Error('搜索关键词必须为 1–200 个字符');
    const relative = args.path === undefined ? '.' : args.path;
    if (typeof relative !== 'string') throw new Error('搜索路径必须为字符串');
    const filePattern = args.filePattern === undefined ? '' : typeof args.filePattern === 'string' ? args.filePattern.trim().toLowerCase() : (() => { throw new Error('filePattern 必须为字符串'); })();
    const limit = args.limit === undefined ? 50 : args.limit;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('搜索结果上限必须为 1–100');
    const target = await this.checkedPath(relative);
    const targetStats = await lstat(target);
    const needle = rawQuery.toLowerCase();
    const matches: Array<{ path: string; line: number; text: string }> = [];
    const fileMatches: string[] = [];
    let scannedFiles = 0;
    let truncated = false;
    const MAX_SEARCH_FILES = 3000;
    const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
    const SEARCH_CONCURRENCY = 16;
    const readCandidate = async (safePath: string, expected: { dev: number; ino: number; size: number }): Promise<string | null> => {
      const handle = await open(safePath, 'r');
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.nlink > 1 || opened.dev !== expected.dev || opened.ino !== expected.ino || opened.size !== expected.size || opened.size > MAX_SEARCH_FILE_BYTES) return null;
        const buffer = Buffer.alloc(opened.size);
        let bytesRead = 0;
        while (bytesRead < opened.size) {
          const chunk = await handle.read(buffer, bytesRead, opened.size - bytesRead, bytesRead);
          if (chunk.bytesRead === 0) break;
          bytesRead += chunk.bytesRead;
        }
        const slice = buffer.subarray(0, bytesRead);
        if (slice.includes(0)) return null;
        return new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(slice);
      } finally { await handle.close(); }
    };
    const recordMatches = async (fullPath: string, relPath: string, content: string | null): Promise<void> => {
      let canonicalPath: string | undefined;
      const ensureCanonical = async (): Promise<string | null> => {
        if (canonicalPath !== undefined) return canonicalPath;
        try {
          const resolved = await realpath(fullPath);
          if (!relativeInside(this.root, resolved) || path.relative(this.root, resolved).split(path.sep).some(forbiddenName)) return null;
          canonicalPath = path.relative(this.root, resolved).replaceAll('\\', '/');
          return canonicalPath;
        } catch { return null; }
      };
      if (relPath.toLowerCase().includes(needle) && fileMatches.length < limit) {
        const resolved = await ensureCanonical();
        if (resolved) fileMatches.push(resolved);
      }
      if (!content || !content.toLowerCase().includes(needle)) return;
      const resolved = await ensureCanonical();
      if (!resolved) return;
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].toLowerCase().includes(needle)) {
          matches.push({ path: resolved, line: i + 1, text: lines[i].trim().slice(0, 240) });
          if (matches.length >= limit) { truncated = true; break; }
        }
      }
    };
    if (targetStats.isFile()) {
      if (targetStats.nlink > 1 || !readableName(path.basename(target)) || targetStats.size > MAX_SEARCH_FILE_BYTES) {
        throw new Error('该文件类型、凭据文件、硬链接或超大文件不允许搜索');
      }
      const relPath = path.relative(this.root, target).replaceAll('\\', '/');
      scannedFiles = 1;
      const content = await readCandidate(target, { dev: targetStats.dev, ino: targetStats.ino, size: targetStats.size });
      await recordMatches(target, relPath, content);
    } else if (targetStats.isDirectory()) {
      const walk = async (directory: string, relDir: string, depth: number): Promise<void> => {
        if (depth > 14 || scannedFiles >= MAX_SEARCH_FILES || matches.length >= limit) { truncated = true; return; }
        const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
        const subDirs: string[] = [];
        const candidates: Array<{ full: string; relPath: string; dev: number; ino: number; size: number }> = [];
        for (const entry of entries) {
          if (entry.isSymbolicLink() || forbiddenName(entry.name)) continue;
          const full = path.join(directory, entry.name);
          if (entry.isDirectory()) {
            subDirs.push(full);
            continue;
          }
          if (!entry.isFile() || !readableName(entry.name)) continue;
          const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
          if (filePattern && !relPath.toLowerCase().includes(filePattern)) continue;
          candidates.push({ full, relPath, dev: 0, ino: 0, size: 0 });
        }
        for (let offset = 0; offset < candidates.length; offset += SEARCH_CONCURRENCY) {
          if (scannedFiles >= MAX_SEARCH_FILES || matches.length >= limit) { truncated = true; return; }
          const remaining = MAX_SEARCH_FILES - scannedFiles;
          const batch = candidates.slice(offset, offset + Math.min(SEARCH_CONCURRENCY, remaining));
          const loaded = await Promise.all(batch.map(async item => {
            try {
              const stats = await lstat(item.full);
              if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink > 1 || stats.size > MAX_SEARCH_FILE_BYTES) return null;
              const content = await readCandidate(item.full, { dev: stats.dev, ino: stats.ino, size: stats.size });
              return { full: item.full, relPath: item.relPath, content };
            } catch { return null; }
          }));
          for (const item of loaded) {
            if (!item) continue;
            scannedFiles += 1;
            await recordMatches(item.full, item.relPath, item.content);
            if (matches.length >= limit) { truncated = true; return; }
          }
          if (batch.length < candidates.length - offset) { truncated = true; return; }
        }
        for (const subFull of subDirs) {
          if (scannedFiles >= MAX_SEARCH_FILES || matches.length >= limit) { truncated = true; return; }
          try {
            const subStats = await lstat(subFull);
            if (!subStats.isDirectory() || subStats.isSymbolicLink()) continue;
            const realSub = await realpath(subFull);
            const nextRelDir = path.relative(this.root, realSub).replaceAll('\\', '/');
            if (!relativeInside(this.root, realSub) || (nextRelDir && nextRelDir.split('/').some(forbiddenName))) continue;
            await walk(realSub, nextRelDir, depth + 1);
          } catch { /* 忽略扫描过程中无权访问或变化中的条目。 */ }
        }
      };
      const startRelDir = path.relative(this.root, target).replaceAll('\\', '/');
      await walk(target, startRelDir, 0);
    } else {
      throw new Error('搜索路径必须是项目内目录或普通文件');
    }
    await this.verifyRootUnchanged();
    const result = { query: rawQuery, matches, fileMatches, scannedFiles, truncated };
    while (JSON.stringify(result).length > MAX_SERIALIZED_CHARS && result.matches.length > 0) { result.matches.pop(); result.truncated = true; }
    while (JSON.stringify(result).length > MAX_SERIALIZED_CHARS && result.fileMatches.length > 0) { result.fileMatches.pop(); result.truncated = true; }
    return result;
  }

  private async readFile(relative: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const useLineRange = args.startLine !== undefined || args.endLine !== undefined;
    if (useLineRange && (args.offset !== undefined || args.length !== undefined)) throw new Error('不能同时传入 startLine/endLine 与 offset/length');
    const offset = args.offset === undefined ? 0 : args.offset;
    const length = args.length === undefined ? 8000 : args.length;
    if (!useLineRange && (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || typeof length !== 'number' || !Number.isSafeInteger(length) || length < 1 || length > MAX_OUTPUT_CHARS)) throw new Error('代码分页参数无效：offset 必须为非负整数，length 必须为 1–12000');
    let requestedStartLine: number | undefined;
    let requestedEndLine: number | undefined;
    if (useLineRange) {
      requestedStartLine = args.startLine === undefined ? 1 : (args.startLine as number);
      if (typeof requestedStartLine !== 'number' || !Number.isSafeInteger(requestedStartLine) || requestedStartLine < 1) throw new Error('行号参数无效：startLine 必须为 >= 1 的整数');
      if (args.endLine !== undefined) {
        requestedEndLine = args.endLine as number;
        if (typeof requestedEndLine !== 'number' || !Number.isSafeInteger(requestedEndLine) || requestedEndLine < requestedStartLine) throw new Error('行号参数无效：endLine 必须为 >= startLine 的整数');
      }
    }
    if (args.expectedHash !== undefined && (typeof args.expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(args.expectedHash))) throw new Error('续读需要有效的完整文件 SHA256');
    if (!useLineRange && (offset as number) > 0 && args.expectedHash === undefined) throw new Error('续读必须传入首段返回的 expectedHash，请先从 offset=0 读取');
    if (!readableName(path.basename(relative))) throw new Error('该文件类型或凭据文件不允许读取');
    const target = await this.checkedPath(relative);
    const before = await lstat(target);
    if (!before.isFile() || before.nlink > 1) throw new Error('仅允许读取普通单链接文件');
    if (before.size > MAX_READ_FILE_BYTES) throw new Error('代码文件超过 16 MiB 的受控读取容量，请按模块拆分后读取');
    const handle = await open(target, 'r');
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.nlink > 1 || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size || opened.mtimeMs !== before.mtimeMs || opened.ctimeMs !== before.ctimeMs) throw new Error('文件在读取前发生变化，已拒绝');
      const buffer = Buffer.alloc(opened.size + 1);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const chunk = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
        if (chunk.bytesRead === 0) break;
        bytesRead += chunk.bytesRead;
      }
      const after = await handle.stat();
      const current = await lstat(await this.checkedPath(relative));
      if (bytesRead !== opened.size || [after, current].some(stats => !stats.isFile() || stats.nlink > 1 || stats.dev !== opened.dev || stats.ino !== opened.ino || stats.size !== opened.size || stats.mtimeMs !== opened.mtimeMs || stats.ctimeMs !== opened.ctimeMs)) throw new Error('文件在读取期间发生变化，请重新从首段读取');
      if (buffer.subarray(0, bytesRead).includes(0)) throw new Error('不是受支持的文本文件');
      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytesRead));
      const hash = createHash('sha256').update(buffer.subarray(0, bytesRead)).digest('hex');
      if (args.expectedHash !== undefined && args.expectedHash !== hash) throw new Error('文件 SHA256 已变化，不能继续拼接旧片段，请重新从首段读取');
      let effectiveOffset = offset as number;
      let effectiveMaxEnd: number;
      let totalLines: number | undefined;
      if (useLineRange && requestedStartLine !== undefined) {
        const lineStarts = [0];
        for (let i = 0; i < content.length; i += 1) {
          if (content.charCodeAt(i) === 10) lineStarts.push(i + 1);
        }
        totalLines = lineStarts.length;
        if (requestedStartLine > totalLines) throw new Error(`startLine 超出文件总行数（共 ${totalLines} 行）`);
        const resolvedEnd = Math.min(totalLines, requestedEndLine ?? requestedStartLine + 199);
        effectiveOffset = lineStarts[requestedStartLine - 1];
        effectiveMaxEnd = resolvedEnd < totalLines ? lineStarts[resolvedEnd] : content.length;
      } else {
        if (effectiveOffset > content.length || (effectiveOffset > 0 && /[\uD800-\uDBFF]/.test(content[effectiveOffset - 1]) && /[\uDC00-\uDFFF]/.test(content[effectiveOffset] ?? ''))) throw new Error('代码分页偏移超出文件或位于字符中间，请使用返回的 nextOffset');
        effectiveMaxEnd = Math.min(content.length, effectiveOffset + (length as number));
      }
      const safeEnd = (end: number) => end > effectiveOffset && /[\uD800-\uDBFF]/.test(content[end - 1]) && /[\uDC00-\uDFFF]/.test(content[end] ?? '') ? end === effectiveOffset + 1 ? end + 1 : end - 1 : end;
      const startLine = useLineRange && requestedStartLine !== undefined ? requestedStartLine : content.slice(0, effectiveOffset).split('\n').length;
      const result: Record<string, unknown> = { path: path.relative(this.root, target).replaceAll('\\', '/'), content: content.slice(effectiveOffset, safeEnd(effectiveMaxEnd)), truncated: false, bytes: bytesRead, hash, offset: effectiveOffset, endOffset: effectiveOffset, totalCharacters: content.length, startLine, endLine: startLine, ...(totalLines !== undefined ? { totalLines } : {}), nextOffset: null as number | null };
      const updateRange = () => {
        const sliceText = result.content as string;
        result.endOffset = effectiveOffset + sliceText.length;
        result.truncated = (result.endOffset as number) < content.length;
        result.nextOffset = result.truncated ? result.endOffset : null;
        result.endLine = startLine + sliceText.split('\n').length - 1 - (sliceText.endsWith('\n') ? 1 : 0);
      };
      updateRange();
      if (JSON.stringify(result).length > MAX_SERIALIZED_CHARS) {
        const page = result.content as string;
        let low = 0;
        let high = page.length;
        while (low < high) {
          const middle = Math.ceil((low + high) / 2);
          result.content = page.slice(0, middle); updateRange();
          if (JSON.stringify(result).length <= MAX_SERIALIZED_CHARS) low = middle;
          else high = middle - 1;
        }
        result.content = content.slice(effectiveOffset, safeEnd(effectiveOffset + low)); updateRange();
      }
      return result;
    } finally { await handle.close(); }
  }

  private async mutateFile(tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const relative = args.path as string;
    if (!readableName(path.basename(relative))) throw new Error('禁止修改该文件类型或凭据文件');
    const target = await this.checkedPath(relative, true);
    const normalized = path.relative(this.root, target).replaceAll('\\', '/');
    const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
    const deleting = tool === 'delete_project_file';
    let previousHash: string | null = null;
    if (existing) previousHash = (await this.readFile(relative)).hash as string;
    if (deleting && !existing) throw new Error('要删除的文件不存在');
    if (existing && (typeof args.expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(args.expectedHash) || args.expectedHash !== previousHash)) throw new Error('文件 SHA256 已变化或未提供，请重新读取后再修改');
    if (!existing && args.expectedHash !== undefined) throw new Error('文件不存在，不能使用已有文件 hash');
    const content = deleting ? null : args.content;
    if (content !== null && (typeof content !== 'string' || content.includes('\0') || Buffer.byteLength(content, 'utf8') > MAX_WRITE_FILE_BYTES)) throw new Error('写入内容不是受支持的 UTF-8 文本或超过 128 KiB');
    await this.options.beforeWrite!(normalized, content as string | null);
    await this.checkedPath(relative, true);
    if (existing && (await this.readFile(relative)).hash !== previousHash) throw new Error('规则检查期间文件已变化，请重新读取');
    if (deleting) {
      await unlink(await this.checkedPath(relative));
      return { path: normalized, deleted: true, previousHash };
    }
    const parent = path.dirname(target);
    let current = this.root;
    for (const segment of path.relative(this.root, parent).split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      await mkdir(current).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
      await this.checkedPath(path.relative(this.root, current));
    }
    const temporary = path.join(parent, `.jinggong-write-${randomUUID()}.tmp`);
    const handle = await open(temporary, 'wx', existing?.mode ?? 0o600);
    try { await handle.writeFile(content as string, 'utf8'); await handle.sync(); } finally { await handle.close(); }
    try {
      await this.checkedPath(relative, true);
      if (existing) {
        if ((await this.readFile(relative)).hash !== previousHash) throw new Error('文件写入前已变化，请重新读取');
        await rename(temporary, target);
      } else { await link(temporary, target); await unlink(temporary); }
    } finally { await unlink(temporary).catch(() => undefined); }
    const hash = createHash('sha256').update(content as string, 'utf8').digest('hex');
    return { path: normalized, written: true, hash, bytes: Buffer.byteLength(content as string, 'utf8'), previousHash };
  }
}
