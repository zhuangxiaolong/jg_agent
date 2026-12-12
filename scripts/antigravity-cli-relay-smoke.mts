import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { AntigravityCliRuntimeAdapter } from '../packages/agent-runtime/src/antigravity-cli-adapter';
import { antigravityEnvironment } from '../packages/agent-runtime/src/antigravity-adapter';

const key = process.env.JINGGONG_RELAY_SMOKE_KEY;
const baseUrl = process.env.JINGGONG_RELAY_BASE_URL ?? 'https://budgetai.cc';
const model = process.env.JINGGONG_RELAY_MODEL ?? 'gemini-3.1-pro';
const executable = path.resolve(process.env.JINGGONG_TEST_AGY ?? '.tmp/agy.exe');
if (!key) throw new Error('设置 JINGGONG_RELAY_SMOKE_KEY 后才能运行实际 Gemini CLI 中转验收。');
const root = await mkdtemp(path.join(os.tmpdir(), 'jinggong-agy-live-relay-'));
const home = path.join(root, 'isolated-user');
const execFileAsync = promisify(execFile);
try {
  // 专用 HOME 不继承 Windows 用户现有的 Google CLI 配置或登录数据。
  const env = antigravityEnvironment(home);
  await import('node:fs/promises').then(fs => fs.mkdir(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true }));
  await import('node:fs/promises').then(fs => fs.writeFile(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ modelProvider: 'gemini' })));
  const login = await execFileAsync(executable, ['login', '--status'], { cwd: home, env, windowsHide: true, timeout: 15000, encoding: 'utf8' }).then(value => ({ code: 0, text: value.stdout + value.stderr }), error => ({ code: Number(error.code) || 1, text: String(error.stderr ?? '') }));
  assert.notEqual(login.code, 0);
  assert.match(login.text, /GEMINI_API_KEY/);
  assert.doesNotMatch(login.text, /browser|oauth|google.*sign.?in/i);

  const adapter = new AntigravityCliRuntimeAdapter({
    verifyExecutable: async () => executable,
    home,
    model,
    baseUrl,
    apiKey: key,
    timeoutMs: 90000,
  });
  const events = [];
  try {
    adapter.onEvent(event => events.push(event));
    const health = await adapter.checkRuntime();
    assert.equal(health.compatible, true);
    const thread = await adapter.startSession(root);
    await adapter.sendTurn(thread, 'Reply exactly AGY_PROXY_OK. Do not use tools.', root);
    const output = events.filter(event => event.type === 'delta').map(event => event.text).join('').trim();
    const completed = events.findLast(event => event.type === 'status' && event.text === 'completed');
    assert.equal(output, 'AGY_PROXY_OK');
    assert.ok(completed);
    assert.ok(events.some(event => event.type === 'status' && event.usage?.inputTokens > 0));
    console.log(JSON.stringify({ passed: true, authentication: 'Gemini API Key + custom Gemini Base URL', oauth: false, model, response: 'AGY_PROXY_OK', usageReported: true, isolatedUserProfile: true }));
  } finally {
    await adapter.close();
  }
} catch (error) {
  console.error(String(error?.message ?? error).replaceAll(key, '[REDACTED]').slice(0, 1600));
  process.exitCode = 1;
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
}
