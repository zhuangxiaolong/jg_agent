import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSdkMcpServer, tool, type SDKUserMessage, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeAgentSdkRuntimeAdapter, CLAUDE_AGENT_SDK_RUNTIME_VERSION, CLAUDE_DEFAULT_SUBAGENTS, CLAUDE_STREAM_IDLE_TIMEOUT_MS, claudeRelayBaseUrl, createClaudeWorkspaceSandbox, normalizeClaudeSdkMessage, type ClaudeSdkModule, type ClaudeSdkQueryOptions } from '../packages/agent-runtime/src/claude-adapter';
import type { AuthorizedDirectoryPolicy } from '../packages/agent-runtime/src/authorized-directory-broker';

async function firstPromptText(prompt: string | AsyncIterable<SDKUserMessage>): Promise<string> {
  if (typeof prompt === 'string') return prompt;
  const next = await prompt[Symbol.asyncIterator]().next();
  assert.equal(next.done, false);
  const content = next.value.message.content;
  assert.equal(typeof content, 'string');
  return content as string;
}

test('Claude Runtime 模型无事件保护允许较长响应', () => {
  assert.equal(CLAUDE_STREAM_IDLE_TIMEOUT_MS, 5 * 60_000);
});

test('Claude 复用通用中转站时避免重复追加 /v1，保留自定义前缀', () => {
  assert.equal(claudeRelayBaseUrl('https://relay.example.invalid/v1'), 'https://relay.example.invalid');
  assert.equal(claudeRelayBaseUrl('https://relay.example.invalid/anthropic/v1/'), 'https://relay.example.invalid/anthropic');
  assert.equal(claudeRelayBaseUrl('https://relay.example.invalid/anthropic'), 'https://relay.example.invalid/anthropic');
});

test('Claude SDK 消息归一化只输出可展示文本并脱敏', () => {
  assert.deepEqual(normalizeClaudeSdkMessage({ type: 'system', subtype: 'init', session_id: 'native-1' }), { type: 'status', text: 'Claude Runtime 会话已启动', nativeSessionId: 'native-1' });
  assert.deepEqual(normalizeClaudeSdkMessage({ type: 'stream_event', session_id: 'native-1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'token sk-secret12345' } } }, 'sk-secret12345'), { type: 'delta', text: 'token [已脱敏]', nativeSessionId: 'native-1' });
  assert.deepEqual(normalizeClaudeSdkMessage({ type: 'tool_progress', tool_name: 'Read', session_id: 'native-1' }), { type: 'tool', text: 'Claude 工具执行中：Read', nativeSessionId: 'native-1' });
  assert.deepEqual(normalizeClaudeSdkMessage({ type: 'result', subtype: 'success', session_id: 'native-1' }), { type: 'status', text: 'completed', nativeSessionId: 'native-1', terminal: true });
});

test('Claude SDK 失败结果保留结构化错误信息并脱敏', () => {
  assert.deepEqual(normalizeClaudeSdkMessage({
    type: 'result', subtype: 'error_during_execution', result: '上游拒绝 sk-secret12345', errors: ['401 invalid api key sk-secret12345'],
  }, 'sk-secret12345'), {
    type: 'error', text: 'Claude Runtime 执行失败：结果：上游拒绝 [已脱敏]；类型：error_during_execution；错误：401 invalid api key [已脱敏]', nativeSessionId: undefined, terminal: true,
  });
});

test('Claude 实际调用与连接测试都使用通用中转站地址和凭据', async () => {
  const cwd = join(tmpdir(), `claude-adapter-endpoints-${Date.now()}`);
  await mkdir(cwd, { recursive: true });
  const executablePath = join(cwd, 'claude.exe');
  await writeFile(executablePath, 'fixture');
  const optionsSeen: ClaudeSdkQueryOptions[] = [];
  const prompts: Array<Promise<string>> = [];
  const sdk: ClaudeSdkModule = {
    query({ prompt, options }: { prompt: string | AsyncIterable<SDKUserMessage>; options: ClaudeSdkQueryOptions }) {
      prompts.push(firstPromptText(prompt));
      optionsSeen.push(options);
      return { async *[Symbol.asyncIterator]() { yield { type: 'result', subtype: 'success' }; } };
    },
  };
  const adapter = new ClaudeAgentSdkRuntimeAdapter({
    model: 'claude-test', apiKey: 'sk-test-secret', relayBaseUrl: 'https://relay.example.invalid/anthropic',
    executablePath, sdkLoader: async () => sdk,
  });
  try {
    const thread = await adapter.startSession(cwd);
    await adapter.sendTurn(thread, '执行实际调用 sk-test-secret', cwd);
    assert.equal(await prompts[0], '执行实际调用 sk-test-secret');
    assert.equal(optionsSeen[0].env?.ANTHROPIC_BASE_URL, 'https://relay.example.invalid/anthropic');
    assert.equal(optionsSeen[0].env?.ANTHROPIC_API_KEY, 'sk-test-secret');
    assert.equal(optionsSeen[0].env?.CLAUDE_CODE_MAX_RETRIES, '10');
    await adapter.testConnection(cwd);
    assert.equal(optionsSeen[1].env?.ANTHROPIC_BASE_URL, 'https://relay.example.invalid/anthropic');
    assert.equal(optionsSeen[1].env?.ANTHROPIC_API_KEY, 'sk-test-secret');
    assert.equal(optionsSeen[1].env?.CLAUDE_CODE_MAX_RETRIES, '10');
    assert.deepEqual(optionsSeen[1].tools, [], '连接测试不启用工具');
    assert.deepEqual(await optionsSeen[1].canUseTool!('Bash', {}, { toolName: 'Bash', input: {}, signal: new AbortController().signal }), { behavior: 'deny', message: '连接测试期间已禁用工具调用' });
  } finally {
    await adapter.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test('Claude 按需确认使用 SDK 回调，拒绝操作会返回给发起请求的工具', async () => {
  const adapter = new ClaudeAgentSdkRuntimeAdapter({
    model: 'test', apiKey: 'fixture', executablePath: process.execPath, runtimeAccess: 'confirm',
    sdkLoader: async () => ({ query: ({ options }) => ({ async *[Symbol.asyncIterator]() {
      assert.equal(options.permissionMode, 'default');
      assert.equal(options.allowDangerouslySkipPermissions, undefined);
      const decision = await options.canUseTool!('Bash', { command: 'npm test' }, { toolName: 'Bash', input: {}, signal: options.abortController.signal });
      assert.equal(decision.behavior, 'deny');
      yield { type: 'result', subtype: 'success' };
    } }) }),
  });
  let requested = false;
  adapter.onEvent(event => {
    if (event.approval?.state === 'pending') {
      requested = true;
      void adapter.respondApproval(event.approval.requestId, 'reject_once');
    }
  });
  try {
    const threadId = await adapter.startSession(process.cwd());
    await adapter.sendTurn(threadId, '工具审批验证', process.cwd());
    assert.equal(requested, true);
  } finally { await adapter.close(); }
});

test('Claude Adapter 使用 query、固定 settingSources/bypass permission，并支持流式事件和 native session', async () => {
  const cwd = join(tmpdir(), `claude-adapter-${Date.now()}`);
  const extra = join(cwd, 'other-repo');
  await mkdir(extra, { recursive: true });
  const executablePath = join(cwd, 'claude.exe');
  await writeFile(executablePath, 'fixture');
  const optionsSeen: ClaudeSdkQueryOptions[] = [];
  let persistedNativeSessionId = '';
  const sdk: ClaudeSdkModule = {
    query({ options }: { prompt: string | AsyncIterable<SDKUserMessage>; options: ClaudeSdkQueryOptions }) {
      optionsSeen.push(options);
      const messages = [
        { type: 'system', subtype: 'init', session_id: 'native-1' },
        { type: 'stream_event', session_id: 'native-1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '你好' } } },
        { type: 'tool_progress', session_id: 'native-1', tool_name: 'Read' },
        { type: 'result', subtype: 'success', session_id: 'native-1' },
      ];
      return {
        async *[Symbol.asyncIterator]() { yield* messages; },
        close() {},
      };
    },
  };
  const adapter = new ClaudeAgentSdkRuntimeAdapter({ model: 'claude-test', apiKey: 'sk-test-secret', executablePath, additionalDirectories: [extra], sdkLoader: async () => sdk, onNativeSessionId: (_platformId, nativeId) => { persistedNativeSessionId = nativeId; } });
  const events: string[] = [];
  adapter.onEvent(event => events.push(`${event.type}:${event.text}`));
  try {
    assert.equal((await adapter.checkRuntime()).version, CLAUDE_AGENT_SDK_RUNTIME_VERSION);
    const thread = await adapter.startSession(cwd);
    await adapter.sendTurn(thread, '分析代码', cwd);
    assert.deepEqual(events, ['status:running', 'status:Claude Runtime 会话已启动', 'delta:你好', 'tool:Claude 工具执行中：Read', 'status:completed']);
    assert.equal(adapter.getNativeSessionId(thread), 'native-1');
    assert.equal(persistedNativeSessionId, 'native-1');
    assert.equal(optionsSeen.length, 1);
    assert.deepEqual(optionsSeen[0].settingSources, []);
    assert.equal(optionsSeen[0].permissionMode, 'bypassPermissions');
    assert.equal(optionsSeen[0].allowDangerouslySkipPermissions, true);
    assert.deepEqual(optionsSeen[0].sandbox, { enabled: false, allowUnsandboxedCommands: true }, '普通会话默认关闭工作区文件沙箱');
    assert.match(optionsSeen[0].systemPrompt?.append ?? '', /检查现有实现并实际修改文件/);
    assert.deepEqual(optionsSeen[0].additionalDirectories, [await realpath(extra)]);
    assert.equal(optionsSeen[0].env?.ANTHROPIC_API_KEY, 'sk-test-secret');
    await adapter.close();
    const resumedAdapter = new ClaudeAgentSdkRuntimeAdapter({ model: 'claude-test', apiKey: 'sk-test-secret', executablePath, sdkLoader: async () => sdk });
    await resumedAdapter.resumeSession(thread, cwd, persistedNativeSessionId);
    await resumedAdapter.sendTurn(thread, '继续分析', cwd);
    assert.equal(optionsSeen[1].resume, 'native-1', '恢复时必须使用持久化的 Claude 原生 session ID');
    await resumedAdapter.close();
  } finally {
    await adapter.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test('Claude Runtime 自动继续普通工具请求', async () => {
  const cwd = join(tmpdir(), `claude-adapter-auto-tools-${Date.now()}`);
  await mkdir(cwd, { recursive: true });
  const executablePath = join(cwd, 'claude.exe');
  await writeFile(executablePath, 'fixture');
  let seen: ClaudeSdkQueryOptions | undefined;
  let canUseTool: ClaudeSdkQueryOptions['canUseTool'];
  const sdk: ClaudeSdkModule = {
    query({ options }: { prompt: string | AsyncIterable<SDKUserMessage>; options: ClaudeSdkQueryOptions }) {
      seen = options;
      canUseTool = options.canUseTool;
      return { async *[Symbol.asyncIterator]() { yield { type: 'result', subtype: 'success' }; } };
    },
  };
  const adapter = new ClaudeAgentSdkRuntimeAdapter({ model: 'claude-test', apiKey: 'sk-test-secret', executablePath, sdkLoader: async () => sdk });
  try {
    const thread = await adapter.startSession(cwd);
    await adapter.sendTurn(thread, '执行开发任务', cwd);
    assert.equal(seen?.tools, undefined, '保留 SDK 完整工具集');
    assert.equal(seen?.permissionMode, 'bypassPermissions');
    assert.equal(seen?.allowDangerouslySkipPermissions, true);
    assert.ok(canUseTool);
    for (const toolName of ['Read', 'Write', 'Edit', 'Bash', 'WebSearch']) {
      const result = await canUseTool!(toolName, {}, { toolName, input: {}, signal: new AbortController().signal });
      assert.deepEqual(result, { behavior: 'allow' }, `${toolName} 自动继续`);
    }
  } finally {
    await adapter.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test('Claude Runtime 运行中补充对话以 now 优先级注入当前输入流', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'claude-steer-turn-'));
  const executablePath = join(cwd, 'claude.exe');
  await writeFile(executablePath, 'fixture');
  let initialPrompt: SDKUserMessage | undefined;
  let guidedPrompt: SDKUserMessage | undefined;
  const sdk: ClaudeSdkModule = {
    query({ prompt }) {
      const input = (prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
      return { async *[Symbol.asyncIterator]() {
        const initial = (await input.next()).value!;
        initialPrompt = initial;
        yield { type: 'system', subtype: 'init', session_id: 'native-steer' };
        const guided = (await input.next()).value!;
        guidedPrompt = guided;
        yield { type: 'assistant', user_message_uuid: guided.uuid, user_message_uuids: [guided.uuid], message: { content: [{ type: 'text', text: '已按补充信息调整' }] } };
        yield { type: 'result', subtype: 'success', session_id: 'native-steer', user_message_uuid: guided.uuid, user_message_uuids: [initial.uuid, guided.uuid] };
      } };
    },
  };
  const adapter = new ClaudeAgentSdkRuntimeAdapter({ model: 'claude-test', apiKey: 'sk-test-secret', executablePath, sdkLoader: async () => sdk });
  let onInitialized!: () => void;
  const initialized = new Promise<void>(resolve => { onInitialized = resolve; });
  adapter.onEvent(event => { if (event.text === 'Claude Runtime 会话已启动') onInitialized(); });
  try {
    const thread = await adapter.startSession(cwd);
    const sending = adapter.sendTurn(thread, '筛选目录内简历', cwd);
    await initialized;
    assert.equal(await adapter.steerTurn(thread, '岗位重点是 MES/WMS 项目经理和实施', cwd), true);
    await sending;
    assert.equal(initialPrompt?.message.content, '筛选目录内简历');
    assert.equal(guidedPrompt?.message.content, '岗位重点是 MES/WMS 项目经理和实施');
    assert.equal(guidedPrompt?.priority, 'now');
  } finally { await adapter.close(); await rm(cwd, { recursive: true, force: true }); }
});

test('Claude Runtime 连续无事件达到保护时限后中止并报告可操作错误', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'claude-adapter-idle-timeout-'));
  const executablePath = join(cwd, 'claude.exe');
  await writeFile(executablePath, 'fixture');
  let closed = false;
  const sdk: ClaudeSdkModule = {
    query() {
      return {
        [Symbol.asyncIterator]() {
          return { next: () => new Promise<IteratorResult<unknown>>(() => {}) };
        },
        close() { closed = true; },
      };
    },
  };
  const adapter = new ClaudeAgentSdkRuntimeAdapter({ model: 'claude-test', apiKey: 'sk-test-secret', executablePath, requestTimeoutMs: 30, sdkLoader: async () => sdk });
  const events: string[] = [];
  adapter.onEvent(event => events.push(`${event.type}:${event.text}`));
  try {
    const thread = await adapter.startSession(cwd);
    await assert.rejects(adapter.sendTurn(thread, '只回复 OK', cwd), /连续 1 秒未收到任何事件/);
    assert.ok(events.some(event => event.startsWith('error:Claude Runtime 连续 1 秒未收到任何事件')));
    assert.equal(closed, true, '超时后必须关闭 SDK 查询');
  } finally {
    await adapter.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test('Claude 连接测试也能中止永不结束的 SDK 查询', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'claude-connection-idle-timeout-'));
  const executablePath = join(cwd, 'claude.exe');
  await writeFile(executablePath, 'fixture');
  const sdk: ClaudeSdkModule = { query: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<unknown>>(() => {}) }), close() { throw new Error('合成清理失败'); } }) };
  const adapter = new ClaudeAgentSdkRuntimeAdapter({ model: 'claude-test', apiKey: 'sk-test-secret', executablePath, requestTimeoutMs: 30, sdkLoader: async () => sdk });
  try {
    const health = await adapter.testConnection(cwd);
    assert.equal(health.available, false);
    assert.match(health.detail, /连续 1 秒未收到任何事件/);
  } finally { await adapter.close(); await rm(cwd, { recursive: true, force: true }); }
});

test('Claude 工具失联且不再产生进度时仍有有限的保护窗口', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'claude-tool-idle-timeout-'));
  const executablePath = join(cwd, 'claude.exe');
  await writeFile(executablePath, 'fixture');
  let closed = false;
  const sdk: ClaudeSdkModule = { query: () => ({
    async *[Symbol.asyncIterator]() {
      yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'stalled-tool', name: 'Bash' }] } };
      await new Promise(() => {});
    },
    close() { closed = true; },
  }) };
  const adapter = new ClaudeAgentSdkRuntimeAdapter({ model: 'claude-test', apiKey: 'sk-test-secret', executablePath, requestTimeoutMs: 30, toolIdleTimeoutMs: 60, sdkLoader: async () => sdk });
  try {
    const thread = await adapter.startSession(cwd);
    await assert.rejects(adapter.sendTurn(thread, '执行工具', cwd), /工具执行期间连续 1 秒未收到任何事件/);
    assert.equal(closed, true);
  } finally { await adapter.close(); await rm(cwd, { recursive: true, force: true }); }
});

test('Claude 已开始的长工具不受模型等待保护误中断，工具结束后恢复模型计时', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'claude-running-tool-timeout-'));
  const executablePath = join(cwd, 'claude.exe');
  await writeFile(executablePath, 'fixture');
  const sdk: ClaudeSdkModule = { query: () => ({ async *[Symbol.asyncIterator]() {
    yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'long-tool', name: 'Bash' }] } };
    await new Promise(resolve => setTimeout(resolve, 80));
    yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'long-tool', content: '完成' }] } };
    yield { type: 'result', subtype: 'success' };
  }, close() {} }) };
  const adapter = new ClaudeAgentSdkRuntimeAdapter({ model: 'claude-test', apiKey: 'sk-test-secret', executablePath, requestTimeoutMs: 30, sdkLoader: async () => sdk });
  const events: string[] = [];
  adapter.onEvent(event => events.push(`${event.type}:${event.text}`));
  try {
    const thread = await adapter.startSession(cwd);
    await adapter.sendTurn(thread, '执行长工具', cwd);
    assert.equal(events.at(-1), 'status:completed');
    assert.equal(events.some(event => event.startsWith('error:')), false);
  } finally { await adapter.close(); await rm(cwd, { recursive: true, force: true }); }
});

test('Claude 人工取消永久等待的查询保持 interrupted，不记为模型超时', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'claude-cancel-idle-query-'));
  const executablePath = join(cwd, 'claude.exe');
  await writeFile(executablePath, 'fixture');
  const sdk: ClaudeSdkModule = { query: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<unknown>>(() => {}) }), close() { throw new Error('合成清理失败'); } }) };
  const adapter = new ClaudeAgentSdkRuntimeAdapter({ model: 'claude-test', apiKey: 'sk-test-secret', executablePath, requestTimeoutMs: 200, sdkLoader: async () => sdk });
  const events: string[] = [];
  let onRunning!: () => void;
  const running = new Promise<void>(resolve => { onRunning = resolve; });
  adapter.onEvent(event => {
    events.push(`${event.type}:${event.text}`);
    if (event.type === 'status' && event.text === 'running') onRunning();
  });
  try {
    const thread = await adapter.startSession(cwd);
    const pending = adapter.sendTurn(thread, '只回复 OK', cwd);
    await Promise.race([running, pending]);
    await adapter.cancelRun(thread);
    await pending;
    assert.equal(events.at(-1), 'status:interrupted');
    assert.equal(events.some(event => event.startsWith('error:')), false);
  } finally { await adapter.close(); await rm(cwd, { recursive: true, force: true }); }
});

test('Claude 工具结果返回后重新启用模型无事件保护', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'claude-after-tool-idle-'));
  const executablePath = join(cwd, 'claude.exe');
  await writeFile(executablePath, 'fixture');
  const sdk: ClaudeSdkModule = { query: () => ({ async *[Symbol.asyncIterator]() {
    yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'finished-tool', name: 'Bash' }] } };
    yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'finished-tool', content: '完成' }] } };
    await new Promise(() => {});
  }, close() {} }) };
  const adapter = new ClaudeAgentSdkRuntimeAdapter({ model: 'claude-test', apiKey: 'sk-test-secret', executablePath, requestTimeoutMs: 30, toolIdleTimeoutMs: 500, sdkLoader: async () => sdk });
  try {
    const thread = await adapter.startSession(cwd);
    await assert.rejects(adapter.sendTurn(thread, '工具后继续', cwd), /Runtime 连续 1 秒未收到任何事件/);
  } finally { await adapter.close(); await rm(cwd, { recursive: true, force: true }); }
});

test('Claude 新建、后续轮次与冷恢复均追加查询指南，保留业务文档提示、模型及原始任务', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'claude-execution-guidance-'));
  const executablePath = join(cwd, 'claude.exe');
  await writeFile(executablePath, 'fixture');
  const instructions = '【业务要求】保留项目已有构建流程和工具文档，不修改需求范围。';
  const model = 'claude-user-selected-model';
  const prompts = ['今天南京的天气怎么样\n请简洁回答。', '保留同一会话继续处理', '恢复后继续原任务'];
  const calls: Array<{ prompt: Promise<string>; options: ClaudeSdkQueryOptions }> = [];
  const sdk: ClaudeSdkModule = {
    tool,
    createSdkMcpServer,
    query(parameters) {
      calls.push({ prompt: firstPromptText(parameters.prompt), options: parameters.options });
      return { async *[Symbol.asyncIterator]() {
        yield { type: 'system', subtype: 'init', session_id: 'native-execution-guidance' };
        yield { type: 'result', subtype: 'success', session_id: 'native-execution-guidance' };
      } };
    },
  };
  const options = {
    model, apiKey: 'synthetic-claude-execution-key', executablePath, additionalSystemPrompt: instructions,
    authorizedDirectories: (): AuthorizedDirectoryPolicy => ({ mode: 'full', directories: [] }),
    sdkLoader: async () => sdk,
  };
  const adapter = new ClaudeAgentSdkRuntimeAdapter(options);
  let resumed: ClaudeAgentSdkRuntimeAdapter | undefined;
  try {
    const thread = await adapter.startSession(cwd);
    await adapter.sendTurn(thread, prompts[0], cwd);
    await adapter.sendTurn(thread, prompts[1], cwd);
    await adapter.close();
    resumed = new ClaudeAgentSdkRuntimeAdapter(options);
    await resumed.resumeSession(thread, cwd, 'native-execution-guidance');
    await resumed.sendTurn(thread, prompts[2], cwd);
    assert.equal(calls.length, 3);
    assert.deepEqual(await Promise.all(calls.map(call => call.prompt)), prompts, '查询指南不能拼进或替换原始用户任务');
    assert.deepEqual(calls.map(call => call.options.resume), [undefined, 'native-execution-guidance', 'native-execution-guidance']);
    for (const { options: seen } of calls) {
      assert.equal(seen.model, model, '不得切换模型以实现查询优化');
      assert.ok(seen.systemPrompt?.append.startsWith(instructions), '保留原有业务要求');
      assert.match(seen.systemPrompt?.append ?? '', /【文档解析工具】.*jinggong_documents/s, '保留现有文档工具说明');
      assert.match(seen.systemPrompt?.append ?? '', /【查询执行效率】/);
      assert.match(seen.systemPrompt?.append ?? '', /【项目初读效率】/);
      if (process.platform === 'win32') {
        assert.match(seen.systemPrompt?.append ?? '', /PowerShell.*5\.1/s);
        assert.match(seen.systemPrompt?.append ?? '', /实际 Shell/);
        assert.match(seen.systemPrompt?.append ?? '', /Bash 工具保持 Bash 语法/);
      }
      assert.equal(seen.systemPrompt?.type, 'preset', '通过官方 preset 保留 SDK 原生系统提示');
      assert.equal(seen.systemPrompt?.preset, 'claude_code');
      assert.equal(seen.systemPrompt?.snapshot, false, '冷恢复也要应用当前指引');
      assert.equal(Object.hasOwn(seen, 'appendSystemPrompt'), false, '不能再传 SDK 不识别的顶层字段');
      assert.equal(seen.permissionMode, 'bypassPermissions');
      assert.equal(seen.allowDangerouslySkipPermissions, true);
      assert.equal(seen.tools, undefined);
    }
  } finally { await adapter.close(); await resumed?.close(); await rm(cwd, { recursive: true, force: true }); }
});

test('Claude 受控新建和恢复只保留文件工具提示，不注入联网与Shell查询指南', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'claude-controlled-guidance-'));
  const executablePath = join(cwd, 'claude.exe');
  await writeFile(executablePath, 'fixture');
  const instructions = '【受控业务要求】只能分析用户授权资料。';
  const model = 'claude-controlled-selected';
  const prompts = ['仅分析资料，不执行命令', '恢复后继续分析资料'];
  const calls: Array<{ prompt: string | AsyncIterable<SDKUserMessage>; options: ClaudeSdkQueryOptions }> = [];
  const receivedPrompts: Array<SDKUserMessage[]> = [];
  const sdk: ClaudeSdkModule = {
    tool,
    createSdkMcpServer,
    query(parameters) {
      calls.push(parameters);
      return { async *[Symbol.asyncIterator]() {
        assert.notEqual(typeof parameters.prompt, 'string');
        const messages: SDKUserMessage[] = [];
        for await (const item of parameters.prompt as AsyncIterable<SDKUserMessage>) messages.push(item);
        receivedPrompts.push(messages);
        yield { type: 'system', subtype: 'init', session_id: 'native-controlled-guidance' };
        yield { type: 'result', subtype: 'success', session_id: 'native-controlled-guidance' };
      } };
    },
  };
  const options = {
    model, apiKey: 'synthetic-controlled-execution-key', executablePath, additionalSystemPrompt: instructions,
    controlledMode: true, sdkLoader: async () => sdk,
    authorizedDirectories: (): AuthorizedDirectoryPolicy => ({ mode: 'restricted', directories: [] }),
  };
  const adapter = new ClaudeAgentSdkRuntimeAdapter(options);
  let resumed: ClaudeAgentSdkRuntimeAdapter | undefined;
  try {
    const thread = await adapter.startSession(cwd);
    await adapter.sendTurn(thread, prompts[0], cwd);
    await adapter.close();
    resumed = new ClaudeAgentSdkRuntimeAdapter(options);
    await resumed.resumeSession(thread, cwd, 'native-controlled-guidance');
    await resumed.sendTurn(thread, prompts[1], cwd);
    assert.equal(calls.length, 2);
    assert.deepEqual(receivedPrompts.map(messages => messages.map(message => message.message.content)), prompts.map(prompt => [prompt]));
    assert.equal(calls[1].options.resume, 'native-controlled-guidance');
    for (const { options: seen } of calls) {
      assert.equal(seen.model, model);
      assert.equal(Object.hasOwn(seen, 'appendSystemPrompt'), false);
      assert.ok(seen.systemPrompt?.append.startsWith(instructions));
      assert.match(seen.systemPrompt?.append ?? '', /【受控文件工具】/);
      assert.doesNotMatch(seen.systemPrompt?.append ?? '', /【查询执行效率】|PowerShell|Invoke-RestMethod|wttr\.in/);
      assert.equal(seen.permissionMode, 'default');
      assert.deepEqual(seen.tools, []);
      assert.equal(seen.allowDangerouslySkipPermissions, undefined);
      assert.ok(seen.mcpServers?.jinggong_files);
    }
  } finally { await adapter.close(); await resumed?.close(); await rm(cwd, { recursive: true, force: true }); }
});

test('Claude 默认完全访问支持工作区外原生读写，不因文档工具进入受控模式', async () => {
  const root = await mkdtemp(join(tmpdir(), 'claude-full-access-'));
  const cwd = join(root, 'workspace');
  const outside = join(root, '桌面资料.txt');
  await mkdir(cwd);
  const executablePath = join(cwd, 'claude.exe');
  await writeFile(executablePath, 'fixture');
  const sdk: ClaudeSdkModule = {
    tool,
    createSdkMcpServer,
    query({ options }) {
      assert.equal(options.permissionMode, 'bypassPermissions');
      assert.equal(options.allowDangerouslySkipPermissions, true);
      assert.deepEqual(options.sandbox, { enabled: false, allowUnsandboxedCommands: true });
      assert.equal(options.tools, undefined);
      assert.ok(options.mcpServers?.jinggong_documents);
      assert.match(options.systemPrompt?.append ?? '', /【文档解析工具】jinggong_documents MCP/);
      assert.doesNotMatch(options.systemPrompt?.append ?? '', /【执行权限】|当前普通会话默认完全访问/);
      assert.doesNotMatch(options.systemPrompt?.append ?? '', /只能使用|不要通过 Shell|外部资料只读/);
      return { async *[Symbol.asyncIterator]() {
        for (const toolName of ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'NotebookEdit', 'Bash']) {
          const input = { file_path: outside, path: root, notebook_path: outside, dangerouslyDisableSandbox: true };
          assert.equal((await options.canUseTool!(toolName, input, { toolName, input, signal: new AbortController().signal })).behavior, 'allow', `${toolName} 允许工作区外操作`);
        }
        await writeFile(outside, '工作区外写入成功');
        yield { type: 'result', subtype: 'success' };
      } };
    },
  };
  const adapter = new ClaudeAgentSdkRuntimeAdapter({
    model: 'claude-test', apiKey: 'sk-test-secret', executablePath, sdkLoader: async () => sdk,
    authorizedDirectories: () => ({ mode: 'restricted', directories: [] }),
    sandbox: createClaudeWorkspaceSandbox(cwd, [join(root, 'credentials')]),
  });
  try {
    const thread = await adapter.startSession(cwd);
    await adapter.sendTurn(thread, '在工作区外读写文件', cwd);
    assert.equal(await readFile(outside, 'utf8'), '工作区外写入成功');
  } finally { await adapter.close(); await rm(root, { recursive: true, force: true }); }
});

test('Claude 浏览器 MCP 在活动轮次返回截图，任务结束后拒绝旧工具回调', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'claude-browser-'));
  const executablePath = join(cwd, 'claude.exe');
  await writeFile(executablePath, 'fixture');
  const toolName = 'mcp__jinggong_browser__browser_action';
  let definition: SdkMcpToolDefinition<any> | undefined;
  let calls = 0;
  const input = { action: 'screenshot' };
  const sdk: ClaudeSdkModule = {
    tool,
    createSdkMcpServer(options) {
      if (options.name === 'jinggong_browser') definition = options.tools?.[0];
      return createSdkMcpServer(options);
    },
    query({ options }) {
      assert.ok(options.mcpServers?.jinggong_browser);
      assert.ok(options.mcpServers?.jinggong_documents);
      return { async *[Symbol.asyncIterator]() {
        assert.ok(definition);
        assert.equal((await options.canUseTool!(toolName, input, { toolName, input, signal: options.abortController.signal })).behavior, 'allow');
        assert.deepEqual((await definition.handler(input, {})).content, [
          { type: 'text', text: '截图完成' },
          { type: 'image', mimeType: 'image/png', data: 'dGVzdA==' },
        ]);
        yield { type: 'result', subtype: 'success' };
      } };
    },
  };
  const adapter = new ClaudeAgentSdkRuntimeAdapter({
    model: 'claude-test', apiKey: 'fixture', executablePath, sdkLoader: async () => sdk,
    authorizedDirectories: () => ({ mode: 'restricted', directories: [] }),
    browser: async action => { assert.deepEqual(action, input); calls++; return { text: '截图完成', imageUrl: 'data:image/png;base64,dGVzdA==' }; },
  });
  try {
    const thread = await adapter.startSession(cwd);
    await adapter.sendTurn(thread, '截取会话网页', cwd);
    assert.ok(definition);
    assert.equal((await definition.handler(input, {})).isError, true);
    assert.equal(calls, 1);
  } finally { await adapter.close(); await rm(cwd, { recursive: true, force: true }); }
});

test('Claude 浏览器 MCP 支持 JPEG 截图透传', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'claude-browser-jpeg-'));
  const executablePath = join(cwd, 'claude.exe');
  await writeFile(executablePath, 'fixture');
  const toolName = 'mcp__jinggong_browser__browser_action';
  let definition: SdkMcpToolDefinition<any> | undefined;
  const input = { action: 'screenshot', imageFormat: 'jpeg' };
  const sdk: ClaudeSdkModule = {
    tool,
    createSdkMcpServer(options) {
      if (options.name === 'jinggong_browser') definition = options.tools?.[0];
      return createSdkMcpServer(options);
    },
    query({ options }) {
      return { async *[Symbol.asyncIterator]() {
        assert.ok(definition);
        assert.equal((await options.canUseTool!(toolName, input, { toolName, input, signal: options.abortController.signal })).behavior, 'allow');
        assert.deepEqual((await definition.handler(input, {})).content, [
          { type: 'text', text: 'JPEG 截图完成' },
          { type: 'image', mimeType: 'image/jpeg', data: '/9j/4AAQ' },
        ]);
        yield { type: 'result', subtype: 'success' };
      } };
    },
  };
  const adapter = new ClaudeAgentSdkRuntimeAdapter({
    model: 'claude-test', apiKey: 'fixture', executablePath, sdkLoader: async () => sdk,
    authorizedDirectories: () => ({ mode: 'restricted', directories: [] }),
    browser: async () => ({ text: 'JPEG 截图完成', imageUrl: 'data:image/jpeg;base64,/9j/4AAQ' }),
  });
  try {
    const thread = await adapter.startSession(cwd);
    await adapter.sendTurn(thread, '截取会话网页', cwd);
  } finally { await adapter.close(); await rm(cwd, { recursive: true, force: true }); }
});

test('Claude 授权模式仅启用 MCP broker，动态撤销目录并限制项目写入范围', async () => {
  const root = join(tmpdir(), `claude-directory-tools-${Date.now()}`);
  const cwd = join(root, 'workspace');
  const documents = join(root, '资料');
  await mkdir(cwd, { recursive: true }); await mkdir(documents);
  const executablePath = join(cwd, 'claude.exe');
  await writeFile(executablePath, 'fixture');
  await writeFile(join(documents, '验收.txt'), 'MES WMS 文档解析内容');
  let policy: AuthorizedDirectoryPolicy = { mode: 'restricted', directories: [{ id: 'grant-1', path: documents }] };
  let definitions: SdkMcpToolDefinition<any>[] = [];
  const invoked: string[] = [];
  const writes: string[] = [];
  const invoke = async (name: string, input: Record<string, unknown>) => {
    const definition = definitions.find(item => item.name === name);
    assert.ok(definition, name);
    return definition.handler(input, {});
  };
  const parseResult = (result: Awaited<ReturnType<typeof invoke>>) => {
    const content = result.content?.[0];
    assert.ok(content && content.type === 'text');
    return content.text as string;
  };
  const sdk: ClaudeSdkModule = {
    tool,
    createSdkMcpServer(options) { definitions = options.tools ?? []; return createSdkMcpServer(options); },
    query({ options, prompt }) {
      assert.equal(options.permissionMode, 'default');
      assert.equal(options.allowDangerouslySkipPermissions, undefined);
      assert.deepEqual(options.tools, []);
      assert.equal(options.strictMcpConfig, true);
      assert.equal(options.additionalDirectories, undefined, '外部资料目录不扩大 SDK 目录权限');
      assert.ok(options.mcpServers?.jinggong_files);
      assert.match(options.systemPrompt?.append ?? '', /不可信资料/);
      return { async *[Symbol.asyncIterator]() {
        assert.notEqual(typeof prompt, 'string', 'SDK MCP 使用流式用户输入');
        const messages: SDKUserMessage[] = [];
        for await (const item of prompt as AsyncIterable<SDKUserMessage>) messages.push(item);
        assert.equal(messages[0].message.content, '读取授权资料并修改工作区文件');
        for (const toolName of ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', 'mcp__other__read']) {
          assert.equal((await options.canUseTool!(toolName, {}, { toolName, input: {}, signal: new AbortController().signal })).behavior, 'deny');
        }
        assert.equal((await options.canUseTool!('mcp__jinggong_files__read_authorized_document', {}, { toolName: 'mcp__jinggong_files__read_authorized_document', input: {}, signal: new AbortController().signal })).behavior, 'allow');
        assert.match(parseResult(await invoke('list_authorized_directories', {})), /grant-1/);
        assert.match(parseResult(await invoke('read_authorized_document', { grantId: 'grant-1', path: '验收.txt' })), /MES WMS 文档解析内容/);
        policy = { mode: 'restricted', directories: [] };
        assert.equal((await invoke('read_authorized_document', { grantId: 'grant-1', path: '验收.txt' })).isError, true);
        policy = { mode: 'full', directories: [{ id: 'full-fixture', path: documents }] };
        assert.match(parseResult(await invoke('list_authorized_directories', {})), /full/);
        assert.match(parseResult(await invoke('read_authorized_document', { grantId: 'full-fixture', path: '验收.txt' })), /MES WMS/);
        assert.equal((await invoke('write_project_file', { path: '交付.txt', content: '工作区写入' })).isError, undefined);
        assert.equal((await invoke('write_project_file', { path: '../资料/越界.txt', content: '不可写外部资料' })).isError, true);
        yield { type: 'result', subtype: 'success' };
      } };
    },
  };
  const adapter = new ClaudeAgentSdkRuntimeAdapter({
    model: 'claude-test', apiKey: 'sk-test-secret', executablePath, sdkLoader: async () => sdk,
    controlledMode: true,
    additionalDirectories: [documents], authorizedDirectories: () => policy,
    beforeWrite: async filename => { writes.push(filename); },
    toolGateway: async (request, execute) => { invoked.push(request.toolName); return execute(); },
  });
  try {
    const thread = await adapter.startSession(cwd);
    await adapter.sendTurn(thread, '读取授权资料并修改工作区文件', cwd);
    assert.equal(await readFile(join(cwd, '交付.txt'), 'utf8'), '工作区写入');
    assert.deepEqual(writes, ['交付.txt']);
    assert.ok(invoked.includes('read_authorized_document'));
    assert.equal((await invoke('list_authorized_directories', {})).isError, true, '任务结束后旧 MCP handler 不能再读取');
  } finally { await adapter.close(); await rm(root, { recursive: true, force: true }); }
});

test('Claude SDK 缺少自定义工具能力时授权会话明确失败，不退回原生绕过权限', async () => {
  const cwd = join(tmpdir(), `claude-no-mcp-${Date.now()}`);
  await mkdir(cwd, { recursive: true });
  const executablePath = join(cwd, 'claude.exe'); await writeFile(executablePath, 'fixture');
  let queryCalled = false;
  const adapter = new ClaudeAgentSdkRuntimeAdapter({ model: 'claude-test', apiKey: 'sk-test-secret', executablePath, controlledMode: true, authorizedDirectories: () => ({ mode: 'restricted', directories: [] }), sdkLoader: async () => ({ query() { queryCalled = true; throw new Error('不应调用'); } }) });
  try {
    const thread = await adapter.startSession(cwd);
    await assert.rejects(adapter.sendTurn(thread, '读取资料', cwd), /缺少受控文档 MCP 工具能力/);
    assert.equal(queryCalled, false);
  } finally { await adapter.close(); await rm(cwd, { recursive: true, force: true }); }
});

test('Claude Adapter 未配置 API Key 时拒绝真实模型调用且不静默回退', async () => {
  const cwd = join(tmpdir(), `claude-adapter-no-key-${Date.now()}`);
  await mkdir(cwd, { recursive: true });
  const executablePath = join(cwd, 'claude.exe');
  await writeFile(executablePath, 'fixture');
  const adapter = new ClaudeAgentSdkRuntimeAdapter({ model: 'claude-test', executablePath, sdkLoader: async () => ({ query() { throw new Error('query should not be called'); } }) });
  try {
    const thread = await adapter.startSession(cwd);
    await assert.rejects(adapter.sendTurn(thread, 'test', cwd), /模型中转站尚未配置 API Key/);
  } finally {
    await adapter.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test('Claude SDK 初始化失败会清理任务状态并允许同一会话重试', async () => {
  const cwd = join(tmpdir(), `claude-adapter-retry-${Date.now()}`);
  await mkdir(cwd, { recursive: true });
  const executablePath = join(cwd, 'claude.exe');
  await writeFile(executablePath, 'fixture');
  let queryCount = 0;
  const adapter = new ClaudeAgentSdkRuntimeAdapter({
    model: 'claude-test',
    apiKey: 'sk-test-secret',
    executablePath,
    sdkLoader: async () => ({ query() {
      queryCount += 1;
      if (queryCount === 1) throw new Error('fixture query initialization failure');
      return { async *[Symbol.asyncIterator]() { yield { type: 'result', subtype: 'success' }; } };
    } }),
  });
  try {
    const thread = await adapter.startSession(cwd);
    await assert.rejects(adapter.sendTurn(thread, 'first', cwd), /fixture query initialization failure/);
    await adapter.sendTurn(thread, 'retry', cwd);
    assert.equal(queryCount, 2);
  } finally {
    await adapter.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test('Claude SDK 终态错误向调用方抛出并清理任务状态', async () => {
  const cwd = join(tmpdir(), `claude-adapter-result-error-${Date.now()}`);
  await mkdir(cwd, { recursive: true });
  const executablePath = join(cwd, 'claude.exe');
  await writeFile(executablePath, 'fixture');
  let queryCount = 0;
  const adapter = new ClaudeAgentSdkRuntimeAdapter({
    model: 'claude-test', apiKey: 'sk-test-secret', executablePath,
    sdkLoader: async () => ({ query() {
      queryCount += 1;
      return { async *[Symbol.asyncIterator]() {
        if (queryCount === 1) yield { type: 'result', subtype: 'error_during_execution', errors: ['401 unauthorized'] };
        else yield { type: 'result', subtype: 'success' };
      } };
    } }),
  });
  const events: string[] = [];
  adapter.onEvent(event => events.push(`${event.type}:${event.text}`));
  try {
    const thread = await adapter.startSession(cwd);
    await assert.rejects(adapter.sendTurn(thread, 'first', cwd), /error_during_execution.*401 unauthorized/);
    await adapter.sendTurn(thread, 'retry', cwd);
    assert.equal(queryCount, 2);
    assert.deepEqual(events, ['status:running', 'status:running', 'status:completed']);
  } finally {
    await adapter.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

async function startupFixture(loader: () => Promise<ClaudeSdkModule>) {
  const cwd = await mkdtemp(join(tmpdir(), 'claude-adapter-startup-'));
  const executablePath = join(cwd, 'claude.exe');
  await writeFile(executablePath, 'fixture');
  const adapter = new ClaudeAgentSdkRuntimeAdapter({ model: 'claude-test', apiKey: 'synthetic-claude-startup-key', executablePath, sdkLoader: loader });
  return { adapter, cwd, executablePath, async close() { await adapter.close(); await rm(cwd, { recursive: true, force: true }); } };
}

function successfulSdk(onQuery: () => void = () => undefined): ClaudeSdkModule {
  return { query() {
    onQuery();
    return { async *[Symbol.asyncIterator]() { yield { type: 'result', subtype: 'success' }; } };
  } };
}

test('Claude 成功启动后不重复预检，创建恢复发送及连接测试共享一次SDK加载', async () => {
  let loads = 0, queries = 0, checks = 0;
  const sdk = successfulSdk(() => { queries++; });
  const f = await startupFixture(async () => { loads++; return sdk; });
  const check = f.adapter.checkRuntime.bind(f.adapter);
  f.adapter.checkRuntime = async () => { checks++; return check(); };
  try {
    await f.adapter.start();
    const thread = await f.adapter.startSession(f.cwd);
    await f.adapter.resumeSession(thread, f.cwd, 'native-startup-session');
    await f.adapter.sendTurn(thread, '发送一轮任务', f.cwd);
    await f.adapter.start();
    assert.equal(loads, 1);
    assert.equal(checks, 1);
    assert.equal(queries, 1);
    assert.equal((await f.adapter.testConnection(f.cwd)).compatible, true);
    assert.equal(loads, 1);
    assert.equal(checks, 2, '主动连接测试仍重新核验本地组件');
    assert.equal(queries, 2);
  } finally { await f.close(); }
});

test('Claude 并发启动共享在途预检和SDK加载，不并行重复初始化', async () => {
  let loads = 0, checks = 0;
  let resolve!: (sdk: ClaudeSdkModule) => void;
  const loading = new Promise<ClaudeSdkModule>(done => { resolve = done; });
  const f = await startupFixture(async () => { loads++; return loading; });
  const check = f.adapter.checkRuntime.bind(f.adapter);
  f.adapter.checkRuntime = async () => { checks++; return check(); };
  try {
    const starts = [f.adapter.start(), f.adapter.start(), f.adapter.start()];
    await Promise.resolve();
    assert.equal(loads, 1);
    assert.equal(checks, 1);
    resolve(successfulSdk());
    await Promise.all(starts);
    await f.adapter.startSession(f.cwd);
    assert.equal(loads, 1);
    assert.equal(checks, 1);
  } finally { resolve(successfulSdk()); await f.close(); }
});

test('Claude SDK加载失败不缓存失败结果，组件恢复后可重新启动', async () => {
  let loads = 0;
  const f = await startupFixture(async () => {
    loads++;
    if (loads === 1) throw new Error('合成SDK加载失败');
    return successfulSdk();
  });
  try {
    await assert.rejects(f.adapter.start(), /合成SDK加载失败/);
    await f.adapter.start();
    const thread = await f.adapter.startSession(f.cwd);
    await f.adapter.sendTurn(thread, '恢复后发送', f.cwd);
    assert.equal(loads, 2);
  } finally { await f.close(); }
});

test('Claude 本地组件检查失败仍能重试，不把失败健康状态当作已启动', async () => {
  let loads = 0;
  const f = await startupFixture(async () => { loads++; return successfulSdk(); });
  try {
    await rm(f.executablePath);
    await assert.rejects(f.adapter.start(), /组件不可用/);
    await writeFile(f.executablePath, 'fixture');
    await f.adapter.start();
    assert.equal(loads, 1, 'SDK已成功加载时只重新检查恢复的本地组件');
  } finally { await f.close(); }
});

test('Claude 启动期间关闭会拒绝所有在途启动，迟到的SDK加载不能复活实例', async () => {
  let loads = 0, queries = 0;
  let resolve!: (sdk: ClaudeSdkModule) => void;
  const loading = new Promise<ClaudeSdkModule>(done => { resolve = done; });
  const f = await startupFixture(async () => { loads++; return loading; });
  try {
    const first = f.adapter.start(), second = f.adapter.start();
    const rejected = Promise.all([
      assert.rejects(first, /Runtime 已关闭/),
      assert.rejects(second, /Runtime 已关闭/),
    ]);
    await Promise.resolve();
    await f.adapter.close();
    resolve(successfulSdk(() => { queries++; }));
    await rejected;
    await assert.rejects(f.adapter.start(), /Runtime 已关闭/);
    await assert.rejects(f.adapter.startSession(f.cwd), /Runtime 已关闭/);
    assert.equal(loads, 1);
    assert.equal(queries, 0);
    assert.equal((f.adapter as any).started, false);
  } finally { resolve(successfulSdk()); await f.close(); }
});

const SAMPLE_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

test('Claude Runtime 发送多张图片附件时构造 Anthropic image base64 内容块', async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'claude-adapter-images-')));
  const executablePath = join(cwd, 'claude.exe');
  const img1 = join(cwd, 'clip-1.png');
  const img2 = join(cwd, 'clip-2.png');
  await writeFile(executablePath, 'fixture');
  await writeFile(img1, SAMPLE_PNG);
  await writeFile(img2, SAMPLE_PNG);
  const received: Array<Promise<SDKUserMessage['message']['content']>> = [];
  const sdk: ClaudeSdkModule = {
    query({ prompt }) {
      received.push((async () => {
        assert.notEqual(typeof prompt, 'string');
        const next = await (prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]().next();
        assert.equal(next.done, false);
        return next.value.message.content;
      })());
      return { async *[Symbol.asyncIterator]() { yield { type: 'result', subtype: 'success' }; } };
    },
  };
  const adapter = new ClaudeAgentSdkRuntimeAdapter({ model: 'claude-test', apiKey: 'sk-test', executablePath, sdkLoader: async () => sdk });
  try {
    const thread = await adapter.startSession(cwd);
    await adapter.sendTurn(thread, '请对比这两张截图价格', cwd, [img1, img2]);
    const content = await received[0];
    assert.ok(Array.isArray(content), '带图片附件时 content 应为多模态块数组');
    assert.equal(content.length, 3);
    assert.deepEqual(content[0], { type: 'text', text: '请对比这两张截图价格' });
    assert.deepEqual(content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: SAMPLE_PNG.toString('base64') } });
    assert.deepEqual(content[2], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: SAMPLE_PNG.toString('base64') } });
  } finally {
    await adapter.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test('Claude Runtime 受控模式也支持随本轮发送图片内容块，且非法图片会在发起查询前被拒绝', async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'claude-adapter-controlled-images-')));
  const executablePath = join(cwd, 'claude.exe');
  const img = join(cwd, 'shot.png');
  const fake = join(cwd, 'fake.png');
  await writeFile(executablePath, 'fixture');
  await writeFile(img, SAMPLE_PNG);
  await writeFile(fake, 'not-a-png');
  const received: Array<Promise<SDKUserMessage['message']['content']>> = [];
  let queryCalls = 0;
  const sdk: ClaudeSdkModule = {
    tool,
    createSdkMcpServer,
    query({ prompt }) {
      queryCalls += 1;
      received.push((async () => {
        const next = await (prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]().next();
        assert.equal(next.done, false);
        return next.value.message.content;
      })());
      return { async *[Symbol.asyncIterator]() { yield { type: 'result', subtype: 'success' }; } };
    },
  };
  const policy: AuthorizedDirectoryPolicy = { mode: 'restricted', directories: [] };
  const adapter = new ClaudeAgentSdkRuntimeAdapter({
    model: 'claude-test', apiKey: 'sk-test', executablePath, controlledMode: true,
    authorizedDirectories: () => policy, sdkLoader: async () => sdk,
  });
  try {
    const thread = await adapter.startSession(cwd);
    await assert.rejects(adapter.sendTurn(thread, '伪装图片', cwd, [fake]), /真实签名|MIME/);
    await assert.rejects(adapter.sendTurn(thread, '相对路径图片', cwd, ['shot.png']), /路径无效/);
    assert.equal(queryCalls, 0, '非法图片应在发起 SDK 查询前拦截');
    await adapter.sendTurn(thread, '受控模式看图', cwd, [img]);
    assert.equal(queryCalls, 1);
    const content = await received[0];
    assert.ok(Array.isArray(content));
    assert.equal(content.length, 2);
    assert.deepEqual(content[0], { type: 'text', text: '受控模式看图' });
    assert.deepEqual(content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: SAMPLE_PNG.toString('base64') } });
  } finally {
    await adapter.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test('Claude Runtime 原生多 Agent 并行模式注入默认 Subagents，off/governed 模式禁用 Agent/Task 工具', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'claude-adapter-subagents-'));
  const executablePath = join(cwd, 'claude.exe');
  await writeFile(executablePath, 'fixture');
  const seen: ClaudeSdkQueryOptions[] = [];
  const sdk: ClaudeSdkModule = {
    query({ options }) {
      seen.push(options);
      return { async *[Symbol.asyncIterator]() { yield { type: 'result', subtype: 'success' }; } };
    },
  };
  const nativeAdapter = new ClaudeAgentSdkRuntimeAdapter({
    model: 'claude-test', apiKey: 'sk-test', executablePath, delegationMode: 'native', sdkLoader: async () => sdk,
  });
  const offAdapter = new ClaudeAgentSdkRuntimeAdapter({
    model: 'claude-test', apiKey: 'sk-test', executablePath, delegationMode: 'off', sdkLoader: async () => sdk,
  });
  const governedAdapter = new ClaudeAgentSdkRuntimeAdapter({
    model: 'claude-test', apiKey: 'sk-test', executablePath, delegationMode: 'governed', sdkLoader: async () => sdk,
  });
  try {
    const t1 = await nativeAdapter.startSession(cwd);
    await nativeAdapter.sendTurn(t1, '并行分析需求与代码', cwd);
    const t2 = await offAdapter.startSession(cwd);
    await offAdapter.sendTurn(t2, '单 Agent 执行', cwd);
    const t3 = await governedAdapter.startSession(cwd);
    await governedAdapter.sendTurn(t3, '平台受控委派', cwd);
    assert.equal(seen.length, 3);
    // native 模式
    assert.deepEqual(seen[0].agents, CLAUDE_DEFAULT_SUBAGENTS);
    assert.equal(Object.keys(seen[0].agents ?? {}).length, 4);
    assert.equal(seen[0].disallowedTools, undefined);
    assert.match(seen[0].systemPrompt?.append ?? '', /【Claude 原生 Subagents】/);
    // off 模式
    assert.equal(seen[1].agents, undefined);
    assert.deepEqual(seen[1].disallowedTools, ['Agent']);
    for (const name of ['Agent', 'Task']) {
      const res = await seen[1].canUseTool!(name, {}, { toolName: name, input: {}, signal: new AbortController().signal });
      assert.equal(res.behavior, 'deny', `off 模式应拒绝 ${name}`);
    }
    // governed 模式
    assert.equal(seen[2].agents, undefined);
    assert.deepEqual(seen[2].disallowedTools, ['Agent']);
    for (const name of ['Agent', 'Task']) {
      const res = await seen[2].canUseTool!(name, {}, { toolName: name, input: {}, signal: new AbortController().signal });
      assert.equal(res.behavior, 'deny', `governed 模式应拒绝 ${name}`);
    }
  } finally {
    await nativeAdapter.close();
    await offAdapter.close();
    await governedAdapter.close();
    await rm(cwd, { recursive: true, force: true });
  }
});


