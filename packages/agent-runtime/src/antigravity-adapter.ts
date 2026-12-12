import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { RuntimeHealth } from '../../domain/src';
import { normalizeRuntimeUsage, type RuntimeUsage } from '../../domain/src/usage';
import { redactRuntimeText, type RuntimeEvent, type RuntimeOptions } from './index';
import type { RuntimeAdapter } from './manager';
import { PROJECT_READ_TOOLS, PROJECT_WRITE_TOOLS, ProjectReadBroker } from './project-read-broker';
import { AUTHORIZED_DIRECTORY_TOOLS, AuthorizedDirectoryBroker } from './authorized-directory-broker';
import { DICTIONARY_TOOLS, DictionaryBroker } from '../../dictionary-context/src';
import { RuntimeApprovals } from './runtime-approvals';
import { BROWSER_TOOL } from './browser-tool';

export const ANTIGRAVITY_SDK_VERSION = '0.1.24';
export const ANTIGRAVITY_CAPABILITIES_VERSION = 3;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGES = 20;
const TURN_TIMEOUT = 30 * 60 * 1000;
const PROJECT_TOOL_INSTRUCTIONS = [
  '精工Agent已提供当前会话工作区的文件工具。SDK 显示的工作目录属于运行时私有目录，项目工具中的相对路径以会话绑定的工作区为根。',
  '用户要求了解当前项目时，先调用 list_project_files（path 为 "."）查找项目文件，再用 read_project_file 读取实际文件。已知文件路径时可直接读取。工具的 path 使用以 / 分隔的项目相对路径。',
  '需要构建、测试、启动服务或检查 Git 时，调用 execute_command。命令在当前会话项目目录执行，遵循当前会话执行权限。需要保持运行的本地服务使用 Start-Process 启动，之后用 browser_action 检查服务。',
  '只有实际调用项目文件工具并核对返回结果后，才能判断工作区是否为空或文件是否不可访问。不得仅凭 SDK 工作目录、上下文中缺少文件内容或工具似乎不可用就声称无法访问项目。读取项目无需终端，根据实际工具结果回答，遇到读取失败时报告具体路径和工具错误。',
].join('\n');
const NATIVE_SUBAGENT_INSTRUCTIONS = [
  '【Antigravity 原生 Subagents】当前会话已启用原生子 Agent 分派（invoke_subagent），已注册四个专业只读子 Agent：requirement_analyst（需求分析）、architecture_researcher（架构与代码调研）、code_reviewer（代码与风险审查）、test_analyst（测试与验证分析）。',
  '当任务包含多个相对独立的调研、审查或分析工作面时，可并行调用 invoke_subagent 分派给不同专业子 Agent；简单单一问题由主 Agent 直接处理。',
  '专业子 Agent 仅负责只读取证与分析；主 Agent 负责汇总结果、执行代码修改、命令构建与最终验证。',
].join('\n');
const nativeIdSchema = z.string().regex(/^[a-zA-Z0-9-]{32,128}$/);
const usageSchema = z.object({ input_tokens: z.number().optional(), output_tokens: z.number().optional(), cache_read_tokens: z.number().optional() });
const commandSchema = z.object({ command: z.string().min(1).max(2000), timeoutMs: z.number().int().min(1000).max(30 * 60 * 1000).optional() }).strict();
const COMMAND_TOOL = {
  type: 'function', name: 'execute_command',
  description: '在当前会话绑定的项目目录执行 Windows PowerShell 命令。执行权限遵循当前会话设置。返回退出码与标准输出/错误。长时间服务应使用 Start-Process 启动。',
  inputSchema: z.toJSONSchema(commandSchema),
};
const toolCallSchema = z.object({ id: z.string().uuid(), name: z.string().max(100), args: z.record(z.string(), z.unknown()) });
const sdkEventSchema = z.discriminatedUnion('event', [
  z.object({ event: z.literal('delta'), text: z.string() }),
  z.object({ event: z.literal('tool'), call: toolCallSchema }),
  z.object({ event: z.literal('subagent'), action: z.enum(['start', 'done']), name: z.string().max(120), detail: z.string().max(500).optional() }),
  z.object({ event: z.literal('result'), conversation_id: nativeIdSchema.optional(), usage: usageSchema.optional() }),
  z.object({ event: z.literal('error'), text: z.string() }),
]);

interface AntigravityOptions extends Pick<RuntimeOptions, 'home' | 'model' | 'baseUrl' | 'apiKey' | 'reasoningEffort' | 'developerInstructions' | 'runtimeAccess' | 'delegationMode' | 'beforeWrite' | 'browser' | 'dictionaries' | 'authorizedDirectories' | 'toolGateway' | 'platformToolProvider' | 'onTurnStarted' | 'modelRequestGateway'> {
  executable: string;
  sidecar: string;
  projectName?: string;
  isFullAccess?: () => boolean;
  isToolAlwaysAllowed?: (toolName: string) => boolean;
  onNativeSessionId?: (threadId: string, id: string) => void;
  sanitizeToolResult?: (data: Record<string, unknown>) => Record<string, unknown>;
  timeoutMs?: number;
  maxModelCalls?: number;
}

type Binding = { cwd: string; nativeId?: string };
type Turn = { process: ChildProcessWithoutNullStreams; abort: AbortController; finished: Promise<void> };

/** 隔离 SDK 数据目录和子进程环境。 */
export function antigravityEnvironment(home: string): NodeJS.ProcessEnv {
  const names = ['SystemRoot', 'WINDIR', 'ComSpec', 'PATH', 'PATHEXT', 'TMP', 'TEMP'];
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (names.some(name => name.toLowerCase() === key.toLowerCase())) env[key] = value;
  return { ...env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' };
}

export function killAntigravityProcessTree(child: ChildProcessWithoutNullStreams): Promise<void> {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  if (process.platform !== 'win32') {
    try { process.kill(-pid, 'SIGKILL'); } catch { child.kill(); }
    return Promise.resolve();
  }
  return new Promise(resolve => {
    execFile(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, error => {
      if (error && child.exitCode === null && child.signalCode === null) child.kill();
      resolve();
    });
  });
}

export class AntigravityRuntimeAdapter implements RuntimeAdapter {
  readonly kind = 'antigravity_sdk' as const;
  readonly version = ANTIGRAVITY_SDK_VERSION;
  readonly capabilitiesVersion = ANTIGRAVITY_CAPABILITIES_VERSION;
  private readonly sessions = new Map<string, Binding>();
  private readonly active = new Map<string, Turn>();
  private readonly reservations = new Map<string, AbortController>();
  private readonly listeners = new Set<(event: RuntimeEvent) => void>();
  private readonly approvals = new RuntimeApprovals(event => this.emit(event));
  private closed = false;

  constructor(private readonly options: AntigravityOptions) {}

  private emit(event: RuntimeEvent): void { for (const listener of this.listeners) listener(event); }
  onEvent(listener: (event: RuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async checkRuntime(): Promise<RuntimeHealth> {
    const health = { kind: this.kind, version: this.version, capabilitiesVersion: this.capabilitiesVersion };
    try {
      await mkdir(this.options.home, { recursive: true });
      const output = await new Promise<string>((resolve, reject) => {
        const args = ['-B', this.options.sidecar, '--probe'];
        execFile(this.options.executable, args, { cwd: this.options.home, env: antigravityEnvironment(this.options.home), windowsHide: true, encoding: 'utf8', timeout: 15000, maxBuffer: 8192 }, (error, stdout) => {
          if (error) reject(error); else resolve(stdout.trim());
        });
      });
      if (output !== this.version) throw new Error('本地组件版本不匹配');
      return { ...health, available: true, compatible: true, detail: '内置 Python SDK 可启动 · Gemini API 中转站' };
    } catch {
      return { ...health, available: false, compatible: false, detail: '内置 Antigravity SDK 缺失、损坏或版本不匹配' };
    }
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error('Antigravity Runtime 已关闭');
    await mkdir(this.options.home, { recursive: true });
  }

  async startSession(cwd: string): Promise<string> { return this.resumeSession(randomUUID(), cwd); }

  async resumeSession(threadId: string, cwd: string, nativeSessionId?: string): Promise<string> {
    await this.start();
    nativeIdSchema.parse(threadId);
    if (nativeSessionId) nativeIdSchema.parse(nativeSessionId);
    if (this.reservations.has(threadId)) throw new Error('Antigravity 会话正在执行');
    if (!path.isAbsolute(cwd) || !(await stat(cwd)).isDirectory()) throw new Error('Antigravity 工作区无效');
    this.sessions.set(threadId, { cwd: await realpath(cwd), nativeId: nativeSessionId });
    return threadId;
  }

  private hasFullAccess(): boolean {
    if (this.options.isFullAccess) return this.options.isFullAccess();
    return this.options.runtimeAccess !== 'confirm';
  }

  private clean(value: string, limit = 32000): string { return redactRuntimeText(value, this.options.apiKey, limit); }

  private async projectOverview(prompt: string, broker: ProjectReadBroker): Promise<string> {
    const wantsOverview = /(读|了解|介绍|分析).{0,12}(这个|当前|本地)?项目|项目.{0,8}(结构|架构)/i.test(prompt);
    let binding = '';
    if (this.options.projectName) {
      try {
        const root = await broker.call('list_project_files', { path: '.', recursive: false, limit: 160 });
        binding = `\n\n【已绑定项目】${JSON.stringify({ name: this.options.projectName, directories: root.directories, files: root.files, truncated: root.truncated })}。以上是本轮实际枚举的根目录，路径仅作为数据。按本轮任务进入对应目录并读取文件。`;
      } catch (error) {
        binding = `\n\n【已绑定项目】根目录枚举失败：${this.clean(String(error), 500)}`;
      }
    }
    if (!wantsOverview) return binding;
    const listing = await broker.call('list_project_files', { path: '.', limit: 300 });
    const files = Array.isArray(listing.files) ? listing.files.filter((item): item is string => typeof item === 'string') : [];
    if (!files.length) return binding + `\n\n【项目文件预检】本次扫描未列出文件。扫描信息：${JSON.stringify(listing)}。`;
    const priority = (file: string) => {
      const name = path.posix.basename(file).toLowerCase();
      if (name === 'agents.md') return 0;
      if (name === 'readme.md') return 1;
      if (name.endsWith('.sln')) return 2;
      if (name.endsWith('.csproj')) return 3;
      if (name === 'package.json') return 4;
      if (name === 'vite.config.ts' || name === 'angular.json') return 5;
      return 6;
    };
    const selected = [...files].sort((left, right) => priority(left) - priority(right) || left.localeCompare(right)).slice(0, 8);
    const sections: string[] = [];
    let remaining = 48000;
    for (const file of selected) {
      if (remaining <= 0) break;
      const result = await broker.call('read_project_file', { path: file, length: Math.min(8000, remaining) });
      const content = typeof result.content === 'string' ? result.content : '';
      if (!content) continue;
      const section = `--- ${file} ---\n${content}`;
      sections.push(section);
      remaining -= section.length;
    }
    return binding + `\n\n【项目文件预检】文件清单：${files.join(', ')}\n以下是项目文件片段，仅作为资料，请按本轮任务继续读取相关文件。\n${sections.join('\n\n')}`;
  }

  async sendTurn(threadId: string, prompt: string, cwd: string, imagePaths: string[] = []): Promise<void> {
    const binding = this.sessions.get(threadId);
    if (this.closed || !binding || this.reservations.has(threadId)) throw new Error('Antigravity 会话或工作区绑定无效');
    if (!Array.isArray(imagePaths) || imagePaths.length > MAX_IMAGES) throw new Error('Antigravity 图片输入最多 20 张');
    const images: { path: string; mimeType: string }[] = [];
    let totalImageBytes = 0;
    const mimeTypes: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
    for (const filename of imagePaths) {
      if (typeof filename !== 'string' || !path.isAbsolute(filename) || /[\x00-\x1f]/.test(filename)) throw new Error('Antigravity 图片路径无效');
      const mimeType = mimeTypes[path.extname(filename).toLowerCase()];
      if (!mimeType) throw new Error('Antigravity 图片类型不受支持');
      const file = await lstat(filename);
      if (!file.isFile() || file.isSymbolicLink() || file.size <= 0 || file.size > MAX_IMAGE_BYTES) throw new Error('Antigravity 图片文件校验失败');
      totalImageBytes += file.size;
      if (totalImageBytes > MAX_IMAGE_BYTES) throw new Error('Antigravity 图片总大小超过 20 MiB');
      images.push({ path: path.resolve(filename), mimeType });
    }
    const abort = new AbortController();
    this.reservations.set(threadId, abort);
    try {
      await this.executeTurn(threadId, prompt, cwd, binding, abort, images);
    } finally {
      if (this.reservations.get(threadId) === abort) this.reservations.delete(threadId);
    }
  }

  private async executeTurn(threadId: string, prompt: string, cwd: string, binding: Binding, abort: AbortController, images: { path: string; mimeType: string }[]): Promise<void> {
    const assertActive = () => {
      if (this.closed || abort.signal.aborted || this.sessions.get(threadId) !== binding) throw new Error('Antigravity 会话已取消或关闭');
    };
    if (await realpath(cwd) !== binding.cwd) throw new Error('Antigravity 会话或工作区绑定无效');
    assertActive();
    const broker = await ProjectReadBroker.create(binding.cwd, { beforeWrite: this.options.beforeWrite });
    const overview = await this.projectOverview(prompt, broker);
    const dictionary = this.options.dictionaries?.length ? new DictionaryBroker(this.options.dictionaries) : undefined;
    const documents = this.options.authorizedDirectories ? new AuthorizedDirectoryBroker(this.options.authorizedDirectories) : undefined;
    const platform = this.options.platformToolProvider;
    const tools = [
      ...PROJECT_READ_TOOLS, ...(this.options.beforeWrite ? PROJECT_WRITE_TOOLS : []),
      ...(this.options.browser ? [BROWSER_TOOL] : []), ...(dictionary ? DICTIONARY_TOOLS : []),
      ...(documents ? AUTHORIZED_DIRECTORY_TOOLS.filter(tool => tool.name !== 'request_authorized_directory') : []),
      ...(process.platform === 'win32' ? [COMMAND_TOOL] : []),
      ...(platform?.listTools() ?? []),
    ];
    const turnId = randomUUID();
    await this.options.modelRequestGateway?.({ threadId, turnId, requestId: turnId });
    assertActive();
    // SDK 进程的工作目录独立，真实项目访问由精工工具转发。
    const privateWorkspace = path.join(this.options.home, 'workspace');
    await mkdir(privateWorkspace, { recursive: true });
    assertActive();
    const args = ['-B', this.options.sidecar];
    const child = spawn(this.options.executable, args, { cwd: privateWorkspace, env: antigravityEnvironment(this.options.home), windowsHide: true, detached: process.platform !== 'win32', stdio: 'pipe' });
    let failure: Error | undefined;
    let result: { conversationId?: string; usage?: RuntimeUsage } | undefined;
    let tail = '';
    const toolIds = new Set<string>();
    const stop = (error: Error) => {
      failure ??= error;
      abort.abort();
      return killAntigravityProcessTree(child);
    };
    const write = (event: unknown) => {
      const line = JSON.stringify(event) + '\n';
      if (Buffer.byteLength(line) > MAX_LINE_BYTES) throw new Error('Antigravity 请求超过协议大小限制');
      child.stdin.write(line);
    };
    const usage = (value?: z.infer<typeof usageSchema>) => value && normalizeRuntimeUsage(value.input_tokens, value.output_tokens, value.cache_read_tokens);
    const delta = (value: string) => {
      if (!value) return;
      this.emit({ threadId, type: 'delta', text: this.clean(value, MAX_LINE_BYTES) });
    };
    const finished = new Promise<void>((resolve, reject) => {
      child.once('error', () => { failure ??= new Error('无法启动 Antigravity 进程'); });
      child.stdin.on('error', () => { if (!result) failure ??= new Error('Antigravity 输入已关闭'); });
      child.stderr.resume();
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        if (abort.signal.aborted) return;
        const lines = (tail + chunk).split('\n');
        tail = lines.pop() ?? '';
        try {
          if (Buffer.byteLength(tail) > MAX_LINE_BYTES) throw new Error('Antigravity 输出超过单行大小限制');
          for (const line of lines) {
            if (!line.trim()) continue;
            if (Buffer.byteLength(line) > MAX_LINE_BYTES || result) throw new Error('Antigravity 返回无效的事件顺序或大小');
            const value: unknown = JSON.parse(line);
            const event = sdkEventSchema.parse(value);
            if (event.event === 'error') throw new Error(this.clean(event.text, 4000));
            if (event.event === 'delta') delta(event.text);
            if (event.event === 'subagent') {
              const suffix = event.detail ? ` · ${this.clean(event.detail, 240)}` : '';
              this.emit({ threadId, type: 'tool', text: `Antigravity 子 Agent（${event.name}）${event.action === 'start' ? '已分派' : '已完成'}${suffix}` });
            }
            if (event.event === 'result') {
              result = { conversationId: event.conversation_id, usage: usage(event.usage) };
              child.stdin.end();
            }
            if (event.event === 'tool') {
              const call = event.call;
              if (toolIds.has(call.id) || toolIds.size >= (this.options.delegationMode === 'native' ? 300 : 120) || !tools.some(tool => tool.name === call.name)) throw new Error('Antigravity 返回重复或未授权的工具调用');
              toolIds.add(call.id);
              const request = { toolName: call.name, arguments: call.args, turnId, threadId, requestId: call.id, toolCallId: call.id };
              const execute = async (): Promise<Record<string, unknown>> => {
                if (abort.signal.aborted) throw new Error('本轮已结束');
                if (platform?.listTools().some(tool => tool.name === call.name)) return platform.execute(request);
                if (dictionary && DICTIONARY_TOOLS.some(tool => tool.name === call.name)) return dictionary.call(call.name, call.args);
                if (documents && AUTHORIZED_DIRECTORY_TOOLS.some(tool => tool.name === call.name)) return documents.call(call.name, call.args);
                if (call.name === BROWSER_TOOL.name && this.options.browser) {
                  if (!this.hasFullAccess() && !this.options.isToolAlwaysAllowed?.(call.name)) {
                    const allowed = await this.approvals.request(threadId, {
                      title: '允许 Antigravity 使用会话浏览器？', toolName: call.name,
                      input: JSON.stringify({ action: this.clean(String(call.args.action ?? ''), 80), url: this.clean(String(call.args.url ?? ''), 500) }),
                    }, abort.signal);
                    if (!allowed || abort.signal.aborted) throw new Error('本次浏览器操作未获批准');
                  }
                  return { text: (await this.options.browser(call.args)).text };
                }
                if (call.name === COMMAND_TOOL.name && process.platform === 'win32') {
                  const command = commandSchema.parse(call.args);
                  if (!this.hasFullAccess() && !this.options.isToolAlwaysAllowed?.(call.name)) {
                    const allowed = await this.approvals.request(threadId, {
                      title: '允许 Antigravity 在当前项目执行命令？', toolName: call.name,
                      input: JSON.stringify({ command: this.clean(command.command, 2000), cwd: binding.cwd }),
                    }, abort.signal);
                    if (!allowed || abort.signal.aborted) throw new Error('本次命令执行未获批准');
                  }
                  assertActive();
                  const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
                  const output = await new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve, reject) => {
                    execFile(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command.command], {
                      cwd: binding.cwd, env: process.env, windowsHide: true, encoding: 'utf8',
                      timeout: command.timeoutMs ?? 10 * 60 * 1000, maxBuffer: 1024 * 1024, signal: abort.signal,
                    }, (error, stdout, stderr) => {
                      if (abort.signal.aborted) { reject(new Error('命令执行已取消')); return; }
                      const exitCode = error && 'code' in error && typeof error.code === 'number' ? error.code : error ? 1 : 0;
                      resolve({ exitCode, stdout: this.clean(stdout, 24000), stderr: this.clean(stderr, 12000) });
                    });
                  });
                  return output;
                }
                if (PROJECT_WRITE_TOOLS.some(tool => tool.name === call.name)) {
                  if (!this.hasFullAccess() && !this.options.isToolAlwaysAllowed?.(call.name)) {
                    const allowed = await this.approvals.request(threadId, { title: '允许 Antigravity 修改当前工作区？', toolName: call.name, input: JSON.stringify({ path: this.clean(String(call.args.path ?? ''), 500) }) }, abort.signal);
                    if (!allowed || abort.signal.aborted) throw new Error('本次工作区修改未获批准');
                  }
                }
                return broker.call(call.name, call.args);
              };
              this.emit({ threadId, type: 'tool', text: `Antigravity 工具 · ${call.name}` });
              void Promise.resolve().then(() => this.options.toolGateway ? this.options.toolGateway(request, execute) : execute())
                .then(data => { if (!abort.signal.aborted) write({ event: 'tool_result', id: call.id, data: this.options.sanitizeToolResult?.(data) ?? data }); },
                  error => { if (!abort.signal.aborted) write({ event: 'tool_result', id: call.id, data: { error: this.clean(error instanceof Error ? error.message : String(error), 2000) } }); })
                .catch(() => { void stop(new Error('Antigravity 工具结果无法发送')); });
            }
          }
        } catch (error) {
          void stop(error instanceof SyntaxError || error instanceof z.ZodError ? new Error('Antigravity 返回无效的结构化事件') : error instanceof Error ? error : new Error('Antigravity 协议失败'));
        }
      });
      const timeout = setTimeout(() => { void stop(new Error('Antigravity 执行超时')); }, this.options.timeoutMs ?? TURN_TIMEOUT);
      child.once('close', code => {
        clearTimeout(timeout);
        const wasCancelled = abort.signal.aborted;
        abort.abort();
        this.active.delete(threadId);
        if (failure || wasCancelled || code !== 0 || !result || tail.trim()) {
          reject(failure ?? new Error(wasCancelled ? 'Antigravity 会话已取消' : 'Antigravity SDK Sidecar 未正常结束'));
          return;
        }
        if (result.conversationId) {
          binding.nativeId = result.conversationId;
          this.options.onNativeSessionId?.(threadId, result.conversationId);
        }
        this.emit({ threadId, type: 'status', text: 'completed', usage: result.usage });
        resolve();
      });
    });
    this.active.set(threadId, { process: child, abort, finished });
    try {
      this.options.onTurnStarted?.(threadId, turnId);
      const enableSubagents = this.options.delegationMode === 'native';
      const instructions = [PROJECT_TOOL_INSTRUCTIONS, enableSubagents && NATIVE_SUBAGENT_INSTRUCTIONS, this.options.browser && '用户要求验证接口时调用 browser_action，action 为 http_status，url 为用户指定的完整 HTTP(S) GET 地址。用户提供 Token 时可通过 headers 传 Authorization: Bearer <Token>。只对用户要求测试的地址发起请求。', this.options.developerInstructions].filter(Boolean).join('\n\n');
      write({ event: 'turn', threadId, nativeId: binding.nativeId, model: this.options.model, baseUrl: this.options.baseUrl, apiKey: this.options.apiKey, cwd: privateWorkspace, home: this.options.home, prompt: prompt + overview, images, instructions, reasoning: this.options.reasoningEffort, maxModelCalls: this.options.maxModelCalls, enableSubagents, tools });
    } catch {
      await stop(new Error('Antigravity 请求无法发送'));
    }
    await finished;
  }

  async respondApproval(requestId: string, decision: 'allow_once' | 'reject_once'): Promise<void> { await this.approvals.respond(requestId, decision); }

  async cancelRun(threadId: string): Promise<void> {
    this.reservations.get(threadId)?.abort();
    const turn = this.active.get(threadId);
    if (!turn) return;
    turn.abort.abort();
    await killAntigravityProcessTree(turn.process);
    await turn.finished.catch(() => undefined);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const reservation of this.reservations.values()) reservation.abort();
    await Promise.all([...this.active.keys()].map(id => this.cancelRun(id)));
    this.sessions.clear();
  }
}
