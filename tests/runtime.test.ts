import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CODEX_MODEL_RETRY_OVERRIDES, CODEX_RUNTIME_VERSION, CODEX_STREAM_IDLE_TIMEOUT_MS, CodexRuntime, JsonLinesDecoder, buildDeveloperInstructions, createJinggongRuntimeAdapter, explainRuntimeError, redactRuntimeText, runtimeEnvironment } from '../packages/agent-runtime/src/index';
import { GitConnector } from '../packages/git-connector/src/index';
import { ProjectReadBroker } from '../packages/agent-runtime/src/project-read-broker';

test('JSONL 协议处理跨行分帧和超长行', () => {
  const decoder = new JsonLinesDecoder();
  assert.deepEqual(decoder.push('{"id":1,"res'), []);
  assert.deepEqual(decoder.push('ult":"中文"}\n{"id":2}\n'), ['{"id":1,"result":"中文"}', '{"id":2}']);
  const largeLine = `\"payload\":\"${'x'.repeat(4 * 1024 * 1024)}\"`;
  assert.deepEqual(decoder.push(`${largeLine}\n`), [largeLine]);
  const unboundedLine = 'x'.repeat(64 * 1024 * 1024 + 1);
  assert.deepEqual(decoder.push(`${unboundedLine}\n`), [unboundedLine]);
});

test('Runtime 保持长 SSE 空闲保护，并将中转站请求与流中断重试限定为合理上限', () => {
  assert.equal(CODEX_RUNTIME_VERSION, '0.180.0');
  assert.equal(CODEX_STREAM_IDLE_TIMEOUT_MS, 24 * 60 * 60 * 1000);
  assert.equal(CODEX_MODEL_RETRY_OVERRIDES['model_providers.jinggong.request_max_retries'], 4);
  assert.equal(CODEX_MODEL_RETRY_OVERRIDES['model_providers.jinggong.stream_max_retries'], 3);
  assert.equal(CODEX_MODEL_RETRY_OVERRIDES['features.unbounded_connection_retries'], false);
  assert.ok(CODEX_STREAM_IDLE_TIMEOUT_MS > 30_000);
  assert.match(explainRuntimeError('stream disconnected before completion: idle timeout waiting for SSE'), /设备网络可用时也可能是模型流中断/);
});

test('流响应体解码失败说明模型流中断且设备网络仍可能可用', () => {
  assert.match(explainRuntimeError('stream disconnected before completion: Transport error: network error: error decoding response body'), /设备网络可用时也可能发生流式连接中断/);
  assert.match(explainRuntimeError('stream disconnected before completion: Transport error: network error: error decoding response body'), /发送“继续”/);
});

test('同一轮重复收到 Runtime 错误和失败终态时仅显示一条错误', async () => {
  const runtime = new CodexRuntime({ executable: '', home: '', baseUrl: 'https://model.example.invalid/v1', model: 'fixture-model' });
  const state = runtime as any;
  const events: Array<{ type: string; text: string }> = [];
  const error = 'stream disconnected before completion: Transport error: network error: error decoding response body';
  runtime.onEvent(event => events.push({ type: event.type, text: event.text }));
  state.sessions.add('thread');
  state.setActive('thread', 'turn');
  state.receive({ method: 'error', params: { threadId: 'thread', error: { message: error } } });
  state.receive({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'failed', error: { message: error } } } });
  assert.equal(events.filter(event => event.type === 'error').length, 1);
  assert.deepEqual(events.filter(event => event.type === 'status').map(event => event.text), ['failed']);
  await runtime.close();
});

test('Runtime 重试通知保持任务运行，连续中断给出告警，只有最终失败才报告错误', async () => {
  const runtime = new CodexRuntime({ executable: '', home: '', baseUrl: 'https://model.example.invalid/v1', model: 'fixture-model' });
  const state = runtime as any;
  const events: Array<{ type: string; text: string }> = [];
  runtime.onEvent(event => events.push({ type: event.type, text: event.text }));
  state.sessions.add('thread');
  state.setActive('thread', 'turn');
  state.receive({ method: 'error', params: { threadId: 'thread', turnId: 'turn', willRetry: true, error: { message: 'Reconnecting... 1/3' } } });
  assert.equal(events.filter(event => event.type === 'error').length, 0);
  assert.match(events[0].text, /正在自动重试（1\/3）/);
  state.receive({ method: 'error', params: { threadId: 'thread', turnId: 'turn', willRetry: true, error: { message: 'Reconnecting... 2/3' } } });
  assert.match(events[1].text, /正在自动重试（2\/3）/);
  assert.match(events[1].text, /已连续中断 2 次/);
  assert.match(events[1].text, /新开会话或降低推理强度/);
  state.receive({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'failed', error: { message: '503' } } } });
  assert.equal(events.filter(event => event.type === 'error').length, 1);
  await runtime.close();
});

test('Runtime 将 429 限流错误转为可操作提示并保留请求 ID', () => {
  assert.equal(
    explainRuntimeError('exceeded retry limit, last status: 429 Too Many Requests, request id: 9174ec80-1995-4e11-bea9-9f2ce1819958'),
    '当前配置的中转站/模型服务返回 HTTP 429 限流（上游响应，非精工 Agent 本地错误）；已停止自动重试。请联系服务商核查配额或并发限制（请求 ID：9174ec80-1995-4e11-bea9-9f2ce1819958）。'
  );
  assert.match(explainRuntimeError('请求失败，HTTP 502 Bad Gateway'), /中转站\/模型服务返回 HTTP 502.*上游响应，非精工 Agent 本地错误/);
  assert.equal(explainRuntimeError('request failed'), 'request failed');
});

test('Runtime 错误脱敏与凭据环境隔离', () => {
  const key = 'unit-test-only-key-123';
  const cleaned = redactRuntimeText(`failed ${key} Authorization: Bearer abc123 access_token=credential`, key);
  assert.ok(!cleaned.includes(key));
  assert.ok(!cleaned.includes('abc123'));
  assert.ok(!cleaned.includes('credential'));
  const environment = runtimeEnvironment('C:\\jinggong-test-runtime', key);
  assert.equal(environment.CODEX_HOME, 'C:\\jinggong-test-runtime');
  assert.equal(environment.JINGGONG_MODEL_API_KEY, key);
  assert.equal(environment.OPENAI_API_KEY, undefined);
  assert.equal(environment.CODEX_API_KEY, undefined);
});

test('开发规范完整注入且超容量明确拒绝', () => {
  const document = '完整开发规范\n'.repeat(30000);
  assert.ok(buildDeveloperInstructions({ developerInstructions: document }).endsWith(document));
  assert.match(buildDeveloperInstructions({}), /检查现有实现并实际修改文件/);
  assert.doesNotMatch(buildDeveloperInstructions({}), /只读|逐次审批|必须.*publish_change_plan/);
  const withDocuments = buildDeveloperInstructions({ authorizedDirectories: () => ({ mode: 'restricted', directories: [] }) });
  assert.match(withDocuments, /【资料解析工具】/);
  assert.match(withDocuments, /不限制原生文件和命令工具访问或修改工作区外文件/);
  assert.doesNotMatch(withDocuments, /全盘只读范围|不访问工作区外路径|先调用 list_authorized_directories/);
  assert.throws(() => buildDeveloperInstructions({ developerInstructions: '中'.repeat(800000) }), /不会静默截断/);
});

test('真实 Windows Codex 固定版本、完整开发会话、凭据缺失和退出', { timeout: 45000 }, async (t) => {
  if (process.platform !== 'win32') return t.skip('仅验证 Windows 原生 Runtime 协议，不证明 Jinggong Runtime 安全边界');
  const nativeRoot = path.resolve('apps/desktop/resources/runtime');
  let executable = path.join(nativeRoot, 'bin/codex.exe');
  try { await access(executable); } catch {
    executable = path.resolve('node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe');
    try { await access(executable); } catch { return t.skip('请先安装固定版本开发依赖或执行 stage-runtime'); }
  }
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-runtime-test-'));
  const workspace = path.join(root, '项目 带空格');
  await mkdir(workspace);
  const runtime = new CodexRuntime({ executable, home: path.join(root, 'runtime-home'), baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.4' });
  try {
    const health = await runtime.checkRuntime();
    assert.equal(health.available, true);
    assert.equal(health.version, '0.180.0');
    assert.equal(health.compatible, true);
    await runtime.start();
    const threadId = await runtime.startSession(workspace);
    assert.ok(threadId.length > 10);
    await assert.rejects(runtime.sendTurn(threadId, '只回复协议验证成功', workspace), /尚未配置模型 API Key/);
    await runtime.cancelRun(threadId);
    await runtime.close();
    const resumedId = await runtime.resumeSession(threadId, workspace);
    assert.ok(resumedId.length > 10);
    assert.notEqual(resumedId, threadId, '首个 turn 前无 rollout 的空会话需重建 Runtime thread');
    await assert.rejects(runtime.sendTurn(resumedId, '只回复验证成功', workspace), /尚未配置模型 API Key/);
  } finally { await runtime.close(); }
  await runtime.close();
});

test('真实 Windows Codex 按会话委派模式启动并加载 Multi-Agent 配置', { timeout: 45000 }, async (t) => {
  if (process.platform !== 'win32') return t.skip('仅验证 Windows 原生 Codex');
  const executable = path.resolve('apps/desktop/resources/runtime/codex/bin/codex.exe');
  try { await access(executable); } catch { return t.skip('请先执行 stage-runtime'); }
  for (const delegationMode of ['native', 'governed', 'off'] as const) {
    await t.test(delegationMode, async () => {
      const root = await realpath(await mkdtemp(path.join(tmpdir(), 'jinggong-codex-delegation-')));
      const runtime = new CodexRuntime({
        executable, home: path.join(root, 'runtime-home'), baseUrl: 'https://model.example.invalid/v1', model: 'protocol-test', delegationMode,
      });
      const rpc = runtime as unknown as { request(method: string, params: Record<string, unknown>): Promise<any> };
      try {
        assert.ok(await runtime.startSession(root));
        const { config } = await rpc.request('config/read', { cwd: root, includeLayers: false });
        const native = delegationMode === 'native';
        assert.equal(config.features.multi_agent, native);
        assert.deepEqual(config.features.multi_agent_v2, native ? {
          enabled: true,
          max_concurrent_threads_per_session: 4,
          min_wait_timeout_ms: 10_000,
          default_wait_timeout_ms: 30_000,
          max_wait_timeout_ms: 3_600_000,
          tool_namespace: 'collaboration',
          hide_spawn_agent_metadata: true,
          expose_spawn_agent_model_overrides: false,
          wait_agent_enabled: true,
          non_code_mode_only: false,
        } : false);
        assert.equal(config.agents.enabled, native);
        if (native) assert.equal(config.agents.max_concurrent_threads_per_session, 4);
      } finally {
        await runtime.close();
        await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    });
  }
});

test('独立 Jinggong Fork CLI 版本识别与协议身份校验', { timeout: 30000 }, async (t) => {
  if (process.platform !== 'win32') return t.skip('仅验证 Windows Jinggong Fork Runtime');
  const executable = path.resolve('apps/desktop/resources/runtime/jinggong/bin/jinggong-runtime.exe');
  try { await access(executable); } catch { return t.skip('请先执行 Fork Runtime 构建并 stage-runtime'); }
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-fork-runtime-test-'));
  const runtime = createJinggongRuntimeAdapter({
    executable,
    home: path.join(root, 'runtime-home'),
    baseUrl: 'https://model.example.invalid/v1',
    model: 'protocol-test',
  });
  try {
    const health = await runtime.checkRuntime();
    assert.equal(health.available, true);
    assert.equal(health.version, '0.1.0');
    assert.equal(health.compatible, true);
    await runtime.start();
  } finally { await runtime.close(); }
});

for (const kind of ['codex', 'jinggong'] as const) {
  test(`真实 Windows ${kind} 完全访问会话冷恢复并读写工作区外临时文件，不调用外部模型`, { timeout: 45000 }, async (t) => {
    if (process.platform !== 'win32') return t.skip('仅验证 Windows 原生 Runtime 完全访问协议');
    const executable = path.resolve('apps/desktop/resources/runtime', kind, 'bin', kind === 'jinggong' ? 'jinggong-runtime.exe' : 'codex.exe');
    try { await access(executable); } catch { return t.skip('请先执行 stage-runtime'); }
    const root = await realpath(await mkdtemp(path.join(tmpdir(), `jinggong-${kind}-full-access-`)));
    const workspace = path.join(root, '独立会话 带空格');
    await mkdir(workspace);
    const runtime = new CodexRuntime({
      executable, home: path.join(root, 'runtime-home'), baseUrl: 'https://model.example.invalid/v1', model: 'protocol-test',
      ...(kind === 'jinggong' ? { runtimeVersion: '0.1.0', runtimeDisplayName: 'Jinggong Runtime', expectedUserAgentPrefix: 'jinggong_runtime/' } : {}),
    });
    const rpc = runtime as unknown as { request(method: string, params: Record<string, any>): Promise<any> };
    const actualRequest = rpc.request.bind(runtime);
    const responses: Array<{ method: string; result: any }> = [];
    let turnRequests = 0;
    rpc.request = async (method, params) => {
      if (method === 'turn/start') turnRequests += 1;
      const result = await actualRequest(method, params);
      if (method === 'thread/start' || method === 'thread/resume') responses.push({ method, result });
      return result;
    };
    try {
      const threadId = await runtime.startSession(workspace);
      assert.ok(threadId.length > 10);
      // 只注入探针用户消息触发真实 rollout 持久化，不发起 turn 或模型请求。
      await actualRequest('thread/inject_items', { threadId, items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '完全访问协议创建与恢复验证，不请求模型。' }] }] });
      const secondRuntime = new CodexRuntime({
        executable, home: path.join(root, 'runtime-home'), baseUrl: 'https://model.example.invalid/v1', model: 'protocol-test',
        ...(kind === 'jinggong' ? { runtimeVersion: '0.1.0', expectedUserAgentPrefix: 'jinggong_runtime/' } : {}),
      });
      try {
        await assert.rejects(secondRuntime.resumeSession(threadId, workspace), /当前会话仍被另一个 Runtime 实例占用/);
        await runtime.close();
        assert.equal(await secondRuntime.resumeSession(threadId, workspace), threadId);
      } finally { await secondRuntime.close(); }
      await runtime.close();
      assert.equal(await runtime.resumeSession(threadId, workspace), threadId);
      assert.deepEqual(responses.map(response => response.method), ['thread/start', 'thread/resume']);
      for (const { result } of responses) {
        assert.deepEqual(result.sandbox, { type: 'dangerFullAccess' });
        assert.equal(result.approvalPolicy, 'on-request');
        assert.equal(result.approvalsReviewer, 'user');
        assert.equal(result.cwd, workspace);
        assert.deepEqual(result.thread.environments, [{ environmentId: 'local', cwd: workspace, runtimeWorkspaceRoots: [workspace] }]);
      }
      const outside = path.join(root, '工作区外临时目录');
      await mkdir(outside);
      const outsideFile = path.join(outside, '完整访问验证.txt');
      const literal = `'${outsideFile.replaceAll("'", "''")}'`;
      const command = async (script: string) => {
        const result = await actualRequest('command/exec', {
          command: [path.join(process.env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(`$ErrorActionPreference = 'Stop'; ${script}`, 'utf16le').toString('base64')],
          timeoutMs: 10000, cwd: workspace, sandboxPolicy: { type: 'dangerFullAccess' },
        });
        assert.equal(result.exitCode, 0, `原生 Runtime 命令失败：${result.stderr}`);
        return result.stdout as string;
      };
      await command(`Set-Content -LiteralPath ${literal} -Value 'created-outside' -NoNewline -Encoding UTF8`);
      assert.equal((await readFile(outsideFile, 'utf8')).replace(/^\uFEFF/, ''), 'created-outside');
      assert.equal((await command(`Get-Content -LiteralPath ${literal} -Raw -Encoding UTF8`)).trim(), 'created-outside');
      await command(`Set-Content -LiteralPath ${literal} -Value 'modified-outside' -NoNewline -Encoding UTF8`);
      assert.equal((await readFile(outsideFile, 'utf8')).replace(/^\uFEFF/, ''), 'modified-outside');
      await command(`Remove-Item -LiteralPath ${literal}`);
      await assert.rejects(access(outsideFile), { code: 'ENOENT' });
      await assert.rejects(runtime.sendTurn(threadId, '完全访问协议验证', workspace), /尚未配置模型 API Key/);
      assert.equal(turnRequests, 0);
      await runtime.close();
      const confirm = new CodexRuntime({
        executable, home: path.join(root, 'runtime-home'), baseUrl: 'https://model.example.invalid/v1', model: 'protocol-test', runtimeAccess: 'confirm',
        ...(kind === 'jinggong' ? { runtimeVersion: '0.1.0', expectedUserAgentPrefix: 'jinggong_runtime/' } : {}),
      });
      try {
        assert.ok(await confirm.startSession(workspace));
        assert.equal(await confirm.resumeSession(threadId, workspace), threadId);
      } finally { await confirm.close(); }
    } finally { await runtime.close(); await rm(root, { recursive: true, force: true }); }
  });
}

test('Runtime 关闭后回收 CLI 子进程，CLI 仍可独立调用', { timeout: 45000 }, async (t) => {
  if (process.platform !== 'win32') return t.skip('仅验证 Windows 原生 Runtime');
  let executable = path.resolve('apps/desktop/resources/runtime/bin/codex.exe');
  try { await access(executable); } catch {
    executable = path.resolve('node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe');
    try { await access(executable); } catch { return t.skip('请先安装固定版本 Runtime'); }
  }
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-runtime-close-'));
  const runtime = new CodexRuntime({ executable, home: path.join(root, 'runtime-home'), baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.4' });
  const execute = promisify(execFile);
  try {
    await runtime.start();
    const child = (runtime as any).child as { pid?: number; exitCode: number | null; signalCode: string | null; once: (event: string, listener: (code: number | null, signal: string | null) => void) => void };
    assert.ok(child?.pid, 'Runtime 应持有已启动的 Codex CLI 子进程');
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    await runtime.close();
    const result = await exited;
    assert.equal(result.code, 0, '关闭 Runtime 后 Codex CLI 应正常退出');
    assert.equal((runtime as any).child, undefined);
    const version = await execute(executable, ['--version'], { env: runtimeEnvironment(path.join(root, 'independent-home')), windowsHide: true, timeout: 10000 });
    assert.match(version.stdout, /0\.180\.0/);
  } finally { await runtime.close(); }
});

test('缺失 Runtime 与错误 Provider 都明确失败', async () => {
  const runtime = new CodexRuntime({ executable: path.resolve('not-a-runtime.exe'), home: path.join(tmpdir(), 'jinggong-no-runtime'), baseUrl: 'https://api.openai.com/v1', model: 'test' });
  assert.equal((await runtime.checkRuntime()).available, false);
  await assert.rejects(runtime.start(), /不可用/);
});

test('真实 Windows Runtime 接受开发工具 Schema 与完整规范并恢复无模型调用会话', { timeout: 45000 }, async (t) => {
  if (process.platform !== 'win32') return t.skip('仅验证 Windows 原生 Runtime 协议，不证明 Jinggong Runtime 安全边界');
  let executable = path.resolve('apps/desktop/resources/runtime/bin/codex.exe');
  try { await access(executable); } catch {
    executable = path.resolve('node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe');
    try { await access(executable); } catch { return t.skip('请先安装固定版本 Runtime'); }
  }
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-develop-runtime-'));
  const source = path.join(root, 'source');
  await mkdir(source);
  const execute = promisify(execFile);
  const git = (args: string[]) => execute('git', args, { cwd: source, windowsHide: true });
  await git(['init', '-b', 'main']);
  await git(['config', 'user.name', '精工协议测试']);
  await git(['config', 'user.email', 'protocol@example.invalid']);
  await writeFile(path.join(source, 'README.md'), '# Runtime 开发模式测试\n');
  await git(['add', '--', 'README.md']);
  await git(['commit', '-m', '建立协议测试基线']);
  const connector = new GitConnector(path.join(root, 'workspaces'));
  const workspace = await connector.createWorkspace(await connector.register(source), 'protocol-develop');
  const developerInstructions = '# 项目强制开发规范\n每次修改必须检查边界和保留人工修改。\n'.repeat(1000) + '\n接口示例 password="business-example"\nAuthorization: Bearer synthetic-business-example';
  const runtime = new CodexRuntime({ executable, home: path.join(root, 'runtime-home'), baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.4', developerInstructions, beforeWrite: async () => undefined, browser: async () => ({ text: '协议验证，不操作真实页面' }), computer: async () => ({ text: '协议验证，不操作真实桌面' }) });
  const rpc = runtime as unknown as { request(method: string, params: Record<string, any>): Promise<any> };
  const actualRequest = rpc.request.bind(runtime);
  let startParams: Record<string, any> | undefined;
  rpc.request = async (method, params) => { if (method === 'thread/start') startParams = params; return actualRequest(method, params); };
  try {
    const threadId = await runtime.startSession(workspace.path);
    assert.deepEqual(startParams!.dynamicTools.map((tool: { name: string }) => tool.name), ['list_project_files', 'search_project_files', 'read_project_file', 'write_project_file', 'delete_project_file', 'publish_change_plan', 'search_dictionary', 'read_dictionary', 'browser_action', 'computer_action']);
    assert.equal(startParams!.environments, undefined);
    assert.equal(startParams!.sandbox, 'danger-full-access');
    assert.equal(startParams!.approvalPolicy, 'on-request');
    assert.equal(startParams!.approvalsReviewer, 'user');
    assert.ok(startParams!.developerInstructions.endsWith(developerInstructions));
    // 仅追加真实探针用户输入以触发持久化；不注入模型输出、不请求外部模型。
    await actualRequest('thread/inject_items', { threadId, items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '开发模式协议持久化验证，不请求模型。' }] }] });
    await runtime.close();
    assert.equal(await runtime.resumeSession(threadId, workspace.path), threadId);
    await assert.rejects(runtime.sendTurn(threadId, '请修改代码', workspace.path), /尚未配置模型 API Key/);
  } finally { await runtime.close(); }
});

test('turn 终态先于 RPC 微任务时不能重建幽灵活动任务（无模型文本）', async () => {
  const runtime = new CodexRuntime({ executable: '', home: '', baseUrl: 'https://api.openai.com/v1', model: 'test', apiKey: 'unit-test-only-not-a-real-key' });
  const state = runtime as unknown as {
    sessions: Set<string>;
    sessionRoots: Map<string, string>;
    active: Map<string, string>;
    receive(message: unknown): void;
    request(method: string, params?: Record<string, any>): Promise<unknown>;
  };
  state.sessions.add('thread-race');
  state.sessionRoots.set('thread-race', path.resolve('D:\\test'));
  state.request = async (method, params) => {
    assert.equal(method, 'turn/start');
    assert.equal(params?.environments, undefined);
    assert.equal(params?.approvalPolicy, 'on-request');
    assert.equal(params?.approvalsReviewer, 'user');
    assert.deepEqual(params?.sandboxPolicy, { type: 'dangerFullAccess' });
    state.receive({ method: 'turn/started', params: { threadId: 'thread-race', turn: { id: 'turn-race', status: 'inProgress' } } });
    state.receive({ method: 'turn/completed', params: { threadId: 'thread-race', turn: { id: 'turn-race', status: 'completed' } } });
    return { turn: { id: 'turn-race', status: 'inProgress' } };
  };
  const statuses: string[] = [];
  runtime.onEvent((event) => { if (event.type === 'status') statuses.push(event.text); });
  await runtime.sendTurn('thread-race', '协议状态测试', path.resolve('D:\\test'));
  assert.equal(state.active.size, 0);
  assert.deepEqual(statuses, ['running', 'completed']);
  await runtime.close();
});

test('运行中的任务不因固定时限被取消，只有协议终态或人工取消才能清除活动状态', async () => {
  const runtime = new CodexRuntime({ executable: '', home: '', baseUrl: 'https://api.openai.com/v1', model: 'test' });
  const state = runtime as any;
  const events: string[] = [];
  runtime.onEvent(event => events.push(`${event.type}:${event.text}`));
  state.setActive('thread-timeout', 'turn-timeout');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(state.active.get('thread-timeout'), 'turn-timeout');
  assert.deepEqual(events, []);
  state.clearActive('thread-timeout');
  await runtime.close();
});

test('Runtime 将包含已配置模型凭据的会话原文发送给模型，事件仍脱敏', async () => {
  const value = 'unit-only-sentinel-not-a-real-key';
  const developerInstructions = `业务开发要求 ${value}`;
  const runtime = new CodexRuntime({ executable: '', home: '', baseUrl: 'https://api.openai.com/v1', model: 'test', apiKey: value, developerInstructions });
  const state = runtime as unknown as { sessions: Set<string>; sessionRoots: Map<string, string>; request(method: string, params: Record<string, any>): Promise<unknown>; emit(event: any): void };
  state.sessions.add('thread-local-only');
  state.sessionRoots.set('thread-local-only', path.resolve('D:\\local'));
  let sentPrompt = '';
  state.request = async (_method, params) => { sentPrompt = params.input[0].text; return { turn: { id: 'turn-local', status: 'completed' } }; };
  await runtime.sendTurn('thread-local-only', `用户粘贴了 ${value}`, path.resolve('D:\\local'));
  assert.equal(sentPrompt, `用户粘贴了 ${value}`);
  let eventText = '';
  runtime.onEvent(event => { if (event.type === 'message') eventText = event.text; });
  state.emit({ threadId: 'thread-local-only', type: 'message', text: `模型回显 ${value}` });
  assert.equal(eventText, `模型回显 ${value}`);
  assert.equal(buildDeveloperInstructions({ developerInstructions }).includes(value), true);
  await runtime.close();
});

test('字典工具仅向已绑定项目的当前活动 turn 返回结果', async () => {
  const runtime = new CodexRuntime({ executable: '', home: '', baseUrl: 'https://api.openai.com/v1', model: 'test', dictionaries: [{ id: 'local-dict', kind: 'dictionary', system: '通用', name: '字典.txt', content: 'TABLE_X', digest: 'test-digest', enabled: true, createdAt: '2026-11-04' }] });
  const state = runtime as any;
  state.child = {};
  state.readBrokers.set('bound-thread', {});
  const replies: any[] = [];
  state.write = (message: any) => replies.push(message);
  const params = { tool: 'search_dictionary', arguments: { query: 'TABLE_X' } };
  await state.handleReadTool(1, params, 'bound-thread');
  assert.equal(replies.pop().result.success, false);
  state.active.set('bound-thread', 'active-turn');
  await state.handleReadTool(2, { ...params, turnId: 'other-turn' }, 'bound-thread');
  assert.equal(replies.pop().result.success, false);
  await state.handleReadTool(3, { ...params, turnId: 'active-turn' }, 'other-thread');
  assert.equal(replies.pop().result.success, false);
  await state.handleReadTool(4, { ...params, turnId: 'active-turn' }, 'bound-thread');
  const reply = replies.pop().result;
  assert.equal(reply.success, true);
  assert.equal(JSON.parse(reply.contentItems[0].text).matches[0].name, '字典.txt');
});

test('Runtime 受控代码工具保留分页元数据，连续读完大控制器且拒绝旧文件版本续读', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-runtime-code-pages-'));
  const code = '// password="unit-only-example"\r\n// Authorization: Bearer synthetic-business-token\r\n' + '// 采集和日志已有实现\r\n'.repeat(10000) + '// catch 中回滚并重新抛出异常\r\n';
  await writeFile(path.join(root, 'AssemblyOperationController.cs'), code);
  const runtime = new CodexRuntime({ executable: '', home: '', baseUrl: 'https://model.example.invalid/v1', model: 'test' });
  const state = runtime as any, replies: any[] = [];
  state.child = {}; state.write = (message: any) => replies.push(message);
  state.readBrokers.set('code-thread', await ProjectReadBroker.create(root));
  state.setActive('code-thread', 'code-turn');
  try {
    let offset: number | null = 0, hash: string | undefined, combined = '';
    while (offset !== null) {
      await state.handleReadTool(1, { tool: 'read_project_file', arguments: { path: 'AssemblyOperationController.cs', offset, ...(hash ? { expectedHash: hash } : {}) }, turnId: 'code-turn' }, 'code-thread');
      const reply = replies.pop().result;
      assert.equal(reply.success, true);
      assert.ok(reply.contentItems[0].text.length <= 24000);
      const result = JSON.parse(reply.contentItems[0].text);
      combined += result.content; hash = result.hash; offset = result.nextOffset;
    }
    assert.equal(combined, code);
    await writeFile(path.join(root, 'AssemblyOperationController.cs'), code + '// 人工编辑\r\n');
    await state.handleReadTool(2, { tool: 'read_project_file', arguments: { path: 'AssemblyOperationController.cs', offset: 8000, expectedHash: hash }, turnId: 'code-turn' }, 'code-thread');
    assert.equal(replies.pop().result.success, false);
  } finally { state.child = undefined; await runtime.close(); }
});

test('业务任务和模型消息中的密码Token示例在会话事件中保持原文，诊断脱敏仍独立生效', async () => {
  const runtime = new CodexRuntime({ executable: '', home: '', baseUrl: 'https://model.example.invalid/v1', model: 'test', apiKey: 'unit-configured-model-value' });
  const state = runtime as any;
  const text = 'password="synthetic-business-password"\nAuthorization: Bearer synthetic-business-token\nApiKey: sk-syntheticBusinessExample123456';
  state.sessions.add('business-thread');
  state.sessionRoots.set('business-thread', path.resolve('D:\\local'));
  state.request = async (_method: string, params: any) => {
    assert.equal(params.input[0].text, text);
    return { turn: { id: 'business-turn', status: 'completed' } };
  };
  const messages: string[] = [];
  runtime.onEvent(event => messages.push(event.text));
  await runtime.sendTurn('business-thread', text, path.resolve('D:\\local'));
  state.receive({ method: 'item/agentMessage/delta', params: { threadId: 'business-thread', itemId: 'message', delta: text } });
  assert.deepEqual(messages, [text]);
  assert.ok(messages[0].includes(text), '会话事件保留完整原文');
  assert.notEqual(redactRuntimeText(text), text);
  await runtime.close();
});

test('Codex App Server 计划、命令输出和 Diff 通知映射为可持久化活动事件', async () => {
  const runtime = new CodexRuntime({ executable: '', home: '', baseUrl: 'https://model.example.invalid/v1', model: 'test' });
  const state = runtime as any, events: any[] = [];
  runtime.onEvent(event => events.push(event));
  try {
    state.receive({ method: 'turn/plan/updated', params: { threadId: 'thread', plan: [{ status: 'in_progress', step: '读取项目' }, { status: 'pending', step: '执行测试' }] } });
    state.receive({ method: 'item/commandExecution/outputDelta', params: { threadId: 'thread', itemId: 'cmd-1', delta: '编译中\n' } });
    state.receive({ method: 'turn/diff/updated', params: { threadId: 'thread', diff: 'ignored-by-ui' } });
    assert.equal(events[0].type, 'tool');
    assert.match(events[0].text, /任务计划已更新/);
    assert.deepEqual(events[1].activity, { kind: 'command_output', itemId: 'cmd-1' });
    assert.deepEqual(events[2].activity, { kind: 'turn_diff_updated' });
  } finally { await runtime.close(); }
});
