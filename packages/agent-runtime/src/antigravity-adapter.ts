import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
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
import { INTERACTIVE_GUIDANCE_INSTRUCTIONS } from './interactive-guidance';

export const ANTIGRAVITY_SDK_VERSION = '0.1.24';
export const ANTIGRAVITY_CAPABILITIES_VERSION = 4;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGES = 20;
const TURN_TIMEOUT = 30 * 60 * 1000;
const HARNESS_METADATA_ARGS = new Set(['toolaction', 'toolsummary', 'tool_action', 'tool_summary']);

function unwrapProtobufValue(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 1) {
    const key = keys[0];
    if (key === 'stringValue' && typeof obj.stringValue === 'string') return obj.stringValue;
    if (key === 'numberValue' && typeof obj.numberValue === 'number') return obj.numberValue;
    if (key === 'boolValue' && typeof obj.boolValue === 'boolean') return obj.boolValue;
    if (key === 'nullValue') return null;
    if (key === 'listValue' && obj.listValue && typeof obj.listValue === 'object' && !Array.isArray(obj.listValue)) {
      const list = (obj.listValue as Record<string, unknown>).values;
      if (Array.isArray(list)) return list.map(unwrapProtobufValue);
    }
    if (key === 'structValue' && obj.structValue && typeof obj.structValue === 'object' && !Array.isArray(obj.structValue)) {
      const fields = (obj.structValue as Record<string, unknown>).fields;
      if (fields && typeof fields === 'object' && !Array.isArray(fields)) {
        return Object.fromEntries(Object.entries(fields as Record<string, unknown>).map(([k, v]) => [k, unwrapProtobufValue(v)]));
      }
    }
  }
  return value;
}

export function normalizeAntigravityToolArgs(
  tool: { inputSchema?: unknown },
  rawArgs: Record<string, unknown>,
): Record<string, unknown> {
  const schema = tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema as { properties?: Record<string, unknown> } : undefined;
  const declared = schema?.properties && typeof schema.properties === 'object' ? new Set(Object.keys(schema.properties)) : new Set<string>();
  let args = stripUndeclaredHarnessArgs(tool, rawArgs);
  const keys = Object.keys(args);
  if (keys.length === 1 && keys[0] === 'fields' && !declared.has('fields') && args.fields && typeof args.fields === 'object' && !Array.isArray(args.fields)) {
    args = Object.fromEntries(Object.entries(args.fields as Record<string, unknown>).map(([k, v]) => [k, unwrapProtobufValue(v)]));
    args = stripUndeclaredHarnessArgs(tool, args);
  }
  return args;
}

function stripUndeclaredHarnessArgs(
  tool: { inputSchema?: unknown },
  args: Record<string, unknown>,
): Record<string, unknown> {
  const schema = tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema as { properties?: Record<string, unknown> } : undefined;
  const declared = schema?.properties && typeof schema.properties === 'object' ? new Set(Object.keys(schema.properties)) : new Set<string>();
  const keys = Object.keys(args);
  if (!keys.some(key => HARNESS_METADATA_ARGS.has(key.toLowerCase()) && !declared.has(key))) return args;
  const cleaned: Record<string, unknown> = {};
  for (const key of keys) {
    if (declared.has(key) || !HARNESS_METADATA_ARGS.has(key.toLowerCase())) cleaned[key] = args[key];
  }
  return cleaned;
}
function buildProjectToolInstructions(canWrite: boolean, canExecuteCommand: boolean): string {
  const available = [
    'list_project_files',
    'search_project_files',
    'read_project_file',
    ...(canWrite ? ['write_project_file', 'delete_project_file'] : []),
    'search_dictionary',
    'read_dictionary',
    ...(canExecuteCommand ? ['execute_command'] : []),
  ].join('、');
  const lines = [
    `当前会话已真实挂载本地项目代码仓，精工Agent已提供${canWrite ? '完整的项目读写、搜索、数据字典' : '只读项目搜索、读取、数据字典'}${canExecuteCommand ? '与命令执行' : ''}工具（${available}）。SDK 自身显示的私有工作目录仅用于进程隔离，不代表项目目录；项目工具的相对路径${canExecuteCommand ? '与 execute_command ' : ''}均直接作用于当前已挂载的真实本地项目根目录。`,
    `无论本轮是需求分析、优化、缺陷修复还是代码调研，即使同时附带了 Jira 截图或图片，只要任务涉及当前项目，必须先调用 search_project_files 或 list_project_files（path 为 "."）定位真实源码，再用 read_project_file 读取实际文件${canWrite ? '，修改代码调用 write_project_file' : ''}。工具的 path 使用以 / 分隔的项目相对路径。`,
  ];
  if (canExecuteCommand) {
    lines.push('需要构建、测试、启动服务或检查 Git 时，调用 execute_command。命令在当前已挂载项目目录执行，遵循当前会话执行权限。需要保持运行的本地服务使用 Start-Process 启动，之后用 browser_action 检查服务。');
  } else {
    lines.push('当前模式为只读受控模式，未开放文件写入、删除与本机命令执行工具；请仅使用只读工具取证，不得声称已修改文件或已执行构建测试。');
  }
  lines.push('严禁在未调用项目文件工具前声称“未挂载代码仓”、“当前工作区仅包含截图”或“无法定位源码/无法构建”。只有实际调用项目文件工具并核对返回结果后，才能判断工作区是否为空或文件是否不可访问；遇到读取失败时报告具体路径和工具错误。');
  return lines.join('\n');
}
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
  z.object({ event: z.literal('ready') }),
  z.object({ event: z.literal('status'), text: z.string().min(1).max(500) }),
  z.object({ event: z.literal('delta'), text: z.string() }),
  z.object({ event: z.literal('tool'), call: toolCallSchema }),
  z.object({ event: z.literal('subagent'), action: z.enum(['start', 'done']), name: z.string().max(120), detail: z.string().max(500).optional() }),
  z.object({ event: z.literal('result'), conversation_id: nativeIdSchema.optional(), usage: usageSchema.optional(), timings: z.record(z.string().regex(/^[a-z_]{1,64}$/), z.number().finite().nonnegative()).optional() }),
  z.object({ event: z.literal('error'), text: z.string() }),
]);

export interface AntigravityOptions extends Pick<RuntimeOptions, 'home' | 'model' | 'baseUrl' | 'apiKey' | 'reasoningEffort' | 'developerInstructions' | 'runtimeAccess' | 'delegationMode' | 'beforeWrite' | 'browser' | 'dictionaries' | 'authorizedDirectories' | 'toolGateway' | 'platformToolProvider' | 'skillTools' | 'memoryTools' | 'onTurnStarted' | 'modelRequestGateway' | 'onLifecycle'> {
  executable: string;
  sidecar: string;
  projectName?: string;
  isFullAccess?: () => boolean;
  isToolAlwaysAllowed?: (toolName: string) => boolean;
  onNativeSessionId?: (threadId: string, id: string) => void;
  sanitizeToolResult?: (data: Record<string, unknown>) => Record<string, unknown>;
  timeoutMs?: number;
  maxModelCalls?: number;
  persistent?: boolean;
  /** 是否注入项目文件工具与项目工作区指令（默认 true；未关联项目的独立交付会话可关闭以减少输入 Token）。 */
  includeProjectTools?: boolean;
  /** 是否注册 Windows 命令执行工具（默认 true；受控只读审查模式传 false 以彻底移除工具暴露）。 */
  shellToolEnabled?: boolean;
  /** 每轮完成时回传 Sidecar 分段耗时（毫秒）与计数，拆分本地初始化与模型推理耗时。 */
  onTimings?: (threadId: string, timings: AntigravityTurnTimings) => void;
}

/**
 * Sidecar 回传的分段耗时：proxy_init_ms / agent_enter_ms / local_setup_ms / chat_dispatch_ms 为本地开销；
 * model_first_ttfb_ms / model_first_data_ms / model_total_ms 为上游模型（含思考）实测；first_token_ms / turn_total_ms 为 Sidecar 内端到端；
 * ipc_first_delta_ms 为桌面端发出请求到收到首个文本的耗时；model_calls、thoughts_tokens、harness_reused、agent_reused 为计数/标记。
 */
export type AntigravityTurnTimings = Record<string, number>;

type Binding = { cwd: string; nativeId?: string };
type Turn = { abort: AbortController; finished: Promise<void> };
type SdkEvent = z.infer<typeof sdkEventSchema>;
interface WorkerProcess {
  child: ChildProcessWithoutNullStreams;
  tail: string;
  ready: boolean;
  closed: boolean;
  exited: Promise<void>;
  readyWaiter?: { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
  turnHandler?: { onEvent: (event: SdkEvent) => void; onFatal: (error: Error) => void };
}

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

const antigravityProbeCache = new Map<string, { fingerprint: string; health: RuntimeHealth }>();
const ROOT_LISTING_CACHE_TTL_MS = 30_000;

export class AntigravityRuntimeAdapter implements RuntimeAdapter {
  readonly kind = 'antigravity_sdk' as const;
  readonly version = ANTIGRAVITY_SDK_VERSION;
  readonly capabilitiesVersion = ANTIGRAVITY_CAPABILITIES_VERSION;
  private readonly sessions = new Map<string, Binding>();
  private readonly active = new Map<string, Turn>();
  private readonly reservations = new Map<string, AbortController>();
  private readonly listeners = new Set<(event: RuntimeEvent) => void>();
  private readonly approvals = new RuntimeApprovals(event => this.emit(event));
  private rootListingCache?: { key: string; expiresAt: number; payload: string };
  private options: AntigravityOptions;
  private worker?: WorkerProcess;
  private closed = false;

  constructor(options: AntigravityOptions) {
    this.options = { ...options };
  }

  rebindTurnContext(options: RuntimeOptions | Partial<AntigravityOptions>): void {
    if (this.closed) throw new Error('Antigravity Runtime 已关闭');
    if (this.active.size > 0 || this.reservations.size > 0) throw new Error('Antigravity Runtime 尚未空闲，无法重绑上下文');
    const next = options as Partial<AntigravityOptions>;
    this.options = {
      ...this.options,
      ...next,
      executable: this.options.executable,
      sidecar: this.options.sidecar,
      home: this.options.home,
      baseUrl: next.baseUrl !== undefined ? next.baseUrl.replace(/\/v1(?:beta)?\/?$/i, '').replace(/\/$/, '') : this.options.baseUrl,
    };
  }

  setTurnContext(options: RuntimeOptions | Partial<AntigravityOptions>): void {
    this.rebindTurnContext(options);
  }

  isWorkerAlive(): boolean {
    return Boolean(this.worker && !this.worker.closed && this.worker.child.exitCode === null && this.worker.child.signalCode === null);
  }

  private writeToWorker(worker: WorkerProcess, event: unknown): void {
    const line = JSON.stringify(event) + '\n';
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) throw new Error('Antigravity 请求超过协议大小限制');
    worker.child.stdin.write(line);
  }

  private async killWorker(worker?: WorkerProcess): Promise<void> {
    const target = worker ?? this.worker;
    if (!target) return;
    if (this.worker === target) this.worker = undefined;
    target.closed = true;
    if (target.readyWaiter) {
      clearTimeout(target.readyWaiter.timer);
      const waiter = target.readyWaiter;
      target.readyWaiter = undefined;
      waiter.reject(new Error('Antigravity 预热已中止'));
    }
    await killAntigravityProcessTree(target.child);
    await target.exited.catch(() => undefined);
  }

  private async ensureWorker(): Promise<WorkerProcess> {
    if (this.worker && !this.worker.closed && this.worker.child.exitCode === null && this.worker.child.signalCode === null) {
      return this.worker;
    }
    if (this.closed) throw new Error('Antigravity Runtime 已关闭');
    // SDK 进程的工作目录独立，真实项目访问由精工工具转发。
    const privateWorkspace = path.join(this.options.home, 'workspace');
    await mkdir(privateWorkspace, { recursive: true });
    if (this.closed) throw new Error('Antigravity Runtime 已关闭');
    this.options.onLifecycle?.('app_server_spawn_start');
    const isNativeSidecar = !this.options.sidecar || this.options.sidecar === this.options.executable || this.options.sidecar.toLowerCase().endsWith('.exe');
    const args = isNativeSidecar ? [] : ['-B', this.options.sidecar];
    const child = spawn(this.options.executable, args, { cwd: privateWorkspace, env: antigravityEnvironment(this.options.home), windowsHide: true, detached: process.platform !== 'win32', stdio: 'pipe' });
    this.options.onLifecycle?.('app_server_spawned');
    let resolveExited!: () => void;
    const exited = new Promise<void>(resolve => { resolveExited = resolve; });
    const worker: WorkerProcess = { child, tail: '', ready: false, closed: false, exited };
    const failWorker = (error: Error) => {
      if (this.worker === worker) this.worker = undefined;
      worker.closed = true;
      if (worker.readyWaiter) {
        clearTimeout(worker.readyWaiter.timer);
        const waiter = worker.readyWaiter;
        worker.readyWaiter = undefined;
        waiter.reject(error);
      }
      const handler = worker.turnHandler;
      worker.turnHandler = undefined;
      handler?.onFatal(error);
      void killAntigravityProcessTree(child);
    };
    child.once('error', () => { failWorker(new Error('无法启动 Antigravity 进程')); });
    child.stdin.on('error', () => { if (!worker.closed) failWorker(new Error('Antigravity 输入已关闭')); });
    child.stderr.resume();
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (worker.closed) return;
      const lines = (worker.tail + chunk).split('\n');
      worker.tail = lines.pop() ?? '';
      try {
        if (Buffer.byteLength(worker.tail) > MAX_LINE_BYTES) throw new Error('Antigravity 输出超过单行大小限制');
        for (const line of lines) {
          if (!line.trim()) continue;
          if (Buffer.byteLength(line) > MAX_LINE_BYTES) throw new Error('Antigravity 返回无效的事件大小');
          const value: unknown = JSON.parse(line);
          const event = sdkEventSchema.parse(value);
          if (event.event === 'ready') {
            worker.ready = true;
            if (worker.readyWaiter) {
              clearTimeout(worker.readyWaiter.timer);
              const waiter = worker.readyWaiter;
              worker.readyWaiter = undefined;
              waiter.resolve();
            }
            continue;
          }
          if (worker.turnHandler) {
            worker.turnHandler.onEvent(event);
          } else if (event.event === 'error') {
            throw new Error(this.clean(event.text, 4000));
          }
        }
      } catch (error) {
        failWorker(error instanceof SyntaxError || error instanceof z.ZodError ? new Error('Antigravity 返回无效的结构化事件') : error instanceof Error ? error : new Error('Antigravity 协议失败'));
      }
    });
    child.once('close', code => {
      worker.closed = true;
      if (this.worker === worker) this.worker = undefined;
      if (worker.readyWaiter) {
        clearTimeout(worker.readyWaiter.timer);
        const waiter = worker.readyWaiter;
        worker.readyWaiter = undefined;
        waiter.reject(new Error('Antigravity 预热进程异常退出'));
      }
      const handler = worker.turnHandler;
      worker.turnHandler = undefined;
      if (handler) {
        handler.onFatal(new Error(code === 0 ? 'Antigravity SDK Sidecar 提前结束' : 'Antigravity SDK Sidecar 未正常结束'));
      }
      resolveExited();
    });
    this.worker = worker;
    return worker;
  }

  async prewarm(timeoutMs = 30000): Promise<void> {
    if (this.closed) throw new Error('Antigravity Runtime 已关闭');
    await mkdir(this.options.home, { recursive: true });
    const worker = await this.ensureWorker();
    if (worker.ready) return;
    this.options.onLifecycle?.('app_server_initialize_start');
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          worker.readyWaiter = undefined;
          reject(new Error('Antigravity 预热超时'));
        }, timeoutMs);
        timer.unref?.();
        worker.readyWaiter = { resolve, reject, timer };
        try {
          this.writeToWorker(worker, { event: 'prewarm', home: this.options.home, baseUrl: this.options.baseUrl });
        } catch (error) {
          clearTimeout(timer);
          worker.readyWaiter = undefined;
          reject(error instanceof Error ? error : new Error('Antigravity 预热请求无法发送'));
        }
      });
      this.options.onLifecycle?.('app_server_initialized');
    } catch (error) {
      await this.killWorker(worker);
      throw error;
    }
  }

  private emit(event: RuntimeEvent): void { for (const listener of this.listeners) listener(event); }
  onEvent(listener: (event: RuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async checkRuntime(): Promise<RuntimeHealth> {
    const health = { kind: this.kind, version: this.version, capabilitiesVersion: this.capabilitiesVersion };
    const isNativeSidecar = !this.options.sidecar || this.options.sidecar === this.options.executable || this.options.sidecar.toLowerCase().endsWith('.exe');
    const cacheKey = `${path.resolve(this.options.executable).toLowerCase()}|${path.resolve(this.options.sidecar || this.options.executable).toLowerCase()}|${this.version}|${isNativeSidecar ? 'native' : 'python'}`;
    let fingerprint: string | undefined;
    try {
      const [execStat, sidecarStat] = await Promise.all([
        lstat(this.options.executable),
        this.options.sidecar && this.options.sidecar !== this.options.executable ? lstat(this.options.sidecar) : Promise.resolve(undefined),
      ]);
      if (execStat.isFile() && !execStat.isSymbolicLink() && (!sidecarStat || (sidecarStat.isFile() && !sidecarStat.isSymbolicLink()))) {
        fingerprint = `${execStat.dev}:${execStat.ino}:${execStat.size}:${execStat.mtimeMs}:${execStat.ctimeMs}|${sidecarStat ? `${sidecarStat.dev}:${sidecarStat.ino}:${sidecarStat.size}:${sidecarStat.mtimeMs}:${sidecarStat.ctimeMs}` : ''}`;
        const cached = antigravityProbeCache.get(cacheKey);
        if (cached && cached.fingerprint === fingerprint) return { ...cached.health };
      }
    } catch {
      antigravityProbeCache.delete(cacheKey);
    }
    try {
      await mkdir(this.options.home, { recursive: true });
      const output = await new Promise<string>((resolve, reject) => {
        const args = isNativeSidecar ? ['--probe'] : ['-B', this.options.sidecar, '--probe'];
        execFile(this.options.executable, args, { cwd: this.options.home, env: antigravityEnvironment(this.options.home), windowsHide: true, encoding: 'utf8', timeout: 15000, maxBuffer: 8192 }, (error, stdout) => {
          if (error) reject(error); else resolve(stdout.trim());
        });
      });
      if (output !== this.version) throw new Error('本地组件版本不匹配');
      const result: RuntimeHealth = { ...health, available: true, compatible: true, detail: isNativeSidecar ? '内置 Rust Sidecar 可启动 · Gemini API 中转站' : '内置 Python SDK 可启动 · Gemini API 中转站' };
      if (fingerprint) {
        if (antigravityProbeCache.size >= 8) antigravityProbeCache.delete(antigravityProbeCache.keys().next().value!);
        antigravityProbeCache.set(cacheKey, { fingerprint, health: result });
      }
      return result;
    } catch {
      antigravityProbeCache.delete(cacheKey);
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

  private async projectOverview(threadId: string, prompt: string, broker: ProjectReadBroker, workspacePath: string): Promise<string> {
    const wantsOverview = /(读|了解|介绍|分析).{0,12}(这个|当前|本地)?项目|项目.{0,8}(结构|架构)/i.test(prompt);
    let binding = '';
    if (this.options.projectName) {
      const cacheKey = `${workspacePath.toLowerCase()}|${this.options.projectName}`;
      const cached = this.rootListingCache;
      if (cached && cached.key === cacheKey && Date.now() < cached.expiresAt) {
        binding = cached.payload;
      } else {
        try {
          const root = await broker.call('list_project_files', { path: '.', recursive: false, limit: 160 });
          binding = `\n\n【已挂载项目代码仓】${JSON.stringify({ name: this.options.projectName, mounted: true, workspacePath, directories: root.directories, files: root.files, truncated: root.truncated })}。以上是本轮实时枚举的项目根目录，当前代码仓已真实挂载，请立即调用 search_project_files / list_project_files / read_project_file 定位源码并按任务推进，严禁声称未挂载代码仓。`;
          this.rootListingCache = { key: cacheKey, expiresAt: Date.now() + ROOT_LISTING_CACHE_TTL_MS, payload: binding };
        } catch (error) {
          this.rootListingCache = undefined;
          binding = `\n\n【已挂载项目代码仓】根目录枚举失败：${this.clean(String(error), 500)}`;
        }
      }
    }
    if (!wantsOverview) return binding;
    this.emit({ threadId, type: 'status', text: '正在预检项目结构与核心配置文件…' });
    const listing = await broker.call('list_project_files', { path: '.', limit: 120 });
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
    const selected = [...files].sort((left, right) => priority(left) - priority(right) || left.localeCompare(right)).slice(0, 5);
    const loaded = await Promise.all(selected.map(async file => {
      const result = await broker.call('read_project_file', { path: file, length: 4000 });
      return { file, content: typeof result.content === 'string' ? result.content : '' };
    }));
    const sections: string[] = [];
    let remaining = 16000;
    for (const { file, content } of loaded) {
      if (remaining <= 0 || !content) continue;
      const snippet = content.length > remaining ? content.slice(0, remaining) : content;
      const section = `--- ${file} ---\n${snippet}`;
      sections.push(section);
      remaining -= section.length;
    }
    this.emit({ threadId, type: 'status', text: '项目预检完成，正在等待模型响应…' });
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
    const includeProjectTools = this.options.includeProjectTools !== false;
    const canWriteProject = includeProjectTools && Boolean(this.options.beforeWrite);
    const canExecuteCommand = process.platform === 'win32' && this.options.shellToolEnabled !== false;
    const turnId = randomUUID();
    const privateWorkspace = path.join(this.options.home, 'workspace');
    // 并行初始化只读 Broker/项目概览 与目录/预算门禁；ensureWorker 紧接 handler 绑定前启动，避免并发 I/O 期间进程报错事件丢失。
    const prepareOverview = (async () => {
      const broker = await ProjectReadBroker.create(binding.cwd, { beforeWrite: this.options.beforeWrite });
      const overview = includeProjectTools ? await this.projectOverview(threadId, prompt, broker, binding.cwd) : '';
      return { broker, overview };
    })();
    const prepareGate = async () => {
      if (this.options.modelRequestGateway) {
        await this.options.modelRequestGateway({ threadId, turnId, requestId: turnId });
        assertActive();
      }
      await mkdir(privateWorkspace, { recursive: true });
      assertActive();
    };
    const [{ broker, overview }] = await Promise.all([prepareOverview, prepareGate()]);
    assertActive();
    const worker = await this.ensureWorker();
    assertActive();
    const dictionary = this.options.dictionaries?.length ? new DictionaryBroker(this.options.dictionaries) : undefined;
    const documents = this.options.authorizedDirectories ? new AuthorizedDirectoryBroker(this.options.authorizedDirectories) : undefined;
    const platform = this.options.platformToolProvider;
    const tools = [
      ...(includeProjectTools ? PROJECT_READ_TOOLS : []), ...(canWriteProject ? PROJECT_WRITE_TOOLS : []),
      ...(this.options.browser ? [BROWSER_TOOL] : []), ...(dictionary ? DICTIONARY_TOOLS : []),
      ...(documents ? AUTHORIZED_DIRECTORY_TOOLS.filter(tool => tool.name !== 'request_authorized_directory') : []),
      ...(canExecuteCommand ? [COMMAND_TOOL] : []),
      ...(this.options.skillTools?.definitions ?? []),
      ...(this.options.memoryTools?.definitions ?? []),
      ...(platform?.listTools() ?? []),
    ];
    let failure: Error | undefined;
    let settled = false;
    const toolIds = new Set<string>();
    const usage = (value?: z.infer<typeof usageSchema>) => value && normalizeRuntimeUsage(value.input_tokens, value.output_tokens, value.cache_read_tokens);
    let turnSentAt: number | undefined;
    let firstDeltaMs: number | undefined;
    const delta = (value: string) => {
      if (!value) return;
      if (firstDeltaMs === undefined && turnSentAt !== undefined) firstDeltaMs = Math.max(0, performance.now() - turnSentAt);
      this.emit({ threadId, type: 'delta', text: this.clean(value, MAX_LINE_BYTES) });
    };
    const finished = new Promise<void>((resolve, reject) => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timeout) clearTimeout(timeout);
        timeout = undefined;
        if (worker.turnHandler === handler) worker.turnHandler = undefined;
        this.active.delete(threadId);
      };
      const fail = (error: Error, killProcess = true) => {
        if (settled) return;
        settled = true;
        failure ??= error;
        abort.abort();
        cleanup();
        const finishReject = () => reject(failure!);
        if (killProcess) void this.killWorker(worker).finally(finishReject);
        else finishReject();
      };
      const handler = {
        onFatal: (error: Error) => { fail(error, false); },
        onEvent: (event: SdkEvent) => {
          if (settled || abort.signal.aborted) return;
          try {
            if (event.event === 'error') { fail(new Error(this.clean(event.text, 4000))); return; }
            if (event.event === 'status') {
              const text = this.clean(event.text, 500).trim();
              if (text && !['idle', 'running', 'waiting-approval', 'completed', 'failed', 'interrupted'].includes(text)) {
                this.emit({ threadId, type: 'status', text });
              }
              return;
            }
            if (event.event === 'delta') { delta(event.text); return; }
            if (event.event === 'subagent') {
              const suffix = event.detail ? ` · ${this.clean(event.detail, 240)}` : '';
              this.emit({ threadId, type: 'tool', text: `Antigravity 子 Agent（${event.name}）${event.action === 'start' ? '已分派' : '已完成'}${suffix}` });
              return;
            }
            if (event.event === 'result') {
              settled = true;
              cleanup();
              const conversationId = event.conversation_id;
              if (conversationId) {
                binding.nativeId = conversationId;
                this.options.onNativeSessionId?.(threadId, conversationId);
              }
              if (this.options.onTimings && (event.timings || firstDeltaMs !== undefined)) {
                try { this.options.onTimings(threadId, { ...(event.timings ?? {}), ...(firstDeltaMs !== undefined ? { ipc_first_delta_ms: Math.round(firstDeltaMs * 10) / 10 } : {}) }); } catch { /* 遥测失败不影响本轮结果。 */ }
              }
              this.emit({ threadId, type: 'status', text: 'completed', usage: usage(event.usage) });
              resolve();
              return;
            }
            if (event.event === 'tool') {
              const call = event.call;
              const matchedTool = tools.find(tool => tool.name === call.name);
              if (toolIds.has(call.id) || toolIds.size >= (this.options.delegationMode === 'native' ? 300 : 120) || !matchedTool) {
                fail(new Error('Antigravity 返回重复或未授权的工具调用'));
                return;
              }
              toolIds.add(call.id);
              const args = normalizeAntigravityToolArgs(matchedTool, call.args);
              const request = { toolName: call.name, arguments: args, turnId, threadId, requestId: call.id, toolCallId: call.id };
              const execute = async (): Promise<Record<string, unknown>> => {
                if (abort.signal.aborted) throw new Error('本轮已结束');
                if (platform?.listTools().some(tool => tool.name === call.name)) return platform.execute(request);
                if (this.options.memoryTools?.definitions.some(tool => tool.name === call.name)) return this.options.memoryTools.call({ toolName: call.name, arguments: args, threadId, turnId, requestId: call.id });
                if (this.options.skillTools?.definitions.some(tool => tool.name === call.name)) return this.options.skillTools.call({ toolName: call.name, arguments: args, threadId, turnId, requestId: call.id });
                if (dictionary && DICTIONARY_TOOLS.some(tool => tool.name === call.name)) return dictionary.call(call.name, args);
                if (documents && AUTHORIZED_DIRECTORY_TOOLS.some(tool => tool.name === call.name)) return documents.call(call.name, args);
                if (call.name === BROWSER_TOOL.name && this.options.browser) {
                  if (!this.hasFullAccess() && !this.options.isToolAlwaysAllowed?.(call.name)) {
                    const allowed = await this.approvals.request(threadId, {
                      title: '允许 Antigravity 使用会话浏览器？', toolName: call.name,
                      input: JSON.stringify({ action: this.clean(String(args.action ?? ''), 80), url: this.clean(String(args.url ?? ''), 500) }),
                    }, abort.signal);
                    if (!allowed || abort.signal.aborted) throw new Error('本次浏览器操作未获批准');
                  }
                  const result = await this.options.browser(args);
                  return result.imageUrl ? { text: result.text, imageUrl: result.imageUrl } : { text: result.text };
                }
                if (call.name === COMMAND_TOOL.name && canExecuteCommand) {
                  const command = commandSchema.parse(args);
                  if (!this.hasFullAccess() && !this.options.isToolAlwaysAllowed?.(call.name)) {
                    const allowed = await this.approvals.request(threadId, {
                      title: '允许 Antigravity 在当前项目执行命令？', toolName: call.name,
                      input: JSON.stringify({ command: this.clean(command.command, 2000), cwd: binding.cwd }),
                    }, abort.signal);
                    if (!allowed || abort.signal.aborted) throw new Error('本次命令执行未获批准');
                  }
                  assertActive();
                  const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
                  const output = await new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolveOutput, rejectOutput) => {
                    execFile(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command.command], {
                      cwd: binding.cwd, env: process.env, windowsHide: true, encoding: 'utf8',
                      timeout: command.timeoutMs ?? 10 * 60 * 1000, maxBuffer: 1024 * 1024, signal: abort.signal,
                    }, (error, stdout, stderr) => {
                      if (abort.signal.aborted) { rejectOutput(new Error('命令执行已取消')); return; }
                      const exitCode = error && 'code' in error && typeof error.code === 'number' ? error.code : error ? 1 : 0;
                      resolveOutput({ exitCode, stdout: this.clean(stdout, 24000), stderr: this.clean(stderr, 12000) });
                    });
                  });
                  return output;
                }
                if (PROJECT_WRITE_TOOLS.some(tool => tool.name === call.name)) {
                  if (!this.hasFullAccess() && !this.options.isToolAlwaysAllowed?.(call.name)) {
                    const allowed = await this.approvals.request(threadId, { title: '允许 Antigravity 修改当前工作区？', toolName: call.name, input: JSON.stringify({ path: this.clean(String(args.path ?? ''), 500) }) }, abort.signal);
                    if (!allowed || abort.signal.aborted) throw new Error('本次工作区修改未获批准');
                  }
                }
                return broker.call(call.name, args);
              };
              this.emit({ threadId, type: 'tool', text: `Antigravity 工具 · ${call.name}` });
              void Promise.resolve().then(() => this.options.toolGateway ? this.options.toolGateway(request, execute) : execute())
                .then(data => { if (!settled && !abort.signal.aborted && worker.turnHandler === handler) this.writeToWorker(worker, { event: 'tool_result', id: call.id, data: this.options.sanitizeToolResult?.(data) ?? data }); },
                  error => { if (!settled && !abort.signal.aborted && worker.turnHandler === handler) this.writeToWorker(worker, { event: 'tool_result', id: call.id, data: { error: this.clean(error instanceof Error ? error.message : String(error), 2000) } }); })
                .catch(() => { fail(new Error('Antigravity 工具结果无法发送')); });
            }
          } catch (error) {
            fail(error instanceof Error ? error : new Error('Antigravity 协议失败'));
          }
        },
      };
      worker.turnHandler = handler;
      timeout = setTimeout(() => { fail(new Error('Antigravity 执行超时')); }, this.options.timeoutMs ?? TURN_TIMEOUT);
      abort.signal.addEventListener('abort', () => {
        if (!settled) fail(new Error('Antigravity 会话已取消'));
      }, { once: true });
    });
    this.active.set(threadId, { abort, finished });
    try {
      this.options.onTurnStarted?.(threadId, turnId);
      const enableSubagents = this.options.delegationMode === 'native';
      const projectMountInstruction = includeProjectTools && this.options.projectName
        ? `【当前已挂载项目】项目名：${this.options.projectName}；本地路径：${binding.cwd}。请直接调用 search_project_files、list_project_files、read_project_file${canWriteProject ? '、write_project_file' : ''}${canExecuteCommand ? ' 与 execute_command' : ''} ${canWriteProject ? '访问和修改' : '只读访问'}该项目源码。`
        : '';
      const instructions = [includeProjectTools && buildProjectToolInstructions(canWriteProject, canExecuteCommand), projectMountInstruction, enableSubagents && NATIVE_SUBAGENT_INSTRUCTIONS, this.options.browser && '用户要求验证接口时调用 browser_action，action 为 http_status，url 为用户指定的完整 HTTP(S) GET 地址。用户提供 Token 时可通过 headers 传 Authorization: Bearer <Token>。只对用户要求测试的地址发起请求。', INTERACTIVE_GUIDANCE_INSTRUCTIONS, this.options.developerInstructions].filter(Boolean).join('\n\n');
      turnSentAt = performance.now();
      this.writeToWorker(worker, { event: 'turn', persistent: this.options.persistent !== false, threadId, nativeId: binding.nativeId, model: this.options.model, baseUrl: this.options.baseUrl, apiKey: this.options.apiKey, cwd: privateWorkspace, home: this.options.home, projectName: includeProjectTools ? this.options.projectName : undefined, prompt: prompt + overview, images, instructions, reasoning: this.options.reasoningEffort, maxModelCalls: this.options.maxModelCalls, enableSubagents, tools });
    } catch {
      abort.abort();
      await this.killWorker(worker);
    }
    await finished;
  }

  async respondApproval(requestId: string, decision: 'allow_once' | 'reject_once'): Promise<void> { await this.approvals.respond(requestId, decision); }

  async cancelRun(threadId: string): Promise<void> {
    this.reservations.get(threadId)?.abort();
    const turn = this.active.get(threadId);
    if (!turn) return;
    turn.abort.abort();
    await turn.finished.catch(() => undefined);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const reservation of this.reservations.values()) reservation.abort();
    await Promise.all([...this.active.keys()].map(id => this.cancelRun(id)));
    const worker = this.worker;
    if (worker && !worker.closed) {
      try {
        this.writeToWorker(worker, { event: 'shutdown' });
        worker.child.stdin.end();
      } catch {}
      await Promise.race([worker.exited, new Promise<void>(resolve => { const timer = setTimeout(resolve, 800); timer.unref?.(); })]);
      if (!worker.closed) await this.killWorker(worker);
    }
    this.sessions.clear();
  }
}
