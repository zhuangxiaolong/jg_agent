import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { AntigravityRuntimeAdapter } from '../packages/agent-runtime/src/antigravity-adapter';
import type { RuntimeEvent } from '../packages/agent-runtime/src';
import { LocalStore } from '../packages/storage/src';

// 运行随包的真实 Python、SDK 和 localharness。仅 Gemini HTTP 服务是本地测试替身。
const root = path.resolve(process.env.JINGGONG_TEST_SDK_ROOT ?? 'apps/desktop/resources/runtime/antigravity_sdk');
const directory = await mkdtemp(path.join(os.tmpdir(), 'jinggong-antigravity-test-'));
const workspace = path.join(directory, 'workspace');
await mkdir(workspace);
await writeFile(path.join(workspace, 'README.md'), 'workspace-marker');
const store = await LocalStore.open(path.join(directory, 'settings.db'));
const imagePath = path.join(workspace, 'fixture.png');
await writeFile(imagePath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS1sAAAAASUVORK5CYII=', 'base64'));
const requests: Array<{ url: string; key?: string; body: any }> = [];
let idleTimeoutRetryAttempts = 0;
const server = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  requests.push({ url: request.url ?? '', key: request.headers.authorization, body });
  const content = JSON.stringify(body.contents ?? []);
  if (content.includes('等待取消')) return;
  if (content.includes('连接故障')) {
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND', message: 'fixture model missing' } }));
    return;
  }
  const lastContent = body.contents?.at(-1);
  const last = lastContent?.parts?.map((part: { text?: string }) => part.text ?? '').join('\n') ?? '';
  if (last.includes('上游空闲超时后恢复')) {
    idleTimeoutRetryAttempts += 1;
    if (idleTimeoutRetryAttempts === 1) {
      response.writeHead(504, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { code: 504, status: 'DEADLINE_EXCEEDED', message: '上游流式响应空闲超时（2m0s）' } }));
      return;
    }
  }
  if (last.includes('思考进度校验')) {
    const thoughtEvent = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'SECRET_INTERNAL_THOUGHT_DO_NOT_LEAK', thought: true }] } }] };
    const answerEvent = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'thought-verified' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 13, candidatesTokenCount: 4, thoughtsTokenCount: 12, totalTokenCount: 29 } };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify(thoughtEvent)}\n\ndata: ${JSON.stringify(answerEvent)}\n\n`);
    return;
  }
  if (process.env.JINGGONG_TEST_SDK_TRACE) console.log(JSON.stringify({ url: request.url, lastContent }));
  const listing = lastContent?.parts?.find((part: { functionResponse?: { name?: string } }) => part.functionResponse?.name === 'list_project_files');
  const searchResponse = lastContent?.parts?.find((part: { functionResponse?: { name?: string } }) => part.functionResponse?.name === 'search_project_files');
  const functionCall = last.includes('读一下这个项目')
    ? { name: 'list_project_files', args: { path: '.' } }
    : listing && JSON.stringify(listing).includes('README.md')
    ? { name: 'read_project_file', args: { path: 'README.md' } }
    : last.includes('哨兵签名工具校验')
    ? { id: 'call_sentinel_1', name: 'search_project_files', args: { query: 'workspace-marker', toolAction: 'Searching project files', toolSummary: 'Search workspace marker' } }
    : last.includes('写项目')
    ? { name: 'write_project_file', args: { path: last.includes('后续文件') ? 'next.md' : 'new.md', content: 'approved' } }
    : last.includes('删除后续文件')
    ? { name: 'delete_project_file', args: { path: 'next.md', expectedHash: createHash('sha256').update('approved').digest('hex') } }
    : undefined;
  const text = searchResponse && JSON.stringify(searchResponse).includes('README.md') ? 'sentinel-tool-confirmed' : lastContent?.parts?.some((part: { functionResponse?: unknown }) => part.functionResponse) && JSON.stringify(lastContent).includes('workspace-marker') ? 'read-confirmed' : last.includes('恢复会话') ? 'resume-confirmed' : 'hello-from-sdk';
  const part = functionCall
    ? (last.includes('哨兵签名工具校验') ? { functionCall, thoughtSignature: 'skip_thought_signature_validator' } : { functionCall })
    : { text };
  const event = { candidates: [{ index: 0, content: { role: 'model', parts: [part] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 13, candidatesTokenCount: 4, totalTokenCount: 17 } };
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(`: keepalive\n\ndata: ${JSON.stringify(event)}\n\n`);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const port = (server.address() as { port: number }).port;
const events: RuntimeEvent[] = [];
let nativeId: string | undefined;
let approve = false;
let rememberWrite = false;
const timingLog: Array<Record<string, number>> = [];
const options = {
  executable: path.join(root, 'python', 'python.exe'), sidecar: path.resolve('runtime/antigravity/sidecar.py'),
  home: path.join(directory, 'runtime'), baseUrl: `http://127.0.0.1:${port}`, model: 'gemini-4-argon', apiKey: 'test-antigravity-key',
  beforeWrite: async () => {}, onNativeSessionId: (_threadId: string, id: string) => { nativeId = id; }, timeoutMs: 20000,
  runtimeAccess: 'confirm' as const,
  onTimings: (_threadId: string, timings: Record<string, number>) => { timingLog.push(timings); },
  isToolAlwaysAllowed: (tool: string) => store.isAntigravityToolAlwaysAllowed(workspace, tool),
};
const adapters: AntigravityRuntimeAdapter[] = [];
const makeAdapter = () => {
  const adapter = new AntigravityRuntimeAdapter(options);
  adapters.push(adapter);
  adapter.onEvent(event => {
    events.push(event);
    if (event.approval?.state === 'pending') {
      if (approve && rememberWrite && event.approval.toolName === 'write_project_file') store.setAntigravityToolAlwaysAllowed(workspace, event.approval.toolName, true);
      void adapter.respondApproval(event.approval.requestId, approve ? 'allow_once' : 'reject_once');
    }
  });
  return adapter;
};
async function turn(adapter: AntigravityRuntimeAdapter, id: string, prompt: string) {
  events.length = 0;
  timingLog.length = 0;
  await adapter.sendTurn(id, prompt, workspace);
  assert.equal(events.filter(event => event.type === 'status' && event.text === 'completed').length, 1);
  return events.filter(event => event.type === 'delta').map(event => event.text).join('');
}
async function imageTurn(adapter: AntigravityRuntimeAdapter, id: string) {
  events.length = 0;
  await adapter.sendTurn(id, '分析这张图片', workspace, [imagePath]);
  assert.equal(events.filter(event => event.type === 'status' && event.text === 'completed').length, 1);
}
try {
  const initial = makeAdapter();
  assert.equal((await initial.checkRuntime()).compatible, true);
  const thread = await initial.startSession(workspace);
  assert.equal(await turn(initial, thread, '首次请求'), 'hello-from-sdk');
  assert.match(requests[0].url, /\/v1beta\/models\/gemini-4-argon:streamGenerateContent/);
  assert.equal(requests[0].key, 'Bearer test-antigravity-key');
  assert.equal(events.at(-1)?.usage?.inputTokens, 13);
  // 分段耗时埋点：本地初始化（代理/Agent 进入）与模型调用（上游首字节/首个数据/总耗时）分开回传。
  const coldTimings = timingLog.at(-1)!;
  assert.ok(coldTimings, '每轮完成都应回传 Sidecar 分段耗时');
  for (const key of ['proxy_init_ms', 'agent_enter_ms', 'local_setup_ms', 'chat_dispatch_ms', 'first_token_ms', 'model_first_ttfb_ms', 'model_first_data_ms', 'model_total_ms', 'turn_total_ms', 'ipc_first_delta_ms']) assert.equal(typeof coldTimings[key], 'number', key);
  assert.equal(coldTimings.harness_reused, 0);
  assert.ok(coldTimings.model_calls >= 1);
  console.log('冷启动首轮分段耗时', JSON.stringify(coldTimings));
  await imageTurn(initial, thread);
  const imagePart = requests.at(-1)?.body.contents?.at(-1)?.parts?.find((part: { inlineData?: { mimeType?: string; data?: string } }) => part.inlineData);
  assert.equal(imagePart?.inlineData?.mimeType, 'image/png');
  assert.ok(imagePart?.inlineData?.data);
  assert.ok(nativeId);
  await initial.close();

  const resumed = makeAdapter();
  await resumed.resumeSession(thread, workspace, nativeId);
  assert.equal(await turn(resumed, thread, '恢复会话'), 'resume-confirmed');
  assert.match(JSON.stringify(requests.at(-1)?.body.contents), /首次请求/);
  const readTurnStart = requests.length;
  assert.equal(await turn(resumed, thread, '读一下这个项目'), 'read-confirmed');
  const readRequest = requests[readTurnStart].body;
  assert.equal(readRequest.toolConfig?.functionCallingConfig?.mode, 'AUTO', 'Antigravity 模型请求必须允许工具调用（mode=AUTO，不得为 NONE）');
  const instructions = JSON.stringify(readRequest.systemInstruction);
  assert.match(instructions, /当前已挂载的真实本地项目根目录/);
  assert.match(instructions, /先调用 search_project_files 或 list_project_files.*再用 read_project_file/);
  assert.match(JSON.stringify(readRequest.contents), /项目文件预检/);
  assert.match(JSON.stringify(readRequest.contents), /README\.md/);
  assert.match(JSON.stringify(readRequest.contents), /workspace-marker/);
  const toolNames = readRequest.tools.flatMap((tool: { functionDeclarations?: { name: string }[] }) =>
    tool.functionDeclarations?.map(declaration => declaration.name) ?? []);
  assert.ok(toolNames.includes('list_project_files'));
  assert.ok(toolNames.includes('read_project_file'));
  assert.deepEqual(events.filter(event => event.type === 'tool').map(event => event.text), [
    'Antigravity 工具 · list_project_files',
    'Antigravity 工具 · read_project_file',
  ]);

  const sentinelStart = requests.length;
  assert.equal(await turn(resumed, thread, '哨兵签名工具校验'), 'sentinel-tool-confirmed');
  assert.deepEqual(events.filter(event => event.type === 'tool').map(event => event.text), [
    'Antigravity 工具 · search_project_files',
  ]);
  const sentinelFollowup = requests.slice(sentinelStart + 1).at(-1)?.body.contents;
  const sentinelPart = sentinelFollowup?.flatMap((entry: { parts?: Array<{ functionCall?: { name?: string }; thoughtSignature?: string }> }) => entry.parts ?? []).find((part: { functionCall?: { name?: string } }) => part.functionCall?.name === 'search_project_files');
  assert.equal(sentinelPart?.thoughtSignature, 'skip_thought_signature_validator', '回传上游时应还原明文 thoughtSignature 哨兵值');

  await turn(resumed, thread, '写项目');
  assert.ok(events.some(event => event.approval?.state === 'rejected'));
  await assert.rejects(readFile(path.join(workspace, 'new.md')), { code: 'ENOENT' });
  approve = true;
  await turn(resumed, thread, '写项目');
  assert.ok(events.some(event => event.approval?.state === 'allowed'));
  assert.equal(await readFile(path.join(workspace, 'new.md'), 'utf8'), 'approved');

  rememberWrite = true;
  await turn(resumed, thread, '写项目后续文件');
  assert.deepEqual(events.filter(event => event.approval?.state === 'pending').map(event => event.approval!.toolName), ['write_project_file']);
  assert.equal(await readFile(path.join(workspace, 'next.md'), 'utf8'), 'approved');
  approve = false;
  await rm(path.join(workspace, 'new.md'));
  await turn(resumed, thread, '写项目');
  assert.ok(!events.some(event => event.type === 'approval'));
  assert.equal(await readFile(path.join(workspace, 'new.md'), 'utf8'), 'approved');
  await turn(resumed, thread, '删除后续文件');
  assert.ok(events.some(event => event.approval?.toolName === 'delete_project_file' && event.approval.state === 'rejected'));
  assert.equal(await readFile(path.join(workspace, 'next.md'), 'utf8'), 'approved');

  assert.equal(await turn(resumed, thread, '思考进度校验'), 'thought-verified');
  assert.ok(events.some(event => event.type === 'status' && event.text.includes('正在思考')), '收到模型 Thought 分片时应发出通用思考进度提示');
  assert.ok(!events.some(event => event.text.includes('SECRET_INTERNAL_THOUGHT_DO_NOT_LEAK')), '不得把模型隐藏推理原文透出到事件流');

  assert.equal(await turn(resumed, thread, '上游空闲超时后恢复'), 'hello-from-sdk');
  assert.equal(idleTimeoutRetryAttempts, 2, '瞬时 504 后应自动重新发送模型请求');
  assert.ok(events.some(event => event.type === 'status' && /HTTP 504.*重试/.test(event.text)), '中转站返回 504 自动重试时应透出重试状态');

  await assert.rejects(resumed.sendTurn(thread, '连接故障', workspace), /404|NOT_FOUND|fixture model missing/i);
  const cancelId = await resumed.startSession(workspace);
  const cancelled = assert.rejects(resumed.sendTurn(cancelId, '等待取消', workspace));
  const deadline = Date.now() + 12000;
  while (!requests.some(request => JSON.stringify(request.body).includes('等待取消')) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(requests.some(request => JSON.stringify(request.body).includes('等待取消')), '取消前模型请求已到达测试服务');
  await resumed.cancelRun(cancelId);
  await cancelled;

  // 预热：Sidecar 在 prewarm 阶段已启动 localharness 与常驻 SSE 代理，首轮直接复用（代理初始化为 0）。
  const warmed = makeAdapter();
  await warmed.prewarm();
  assert.equal(warmed.isWorkerAlive(), true);
  const warmThread = await warmed.startSession(workspace);
  assert.equal(await turn(warmed, warmThread, '预热首轮'), 'hello-from-sdk');
  const warmTimings = timingLog.at(-1)!;
  assert.equal(warmTimings.harness_reused, 1, '首轮应复用预热的 localharness');
  assert.equal(warmTimings.proxy_init_ms, 0, '首轮应复用预热阶段启动的 SSE 代理');
  assert.equal(typeof warmTimings.prewarm_proxy_init_ms, 'number');
  console.log('预热首轮分段耗时', JSON.stringify(warmTimings));
  // 上下文变化导致 Agent 重建时，复用上一轮结束后后台补位的备用 harness。
  warmed.rebindTurnContext({ developerInstructions: '第二轮的检索上下文' });
  assert.equal(await turn(warmed, warmThread, '上下文变化后的下一轮'), 'hello-from-sdk');
  const rebuiltTimings = timingLog.at(-1)!;
  assert.equal(rebuiltTimings.agent_reused, 0);
  assert.equal(rebuiltTimings.harness_reused, 1, 'Agent 重建应复用后台补位的备用 harness');
  console.log('上下文变化重建分段耗时', JSON.stringify(rebuiltTimings));
  // 同签名的下一轮直接复用 Agent，并复用到中转站的 keep-alive 连接。
  assert.equal(await turn(warmed, warmThread, '同上下文的再一轮'), 'hello-from-sdk');
  const reusedTimings = timingLog.at(-1)!;
  assert.equal(reusedTimings.agent_reused, 1);
  assert.equal(reusedTimings.agent_enter_ms, 0);
  assert.ok(reusedTimings.model_reused_connections >= 1, '上游连接应 keep-alive 复用');
  console.log('复用 Agent 分段耗时', JSON.stringify(reusedTimings));
  await warmed.close();

  console.log('Antigravity SDK 实包通过预热复用、备用 harness、上游连接复用、分段耗时埋点、流式响应、用量、图片输入、进程重启恢复、文件读取、审批拒绝/批准、中转故障和取消。');
} finally {
  await Promise.allSettled(adapters.map(adapter => adapter.close()));
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  store.close();
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
