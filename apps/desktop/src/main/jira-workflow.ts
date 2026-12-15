import { randomUUID } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { JiraFlowInput, JiraTestImage, Session } from '../../../../packages/domain/src';
import { inspectJiraImage, type JiraConnector } from '../../../../packages/jira-connector/src';
import type { LocalStore } from '../../../../packages/storage/src';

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
interface ImageEntry { name: string; bytes: Uint8Array; mimeType: string; preview?: string; sourcePath?: string; mtimeMs?: number; uploaded?: { scope: string; key: string; id: string; name: string } }

const MAX_SESSION_MARKDOWN_FILES = 20;
const MAX_SESSION_MARKDOWN_SCAN = 200;
const IGNORED_MARKDOWN_DIRS = new Set(['.git', 'node_modules', 'dist', 'bin', 'obj', '.vs', 'packages']);

/** 只读取当前会话工作区内、会话创建后生成的 Markdown 普通文件。 */
export async function sessionMarkdownFiles(session: Session): Promise<string[]> {
  const root = path.resolve(session.workspacePath);
  const createdAt = Date.parse(session.createdAt);
  if (!Number.isFinite(createdAt)) throw new Error('会话创建时间无效，无法识别 Markdown 文件');
  const results: Array<{ filename: string; mtimeMs: number }> = [];
  const visit = async (directory: string): Promise<void> => {
    if (results.length >= MAX_SESSION_MARKDOWN_SCAN) return;
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (results.length >= MAX_SESSION_MARKDOWN_SCAN || IGNORED_MARKDOWN_DIRS.has(entry.name.toLowerCase())) continue;
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) { await visit(filename); continue; }
      if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
      const info = await lstat(filename);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 8 * 1024 * 1024 || info.mtimeMs < createdAt - 1000) continue;
      results.push({ filename, mtimeMs: info.mtimeMs });
    }
  };
  await visit(root);
  return results.sort((left, right) => right.mtimeMs - left.mtimeMs).slice(0, MAX_SESSION_MARKDOWN_FILES).map(item => item.filename);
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
    return staged.map(([id, image]) => ({ id, name: image.name, ...(image.preview ? { preview: image.preview } : {}) }));
  }

  async addSessionMarkdown(session: Session): Promise<JiraTestImage[]> {
    const files = await sessionMarkdownFiles(session);
    if (!files.length) return [];
    const reused: JiraTestImage[] = [];
    const toAdd: string[] = [];
    for (const filename of files.slice(0, MAX_SESSION_MARKDOWN_FILES)) {
      const resolved = path.resolve(filename);
      const stat = await lstat(resolved).catch(() => undefined);
      if (!stat || !stat.isFile()) continue;
      const existing = [...this.images.entries()].find(([, entry]) => entry.sourcePath === resolved && entry.mtimeMs === stat.mtimeMs);
      if (existing) reused.push({ id: existing[0], name: existing[1].name, ...(existing[1].preview ? { preview: existing[1].preview } : {}) });
      else toAdd.push(resolved);
    }
    const added = toAdd.length ? await this.add(toAdd) : [];
    return [...reused, ...added];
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
