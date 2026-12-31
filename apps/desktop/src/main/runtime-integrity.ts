import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { lstat, open, readdir, type FileHandle } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import path from 'node:path';
import type { RuntimeKind } from '../../../../packages/domain/src';
import { validateWindowsX64Executable } from '../../../../scripts/windows-executable.mjs';
import { hashFilesWithRust, resolveFastToolsBinary } from '../../../../packages/rust-accel/src';

const requiredFiles: Partial<Record<RuntimeKind, string[]>> = {
  jinggong: [
    'bin/jinggong-runtime.exe', 'bin/codex-code-mode-host.exe', 'codex-path/rg.exe',
    'codex-resources/codex-command-runner.exe', 'codex-resources/codex-windows-sandbox-setup.exe',
    'codex-package.json', 'LICENSE', 'NOTICE', 'BUILD-METADATA.json', 'BUILD-LOG.txt',
  ],
  codex: [
    'bin/codex.exe',
    'bin/codex-code-mode-host.exe',
    'codex-path/rg.exe',
    'codex-resources/codex-command-runner.exe',
    'codex-resources/codex-windows-sandbox-setup.exe',
    'codex-package.json', 'LICENSE', 'NOTICE',
  ],
  claude_agent_sdk: [
    'bin/claude.exe',
  ],
  antigravity_sdk: [
    'jg-antigravity-sidecar.exe', 'localharness.exe',
  ],
};

function listPackageFiles(root: string, directory = root, relative = ''): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    const name = path.posix.join(relative.replaceAll('\\', '/'), entry.name);
    if (entry.isSymbolicLink()) throw new Error(`运行时目录包含符号链接：${name}`);
    if (entry.isDirectory()) files.push(...listPackageFiles(root, absolute, name));
    else if (entry.isFile()) { if (name !== 'manifest.json') files.push(name); }
    else throw new Error(`运行时目录包含非普通文件：${name}`);
  }
  return files;
}

function assertManifestFileSetMatches(kind: RuntimeKind, absoluteRoot: string, actualFiles: string[], listedFiles: string[]): void {
  if (actualFiles.length === listedFiles.length && actualFiles.every((file, index) => file === listedFiles[index])) return;
  const actualSet = new Set(actualFiles);
  const listedSet = new Set(listedFiles);
  const extra = actualFiles.filter(file => !listedSet.has(file));
  const missing = listedFiles.filter(file => !actualSet.has(file));
  const formatSample = (items: string[]): string => items.length <= 5 ? items.join('、') : `${items.slice(0, 5).join('、')} 等 ${items.length} 个`;
  const details: string[] = [];
  if (extra.length) details.push(`多出：${formatSample(extra)}`);
  if (missing.length) details.push(`缺少：${formatSample(missing)}`);
  const suffix = details.length ? `（${kind}，清单 ${listedFiles.length} 项 / 实际 ${actualFiles.length} 项；${details.join('；')}；目录：${absoluteRoot}）` : '';
  throw new Error(`运行时清单与安装目录资源不一致${suffix}`);
}

/** 验证安装目录中的清单本身、所有文件哈希和完整资源集合。 */
export function verifyRuntimeManifest(root: string, kind: RuntimeKind, entrypoint: string): { runtimeVersion: string; upstreamCommit?: string; buildNumber?: string; capabilitiesVersion?: number; sandbox?: 'verified' | 'unverified' } {
  const absoluteRoot = path.resolve(root);
  const manifestPath = path.join(absoluteRoot, 'manifest.json');
  if (!existsSync(manifestPath) || !lstatSync(manifestPath).isFile()) throw new Error('运行时清单缺失或不是普通文件');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    runtimeId?: string; runtimeVersion?: string; upstreamCommit?: string; buildNumber?: string;
    capabilitiesVersion?: number; sandbox?: 'verified' | 'unverified';
    files?: Array<{ path?: string; sha256?: string }>;
  };
  if (manifest.runtimeId !== kind || typeof manifest.runtimeVersion !== 'string' || !manifest.runtimeVersion.trim()) throw new Error('运行时清单身份或版本无效');
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) throw new Error('运行时清单文件列表为空');
  const expected = new Map<string, string>();
  for (const item of manifest.files) {
    const relative = item.path;
    if (typeof relative !== 'string' || !relative || relative.includes('\\') || path.posix.isAbsolute(relative) || relative.split('/').some(part => !part || part === '.' || part === '..') || typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)) throw new Error('运行时清单包含无效路径或 SHA256');
    if (expected.has(relative)) throw new Error(`运行时清单包含重复文件：${relative}`);
    expected.set(relative, item.sha256);
  }
  for (const relative of requiredFiles[kind] ?? []) if (!expected.has(relative)) throw new Error(`运行时清单缺少必需资源：${relative}`);
  if (!expected.has(entrypoint)) throw new Error('运行时入口未列入完整性清单');
  const actualFiles = listPackageFiles(absoluteRoot).sort();
  const listedFiles = [...expected.keys()].sort();
  assertManifestFileSetMatches(kind, absoluteRoot, actualFiles, listedFiles);
  for (const [relative, expectedHash] of expected) {
    const target = path.resolve(absoluteRoot, ...relative.split('/'));
    if (!target.toLowerCase().startsWith(`${absoluteRoot}${path.sep}`.toLowerCase())) throw new Error(`运行时清单路径非法：${relative}`);
    const metadata = lstatSync(target);
    if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.size === 0 && (kind !== 'antigravity_sdk' || relative === entrypoint))) throw new Error(`运行时资源缺失、为空或不是普通文件：${relative}`);
    const content = readFileSync(target);
    const actualHash = createHash('sha256').update(content).digest('hex');
    if (actualHash !== expectedHash) throw new Error(`运行时完整性校验失败：${relative}`);
    if (kind === 'claude_agent_sdk' && relative === entrypoint) validateWindowsX64Executable(content);
  }
  return { runtimeVersion: manifest.runtimeVersion, upstreamCommit: manifest.upstreamCommit, buildNumber: manifest.buildNumber, capabilitiesVersion: manifest.capabilitiesVersion, sandbox: manifest.sandbox };
}

function sameFile(before: Stats, after: Stats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs && before.mode === after.mode;
}

async function assertUnchanged(filename: string, before: Stats): Promise<void> {
  const after = await lstat(filename);
  if (after.isSymbolicLink() || !sameFile(before, after)) throw new Error(`运行时资源在校验期间发生变化：${filename}`);
}

async function listPackageFilesAsync(directory: string, directories: Map<string, Stats>, relative = ''): Promise<string[]> {
  const metadata = await lstat(directory);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error(`运行时目录不是普通目录或包含符号链接：${relative || '.'}`);
  directories.set(directory, metadata);
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    const name = path.posix.join(relative, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`运行时目录包含符号链接：${name}`);
    if (entry.isDirectory()) files.push(...await listPackageFilesAsync(absolute, directories, name));
    else if (entry.isFile()) { if (name !== 'manifest.json') files.push(name); }
    else throw new Error(`运行时目录包含非普通文件：${name}`);
  }
  return files;
}

async function readExact(file: FileHandle, length: number, position: number): Promise<Buffer> {
  const content = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const read = await file.read(content, offset, length - offset, position + offset);
    if (!read.bytesRead) throw new Error('运行时资源在校验期间发生变化');
    offset += read.bytesRead;
  }
  return content;
}

/** 只读取 PE 校验需要的头与节表，实际长度及所有规则仍交给同一校验器。 */
async function validateWindowsX64ExecutableAsync(file: FileHandle, size: number): Promise<void> {
  const segments: Array<{ offset: number; content: Buffer }> = [];
  if (size >= 64) {
    const dos = await readExact(file, 64, 0); segments.push({ offset: 0, content: dos });
    const peOffset = dos.readUInt32LE(0x3c);
    if (peOffset <= size - 24) {
      const pe = await readExact(file, 24, peOffset); segments.push({ offset: peOffset, content: pe });
      const optionalSize = pe.readUInt16LE(20), optionalOffset = peOffset + 24;
      const sectionCount = pe.readUInt16LE(6), sectionOffset = optionalOffset + optionalSize;
      if (optionalSize >= 112 && sectionOffset <= size) {
        segments.push({ offset: optionalOffset, content: await readExact(file, 112, optionalOffset) });
        if (sectionCount > 0 && sectionCount <= 96 && sectionOffset + sectionCount * 40 <= size) {
          segments.push({ offset: sectionOffset, content: await readExact(file, sectionCount * 40, sectionOffset) });
        }
      }
    }
  }
  const read = (offset: number, length: 2 | 4): number => {
    const segment = segments.find(item => offset >= item.offset && offset + length <= item.offset + item.content.length);
    if (!segment) throw new Error('Windows x64 可执行文件无效：文件头读取范围无效');
    return length === 2 ? segment.content.readUInt16LE(offset - segment.offset) : segment.content.readUInt32LE(offset - segment.offset);
  };
  const validateHeader = validateWindowsX64Executable as (content: Pick<Buffer, 'length' | 'readUInt16LE' | 'readUInt32LE'>) => unknown;
  validateHeader({ length: size, readUInt16LE: (offset = 0) => read(offset, 2), readUInt32LE: (offset = 0) => read(offset, 4) });
}

/** 全量读取并核验全部资源（首次或元数据指纹变化时由 RuntimeIntegrityCache 触发）；以有界异步读取避免阻塞桌面主进程。 */
export async function verifyRuntimeManifestAsync(root: string, kind: RuntimeKind, entrypoint: string): Promise<ReturnType<typeof verifyRuntimeManifest>> {
  const absoluteRoot = path.resolve(root);
  const rootMetadata = await lstat(absoluteRoot);
  if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) throw new Error('运行时目录不是普通目录或包含符号链接');
  const manifestPath = path.join(absoluteRoot, 'manifest.json');
  let manifestMetadata: Stats;
  try { manifestMetadata = await lstat(manifestPath); } catch { throw new Error('运行时清单缺失或不是普通文件'); }
  if (!manifestMetadata.isFile() || manifestMetadata.isSymbolicLink()) throw new Error('运行时清单缺失或不是普通文件');
  const manifestFile = await open(manifestPath, 'r');
  let manifest;
  try {
    if (!sameFile(manifestMetadata, await manifestFile.stat())) throw new Error('运行时清单在校验期间发生变化');
    manifest = JSON.parse(await manifestFile.readFile('utf8')) as {
      runtimeId?: string; runtimeVersion?: string; upstreamCommit?: string; buildNumber?: string;
      capabilitiesVersion?: number; sandbox?: 'verified' | 'unverified';
      files?: Array<{ path?: string; sha256?: string }>;
    };
    if (!sameFile(manifestMetadata, await manifestFile.stat())) throw new Error('运行时清单在校验期间发生变化');
    await assertUnchanged(manifestPath, manifestMetadata);
  } finally { await manifestFile.close(); }
  if (manifest.runtimeId !== kind || typeof manifest.runtimeVersion !== 'string' || !manifest.runtimeVersion.trim()) throw new Error('运行时清单身份或版本无效');
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) throw new Error('运行时清单文件列表为空');
  const expected = new Map<string, string>();
  for (const item of manifest.files) {
    const relative = item.path;
    if (typeof relative !== 'string' || !relative || relative.includes('\\') || path.posix.isAbsolute(relative) || relative.split('/').some(part => !part || part === '.' || part === '..') || typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)) throw new Error('运行时清单包含无效路径或 SHA256');
    if (expected.has(relative)) throw new Error(`运行时清单包含重复文件：${relative}`);
    expected.set(relative, item.sha256);
  }
  for (const relative of requiredFiles[kind] ?? []) if (!expected.has(relative)) throw new Error(`运行时清单缺少必需资源：${relative}`);
  if (!expected.has(entrypoint)) throw new Error('运行时入口未列入完整性清单');
  const directories = new Map<string, Stats>();
  const actualFiles = (await listPackageFilesAsync(absoluteRoot, directories)).sort();
  const listedFiles = [...expected.keys()].sort();
  assertManifestFileSetMatches(kind, absoluteRoot, actualFiles, listedFiles);
  // 先对所有条目做类型/符号链接/路径边界预检，并记录校验前元数据快照
  const snapshots = new Map<string, { target: string; metadata: Stats }>();
  for (const [relative] of expected) {
    const target = path.resolve(absoluteRoot, ...relative.split('/'));
    if (!target.toLowerCase().startsWith(`${absoluteRoot}${path.sep}`.toLowerCase())) throw new Error(`运行时清单路径非法：${relative}`);
    const metadata = await lstat(target);
    if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.size === 0 && (kind !== 'antigravity_sdk' || relative === entrypoint))) throw new Error(`运行时资源缺失、为空或不是普通文件：${relative}`);
    snapshots.set(relative, { target, metadata });
  }
  // 优先使用 Rust jg-fast-tools 多线程并行计算 SHA-256，不可用或失败时回退 Node.js 流式哈希
  let rustHashes: Map<string, string> | undefined;
  if (expected.size > 0 && resolveFastToolsBinary()) {
    try {
      const response = await hashFilesWithRust({ root: absoluteRoot, files: [...expected.keys()] });
      if (response.results.length === expected.size && response.results.every(item => !item.error && typeof item.sha256 === 'string')) {
        rustHashes = new Map(response.results.map(item => [item.path, item.sha256!]));
      }
    } catch { rustHashes = undefined; }
  }
  const buffer = rustHashes ? undefined : Buffer.alloc(1024 * 1024);
  for (const [relative, expectedHash] of expected) {
    const { target, metadata } = snapshots.get(relative)!;
    if (rustHashes) {
      if (rustHashes.get(relative) !== expectedHash) throw new Error(`运行时完整性校验失败：${relative}`);
      if (kind === 'claude_agent_sdk' && relative === entrypoint) {
        const file = await open(target, 'r');
        try { await validateWindowsX64ExecutableAsync(file, metadata.size); } finally { await file.close(); }
      }
      await assertUnchanged(target, metadata);
    } else {
      const file = await open(target, 'r');
      try {
        if (!sameFile(metadata, await file.stat())) throw new Error(`运行时资源在校验期间发生变化：${relative}`);
        const hash = createHash('sha256');
        let offset = 0;
        while (offset < metadata.size) {
          const { bytesRead } = await file.read(buffer!, 0, Math.min(buffer!.length, metadata.size - offset), offset);
          if (!bytesRead) throw new Error(`运行时资源在校验期间发生变化：${relative}`);
          hash.update(buffer!.subarray(0, bytesRead)); offset += bytesRead;
        }
        if (hash.digest('hex') !== expectedHash) throw new Error(`运行时完整性校验失败：${relative}`);
        if (kind === 'claude_agent_sdk' && relative === entrypoint) await validateWindowsX64ExecutableAsync(file, metadata.size);
        if (!sameFile(metadata, await file.stat())) throw new Error(`运行时资源在校验期间发生变化：${relative}`);
        await assertUnchanged(target, metadata);
      } finally { await file.close(); }
    }
  }
  await assertUnchanged(manifestPath, manifestMetadata);
  for (const [directory, metadata] of directories) await assertUnchanged(directory, metadata);
  await assertUnchanged(absoluteRoot, rootMetadata);
  return { runtimeVersion: manifest.runtimeVersion, upstreamCommit: manifest.upstreamCommit, buildNumber: manifest.buildNumber, capabilitiesVersion: manifest.capabilitiesVersion, sandbox: manifest.sandbox };
}

export type RuntimeManifestSummary = ReturnType<typeof verifyRuntimeManifest>;

/** 安装目录中各 Runtime 的根目录与入口；后台预检 Worker 与主进程缓存共用同一口径。 */
export function runtimeComponentPaths(resourcesRoot: string, kind: RuntimeKind): { root: string; executable: string; entrypoint: string } {
  const root = path.join(resourcesRoot, 'runtime', kind);
  const entrypoint = kind === 'antigravity_sdk' ? 'jg-antigravity-sidecar.exe' : kind === 'claude_agent_sdk' ? 'bin/claude.exe' : 'bin/codex.exe';
  return { root, executable: path.join(root, ...entrypoint.split('/')), entrypoint };
}

/**
 * 元数据指纹：根目录、manifest、入口与必需资源（及其所在目录）的 mtimeMs + size。
 * 只做少量 lstat，不读取文件内容；任一关键文件被替换、截断或增删同级文件都会改变指纹。
 */
export async function runtimeIntegrityFingerprint(root: string, kind: RuntimeKind, entrypoint: string): Promise<string> {
  const absoluteRoot = path.resolve(root);
  const files = [...new Set(['manifest.json', entrypoint, ...(requiredFiles[kind] ?? [])])].sort();
  const directories = [...new Set(files.map(file => path.posix.dirname(file)).filter(directory => directory !== '.'))].sort();
  const describe = async (relative: string, directory: boolean): Promise<string> => {
    const metadata = await lstat(relative === '.' ? absoluteRoot : path.join(absoluteRoot, ...relative.split('/')));
    if (metadata.isSymbolicLink() || (directory ? !metadata.isDirectory() : !metadata.isFile())) throw new Error(`运行时资源类型异常：${relative}`);
    return `${directory ? 'd' : 'f'}:${relative}:${metadata.size}:${metadata.mtimeMs}`;
  };
  const parts = await Promise.all([describe('.', true), ...directories.map(item => describe(item, true)), ...files.map(item => describe(item, false))]);
  return createHash('sha256').update(JSON.stringify([kind, absoluteRoot.toLowerCase(), entrypoint, ...parts])).digest('hex');
}

/**
 * 进程内完整性校验缓存：首次或元数据指纹变化时才重算全量 SHA-256，之后每轮只比对指纹（毫秒级）。
 * 只缓存“校验前后指纹一致且全量校验通过”的结果，校验期间文件变化不会被缓存。
 */
export class RuntimeIntegrityCache {
  private readonly entries = new Map<string, { fingerprint: string; manifest: RuntimeManifestSummary }>();

  private key(root: string, kind: RuntimeKind, entrypoint: string): string { return JSON.stringify([kind, path.resolve(root).toLowerCase(), entrypoint]); }

  /** 后台预检已完成全量校验时登记结果，使首轮发送也能命中。 */
  remember(root: string, kind: RuntimeKind, entrypoint: string, fingerprint: string, manifest: RuntimeManifestSummary): void {
    if (!/^[a-f0-9]{64}$/.test(fingerprint)) return;
    this.entries.set(this.key(root, kind, entrypoint), { fingerprint, manifest: { ...manifest } });
  }

  invalidate(kind?: RuntimeKind): void {
    if (!kind) { this.entries.clear(); return; }
    for (const key of [...this.entries.keys()]) if ((JSON.parse(key) as string[])[0] === kind) this.entries.delete(key);
  }

  async verify(root: string, kind: RuntimeKind, entrypoint: string, full: () => Promise<RuntimeManifestSummary> = () => verifyRuntimeManifestAsync(root, kind, entrypoint)): Promise<{ manifest: RuntimeManifestSummary; cached: boolean }> {
    const key = this.key(root, kind, entrypoint);
    let before: string | undefined;
    try { before = await runtimeIntegrityFingerprint(root, kind, entrypoint); } catch { this.entries.delete(key); }
    const saved = this.entries.get(key);
    if (before && saved?.fingerprint === before) return { manifest: { ...saved.manifest }, cached: true };
    this.entries.delete(key);
    const manifest = await full();
    const after = await runtimeIntegrityFingerprint(root, kind, entrypoint).catch(() => undefined);
    if (before && after === before) this.entries.set(key, { fingerprint: after, manifest: { ...manifest } });
    return { manifest, cached: false };
  }
}
