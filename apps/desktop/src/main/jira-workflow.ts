import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { JiraFlowInput, JiraTestImage, Session } from '../../../../packages/domain/src';
import { inspectJiraImage, type JiraConnector } from '../../../../packages/jira-connector/src';
import type { LocalStore } from '../../../../packages/storage/src';
import type { SessionGitService } from './session-git';

const execFileAsync = promisify(execFile);

const TEST_SUMMARY_LENGTH = 50;
const VERIFICATION_TEXT = /测试|构建|验证|核验|\b(?:tests?|build|verification)\b/i;
const VERIFICATION_LIMITATION = /失败|未执行|未运行|未通过|未验证|未核验|未覆盖|受阻|无法|不能|尚未|未能|\b(?:failed|failure|blocked|unverified|not\s+(?:run|tested|executed))\b/i;

function briefTestResult(text: string, prefix: string): string {
  const sentences = text.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .split(/\r?\n|(?<=[。！？!?；;])/).map(line => line.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)、]\s*)+/, '')
      .replace(/[`*~]/g, '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(line => line && !/^(?:测试(?:结果)?|构建|验证(?:结果)?|核验|总结|结论|test(?: results?)?|build|verification)[：:]?$/i.test(line));
  const checks = sentences.filter(line => VERIFICATION_TEXT.test(line));
  const limitation = checks.find(line => VERIFICATION_LIMITATION.test(line)) ?? sentences.find(line => VERIFICATION_LIMITATION.test(line));
  let summary = limitation ?? checks[0] ?? sentences[0] ?? '暂无测试结论，请补充实际测试情况。';
  // 长句优先保留限制所在分句，避免截掉“未执行”等关键信息。
  if (limitation && Array.from(prefix + summary).length > TEST_SUMMARY_LENGTH) summary = limitation.split(/[，,；;]/).find(part => VERIFICATION_LIMITATION.test(part))?.trim() || limitation;
  const marker = limitation && VERIFICATION_LIMITATION.exec(summary);
  if (marker && Array.from(prefix + summary.slice(0, marker.index + marker[0].length)).length >= TEST_SUMMARY_LENGTH) summary = summary.slice(marker.index);
  const characters = Array.from(prefix + summary);
  return characters.length > TEST_SUMMARY_LENGTH ? characters.slice(0, TEST_SUMMARY_LENGTH - 1).join('').trimEnd() + '…' : characters.join('');
}

export function sessionTestResult(store: LocalStore, key: string): { testResult: string; sessionId?: string } {
  const session = store.listSessions().find(item => item.jiraIssue?.key === key);
  if (!session) return { testResult: '暂无关联会话测试结果，请补充实际测试情况。' };
  const events = store.events(session.id), lastUser = events.map(item => item.type).lastIndexOf('user');
  const replies: string[] = []; let streamed = '';
  const flush = () => { if (streamed.trim()) replies.push(streamed); streamed = ''; };
  for (const event of events.slice(lastUser + 1)) {
    if (event.type === 'delta') streamed += event.text;
    else { flush(); if (event.type === 'message' && event.text.trim() && !/^### 代码变更(?:已)?核验/.test(event.text.trim())) replies.push(event.text); }
  }
  flush();
  const prefix = session.status === 'completed' ? '会话摘要（待核验）：' : session.status === 'failed' ? '会话失败，记录待核验：' : session.status === 'interrupted' ? '会话中断，记录待核验：' : '会话未完成，记录待核验：';
  return { sessionId: session.id, testResult: briefTestResult(replies.at(-1) ?? '', prefix) };
}
export const jiraFlowSchema = z.object({ key: z.string().regex(/^[A-Z][A-Z0-9_]*-[1-9]\d*$/), projectKey: z.string().max(100).optional(), transitionId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/), assignee: z.object({ id: z.string().min(1).max(200), displayName: z.string().max(200), field: z.enum(['name', 'accountId']) }).strict().optional(), comment: z.string().trim().min(1).max(30000), imageIds: z.array(z.string().uuid()).max(20), sessionId: z.string().uuid().optional() }).strict();
export type JiraAttachmentSource = { kind: 'path'; path: string } | { kind: 'clipboard'; name: string; mimeType: string; bytes: Uint8Array };
const jiraAttachmentSourceSchema = z.union([
  z.object({ kind: z.literal('path'), path: z.string().min(1).max(32767).refine(value => !value.includes('\0') && path.isAbsolute(value), '附件路径无效') }).strict(),
  z.object({ kind: z.literal('clipboard'), name: z.string().min(1).max(255), mimeType: z.string().max(200), bytes: z.custom<Uint8Array>(value => value instanceof Uint8Array, '剪贴板附件字节无效').refine(value => value.byteLength > 0 && value.byteLength <= 8 * 1024 * 1024, '单个附件不能超过 8 MiB') }).strict(),
]);
export const jiraAttachmentPathsSchema = z.array(z.string().min(1).max(32767).refine(value => !value.includes('\0') && path.isAbsolute(value), '附件路径无效')).min(1).max(20, '每次最多选择 20 个附件');
export const jiraAttachmentSourcesSchema = z.array(jiraAttachmentSourceSchema).min(1).max(20, '每次最多选择 20 个附件');
interface ImageEntry { name: string; bytes: Uint8Array; mimeType: string; preview?: string; sourcePath?: string; mtimeMs?: number; tempPreviewPath?: string; uploaded?: { scope: string; key: string; id: string; name: string } }

export interface SessionArtifactOptions {
  sessionGit?: Pick<SessionGitService, 'touchedFiles'>;
  store?: Pick<LocalStore, 'events'>;
}

const MAX_SESSION_MARKDOWN_FILES = 20;
const MAX_SESSION_MARKDOWN_SCAN = 200;
const IGNORED_MARKDOWN_DIRS = new Set(['.git', 'node_modules', 'dist', 'bin', 'obj', '.vs', 'packages']);
const SESSION_ARTIFACT_EXT = /\.(?:md|markdown|png|jpe?g|gif|webp)$/i;
const BLOCKED_WIN_OPEN_EXT = /\.(?:appref-ms|bat|cmd|com|cpl|exe|hta|inf|ins|isp|js|jse|lnk|msc|msi|msp|pif|ps1|ps1xml|psd1|psm1|reg|scf|scr|sct|url|vb|vbe|vbs|ws|wsc|wsf|wsh)[. ]*$/i;

async function runGitQuery(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string }> {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, windowsHide: true });
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: '' };
  }
}

function parseNameStatusZ(output: string): { path: string; status: string }[] {
  const parts = output.split('\0');
  const result: { path: string; status: string }[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i], file = parts[i + 1];
    if (status && file) result.push({ path: file, status: status[0] });
  }
  return result;
}

function isPathInside(root: string, target: string): boolean {
  const normalizedRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  const normalizedTarget = process.platform === 'win32' ? target.toLowerCase() : target;
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}${path.sep}`);
}

function extractMentionedArtifacts(store: Pick<LocalStore, 'events'>, sessionId: string, root: string): string[] {
  const text = store.events(sessionId)
    .filter(event => event.type === 'message' || event.type === 'delta')
    .map(event => event.text)
    .join('\n');
  if (!text) return [];
  const found = new Set<string>();
  const pattern = /(?:[A-Za-z]:[\\/][^\s"'<>|`()\[\]]+\.(?:md|markdown|png|jpe?g|gif|webp)|(?:\.[\\/])?[\w\u4e00-\u9fa5.+\-\\/]+\.(?:md|markdown|png|jpe?g|gif|webp))/gi;
  for (const match of text.matchAll(pattern)) {
    const raw = match[0].replace(/[.,;:!?。，；：！？]+$/, '');
    if (!raw || /^https?:\/\//i.test(raw)) continue;
    const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
    if (isPathInside(root, resolved)) found.add(resolved);
  }
  return [...found];
}

async function isUnmodifiedTrackedGitFile(root: string, resolved: string): Promise<boolean> {
  const relative = path.relative(root, resolved).replace(/\\/g, '/');
  if (!relative || relative.startsWith('..')) return false;
  const tracked = await runGitQuery(root, ['ls-files', '--error-unmatch', '--', relative]);
  if (!tracked.ok) return false;
  const diff = await runGitQuery(root, ['diff', '--name-only', 'HEAD', '--', relative]);
  return diff.ok && !diff.stdout.trim();
}

/** 只读取当前会话产生的 Markdown 文件和图片，不混入仓库既有的无关历史文件。 */
export async function sessionMarkdownFiles(session: Session, options: SessionArtifactOptions = {}): Promise<string[]> {
  const root = path.resolve(session.workspacePath);
  const createdAt = Date.parse(session.createdAt);
  if (!Number.isFinite(createdAt)) throw new Error('会话创建时间无效，无法识别当前会话文件');
  const candidates = new Map<string, { filename: string; mtimeMs: number }>();
  const addCandidate = async (filename: string, requireRecentMtime: boolean): Promise<void> => {
    const resolved = path.resolve(filename);
    if (!isPathInside(root, resolved) || !SESSION_ARTIFACT_EXT.test(resolved)) return;
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (candidates.has(key)) return;
    const info = await lstat(resolved).catch(() => undefined);
    if (!info || !info.isFile() || info.isSymbolicLink() || info.size > 8 * 1024 * 1024) return;
    if (requireRecentMtime && info.mtimeMs < createdAt - 1000) return;
    candidates.set(key, { filename: resolved, mtimeMs: info.mtimeMs });
  };

  const gitTracked = options.sessionGit
    ? await options.sessionGit.touchedFiles(session).catch(() => ({ tracked: false, files: [] as string[] }))
    : { tracked: false, files: [] as string[] };

  if (gitTracked.tracked) {
    for (const relative of gitTracked.files) {
      await addCandidate(path.resolve(root, relative), false);
    }
    if (options.store) {
      for (const mentioned of extractMentionedArtifacts(options.store, session.id, root)) {
        if (await isUnmodifiedTrackedGitFile(root, mentioned)) continue;
        await addCandidate(mentioned, true);
      }
    }
    return [...candidates.values()].sort((left, right) => right.mtimeMs - left.mtimeMs).slice(0, MAX_SESSION_MARKDOWN_FILES).map(item => item.filename);
  }

  const insideGit = (await runGitQuery(root, ['rev-parse', '--is-inside-work-tree'])).stdout.trim() === 'true';
  if (insideGit) {
    const headDiff = await runGitQuery(root, ['diff', '--no-renames', '--name-status', '-z', 'HEAD', '--']);
    for (const entry of parseNameStatusZ(headDiff.stdout)) {
      if (entry.status !== 'D') await addCandidate(path.resolve(root, entry.path), true);
    }
    const untracked = await runGitQuery(root, ['ls-files', '--others', '--exclude-standard', '-z', '--']);
    for (const relative of untracked.stdout.split('\0').filter(Boolean)) {
      await addCandidate(path.resolve(root, relative), true);
    }
    if (session.branch?.startsWith('agent/') && session.baseBranch && /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,200}$/.test(session.baseBranch)) {
      const branchDiff = await runGitQuery(root, ['diff', '--no-renames', '--name-status', '-z', `refs/heads/${session.baseBranch}...HEAD`, '--']);
      for (const entry of parseNameStatusZ(branchDiff.stdout)) {
        if (entry.status !== 'D') await addCandidate(path.resolve(root, entry.path), false);
      }
    }
    if (options.store) {
      for (const mentioned of extractMentionedArtifacts(options.store, session.id, root)) {
        if (await isUnmodifiedTrackedGitFile(root, mentioned)) continue;
        await addCandidate(mentioned, true);
      }
    }
    return [...candidates.values()].sort((left, right) => right.mtimeMs - left.mtimeMs).slice(0, MAX_SESSION_MARKDOWN_FILES).map(item => item.filename);
  }

  const visit = async (directory: string): Promise<void> => {
    if (candidates.size >= MAX_SESSION_MARKDOWN_SCAN) return;
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (candidates.size >= MAX_SESSION_MARKDOWN_SCAN || IGNORED_MARKDOWN_DIRS.has(entry.name.toLowerCase())) continue;
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) { await visit(filename); continue; }
      if (!entry.isFile() || !SESSION_ARTIFACT_EXT.test(entry.name)) continue;
      await addCandidate(filename, true);
    }
  };
  await visit(root);
  return [...candidates.values()].sort((left, right) => right.mtimeMs - left.mtimeMs).slice(0, MAX_SESSION_MARKDOWN_FILES).map(item => item.filename);
}

export class JiraTestImages {
  private images = new Map<string, ImageEntry>();
  async add(input: string[] | JiraAttachmentSource[]): Promise<JiraTestImage[]> {
    if (input.length > 20) throw new Error('每次最多选择 20 个附件');
    const staged: [string, ImageEntry][] = []; let total = 0;
    const types: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
    const fileTypes: Record<string, string> = { '.md': 'text/markdown', '.txt': 'text/plain', '.log': 'text/plain', '.sql': 'text/plain', '.csv': 'text/csv', '.json': 'application/json', '.xml': 'application/xml', '.pdf': 'application/pdf', '.zip': 'application/zip', '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
    for (const item of input) {
      const source: JiraAttachmentSource = typeof item === 'string' ? { kind: 'path', path: item } : item;
      let filename: string, bytes: Buffer, sourceMimeType = '', sourcePath: string | undefined, mtimeMs: number | undefined;
      if (source.kind === 'path') {
        const stat = await lstat(source.path); if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error('附件须为不超过 8 MiB 的普通文件');
        filename = path.basename(source.path); bytes = await readFile(source.path); sourcePath = path.resolve(source.path); mtimeMs = stat.mtimeMs;
      } else {
        filename = source.name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || '粘贴附件.bin'; bytes = Buffer.from(source.bytes); sourceMimeType = source.mimeType.toLowerCase();
      }
      if (bytes.length > 8 * 1024 * 1024) throw new Error('单个附件不能超过 8 MiB');
      total += bytes.length; if (total > 32 * 1024 * 1024) throw new Error('附件总量不能超过 32 MiB');
      const extension = path.extname(filename).toLowerCase(), imageType = types[extension] ?? (Object.values(types).includes(sourceMimeType) ? sourceMimeType : undefined);
      const mimeType = imageType ? inspectJiraImage(bytes, imageType).mimeType : (sourceMimeType || fileTypes[extension] || 'application/octet-stream');
      if (imageType && !path.extname(filename)) filename += imageType.endsWith('jpeg') ? '.jpg' : `.${imageType.slice(imageType.indexOf('/') + 1)}`;
      staged.push([randomUUID(), { name: filename, bytes, mimeType, ...(sourcePath ? { sourcePath, mtimeMs } : {}), ...(imageType ? { preview: `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}` } : {}) }]);
    }
    if ([...this.images.values()].reduce((sum, image) => sum + image.bytes.length, 0) + total > 64 * 1024 * 1024) throw new Error('待上传附件过多，请先提交或重启清理');
    for (const [id, value] of staged) this.images.set(id, value);
    return staged.map(([id, image]) => ({ id, name: image.name, ...(image.preview ? { preview: image.preview } : {}), ...(image.sourcePath ? { canReveal: true } : {}) }));
  }

  async addSessionMarkdown(session: Session, options: SessionArtifactOptions = {}): Promise<JiraTestImage[]> {
    const files = await sessionMarkdownFiles(session, options);
    if (!files.length) return [];
    const reused: JiraTestImage[] = [];
    const toAdd: string[] = [];
    for (const filename of files.slice(0, MAX_SESSION_MARKDOWN_FILES)) {
      const resolved = path.resolve(filename);
      const stat = await lstat(resolved).catch(() => undefined);
      if (!stat || !stat.isFile()) continue;
      const existing = [...this.images.entries()].find(([, entry]) => entry.sourcePath === resolved && entry.mtimeMs === stat.mtimeMs);
      if (existing) reused.push({ id: existing[0], name: existing[1].name, ...(existing[1].preview ? { preview: existing[1].preview } : {}), ...(existing[1].sourcePath ? { canReveal: true } : {}) });
      else toAdd.push(resolved);
    }
    const added: JiraTestImage[] = [];
    for (const file of toAdd) {
      try {
        added.push(...await this.add([file]));
      } catch {
        // 自动识别跳过损坏或非合法图片，不影响其他正常会话附件带入。
      }
    }
    return [...reused, ...added];
  }

  async resolveOpenPath(id: string): Promise<string> {
    const entry = this.images.get(id);
    if (!entry) throw new Error('附件已失效，请重新选择');
    if (entry.sourcePath) {
      const stat = await lstat(entry.sourcePath).catch(() => undefined);
      if (stat?.isFile() && !stat.isSymbolicLink()) {
        if (process.platform === 'win32' && BLOCKED_WIN_OPEN_EXT.test(entry.sourcePath)) throw new Error('此类型文件请在资源管理器中定位后处理');
        return entry.sourcePath;
      }
    }
    const safeName = entry.name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || 'jira-attachment.bin';
    if (process.platform === 'win32' && BLOCKED_WIN_OPEN_EXT.test(safeName)) throw new Error('此类型文件不支持直接打开');
    if (entry.tempPreviewPath) {
      const stat = await lstat(entry.tempPreviewPath).catch(() => undefined);
      if (stat?.isFile()) return entry.tempPreviewPath;
    }
    const dir = path.join(tmpdir(), 'jinggong-jira-preview', id);
    await mkdir(dir, { recursive: true });
    const tempFile = path.join(dir, safeName);
    await writeFile(tempFile, entry.bytes);
    entry.tempPreviewPath = tempFile;
    return tempFile;
  }

  async resolveRevealPath(id: string): Promise<string> {
    const entry = this.images.get(id);
    if (!entry) throw new Error('附件已失效，请重新选择');
    if (!entry.sourcePath) throw new Error('该附件来自剪贴板，没有对应的本地文件夹');
    const stat = await lstat(entry.sourcePath).catch(() => undefined);
    if (!stat) throw new Error('原文件已不存在，无法定位所在文件夹');
    return entry.sourcePath;
  }
  async submit(connector: JiraConnector, scope: string, input: JiraFlowInput): Promise<string> {
    const selected = input.imageIds.map(id => { const image = this.images.get(id); if (!image) throw new Error('附件已失效，请重新选择'); return image; });
    if (selected.reduce((sum, file) => sum + file.bytes.length, 0) > 32 * 1024 * 1024) throw new Error('所选附件总量不能超过 32 MiB');
    const completed: string[] = [];
    try {
      const transitions = await connector.transitions(input.key); if (!transitions.some(item => item.id === input.transitionId)) throw new Error('任务状态已变化，请刷新流转选项');
      for (const image of selected) {
        if (!image.uploaded || image.uploaded.scope !== scope || image.uploaded.key !== input.key) image.uploaded = { ...await (image.preview ? connector.uploadTestImage(input.key, image.name, image.bytes, image.mimeType) : connector.uploadAttachment(input.key, image.name, image.bytes, image.mimeType)), scope, key: input.key };
        completed.push(`附件 ${image.name} 已上传`);
      }
      if (input.assignee) { await connector.assign(input.key, input.assignee); completed.push(`经办人已设为 ${input.assignee.displayName}`); }
      const comment = input.comment + (selected.length ? '\n\n附件：\n' + selected.map(image => `[^${image.uploaded!.name}]`).join('\n') : '');
      await connector.transition(input.key, input.transitionId, comment);
      for (const id of input.imageIds) this.images.delete(id);
      return `任务已流转至“${transitions.find(item => item.id === input.transitionId)!.status}”，测试结果与 ${selected.length} 个附件已附上。`;
    } catch (error) {
      throw new Error(`${completed.length ? completed.join('；') + '。' : ''}状态流转未确认成功：${(error as Error).message}。请刷新确认当前状态后再操作。`);
    }
  }
}
