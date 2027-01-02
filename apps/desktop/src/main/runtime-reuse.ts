import { createHmac, randomBytes } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { CODEX_RUNTIME_VERSION, RUNTIME_CAPABILITIES_VERSION, type RuntimeOptions } from '../../../../packages/agent-runtime/src';
import { ANTIGRAVITY_CAPABILITIES_VERSION, ANTIGRAVITY_SDK_VERSION, type AntigravityOptions } from '../../../../packages/agent-runtime/src/antigravity-adapter';

const processFingerprintKey = randomBytes(32);
const RELEVANT_ENVIRONMENT = ['PATH', 'CODEX_HOME', 'CODEX_HOME_OVERRIDE', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'SystemRoot', 'USERPROFILE', 'HOME'] as const;

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stableValue(item)]));
}

function normalizedPath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function codexIdentity(options: RuntimeOptions, cwd: string, includeTurnContext: boolean): Promise<unknown> {
  const info = await lstat(options.executable);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('Codex Runtime 入口必须是普通文件');
  // 仅使用字典元数据与摘要参与复用指纹，避免每次计算对大体积字典正文重复序列化与哈希。
  const dictionaries = includeTurnContext ? (options.dictionaries ?? []).map(item => ({ id: item.id, name: item.name, kind: item.kind, system: item.system, enabled: item.enabled, digest: item.digest })) : undefined;
  const relevantEnv = Object.fromEntries(RELEVANT_ENVIRONMENT.map(name => [name, process.env[name] ?? null]));
  return stableValue({
    runtimeKind: 'codex', runtimeVersion: options.runtimeVersion ?? CODEX_RUNTIME_VERSION,
    binaryIdentity: { path: normalizedPath(options.executable), dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs },
    home: normalizedPath(options.home), cwd: normalizedPath(cwd), baseUrl: options.baseUrl, model: options.model, apiKey: options.apiKey ?? null,
    // turn/start 会按轮显式传入 effort，切换思考强度无需销毁重启热进程。
    expectedUserAgentPrefix: options.expectedUserAgentPrefix ?? null,
    runtimeAccess: options.runtimeAccess ?? 'full',
    delegationMode: options.delegationMode ?? 'off',
    shellToolEnabled: options.shellToolEnabled ?? true, pluginsEnabled: options.pluginsEnabled ?? false, rpcTimeoutMs: options.rpcTimeoutMs ?? null,
    executionMode: options.executionMode ?? 'native', ...(includeTurnContext ? { executionRulesVersion: options.executionRulesVersion ?? null } : {}),
    ...(includeTurnContext ? { developerInstructions: options.developerInstructions ?? '', dictionaries, readAccess: undefined } : {}),
    toolset: includeTurnContext ? { capabilitiesVersion: RUNTIME_CAPABILITIES_VERSION, beforeWrite: !!options.beforeWrite, browser: !!options.browser, computer: !!options.computer, authorizedDirectories: !!options.authorizedDirectories, requestDirectoryAccess: !!options.requestDirectoryAccess, toolGateway: !!options.toolGateway, modelRequestGateway: !!options.modelRequestGateway, platformToolProvider: options.platformToolProvider?.listTools().map(tool => tool.name).sort() ?? [], skillTools: options.skillTools?.definitions.map(tool => tool.name).sort() ?? [], memoryTools: options.memoryTools?.definitions.map(tool => tool.name).sort() ?? [] } : undefined,
    relevantEnv,
  });
}

export async function codexRuntimeProcessKey(options: RuntimeOptions, cwd: string): Promise<string> {
  return createHmac('sha256', processFingerprintKey).update(JSON.stringify(await codexIdentity(options, cwd, false))).digest('hex');
}

/** 仅在当前进程内比较复用指纹；明文凭据和配置不会写入日志或持久化。 */
export async function codexRuntimeReuseKey(options: RuntimeOptions, cwd: string, readAccess: unknown): Promise<string> {
  const identity = await codexIdentity(options, cwd, true) as Record<string, unknown>;
  return createHmac('sha256', processFingerprintKey).update(JSON.stringify({ ...identity, readAccess: stableValue(readAccess) })).digest('hex');
}

export async function antigravityRuntimeReuseKey(options: Pick<AntigravityOptions, 'executable' | 'sidecar' | 'home' | 'baseUrl' | 'model' | 'apiKey' | 'reasoningEffort' | 'runtimeAccess' | 'delegationMode' | 'projectName' | 'includeProjectTools' | 'dictionaries' | 'beforeWrite' | 'browser' | 'authorizedDirectories' | 'toolGateway' | 'modelRequestGateway' | 'platformToolProvider' | 'skillTools' | 'memoryTools'>, cwd: string, readAccess: unknown): Promise<string> {
  const [execInfo, sidecarInfo] = await Promise.all([lstat(options.executable), lstat(options.sidecar)]);
  if (!execInfo.isFile() || execInfo.isSymbolicLink()) throw new Error('Antigravity Python 入口必须是普通文件');
  if (!sidecarInfo.isFile() || sidecarInfo.isSymbolicLink()) throw new Error('Antigravity Sidecar 入口必须是普通文件');
  const identity = stableValue({
    runtimeKind: 'antigravity_sdk',
    runtimeVersion: ANTIGRAVITY_SDK_VERSION,
    capabilitiesVersion: ANTIGRAVITY_CAPABILITIES_VERSION,
    binaryIdentity: { path: normalizedPath(options.executable), dev: execInfo.dev, ino: execInfo.ino, size: execInfo.size, mtimeMs: execInfo.mtimeMs, ctimeMs: execInfo.ctimeMs },
    sidecarIdentity: { path: normalizedPath(options.sidecar), dev: sidecarInfo.dev, ino: sidecarInfo.ino, size: sidecarInfo.size, mtimeMs: sidecarInfo.mtimeMs, ctimeMs: sidecarInfo.ctimeMs },
    home: normalizedPath(options.home),
    cwd: normalizedPath(cwd),
    projectName: options.projectName ?? null,
    includeProjectTools: options.includeProjectTools !== false,
    dictionaries: (options.dictionaries ?? []).map(item => ({ id: item.id, digest: item.digest })),
    baseUrl: options.baseUrl,
    model: options.model,
    apiKey: options.apiKey ?? null,
    // Sidecar 每轮 turn 事件显式传入 reasoning，切换思考强度无需销毁重启热进程。
    runtimeAccess: options.runtimeAccess ?? 'full',
    delegationMode: options.delegationMode ?? 'off',
    toolset: {
      beforeWrite: !!options.beforeWrite,
      browser: !!options.browser,
      authorizedDirectories: !!options.authorizedDirectories,
      toolGateway: !!options.toolGateway,
      modelRequestGateway: !!options.modelRequestGateway,
      platformToolProvider: options.platformToolProvider?.listTools().map(tool => tool.name).sort() ?? [],
      skillTools: options.skillTools?.definitions.map(tool => tool.name).sort() ?? [],
      memoryTools: options.memoryTools?.definitions.map(tool => tool.name).sort() ?? [],
    },
    readAccess: stableValue(readAccess),
  });
  return createHmac('sha256', processFingerprintKey).update(JSON.stringify(identity)).digest('hex');
}
