import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getRuntimeCapabilities } from '../packages/domain/src/runtime-capabilities';
import { isRetiredRuntime, resolveModelRuntime, runtimeForModel } from '../packages/domain/src/runtime-compatibility';
import { createRuntimeManager } from '../packages/agent-runtime/src/manager';
import { automaticAgentTaskAvailability, runtimeCapabilityMatrix } from '../packages/agent-orchestrator/src/runtime-capabilities';
import { LocalStore } from '../packages/storage/src';
import { AntigravityRuntimeAdapter } from '../packages/agent-runtime/src/antigravity-adapter';
import { browserActionSchema } from '../packages/agent-runtime/src/browser-tool';
import { antigravityCliArguments, antigravityCliEnvironment, configureAntigravityCliHome, withAntigravityCliRelayRetries } from '../packages/agent-runtime/src/antigravity-cli-adapter';
import { AntigravityPrewarmPool } from '../apps/desktop/src/main/antigravity-prewarm';

test('模型 ID 与已保存的别名共用 Gemini SDK 路由', () => {
  assert.equal(runtimeForModel('google/gemini-4-argon'), 'antigravity_sdk');
  assert.equal(runtimeForModel('gmini-4'), 'antigravity_sdk');
  assert.equal(runtimeForModel('somegeminiword'), 'codex');
  assert.equal(runtimeForModel('vendor/claude-sonnet-4'), 'claude_agent_sdk');
  assert.equal(runtimeForModel('gpt-5.5'), 'codex');
  const provider = { modelCatalog: [{ id: 'relay-alias', name: 'Gemini Argon' }] };
  assert.equal(resolveModelRuntime(provider, 'relay-alias'), 'antigravity_sdk');
  assert.equal(resolveModelRuntime(provider, 'relay-alias', 'antigravity_cli'), 'antigravity_cli');
  assert.equal(resolveModelRuntime(provider, 'gpt-5.5'), 'codex');
});

test('内置浏览器 HTTP 状态检查接受 Bearer 请求头并限制重写连接边界的请求头', () => {
  assert.deepEqual(browserActionSchema.parse({
    action: 'http_status', url: 'http://localhost:58778/api/example',
    headers: { Authorization: 'Bearer test-token' },
  }).headers, { Authorization: 'Bearer test-token' });
  assert.throws(() => browserActionSchema.parse({ action: 'http_status', url: 'http://localhost', headers: ['Authorization'] }));
});

test('未注册的 Antigravity 不会调用 Codex，实验能力单独声明', async () => {
  let codexRequested = false;
  const manager = createRuntimeManager({ codex: () => { codexRequested = true; throw new Error('不应调用'); } });
  assert.equal((await manager.get('antigravity_sdk').checkRuntime()).compatible, false);
  await assert.rejects(manager.get('antigravity_sdk').start(), /未启用或组件不可用/);
  assert.equal(automaticAgentTaskAvailability('antigravity_sdk').available, true);
  assert.equal(runtimeCapabilityMatrix('antigravity_sdk').native_subagents.supported, true);
  assert.equal(getRuntimeCapabilities('antigravity_sdk').nativeMultiAgent, true);
  assert.equal(runtimeCapabilityMatrix('antigravity_sdk').cost_usage.supported, false);
  assert.equal(isRetiredRuntime('antigravity_cli'), false);
  await assert.rejects(manager.get('antigravity_cli').start(), /未启用或组件不可用/);
  assert.equal(codexRequested, false);
});

test('SQLite 会话保留 Antigravity 原生标识和独立开关，默认 Runtime 沿用 Codex', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-runtime-store-'));
  const database = path.join(root, 'store.sqlite');
  let store: LocalStore | undefined;
  let reopened: LocalStore | undefined;
  try {
    store = await LocalStore.open(database);
    assert.equal(store.getRuntimeKind(), 'codex');
    assert.deepEqual(store.getAntigravitySettings(), { antigravity_sdk: true, antigravity_cli: true });
    store.saveAntigravitySettings({ antigravity_sdk: false });
    store.setAntigravityToolAlwaysAllowed(root, 'write_project_file', true);
    assert.equal(store.isAntigravityToolAlwaysAllowed(root, 'write_project_file'), true);
    assert.equal(store.isAntigravityToolAlwaysAllowed(path.join(root, 'other'), 'write_project_file'), false);
    assert.equal(store.isAntigravityToolAlwaysAllowed(root, 'delete_project_file'), false);
    store.saveSession({ id: 'gemini-session', title: 'Gemini', status: 'idle', model: 'gemini-4-argon', createdAt: new Date().toISOString(), workspacePath: root, runtimeKind: 'antigravity_sdk', runtimeThreadId: 'platform-id', runtimeNativeSessionId: 'vendor-id' });
    store.close();
    reopened = undefined;
    reopened = await LocalStore.open(database);
    assert.equal(reopened.getSession('gemini-session')?.runtimeKind, 'antigravity_sdk');
    assert.equal(reopened.getSession('gemini-session')?.delegationMode, 'native');
    assert.equal(reopened.getSession('gemini-session')?.runtimeNativeSessionId, 'vendor-id');
    reopened.saveSession({ ...reopened.getSession('gemini-session')!, delegationMode: 'governed' });
    assert.equal(reopened.getSession('gemini-session')?.delegationMode, 'governed');
    assert.deepEqual(reopened.getAntigravitySettings(), { antigravity_sdk: false, antigravity_cli: true });
    assert.equal(reopened.isAntigravityToolAlwaysAllowed(root, 'write_project_file'), true);
    reopened.setAntigravityToolAlwaysAllowed(root, 'execute_command', true);
    reopened.setAntigravityToolAlwaysAllowed(root, 'browser_action', true);
    assert.equal(reopened.isAntigravityToolAlwaysAllowed(root, 'execute_command'), true);
    assert.equal(reopened.isAntigravityToolAlwaysAllowed(root, 'browser_action'), true);
    assert.throws(() => reopened!.isAntigravityToolAlwaysAllowed(root, 'unknown_tool'), /授权参数无效/);
    assert.equal(reopened.getRuntimeKind(), 'codex');
  } finally {
    reopened?.close();
    store?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  }
});

test('Antigravity 启动预检期间取消不会启动进程，同会话之后可以重新发送', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-runtime-cancel-'));
  let release!: () => void;
  let entered!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  let requests = 0;
  let started = 0;
  const adapter = new AntigravityRuntimeAdapter({
    executable: path.join(root, 'missing-python.exe'), sidecar: path.join(root, 'sidecar.py'),
    home: path.join(root, 'home'), model: 'gemini-test', baseUrl: 'https://example.invalid', apiKey: 'test-key',
    onTurnStarted: () => { started += 1; },
    modelRequestGateway: async () => { requests += 1; if (requests === 1) { entered(); await blocked; } },
  });
  try {
    const thread = await adapter.startSession(root);
    const cancelled = assert.rejects(adapter.sendTurn(thread, '取消启动', root), /取消|关闭/);
    await ready;
    await assert.rejects(adapter.sendTurn(thread, '重复启动', root), /绑定无效/);
    await adapter.cancelRun(thread);
    release();
    await cancelled;
    assert.equal(started, 0);
    await assert.rejects(adapter.sendTurn(thread, '下一轮', root), /无法启动/);
    assert.equal(requests, 2);
    assert.equal(started, 1);
  } finally {
    release();
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Antigravity CLI 配置使用 Gemini API 且保留现有私有设置', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-antigravity-cli-home-'));
  try {
    const config = path.join(root, '.gemini', 'antigravity-cli', 'settings.json');
    await mkdir(path.dirname(config), { recursive: true });
    await writeFile(config, JSON.stringify({ customAgent: 'review', telemetry: false, modelProvider: 'unsupported' }));
    await configureAntigravityCliHome(root);
    await configureAntigravityCliHome(root);
    assert.deepEqual(JSON.parse(await readFile(config, 'utf8')), { customAgent: 'review', telemetry: false, modelProvider: 'gemini' });
    const environment = antigravityCliEnvironment(root, 'synthetic-relay-key', 'https://relay.example/gemini');
    assert.equal(environment.GEMINI_API_KEY, 'synthetic-relay-key');
    assert.equal(environment.GOOGLE_GEMINI_BASE_URL, 'https://relay.example/gemini');
    assert.equal(environment.APPDATA, root);
    assert.equal(environment.HOME, root);
    assert.equal(environment.OPENAI_API_KEY, undefined);
    assert.equal(environment.AWS_SECRET_ACCESS_KEY, undefined);
    const args = antigravityCliArguments('gemini-3.1-pro', '00000000-0000-4000-8000-000000000000');
    assert.ok(args.includes('--input-format'));
    assert.ok(args.includes('--output-format'));
    assert.ok(!args.includes('login'));
    assert.ok(!args.some(value => value.includes('synthetic-relay-key')));
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    assert.equal(settings.modelProvider, 'gemini');
    assert.equal(settings.general.maxAttempts, 1);
    assert.equal(settings.general.retryFetchErrors, false);
    assert.throws(() => antigravityCliArguments(''), /MODEL_NOT_AVAILABLE/);
    assert.throws(() => antigravityCliEnvironment(root, 'key', 'http://relay.example'), /BASE_URL_INVALID/);
    assert.throws(() => antigravityCliEnvironment(root, '', 'https://relay.example'), /GEMINI_KEY_MISSING/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Antigravity CLI 中转临时失败重试十次后成功，第十次重试后仍失败才返回最终错误', async () => {
  let requests = 0;
  const retryNumbers: number[] = [];
  const signal = new AbortController().signal;
  const result = await withAntigravityCliRelayRetries(async () => {
    requests += 1;
    if (requests <= 10) throw Object.assign(new Error('HTTP 504 DEADLINE_EXCEEDED'), { relayRetryable: true });
    return 'recovered';
  }, signal, retry => retryNumbers.push(retry), async () => {});
  assert.equal(result, 'recovered');
  assert.equal(requests, 11);
  assert.deepEqual(retryNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

  requests = 0;
  await assert.rejects(withAntigravityCliRelayRetries(async () => {
    requests += 1;
    throw Object.assign(new Error('HTTP 504 DEADLINE_EXCEEDED'), { relayRetryable: true });
  }, signal, () => {}, async () => {}), /HTTP 504/);
  assert.equal(requests, 11);

  requests = 0;
  await assert.rejects(withAntigravityCliRelayRetries(async () => {
    requests += 1;
    throw new Error('HTTP 404 MODEL_NOT_FOUND');
  }, signal, () => {}, async () => {}), /HTTP 404/);
  assert.equal(requests, 1);
});

test('AntigravityPrewarmPool 启动预热、首次取用并后台补热，停用策略时立即回收', async () => {
  let created = 0;
  let closed = 0;
  const pool = new AntigravityPrewarmPool({
    executable: 'python.exe',
    sidecar: 'sidecar.py',
    home: 'home',
    createAdapter: options => {
      created += 1;
      let alive = false;
      return {
        prewarm: async () => {
          options.onLifecycle?.('app_server_spawn_start');
          options.onLifecycle?.('app_server_spawned');
          options.onLifecycle?.('app_server_initialize_start');
          alive = true;
          options.onLifecycle?.('app_server_initialized');
        },
        isWorkerAlive: () => alive,
        close: async () => { alive = false; closed += 1; },
      } as unknown as AntigravityRuntimeAdapter;
    },
  });
  await pool.warm();
  assert.equal(created, 1);
  const first = await pool.take();
  assert.ok(first?.adapter);
  assert.equal(first?.spans.length, 2);
  // 后台自动补热第二个待命实例
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(created, 2);
  await pool.updatePolicy({ enabled: false, idleTtlMs: 300000, maxIdleInstances: 3 });
  assert.equal(closed, 1);
  assert.equal(await pool.take(), undefined);
  await pool.close();
});

test('AntigravityPrewarmPool 按空闲保留策略回收待命实例', async () => {
  let closed = 0;
  const pool = new AntigravityPrewarmPool({
    executable: 'python.exe', sidecar: 'sidecar.py', home: 'home',
    createAdapter: () => ({ prewarm: async () => {}, isWorkerAlive: () => true, close: async () => { closed += 1; } } as unknown as AntigravityRuntimeAdapter),
  });
  await pool.updatePolicy({ enabled: true, idleTtlMs: 1000, maxIdleInstances: 5 });
  await pool.warm();
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(closed, 1);
  assert.equal(await pool.take(), undefined);
  await pool.close();
});
