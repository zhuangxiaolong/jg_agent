import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { antigravityEnvironment, killAntigravityProcessTree } from './antigravity-adapter';
import { normalizeRuntimeUsage, type RuntimeUsage } from '../../domain/src/usage';
import { redactRuntimeText, type RuntimeEvent, type RuntimeOptions } from './index';
import { INTERACTIVE_GUIDANCE_INSTRUCTIONS } from './interactive-guidance';
import type { RuntimeAdapter } from './manager';

export const ANTIGRAVITY_CLI_VERSION = '1.5.30';
export const ANTIGRAVITY_CLI_CAPABILITIES_VERSION = 1;
const MAX_LINE_BYTES = 1024 * 1024;
const nativeId = z.string().uuid();
const eventSchema = z.discriminatedUnion('event', [
  z.object({ event: z.literal('init'), conversation_id: nativeId }),
  z.object({ event: z.literal('step_update'), step_update: z.object({
    conversation_id: nativeId, step_type: z.string(), text_delta: z.string().optional(),
    usage: z.object({ input_tokens: z.number().optional(), output_tokens: z.number().optional(), thinking_tokens: z.number().optional(), cache_read_tokens: z.number().optional() }).optional(),
  }) }),
  z.object({ event: z.literal('result'), result: z.object({
    conversation_id: nativeId.or(z.literal('')), status: z.string(), response: z.string().optional(), error: z.string().optional(),
    usage: z.object({ input_tokens: z.number().optional(), output_tokens: z.number().optional(), thinking_tokens: z.number().optional(), cache_read_tokens: z.number().optional() }).optional(),
  }) }),
]);
const cliSettings = { modelProvider: 'gemini', general: { maxAttempts: 1, retryFetchErrors: false }, permissions: { deny: ['read_file', 'write_file', 'read_url', 'execute_url', 'command', 'unsandboxed', 'mcp'].map(action => `${action}(*)`) } };
const MAX_RELAY_RETRIES = 10;
export type AntigravityCliRuntimeOptions = Pick<RuntimeOptions, 'home' | 'model' | 'baseUrl' | 'apiKey' | 'developerInstructions' | 'onTurnStarted'> & {
  verifyExecutable: () => Promise<string>;
  onNativeSessionId?: (threadId: string, id: string) => void;
  usage?: (threadId: string, usage: RuntimeUsage) => void;
  timeoutMs?: number;
};
type Binding = { cwd: string; vendorId?: string };
type ActiveTurn = { abort: AbortController; finished: Promise<void> };

export function antigravityCliEnvironment(home: string, apiKey: string, baseUrl: string): NodeJS.ProcessEnv {
  if (!apiKey.trim()) throw new Error('AGY_GEMINI_KEY_MISSING：请配置 Gemini 中转站 API Key');
  const endpoint = new URL(baseUrl);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error('AGY_BASE_URL_INVALID：Gemini Base URL 需使用不包含凭据、查询或片段的 HTTPS 地址');
  return { ...antigravityEnvironment(home), GEMINI_API_KEY: apiKey, GOOGLE_GEMINI_BASE_URL: baseUrl };
}

export function antigravityCliArguments(model: string, conversationId?: string, timeoutMs = 180000): string[] {
  if (!model.trim()) throw new Error('AGY_MODEL_NOT_AVAILABLE：请先选择 Gemini 模型');
  return ['--input-format', 'stream-json', '--output-format', 'stream-json',
    '--print-timeout', `${Math.max(1, Math.ceil(timeoutMs / 1000))}s`, '--settings', JSON.stringify(cliSettings), '--model', model,
    ...(conversationId ? ['--conversation', nativeId.parse(conversationId)] : [])];
}

export async function configureAntigravityCliHome(home: string): Promise<string> {
  const directory = path.join(home, '.gemini', 'antigravity-cli');
  await mkdir(directory, { recursive: true });
  const settings = path.join(directory, 'settings.json');
  const info = await lstat(settings).catch(error => { if (error.code === 'ENOENT') return undefined; throw error; });
  if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 128 * 1024)) throw new Error('AGY_CONFIG_INVALID：CLI 配置文件不可用');
  const previous = info ? z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(settings, 'utf8'))) : {};
  if (previous.modelProvider !== 'gemini') {
    const staging = `${settings}.${randomUUID()}.tmp`;
    try {
      await writeFile(staging, JSON.stringify({ ...previous, modelProvider: 'gemini' }), { flag: 'wx' });
      await rename(staging, settings);
    } finally { await unlink(staging).catch(() => undefined); }
  }
  return settings;
}

function runtimeError(message: string): Error {
  if (/oauth|not signed in|authentication required/i.test(message)) return new Error('AGY_AUTH_FAILED：CLI 未进入 Gemini API Key 模式，已结束请求');
  if (/\b(401|403)\b|unauthenticated|invalid.api.key|permission_denied/i.test(message)) return new Error('AGY_AUTH_FAILED：请检查 Gemini 中转站 API Key 与模型权限');
  if (/\b404\b|model.*(?:not found|not supported|unavailable)/i.test(message)) return new Error('AGY_MODEL_NOT_AVAILABLE：请检查中转站模型 ID 和 Gemini Base URL（404 或模型不可用）');
  if (/\b(400|405|415)\b|invalid.character|<html|unexpected token|invalid response/i.test(message)) return new Error('AGY_GEMINI_PROTOCOL_UNSUPPORTED：地址需要支持 Gemini 原生流式协议');
  if (/\b429\b|resource_exhausted/i.test(message)) return new Error('AGY_RATE_LIMITED：中转站返回限流，请稍后重试');
  return new Error(`AGY_PROCESS_EXITED：${message || '进程未返回完整结果'}`);
}

function isTransientRelayError(message: string): boolean {
  return /\b(?:408|425|429|500|502|503|504|521|522|523|524)\b|DEADLINE_EXCEEDED|RESOURCE_EXHAUSTED|too many requests|rate limit|gateway timeout|bad gateway|service unavailable|internal server error|(?:fetch|network|connection|socket|upstream|stream).{0,40}(?:failed|failure|reset|closed|timeout|timed out|unavailable|idle)|(?:failed|failure|reset|closed|timeout|timed out|unavailable|idle).{0,40}(?:fetch|network|connection|socket|upstream|stream)/i.test(message);
}

function waitForRelayRetry(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error('Antigravity CLI 已取消'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancelled);
      resolve();
    }, 1000);
    const cancelled = () => {
      clearTimeout(timer);
      reject(new Error('Antigravity CLI 已取消'));
    };
    signal.addEventListener('abort', cancelled, { once: true });
  });
}

export async function withAntigravityCliRelayRetries<T>(
  runAttempt: () => Promise<T>,
  signal: AbortSignal,
  onRetry: (retry: number) => void,
  wait: (signal: AbortSignal) => Promise<void> = waitForRelayRetry,
): Promise<T> {
  for (let retry = 0; ; retry += 1) {
    try {
      return await runAttempt();
    } catch (error) {
      const retryable = error instanceof Error && (error as Error & { relayRetryable?: boolean }).relayRetryable === true;
      if (!retryable || retry >= MAX_RELAY_RETRIES) throw error;
      onRetry(retry + 1);
      await wait(signal);
    }
  }
}

export class AntigravityCliRuntimeAdapter implements RuntimeAdapter {
  readonly kind = 'antigravity_cli' as const;
  readonly version = ANTIGRAVITY_CLI_VERSION;
  readonly capabilitiesVersion = ANTIGRAVITY_CLI_CAPABILITIES_VERSION;
  private readonly bindings = new Map<string, Binding>();
  private readonly listeners = new Set<(event: RuntimeEvent) => void>();
  private readonly active = new Map<string, ActiveTurn>();
  private closed = false;

  constructor(private readonly options: AntigravityCliRuntimeOptions) {}

  onEvent(listener: (event: RuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(event: RuntimeEvent): void { for (const listener of this.listeners) listener(event); }

  async checkRuntime() {
    const state = { kind: this.kind, version: this.version, capabilitiesVersion: this.capabilitiesVersion };
    try {
      const executable = await this.options.verifyExecutable();
      const version = await new Promise<string>((resolve, reject) => execFile(executable, ['--version'], {
        windowsHide: true, timeout: 10000, maxBuffer: 8192, encoding: 'utf8', env: antigravityEnvironment(this.options.home),
      }, (error, stdout) => error ? reject(error) : resolve(stdout.trim())));
      if (version !== this.version) throw new Error('AGY_CLI_VERSION_UNSUPPORTED：CLI 版本与已验证版本不匹配');
      return { ...state, available: true, compatible: true, detail: 'Gemini API Key + 自定义 Gemini Base URL；不使用 Google OAuth' };
    } catch (error) {
      return { ...state, available: false, compatible: false, detail: redactRuntimeText(error instanceof Error ? error.message : String(error), this.options.apiKey, 800) };
    }
  }

  private endpoint(): string {
    if (!this.options.apiKey?.trim()) throw new Error('AGY_GEMINI_KEY_MISSING：请为当前 Gemini 中转站保存 API Key');
    if (!this.options.baseUrl) throw new Error('AGY_BASE_URL_MISSING：请配置 Gemini 中转站地址');
    const url = z.url().safeParse(this.options.baseUrl);
    if (!url.success) throw new Error('AGY_BASE_URL_INVALID：Gemini 中转站地址无效');
    const parsed = new URL(url.data);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('AGY_BASE_URL_INVALID：地址须使用 HTTPS 且不含凭据、查询参数或片段');
    if (!this.options.model.trim()) throw new Error('AGY_MODEL_NOT_AVAILABLE：请先选择 Gemini 模型');
    return this.options.baseUrl;
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error('Antigravity CLI 已关闭');
    this.endpoint();
  }

  async startSession(cwd: string): Promise<string> { return this.resumeSession(randomUUID(), cwd); }
  async resumeSession(threadId: string, cwd: string, vendorId?: string): Promise<string> {
    await this.start();
    nativeId.parse(threadId);
    if (vendorId) nativeId.parse(vendorId);
    if (this.active.has(threadId) || !path.isAbsolute(cwd) || !(await stat(cwd)).isDirectory()) throw new Error('Antigravity CLI 会话或工作区不可用');
    this.bindings.set(threadId, { cwd: await realpath(cwd), vendorId });
    return threadId;
  }

  async sendTurn(threadId: string, prompt: string, cwd: string, images: string[] = []): Promise<void> {
    const binding = this.bindings.get(threadId);
    if (!binding || this.closed || this.active.has(threadId) || images.length) throw new Error('Antigravity CLI 会话当前不可用或输入含非文本附件');
    const abort = new AbortController();
    const finished = Promise.resolve().then(() => this.execute(threadId, binding, cwd, prompt, abort));
    this.active.set(threadId, { abort, finished });
    try { await finished; }
    finally { this.active.delete(threadId); }
  }

  private async execute(threadId: string, binding: Binding, cwd: string, prompt: string, abort: AbortController): Promise<void> {
    await withAntigravityCliRelayRetries(
      () => this.executeAttempt(threadId, binding, cwd, prompt, abort),
      abort.signal,
      retry => this.emit({ threadId, type: 'status', text: `Antigravity CLI 中转站请求重试中：第 ${retry}/${MAX_RELAY_RETRIES} 次` }),
    );
  }

  private async executeAttempt(threadId: string, binding: Binding, cwd: string, prompt: string, abort: AbortController): Promise<void> {
    const endpoint = this.endpoint();
    if (await realpath(cwd) !== binding.cwd) throw new Error('Antigravity CLI 工作区绑定已变化');
    const executable = await this.options.verifyExecutable();
    await configureAntigravityCliHome(this.options.home);
    // CLI 的原生工具权限由厂商控制。精工将其执行目录限制在专用目录，项目代码由其他 Runtime 处理。
    const work = path.join(this.options.home, 'workspace');
    await mkdir(work, { recursive: true });
    if (abort.signal.aborted) throw new Error('Antigravity CLI 已取消');
    const input = JSON.stringify({ event: 'user', message: { content: [INTERACTIVE_GUIDANCE_INSTRUCTIONS, this.options.developerInstructions, prompt].filter(Boolean).join('\n\n') } }) + '\n';
    if (Buffer.byteLength(input) > MAX_LINE_BYTES) throw new Error('AGY_PROTOCOL_ERROR：输入超过单行限制');
    const timeout = this.options.timeoutMs ?? 180000;
    const args = antigravityCliArguments(this.options.model, binding.vendorId, timeout);
    const env = antigravityCliEnvironment(this.options.home, this.options.apiKey!, endpoint);
    const child = spawn(executable, args, { cwd: work, env, windowsHide: true, detached: process.platform !== 'win32', stdio: 'pipe' });
    const safe = (text: string, limit: number) => redactRuntimeText(text, this.options.apiKey, limit);
    await new Promise<void>((resolve, reject) => {
      let failure: Error | undefined;
      let id: string | undefined;
      let tail = '', stderr = '';
      let emittedResponse = false;
      let pendingText = '';
      let report: Extract<z.infer<typeof eventSchema>, { event: 'result' }>['result'] | undefined;
      let usage: RuntimeUsage | undefined;
      const stop = (error: Error) => { failure ??= error; void killAntigravityProcessTree(child); };
      const emitDelta = (text: string) => {
        // 保留可能跨事件分割的密钥前缀，先脱敏再向 UI 发布。
        const key = this.options.apiKey!;
        pendingText = (pendingText + text).split(key).join('[已脱敏]');
        let retained = Math.min(key.length - 1, pendingText.length);
        while (retained > 0 && !key.startsWith(pendingText.slice(-retained))) retained -= 1;
        const output = pendingText.slice(0, pendingText.length - retained);
        pendingText = pendingText.slice(pendingText.length - retained);
        if (output) {
          emittedResponse = true;
          this.emit({ threadId, type: 'delta', text: safe(output, MAX_LINE_BYTES) });
        }
      };
      const cancelled = () => stop(new Error('Antigravity CLI 已取消'));
      const timer = setTimeout(() => stop(new Error('AGY_REQUEST_TIMEOUT：Antigravity CLI 响应超时')), timeout);
      abort.signal.addEventListener('abort', cancelled, { once: true });
      child.once('error', () => stop(new Error('AGY_PROCESS_EXITED：无法启动 Antigravity CLI')));
      child.stdin.on('error', () => { /* close 负责根据退出状态和终态检查输入失败。 */ });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8000); });
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        if (failure) return;
        const lines = (tail + chunk).split('\n');
        tail = lines.pop() ?? '';
        try {
          if (Buffer.byteLength(tail) > MAX_LINE_BYTES) throw new Error();
          for (const line of lines) {
            if (!line.trim()) continue;
            if (report || Buffer.byteLength(line) > MAX_LINE_BYTES) throw new Error();
            const event = eventSchema.parse(JSON.parse(line));
            if (event.event === 'init') {
              if (id || (binding.vendorId && binding.vendorId !== event.conversation_id)) throw new Error();
              id = event.conversation_id;
            } else if (event.event === 'step_update') {
              if (event.step_update.conversation_id !== id) throw new Error();
              if (event.step_update.step_type === 'tool') {
                stop(new Error('AGY_TOOL_NOT_ALLOWED：文本会话收到原生工具事件，已结束请求'));
                return;
              }
              if (event.step_update.step_type === 'agent_response' && event.step_update.text_delta) emitDelta(event.step_update.text_delta);
              if (event.step_update.step_type === 'agent_response' && event.step_update.usage) {
                const output = event.step_update.usage.output_tokens;
                usage = normalizeRuntimeUsage(event.step_update.usage.input_tokens, typeof output === 'number' ? output + (event.step_update.usage.thinking_tokens ?? 0) : output, event.step_update.usage.cache_read_tokens) ?? usage;
              }
            } else {
              if (event.result.status === 'SUCCESS' && (!id || event.result.conversation_id !== id)) throw new Error();
              report = event.result;
            }
          }
        } catch { stop(new Error('AGY_PROTOCOL_ERROR：CLI 返回无效的结构化事件')); }
      });
      child.once('close', code => {
        clearTimeout(timer);
        abort.signal.removeEventListener('abort', cancelled);
        if (failure) return reject(failure);
        if (code !== 0 || !report || report.status !== 'SUCCESS') {
          const message = safe(report?.error || stderr.trim() || `退出码 ${code ?? '未知'}`, 1000);
          const error = runtimeError(message) as Error & { relayRetryable?: boolean };
          error.relayRetryable = !emittedResponse && isTransientRelayError(message);
          return reject(error);
        }
        if (tail.trim()) return reject(new Error('AGY_PROTOCOL_ERROR：CLI 返回未结束的事件'));
        if (emittedResponse && pendingText) this.emit({ threadId, type: 'delta', text: safe(pendingText, MAX_LINE_BYTES) });
        if (!emittedResponse && report.response) this.emit({ threadId, type: 'delta', text: safe(report.response, 32000) });
        const outputTokens = report.usage?.output_tokens;
        usage = normalizeRuntimeUsage(report.usage?.input_tokens, typeof outputTokens === 'number' ? outputTokens + (report.usage?.thinking_tokens ?? 0) : outputTokens, report.usage?.cache_read_tokens) ?? usage;
        try {
          binding.vendorId = report.conversation_id;
          this.options.onNativeSessionId?.(threadId, binding.vendorId);
          if (usage) this.options.usage?.(threadId, usage);
          this.emit({ threadId, type: 'status', text: 'completed', usage });
          resolve();
        } catch (error) { reject(error); }
      });
      try {
        this.options.onTurnStarted?.(threadId, randomUUID());
        child.stdin.end(input);
      } catch { stop(new Error('AGY_PROCESS_EXITED：无法提交 CLI 请求')); }
    });
  }

  async cancelRun(threadId: string): Promise<void> {
    const running = this.active.get(threadId);
    running?.abort.abort();
    await running?.finished.catch(() => undefined);
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.active.keys()].map(id => this.cancelRun(id)));
    this.bindings.clear();
  }
}
