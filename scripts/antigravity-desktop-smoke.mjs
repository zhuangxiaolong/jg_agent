import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { _electron as electron, expect } from '@playwright/test';

const data = await mkdtemp(path.join(tmpdir(), 'jinggong-antigravity-desktop-'));
const executablePath = process.env.JINGGONG_TEST_EXE;
let app;
try {
  const skipPath = { ...process.env, JINGGONG_TEST_DATA: data };
  for (const key of Object.keys(skipPath)) if (key.toUpperCase() === 'PATH') delete skipPath[key];
  skipPath.Path = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  app = await electron.launch({ ...(executablePath ? { executablePath, args: [] } : { args: ['.'] }), env: skipPath });
  const page = await app.firstWindow();
  await page.waitForFunction(() => Boolean(window.jinggong));
  const result = await page.evaluate(async () => {
    const api = window.jinggong;
    const initial = await api.bootstrap();
    const sdk = await api.checkRuntime('antigravity_sdk');
    const cli = await api.checkRuntime('antigravity_cli');
    await api.saveAntigravitySettings({ antigravity_sdk: false });
    const disabled = await api.checkRuntime('antigravity_sdk');
    const provider = await api.saveModelProvider({
      name: 'Antigravity 路由验收',
      baseUrl: 'https://fixture.invalid/v1',
      models: ['gpt-5.5', 'relay-alias', 'claude-sonnet-4'],
      modelCatalog: [{ id: 'gpt-5.5', name: 'GPT' }, { id: 'relay-alias', name: 'Gemini 测试模型' }, { id: 'claude-sonnet-4', name: 'Claude' }],
      apiKey: 'synthetic-desktop-runtime-key',
    });
    const session = await api.createSession({ runtimeKind: 'codex', alias: 'Runtime 自动匹配验收' });
    const gemini = await api.configureSession(session.id, { providerId: provider.id, model: 'relay-alias' });
    await api.saveAntigravitySettings({ antigravity_sdk: true });
    const claude = await api.configureSession(session.id, { providerId: provider.id, model: 'claude-sonnet-4' });
    const codex = await api.configureSession(session.id, { providerId: provider.id, model: 'gpt-5.5' });
    const restored = await api.configureSession(session.id, { providerId: provider.id, model: 'relay-alias' });
    const final = await api.bootstrap();
    return { disabled, sdk, cli, initialFlags: initial.settings.antigravity, initialRuntime: initial.settings.runtimeKind, finalRuntime: final.settings.runtimeKind, sessionId: restored.id, kinds: [session, gemini, claude, codex].map(item => item.runtimeKind), flags: final.settings.antigravity };
  });
  assert.equal(result.disabled.compatible, false);
  assert.equal(result.cli.compatible, false);
  assert.match(result.cli.detail, /AGY_CLI_NOT_FOUND/);
  assert.equal(result.sdk.compatible, true, result.sdk.detail);
  assert.equal(result.sdk.version, '0.1.24');
  assert.equal(result.initialRuntime, 'codex');
  assert.equal(result.finalRuntime, 'codex');
  assert.deepEqual(result.kinds, ['codex', 'antigravity_sdk', 'claude_agent_sdk', 'codex']);
  assert.deepEqual(result.initialFlags, { antigravity_sdk: true, antigravity_cli: true });
  assert.deepEqual(result.flags, { antigravity_sdk: true, antigravity_cli: true });
  await page.reload();
  await page.getByText('Runtime 自动匹配验收', { exact: true }).first().click();
  const picker = page.getByRole('combobox', { name: '当前会话运行时' });
  await expect(picker).toHaveValue('antigravity_sdk');
  await expect(picker.locator('option[value="antigravity_cli"]')).toHaveCount(1);
  await picker.selectOption('antigravity_cli');
  await expect(picker).toHaveValue('antigravity_cli');
  await picker.selectOption('claude_agent_sdk');
  await expect(picker).toHaveValue('claude_agent_sdk');
  await picker.selectOption('codex');
  await expect(picker).toHaveValue('codex');
  await picker.selectOption('antigravity_sdk');
  await expect(picker).toHaveValue('antigravity_sdk');
  console.log(`Windows Electron 回归通过 · ${await app.evaluate(({ app }) => app.getVersion())} · Gemini 自动匹配、切换和安装资源探针`);
} finally {
  await app?.close();
  await rm(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
