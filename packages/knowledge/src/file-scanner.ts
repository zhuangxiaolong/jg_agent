import { execFile } from 'node:child_process';
import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { resolveFastToolsBinary, scanRepositoryWithRust } from '../../rust-accel/src';

const EXCLUDED_DIRECTORIES = new Set([
  '.git', '.codex', 'node_modules', 'vendor', 'bin', 'obj', 'dist', 'build',
  'release', 'coverage', '.next', '.nuxt', '.cache', 'target', '.vs', '.idea',
  '.turbo', '.ssh', '.aws', '.azure', '.gnupg',
]);
const TEXT_EXTENSIONS = new Set([
  '.cs', '.csproj', '.fs', '.fsproj', '.vb', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.json', '.md', '.sql', '.xml', '.yaml', '.yml', '.vue', '.py', '.java', '.kt', '.go', '.rs', '.sln',
]);
const SENSITIVE_NAME = /(^|[._-])(secret|secrets|credential|credentials|password|passwd|token|apikey|api-key|private-key)([._-]|$)/i;
const SENSITIVE_CONFIG = /^(?:\.env(?:\..+)?|\.npmrc|\.pypirc|\.netrc|web\.config|appsettings(?:\..*)?\.json)$/i;

export interface ScannedFileMeta {
  relativePath: string;
  absolutePath: string;
  size: number;
  mtimeMs: number;
}

export function normalizeRelativePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '');
}

export function isSafeIndexPath(relativePath: string): boolean {
  const normalized = normalizeRelativePath(relativePath);
  if (!normalized || normalized.startsWith('/') || /[:\x00-\x1f]/.test(normalized)) return false;
  const parts = normalized.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part === '.git')) return false;
  if (parts.some(part => EXCLUDED_DIRECTORIES.has(part.toLowerCase()))) return false;
  const name = parts.at(-1) ?? '';
  if (SENSITIVE_NAME.test(name) || SENSITIVE_CONFIG.test(name) || name.endsWith('.pem') || name.endsWith('.p12') || name.endsWith('.pfx')) return false;
  return TEXT_EXTENSIONS.has(path.extname(name).toLowerCase());
}

export async function checkedRoot(requested: string): Promise<string> {
  const absolute = path.resolve(requested);
  let cursor = absolute;
  while (true) {
    const info = await lstat(cursor);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('索引根目录及祖先不能包含符号链接');
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return realpath(absolute);
}

export async function assertSafeDescendant(root: string, relativePath: string): Promise<{ absolutePath: string; size: number; mtimeMs: number } | undefined> {
  const absolutePath = path.join(root, relativePath);
  const rel = path.relative(root, absolutePath);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return undefined;
  let cursor = root;
  const parts = relativePath.split('/');
  for (let i = 0; i < parts.length; i += 1) {
    cursor = path.join(cursor, parts[i]);
    const info = await lstat(cursor);
    if (info.isSymbolicLink()) return undefined;
    if (i < parts.length - 1 && !info.isDirectory()) return undefined;
  }
  const info = await lstat(absolutePath);
  if (!info.isFile() || info.isSymbolicLink()) return undefined;
  const real = await realpath(absolutePath);
  const realRel = path.relative(root, real);
  if (!realRel || realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) return undefined;
  return { absolutePath, size: info.size, mtimeMs: info.mtimeMs };
}

async function listGitFiles(root: string): Promise<string[] | undefined> {
  return new Promise(resolve => {
    execFile(
      'git',
      ['-c', 'core.fsmonitor=false', '-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      { windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } },
      (error, stdout) => {
        if (error) resolve(undefined);
        else resolve([...new Set(stdout.split('\0').filter(Boolean))]);
      },
    );
  });
}

async function walkFiles(root: string, current: string, out: string[], maxFiles: number): Promise<void> {
  if (out.length >= maxFiles) return;
  const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (out.length >= maxFiles) break;
    const abs = path.join(current, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIRECTORIES.has(entry.name.toLowerCase()) && !entry.name.startsWith('.')) {
        await walkFiles(root, abs, out, maxFiles);
      }
      continue;
    }
    if (entry.isFile()) out.push(normalizeRelativePath(path.relative(root, abs)));
  }
}

/** 安全枚举项目内可索引源码文件（优先 git ls-files，非 Git 目录回退安全遍历）。 */
export async function enumerateRepositoryFiles(
  rootPath: string,
  options: { maxFiles?: number; maxFileBytes?: number } = {},
): Promise<{ root: string; files: ScannedFileMeta[]; skipped: Array<{ path: string; reason: string }> }> {
  const root = await checkedRoot(rootPath);
  const maxFiles = options.maxFiles ?? 3000;
  const maxFileBytes = options.maxFileBytes ?? 512 * 1024;
  if (resolveFastToolsBinary()) {
    try {
      return await scanRepositoryWithRust({ rootPath: root, maxFiles, maxFileBytes });
    } catch {
      // Rust sidecar 不可用或异常时自动回退到 TypeScript 安全遍历。
    }
  }
  const rawList = (await listGitFiles(root)) ?? await (async () => { const acc: string[] = []; await walkFiles(root, root, acc, maxFiles * 2); return acc; })();
  const files: ScannedFileMeta[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  for (const raw of rawList) {
    if (files.length >= maxFiles) break;
    const relativePath = normalizeRelativePath(raw);
    if (!isSafeIndexPath(relativePath)) {
      skipped.push({ path: relativePath, reason: '文件类型、路径或文件名不在代码索引范围' });
      continue;
    }
    try {
      const safe = await assertSafeDescendant(root, relativePath);
      if (!safe) {
        skipped.push({ path: relativePath, reason: '符号链接或越界路径已跳过' });
        continue;
      }
      if (safe.size > maxFileBytes) {
        skipped.push({ path: relativePath, reason: '单文件超过 512 KiB' });
        continue;
      }
      files.push({ relativePath, ...safe });
    } catch {
      skipped.push({ path: relativePath, reason: '无法读取文件状态' });
    }
  }
  return { root, files, skipped };
}
