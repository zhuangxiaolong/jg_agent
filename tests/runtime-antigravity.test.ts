import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { getRuntimeCapabilities } from '../packages/domain/src/runtime-capabilities';
import { isRetiredRuntime, resolveModelRuntime, runtimeForModel } from '../packages/domain/src/runtime-compatibility';
import { createRuntimeManager } from '../packages/agent-runtime/src/manager';
import { automaticAgentTaskAvailability, runtimeCapabilityMatrix } from '../packages/agent-orchestrator/src/runtime-capabilities';
import { LocalStore } from '../packages/storage/src';
import { ANTIGRAVITY_CAPABILITIES_VERSION, AntigravityRuntimeAdapter, normalizeAntigravityToolArgs } from '../packages/agent-runtime/src/antigravity-adapter';
import { browserActionSchema } from '../packages/agent-runtime/src/browser-tool';
import { antigravityCliArguments, antigravityCliEnvironment, configureAntigravityCliHome, withAntigravityCliRelayRetries } from '../packages/agent-runtime/src/antigravity-cli-adapter';
import { ANTIGRAVITY_PREWARM_DEFAULTS, AntigravityPrewarmPool, resolveAntigravityPrewarmPolicy } from '../apps/desktop/src/main/antigravity-prewarm';
import { RuntimeIntegrityCache, verifyRuntimeManifestAsync } from '../apps/desktop/src/main/runtime-integrity';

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

test('内置浏览器 Schema 支持 batch、wait、快照模式、等待策略与 JPEG 截图参数', () => {
  const batch = browserActionSchema.parse({
    action: 'batch',
    snapshotMode: 'compact',
    batch: [
      { action: 'open', url: 'http://localhost:3000', waitUntil: 'domcontentloaded', timeoutMs: 5000 },
      { action: 'fill', selector: '#name', value: 'demo' },
      { action: 'click', selector: '#submit' },
      { action: 'wait', selector: '.done', text: '保存成功', timeoutMs: 3000 },
    ],
  });
  assert.equal(batch.batch?.length, 4);
  assert.equal(batch.snapshotMode, 'compact');
  const shot = browserActionSchema.parse({ action: 'screenshot', imageFormat: 'jpeg', imageQuality: 70 });
  assert.equal(shot.imageFormat, 'jpeg');
  assert.equal(shot.imageQuality, 70);
  assert.equal(browserActionSchema.parse({ action: 'drag', x: 0, y: 0, toX: 100, toY: 100, steps: 2 }).steps, 2);
  assert.throws(() => browserActionSchema.parse({ action: 'batch', batch: [] }));
  assert.throws(() => browserActionSchema.parse({ action: 'screenshot', imageFormat: 'bmp' }));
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

interface FakeAdapter { id: number; alive: boolean; closed: number; release?: () => void }

/** 构造可观察的假 Sidecar：记录创建/关闭次数，可选择让 prewarm 挂起直到手动放行。 */
function fakePool(options: { hold?: boolean } = {}) {
  const adapters: FakeAdapter[] = [];
  const pool = new AntigravityPrewarmPool({
    executable: 'python.exe', sidecar: 'sidecar.py', home: 'home',
    createAdapter: adapterOptions => {
      const state: FakeAdapter = { id: adapters.length + 1, alive: false, closed: 0 };
      adapters.push(state);
      return {
        state,
        prewarm: async () => {
          adapterOptions.onLifecycle?.('app_server_spawn_start');
          adapterOptions.onLifecycle?.('app_server_spawned');
          adapterOptions.onLifecycle?.('app_server_initialize_start');
          if (options.hold) await new Promise<void>(resolve => { state.release = resolve; });
          state.alive = true;
          adapterOptions.onLifecycle?.('app_server_initialized');
        },
        isWorkerAlive: () => state.alive,
        close: async () => { state.alive = false; state.closed += 1; },
      } as unknown as AntigravityRuntimeAdapter;
    },
  });
  const stateOf = (adapter: AntigravityRuntimeAdapter) => (adapter as unknown as { state: FakeAdapter }).state;
  return { pool, adapters, stateOf };
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('AntigravityPrewarmPool 默认关闭不预热；显式开启后多实例预热、取用后后台补热，停用策略时立即回收', async () => {
  const { pool, adapters, stateOf } = fakePool();
  assert.deepEqual(pool.getPolicy(), { enabled: false, idleTtlMs: 5 * 60 * 1000, maxIdleInstances: 1 });
  await pool.warm();
  assert.equal(adapters.length, 0, '默认关闭时不应启动任何待命实例');
  assert.equal(pool.size, 0);
  await pool.updatePolicy({ enabled: true, idleTtlMs: 15 * 60 * 1000, maxIdleInstances: 5 });
  await pool.warm();
  assert.equal(adapters.length, 5, '显式开启后应预热 5 个待命实例');
  assert.equal(pool.size, 5);
  const first = await pool.take();
  const second = await pool.take();
  assert.ok(first?.adapter && second?.adapter);
  assert.notEqual(stateOf(first.adapter).id, stateOf(second.adapter).id, '多实例应各自独立移交');
  assert.equal(first.spans.length, 2);
  await sleep(20);
  assert.equal(pool.size, 5, '取用后应后台补满到 maxIdleInstances');
  assert.equal(adapters.length, 7);
  await pool.updatePolicy({ enabled: true, idleTtlMs: 15 * 60 * 1000, maxIdleInstances: 2 });
  assert.equal(pool.size, 2, '收缩上限时回收多余待命实例');
  assert.equal(adapters.filter(item => item.closed).length, 3);
  await pool.updatePolicy({ enabled: false, idleTtlMs: 300000, maxIdleInstances: 3 });
  assert.equal(pool.size, 0);
  assert.equal(adapters.filter(item => item.closed).length, 5);
  assert.equal(stateOf(first.adapter).closed + stateOf(second.adapter).closed, 0, '已移交会话的实例不受策略回收影响');
  assert.equal(await pool.take(), undefined);
  await pool.close();
});

test('AntigravityPrewarmPool take() 移交后超过 idleTtlMs 不会误杀活跃会话', async () => {
  const { pool, adapters, stateOf } = fakePool();
  await pool.updatePolicy({ enabled: true, idleTtlMs: 1000, maxIdleInstances: 1 });
  await pool.warm();
  assert.equal(adapters.length, 1);
  const taken = await pool.take();
  assert.ok(taken);
  await sleep(1300);
  assert.equal(stateOf(taken.adapter).closed, 0, 'take() 后空闲定时器必须已清理');
  assert.equal(stateOf(taken.adapter).alive, true);
  // 补热的待命实例仍按 TTL 回收。
  assert.equal(adapters.length, 2);
  assert.equal(adapters[1].closed, 1);
  await pool.close();
  assert.equal(stateOf(taken.adapter).closed, 0, '关闭预热池不影响已移交会话的实例');
});

test('AntigravityPrewarmPool 接管正在预热的实例：就绪后不挂定时器、不被回收', async () => {
  const { pool, adapters, stateOf } = fakePool({ hold: true });
  await pool.updatePolicy({ enabled: true, idleTtlMs: 1000, maxIdleInstances: 1 });
  await sleep(10);
  assert.equal(adapters.length, 1);
  const taking = pool.take();
  adapters[0].release?.();
  const taken = await taking;
  assert.ok(taken, '正在预热的实例完成后应移交给会话，而不是被预热池销毁');
  assert.equal(stateOf(taken.adapter).id, 1);
  await sleep(10);
  adapters[1]?.release?.();
  await sleep(1300);
  assert.equal(stateOf(taken.adapter).closed, 0);
  await pool.close();
});

test('AntigravityPrewarmPool 按空闲保留策略回收全部待命实例', async () => {
  const { pool, adapters } = fakePool();
  await pool.updatePolicy({ enabled: true, idleTtlMs: 1000, maxIdleInstances: 3 });
  await pool.warm();
  assert.equal(adapters.length, 3);
  await sleep(1200);
  assert.equal(adapters.filter(item => item.closed).length, 3);
  assert.equal(pool.size, 0);
  await pool.close();
});

test('共享 Runtime 复用设置不会默认开启 Antigravity 预热', () => {
  assert.deepEqual(ANTIGRAVITY_PREWARM_DEFAULTS, { enabled: false, idleTtlMs: 5 * 60 * 1000, maxIdleInstances: 1 });
  assert.deepEqual(resolveAntigravityPrewarmPolicy({ runtimeReuseEnabled: true, runtimeReuseIdleTtlMs: 5 * 60 * 1000, runtimeReuseMaxIdleInstances: 3 }), { enabled: false, idleTtlMs: 5 * 60 * 1000, maxIdleInstances: 1 });
  assert.deepEqual(resolveAntigravityPrewarmPolicy({ runtimeReuseEnabled: true, runtimeReuseIdleTtlMs: 30 * 60 * 1000, runtimeReuseMaxIdleInstances: 8 }), { enabled: false, idleTtlMs: 30 * 60 * 1000, maxIdleInstances: 1 });
  assert.equal(resolveAntigravityPrewarmPolicy({ runtimeReuseEnabled: false, runtimeReuseIdleTtlMs: 60000, runtimeReuseMaxIdleInstances: 1 }).enabled, false);
});

test('integrity_verify 进程内元数据指纹缓存：二次命中，文件变更后重算全量 SHA-256', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-integrity-cache-'));
  try {
    const contents: Record<string, string> = { 'jg-antigravity-sidecar.exe': 'rust-sidecar-binary', 'localharness.exe': 'harness-binary' };
    const writeManifest = async () => {
      const files = Object.entries(contents).map(([relative, content]) => ({ path: relative, sha256: createHash('sha256').update(content).digest('hex') }));
      await writeFile(path.join(root, 'manifest.json'), JSON.stringify({ runtimeId: 'antigravity_sdk', runtimeVersion: '0.1.24', files }));
    };
    for (const [relative, content] of Object.entries(contents)) {
      await mkdir(path.dirname(path.join(root, ...relative.split('/'))), { recursive: true });
      await writeFile(path.join(root, ...relative.split('/')), content);
    }
    await writeManifest();
    const cache = new RuntimeIntegrityCache();
    let fullRuns = 0;
    const full = () => { fullRuns += 1; return verifyRuntimeManifestAsync(root, 'antigravity_sdk', 'jg-antigravity-sidecar.exe'); };
    const first = await cache.verify(root, 'antigravity_sdk', 'jg-antigravity-sidecar.exe', full);
    assert.equal(first.cached, false);
    assert.equal(first.manifest.runtimeVersion, '0.1.24');
    const started = performance.now();
    const second = await cache.verify(root, 'antigravity_sdk', 'jg-antigravity-sidecar.exe', full);
    const hitMs = performance.now() - started;
    assert.equal(second.cached, true, '元数据未变时第二次应命中缓存');
    assert.equal(fullRuns, 1, '命中缓存时不得重算全量 SHA-256');
    assert.ok(hitMs < 200, `缓存命中应为毫秒级，实际 ${hitMs.toFixed(1)}ms`);

    // 关键文件被篡改（大小变化）：重算全量 SHA-256 并拒绝，失败结果不进缓存。
    await writeFile(path.join(root, 'localharness.exe'), 'tampered-harness-binary');
    await assert.rejects(cache.verify(root, 'antigravity_sdk', 'jg-antigravity-sidecar.exe', full), /完整性校验失败/);
    assert.equal(fullRuns, 2);
    await assert.rejects(cache.verify(root, 'antigravity_sdk', 'jg-antigravity-sidecar.exe', full), /完整性校验失败/);
    assert.equal(fullRuns, 3, '校验失败不得缓存');

    // 合法升级：内容与清单同步更新后重算一次，然后再次命中。
    contents['localharness.exe'] = 'upgraded-harness-binary';
    await writeFile(path.join(root, 'localharness.exe'), contents['localharness.exe']);
    await writeManifest();
    assert.equal((await cache.verify(root, 'antigravity_sdk', 'jg-antigravity-sidecar.exe', full)).cached, false);
    assert.equal((await cache.verify(root, 'antigravity_sdk', 'jg-antigravity-sidecar.exe', full)).cached, true);
    assert.equal(fullRuns, 4);

    // 同大小但修改时间变化（如被覆盖安装）也触发重算。
    const future = new Date(Date.now() + 60_000);
    await utimes(path.join(root, 'jg-antigravity-sidecar.exe'), future, future);
    assert.equal((await cache.verify(root, 'antigravity_sdk', 'jg-antigravity-sidecar.exe', full)).cached, false);
    assert.equal(fullRuns, 5);
    cache.invalidate('antigravity_sdk');
    assert.equal((await cache.verify(root, 'antigravity_sdk', 'python/python.exe', full)).cached, false);
    assert.equal(fullRuns, 6);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Sidecar 分段耗时映射到性能遥测，区分本地初始化与模型推理', async () => {
  const { recordAntigravityTimings } = await import('../apps/desktop/src/main/antigravity-timings');
  const spans: Array<[string, string, number]> = [];
  recordAntigravityTimings((stage, operation, durationMs) => spans.push([stage, operation, durationMs]), {
    proxy_init_ms: 0, agent_enter_ms: 420, agent_reused: 0, harness_reused: 1, local_setup_ms: 430, chat_dispatch_ms: 3,
    model_first_ttfb_ms: 900, model_first_data_ms: 5200, first_token_ms: 5800, model_total_ms: 9000, model_calls: 2, model_reused_connections: 1, thoughts_tokens: 812, turn_total_ms: 9400, ipc_first_delta_ms: 5810,
  });
  const byOperation = new Map(spans.map(([stage, operation, value]) => [operation, { stage, value }]));
  assert.deepEqual(byOperation.get('antigravity.agent_enter.agent_new.harness_warm'), { stage: 'runtime.initialize', value: 420 });
  assert.deepEqual(byOperation.get('antigravity.model_first_ttfb'), { stage: 'model.queue', value: 900 });
  assert.deepEqual(byOperation.get('antigravity.first_token'), { stage: 'model.first_token', value: 5800 });
  assert.deepEqual(byOperation.get('antigravity.model_total.calls_2.keepalive_1.thoughts_812'), { stage: 'model.response', value: 9000 });
  assert.equal(byOperation.get('antigravity.proxy_init')?.value, 0);
});

test('AntigravityPrewarmPool 预热时透传并规范化中转站 baseUrl 以预建上游 TLS 连接', async () => {
  const receivedBaseUrls: string[] = [];
  const pool = new AntigravityPrewarmPool({
    executable: 'python.exe',
    sidecar: 'sidecar.py',
    home: 'home',
    getBaseUrl: () => 'https://relay.example.com/v1beta/',
    createAdapter: opts => {
      receivedBaseUrls.push(opts.baseUrl);
      let alive = true;
      return {
        prewarm: async () => {},
        isWorkerAlive: () => alive,
        close: async () => { alive = false; },
      } as unknown as AntigravityRuntimeAdapter;
    },
  });
  await pool.updatePolicy({ enabled: true, idleTtlMs: 60_000, maxIdleInstances: 1 });
  await pool.warm();
  assert.deepEqual(receivedBaseUrls, ['https://relay.example.com']);
  await pool.close();
});

test('AntigravityRuntimeAdapter 能力版本升级至 4 以避免旧会话复用误报未挂载项目', () => {
  assert.equal(ANTIGRAVITY_CAPABILITIES_VERSION, 4);
});

test('GeminiSseProxy 上游连接被拒绝时返回结构化 502 响应并透出脱敏重试状态', async t => {
  const python = path.resolve('apps/desktop/resources/runtime/antigravity_sdk/python/python.exe');
  if (!existsSync(python)) return t.skip('已切换为 Rust Sidecar，不再内置 Python 运行时');
  const script = [
    'import http.client, json, socket, sys',
    'from urllib.parse import urlsplit',
    'sys.path.insert(0, r"' + path.resolve('runtime/antigravity') + '")',
    'from sse_proxy import GeminiSseProxy',
    's = socket.socket(); s.bind(("127.0.0.1", 0)); closed_port = s.getsockname()[1]; s.close()',
    'statuses = []',
    'with GeminiSseProxy(f"http://127.0.0.1:{closed_port}", on_status=statuses.append) as proxy_url:',
    '    u = urlsplit(proxy_url)',
    '    conn = http.client.HTTPConnection(u.hostname, u.port, timeout=10)',
    '    conn.request("POST", "/v1beta/models/gemini-test:streamGenerateContent?alt=sse", body=b"{}", headers={"Content-Type": "application/json"})',
    '    resp = conn.getresponse()',
    '    body = json.loads(resp.read().decode("utf-8"))',
    '    conn.close()',
    'print(json.dumps({"status": resp.status, "body": body, "statuses": statuses}))',
  ].join('\n');
  const output = await new Promise<string>((resolve, reject) => {
    execFile(python, ['-B', '-c', script], { windowsHide: true, encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' }, timeout: 15000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr || error.message)); else resolve(stdout.trim());
    });
  });
  const parsed = JSON.parse(output) as { status: number; body: { error?: { code?: number; status?: string; message?: string } }; statuses: string[] };
  assert.equal(parsed.status, 502);
  assert.equal(parsed.body.error?.code, 502);
  assert.equal(parsed.body.error?.status, 'UNAVAILABLE');
  assert.match(parsed.body.error?.message ?? '', /连接被拒绝/);
  assert.equal(parsed.statuses.length, 1);
  assert.match(parsed.statuses[0], /连接被拒绝.*重试/);
});

test('GeminiSseProxy 上游响应头或首包等待期间定时发出等待心跳', async t => {
  const python = path.resolve('apps/desktop/resources/runtime/antigravity_sdk/python/python.exe');
  if (!existsSync(python)) return t.skip('已切换为 Rust Sidecar，不再内置 Python 运行时');
  const script = [
    'import http.client, json, sys, threading, time',
    'from http.server import BaseHTTPRequestHandler, HTTPServer',
    'from urllib.parse import urlsplit',
    'sys.path.insert(0, r"' + path.resolve('runtime/antigravity') + '")',
    'import sse_proxy',
    'sse_proxy._WAIT_STATUS_INITIAL_SECONDS = 0.05',
    'sse_proxy._WAIT_STATUS_INTERVAL_SECONDS = 0.05',
    'class SlowUpstream(BaseHTTPRequestHandler):',
    '    def do_POST(self):',
    '        self.rfile.read(int(self.headers.get("Content-Length", "0")))',
    '        time.sleep(0.12)',
    '        self.send_response(200)',
    '        self.send_header("Content-Type", "text/event-stream")',
    '        self.end_headers()',
    '        time.sleep(0.12)',
    '        self.wfile.write(b\'data: {"ok":true}\\n\\n\')',
    '        self.wfile.flush()',
    '    def log_message(self, *args): return',
    'srv = HTTPServer(("127.0.0.1", 0), SlowUpstream)',
    't = threading.Thread(target=srv.serve_forever, daemon=True)',
    't.start()',
    'statuses = []',
    'with sse_proxy.GeminiSseProxy(f"http://127.0.0.1:{srv.server_address[1]}", on_status=statuses.append) as proxy_url:',
    '    u = urlsplit(proxy_url)',
    '    conn = http.client.HTTPConnection(u.hostname, u.port, timeout=10)',
    '    conn.request("POST", "/v1beta/models/gemini-test:streamGenerateContent?alt=sse", body=b"{}", headers={"Content-Type": "application/json"})',
    '    resp = conn.getresponse()',
    '    body = resp.read().decode("utf-8")',
    '    conn.close()',
    'srv.shutdown()',
    'print(json.dumps({"body": body, "statuses": statuses}))',
  ].join('\n');
  const output = await new Promise<string>((resolve, reject) => {
    execFile(python, ['-B', '-c', script], { windowsHide: true, encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' }, timeout: 15000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr || error.message)); else resolve(stdout.trim());
    });
  });
  const parsed = JSON.parse(output) as { body: string; statuses: string[] };
  assert.match(parsed.body, /"ok":true/);
  assert.ok(parsed.statuses.some(item => item.includes('正在等待中转站响应')), `应包含响应头等待心跳，实际：${JSON.stringify(parsed.statuses)}`);
  assert.ok(parsed.statuses.some(item => item.includes('已连接中转站，等待模型输出')), `应包含首包等待心跳，实际：${JSON.stringify(parsed.statuses)}`);
});

test('GeminiSseProxy 将明文 thoughtSignature 哨兵值转为 Base64 并在回传上游时还原，保留真实签名', async t => {
  const python = path.resolve('apps/desktop/resources/runtime/antigravity_sdk/python/python.exe');
  if (!existsSync(python)) return t.skip('已切换为 Rust Sidecar，不再内置 Python 运行时');
  const script = [
    'import base64, http.client, json, sys, threading',
    'from http.server import BaseHTTPRequestHandler, HTTPServer',
    'from urllib.parse import urlsplit',
    'sys.path.insert(0, r"' + path.resolve('runtime/antigravity') + '")',
    'from sse_proxy import GeminiSseProxy',
    'seen_bodies = []',
    'real_sig = base64.b64encode(b"real-binary-sig-1234").decode("ascii")',
    'class SentinelUpstream(BaseHTTPRequestHandler):',
    '    def do_POST(self):',
    '        raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))',
    '        seen_bodies.append(json.loads(raw.decode("utf-8")))',
    '        self.send_response(200)',
    '        self.send_header("Content-Type", "text/event-stream")',
    '        self.end_headers()',
    '        if len(seen_bodies) == 1:',
    '            events = [',
    '                {"candidates":[{"index":0,"content":{"role":"model","parts":[{"functionCall":{"id":"call_1","name":"search_project_files","args":{"query":"工装","toolAction":"Searching","toolSummary":"Search"}},"thoughtSignature":"skip_thought_signature_validator"},{"thought_signature":"context_engineering_is_the_way_to_go","text":"ctx"},{"thoughtSignature":real_sig,"text":"real"}]}}]},',
    '            ]',
    '            for ev in events:',
    '                self.wfile.write(("data: " + json.dumps(ev, ensure_ascii=False) + "\\n\\n").encode("utf-8"))',
    '            self.wfile.write(b"data: {malformed-json\\n\\n")',
    '            self.wfile.write(b"data: " + json.dumps({"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"tail","thoughtSignature":"skip_thought_signature_validator"}]}}]}).encode("utf-8"))',
    '        else:',
    '            self.wfile.write(b\'data: {"ok":true}\\n\\n\')',
    '        self.wfile.flush()',
    '    def log_message(self, *args): return',
    'srv = HTTPServer(("127.0.0.1", 0), SentinelUpstream)',
    'threading.Thread(target=srv.serve_forever, daemon=True).start()',
    'with GeminiSseProxy(f"http://127.0.0.1:{srv.server_address[1]}") as proxy_url:',
    '    u = urlsplit(proxy_url)',
    '    conn = http.client.HTTPConnection(u.hostname, u.port, timeout=10)',
    '    conn.request("POST", "/v1beta/models/gemini-test:streamGenerateContent?alt=sse", body=b"{}", headers={"Content-Type": "application/json"})',
    '    resp = conn.getresponse()',
    '    first_sse = resp.read().decode("utf-8")',
    '    conn.close()',
    '    b64_skip = base64.b64encode(b"skip_thought_signature_validator").decode("ascii")',
    '    b64_ctx_urlsafe_nopad = base64.urlsafe_b64encode(b"context_engineering_is_the_way_to_go").decode("ascii").rstrip("=")',
    '    followup = {"contents":[{"role":"model","parts":[{"thoughtSignature":b64_skip},{"thought_signature":b64_ctx_urlsafe_nopad},{"thoughtSignature":real_sig}]}]}',
    '    conn = http.client.HTTPConnection(u.hostname, u.port, timeout=10)',
    '    conn.request("POST", "/v1beta/models/gemini-test:streamGenerateContent?alt=sse", body=json.dumps(followup).encode("utf-8"), headers={"Content-Type": "application/json"})',
    '    resp = conn.getresponse()',
    '    resp.read()',
    '    conn.close()',
    'srv.shutdown()',
    'print(json.dumps({"first_sse": first_sse, "second_body": seen_bodies[1], "b64_skip": b64_skip, "real_sig": real_sig}))',
  ].join('\n');
  const output = await new Promise<string>((resolve, reject) => {
    execFile(python, ['-B', '-c', script], { windowsHide: true, encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' }, timeout: 15000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr || error.message)); else resolve(stdout.trim());
    });
  });
  const parsed = JSON.parse(output) as { first_sse: string; second_body: { contents: Array<{ parts: Array<Record<string, string>> }> }; b64_skip: string; real_sig: string };
  const b64Ctx = Buffer.from('context_engineering_is_the_way_to_go', 'ascii').toString('base64');
  assert.ok(!parsed.first_sse.includes('skip_thought_signature_validator'), 'SSE 下行不得保留明文 skip 哨兵值');
  assert.ok(!parsed.first_sse.includes('context_engineering_is_the_way_to_go'), 'SSE 下行不得保留明文 context 哨兵值');
  assert.ok(parsed.first_sse.includes(parsed.b64_skip), 'SSE 下行应将 skip 哨兵值转为标准 Base64');
  assert.ok(parsed.first_sse.includes(b64Ctx), 'SSE 下行应将 context 哨兵值转为标准 Base64');
  assert.ok(parsed.first_sse.includes(parsed.real_sig), '真实 Base64 签名必须原样保留');
  assert.ok(parsed.first_sse.includes('{malformed-json'), '非合法 JSON 行必须原样透传');
  const dataLines = parsed.first_sse.split(/\r?\n/).filter(line => line.startsWith('data:'));
  assert.equal(JSON.parse(dataLines.at(-1)!.slice(5).trim()).candidates[0].content.parts[0].thoughtSignature, parsed.b64_skip, '末尾无换行 pending 行也应规范化');
  const sentParts = parsed.second_body.contents[0].parts;
  assert.equal(sentParts[0].thoughtSignature, 'skip_thought_signature_validator');
  assert.equal(sentParts[1].thought_signature, 'context_engineering_is_the_way_to_go');
  assert.equal(sentParts[2].thoughtSignature, parsed.real_sig);
});

test('sidecar ToolBridge 仅剔除未声明的 toolAction/toolSummary 元数据，保留其他未知参数供严格校验拦截', async t => {
  const python = path.resolve('apps/desktop/resources/runtime/antigravity_sdk/python/python.exe');
  if (!existsSync(python)) return t.skip('已切换为 Rust Sidecar，不再内置 Python 运行时');
  const script = [
    'import asyncio, json, sys',
    'sys.path.insert(0, r"' + path.resolve('runtime/antigravity') + '")',
    'import sidecar',
    'emitted = []',
    'sidecar.emit = lambda event, **payload: emitted.append((event, payload))',
    'async def run():',
    '    bridge = sidecar.ToolBridge()',
    '    tool_a = bridge.tool({"name":"search_project_files","description":"search","inputSchema":{"type":"object","properties":{"query":{"type":"string"}}}})',
    '    tool_b = bridge.tool({"name":"custom_with_summary","description":"custom","inputSchema":{"type":"object","properties":{"query":{"type":"string"},"toolSummary":{"type":"string"}}}})',
    '    async def feed():',
    '        await asyncio.sleep(0.01)',
    '        for call_id in list(bridge.pending):',
    '            bridge.pending[call_id].set_result({"ok": True})',
    '    asyncio.create_task(feed())',
    '    await tool_a(query="工装", toolAction="Searching", toolSummary="Search", badExtra="keep")',
    '    asyncio.create_task(feed())',
    '    await tool_b(query="工装", toolAction="Searching", toolSummary="declared")',
    'asyncio.run(run())',
    'print(json.dumps(emitted, ensure_ascii=False))',
  ].join('\n');
  const output = await new Promise<string>((resolve, reject) => {
    execFile(python, ['-B', '-c', script], { windowsHide: true, encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' }, timeout: 15000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr || error.message)); else resolve(stdout.trim());
    });
  });
  const emitted = JSON.parse(output) as Array<[string, { call: { name: string; args: Record<string, unknown> } }]>;
  assert.deepEqual(emitted[0][1].call.args, { query: '工装', badExtra: 'keep' });
  assert.deepEqual(emitted[1][1].call.args, { query: '工装', toolSummary: 'declared' });
});

test('normalizeAntigravityToolArgs 解包 protobuf Struct fields 并剔除未声明元数据参数', () => {
  const readTool = {
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, offset: { type: 'integer' }, length: { type: 'integer' } },
    },
  };
  assert.deepEqual(
    normalizeAntigravityToolArgs(readTool, {
      fields: {
        path: { stringValue: 'Doc/a.md' },
        offset: { numberValue: 0 },
        length: { numberValue: 12000 },
        toolAction: { stringValue: 'Reading' },
        toolSummary: { stringValue: 'Read' },
      },
    }),
    { path: 'Doc/a.md', offset: 0, length: 12000 },
  );
  assert.deepEqual(
    normalizeAntigravityToolArgs(readTool, {
      fields: {
        path: 'Doc/b.md',
        tool_action: 'Reading',
        tool_summary: 'Read',
        badExtra: 'keep',
      },
    }),
    { path: 'Doc/b.md', badExtra: 'keep' },
  );
  const toolWithFields = {
    inputSchema: { type: 'object', properties: { fields: { type: 'object' } } },
  };
  assert.deepEqual(
    normalizeAntigravityToolArgs(toolWithFields, { fields: { a: 1 } }),
    { fields: { a: 1 } },
  );
  assert.deepEqual(
    normalizeAntigravityToolArgs(readTool, {
      fields: {
        path: { stringValue: 'Doc/c.md' },
      },
      toolSummary: 'Read file',
      toolAction: 'Reading',
    }),
    { path: 'Doc/c.md' },
  );
});
