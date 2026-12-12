import assert from 'node:assert/strict';
import { _electron as electron } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const apiKey = process.env.JINGGONG_RELAY_SMOKE_KEY;
const cli = process.env.JINGGONG_TEST_AGY;
if (!apiKey || !cli || !process.env.JINGGONG_TEST_EXE) throw new Error('需要通过 JINGGONG_RELAY_SMOKE_KEY、JINGGONG_TEST_AGY 和 JINGGONG_TEST_EXE 指定凭据与已安装运行时。');
const model = process.env.JINGGONG_RELAY_MODEL ?? 'gemini-3.1-pro';
const data = await mkdtemp(path.join(tmpdir(), 'jinggong-cli-desktop-relay-'));
const env = { ...process.env, JINGGONG_TEST_DATA: data };
delete env.ELECTRON_RUN_AS_NODE;
delete env.JINGGONG_RELAY_SMOKE_KEY;
delete env.JINGGONG_TEST_AGY;
for (const name of Object.keys(env)) if (name.toUpperCase() === 'PATH') delete env[name];
env.Path = path.join(process.env.SystemRoot, 'System32');
let app;
try {
  app = await electron.launch({ executablePath: process.env.JINGGONG_TEST_EXE, args: [], env, timeout: 30000 });
  const page = await app.firstWindow();
  await page.waitForFunction(() => Boolean(window.jinggong));
  const started = await page.evaluate(async ({ apiKey, cli, model }) => {
    const api = window.jinggong;
    const provider = await api.saveModelProvider({
      name: 'Gemini CLI 实际中转站',
      baseUrl: 'https://budgetai.cc',
      models: [model],
      apiKey,
    });
    const flags = await api.saveAntigravitySettings({
      antigravity_sdk: true,
      antigravity_cli: true,
      cliExecutablePath: cli,
    });
    const session = await api.createSession({ runtimeKind: 'codex', alias: '无 Google OAuth CLI 验收' });
    const configured = await api.configureSession(session.id, {
      providerId: provider.id,
      model,
      runtimeKind: 'antigravity_cli',
    });
    return { id: configured.id, runtime: configured.runtimeKind, flags };
  }, { apiKey, cli, model });
  assert.equal(started.runtime, 'antigravity_cli');
  assert.equal(started.flags.antigravity_cli, true);

  const send = page.evaluate(id => window.jinggong.sendTurn(id, 'Reply exactly AGY_PROXY_OK. Do not use tools.'), started.id);
  const until = Date.now() + 90000;
  let snapshot;
  while (Date.now() < until) {
    snapshot = await page.evaluate(async id => ({
      session: (await window.jinggong.bootstrap()).sessions.find(item => item.id === id),
      events: await window.jinggong.getEvents(id),
    }), started.id);
    if (snapshot.session?.status === 'completed' || snapshot.session?.status === 'failed' || snapshot.events.some(event => event.type === 'error')) break;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  await send;
  assert.equal(snapshot?.session?.runtimeKind, 'antigravity_cli');
  assert.equal(snapshot?.session?.status, 'completed', JSON.stringify(snapshot?.events).replaceAll(apiKey, '[REDACTED]'));
  assert.ok(snapshot?.session?.runtimeNativeSessionId);
  const response = snapshot.events.filter(event => event.type === 'delta' || event.type === 'message').map(event => event.text).join('').trim();
  assert.equal(response, 'AGY_PROXY_OK');
  assert.equal(JSON.stringify(snapshot.events).includes(apiKey), false);
  console.log(JSON.stringify({
    passed: true,
    installedVersion: await app.evaluate(({ app }) => app.getVersion()),
    runtime: 'antigravity_cli',
    model,
    response,
    nativeSessionPersisted: true,
    oauth: false,
    credentials: 'session-scoped Windows DPAPI entry and per-process API Key',
  }));
} catch (error) {
  console.error(String(error?.message ?? error).replaceAll(apiKey, '[REDACTED]').slice(0, 2000));
  process.exitCode = 1;
} finally {
  await app?.close();
  await rm(data, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
}
