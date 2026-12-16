import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { LocalStore } from '../packages/storage/src';
import { SettingsService } from '../apps/desktop/src/main/settings';
import type { CredentialStore } from '../apps/desktop/src/main/credentials';
import type { Session } from '../packages/domain/src';

const session: Session = { id: 'defaults-session', title: '合成会话', workspacePath: 'C:/synthetic/session', createdAt: '2026-11-13T00:00:00Z', status: 'idle', runtimeKind: 'jinggong', providerId: 'provider-a', model: 'model-a', reasoningEffort: 'high' };

test('成功保存的模型偏好与会话同事务持久化，普通写入和 Runtime 默认互不覆盖', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jinggong-session-defaults-'));
  const filename = join(root, 'test.db');
  let store = await LocalStore.open(filename);
  try {
    store.saveRuntimeKind('codex');
    assert.equal(store.getSessionModelDefaults(), undefined);
    store.saveSession(session);
    assert.equal(store.getSessionModelDefaults(), undefined);
    store.saveSession(session, { rememberModelDefaults: true });
    assert.deepEqual(store.getSessionModelDefaults(), { providerId: 'provider-a', model: 'model-a', reasoningEffort: 'high' });
    store.saveSession({ ...session, status: 'completed', model: 'model-b', runtimeKind: 'claude_agent_sdk' });
    assert.deepEqual(store.getSessionModelDefaults(), { providerId: 'provider-a', model: 'model-a', reasoningEffort: 'high' });
    assert.equal(store.getRuntimeKind(), 'codex');
    store.close(); store = await LocalStore.open(filename);
    assert.deepEqual(store.getSessionModelDefaults(), { providerId: 'provider-a', model: 'model-a', reasoningEffort: 'high' });
    store.saveSession({ ...session, reasoningEffort: undefined }, { rememberModelDefaults: true });
    store.close(); store = await LocalStore.open(filename);
    assert.deepEqual(store.getSessionModelDefaults(), { providerId: 'provider-a', model: 'model-a' });
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test('校验或数据库写入失败不改会话及上次模型默认值', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jinggong-session-default-failure-'));
  const filename = join(root, 'test.db');
  let store = await LocalStore.open(filename);
  try {
    store.saveSession(session, { rememberModelDefaults: true });
    const before = store.getSessionModelDefaults();
    assert.throws(() => store.saveSession({ ...session, model: 'invalid model' }, { rememberModelDefaults: true }), /默认模型配置无效/);
    assert.throws(() => store.saveSession({ ...session, projectId: 'not-registered', model: 'model-b', reasoningEffort: 'low' }, { rememberModelDefaults: true }), /FOREIGN KEY/);
    assert.deepEqual(store.getSession(session.id), { ...session, workMode: 'development', delegationMode: 'off' });
    assert.deepEqual(store.getSessionModelDefaults(), before);
    store.close(); store = await LocalStore.open(filename);
    assert.deepEqual(store.getSessionModelDefaults(), before);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test('旧库不推断未保存偏好，损坏的模型默认值保守忽略', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jinggong-session-default-legacy-'));
  const filename = join(root, 'test.db');
  let store = await LocalStore.open(filename);
  try {
    store.saveSession(session); store.close();
    const database = new DatabaseSync(filename);
    database.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run('session-model-defaults', JSON.stringify({ providerId: 'provider-a', model: 'model-a', reasoningEffort: 'invalid' }));
    database.close();
    store = await LocalStore.open(filename);
    assert.equal(store.getSessionModelDefaults(), undefined);
    assert.deepEqual(store.getSession(session.id), { ...session, workMode: 'development', delegationMode: 'off' });
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test('支持直接保存与清空默认模型和推理强度，并拒绝非法配置', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jinggong-session-default-direct-'));
  const filename = join(root, 'test.db');
  let store = await LocalStore.open(filename);
  try {
    assert.deepEqual(
      store.saveSessionModelDefaults({ providerId: 'provider-a', model: 'gpt-5.4', reasoningEffort: 'medium' }),
      { providerId: 'provider-a', model: 'gpt-5.4', reasoningEffort: 'medium' }
    );
    store.close(); store = await LocalStore.open(filename);
    assert.deepEqual(store.getSessionModelDefaults(), { providerId: 'provider-a', model: 'gpt-5.4', reasoningEffort: 'medium' });

    assert.deepEqual(
      store.saveSessionModelDefaults({ providerId: 'provider-a', model: 'gpt-5.4-mini' }),
      { providerId: 'provider-a', model: 'gpt-5.4-mini' }
    );
    assert.throws(() => store.saveSessionModelDefaults({ providerId: 'bad id!', model: 'gpt-5.4' }), /默认模型与推理配置无效/);
    assert.equal(store.saveSessionModelDefaults(undefined), undefined);
    assert.equal(store.getSessionModelDefaults(), undefined);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test('全局中转站设置可保存默认模型与推理强度，并在模型移除或删除中转站后自动清理', async t => {
  const root = await mkdtemp(join(tmpdir(), 'jinggong-settings-model-defaults-'));
  const store = await LocalStore.open(join(root, 'test.db'));
  try {
    const settings = new SettingsService(store, root, () => undefined);
    const secrets = new Map<string, string>();
    t.mock.method(settings, 'credential', (id: string) => ({
      get hasKey() { return secrets.has(id); },
      read: () => secrets.get(id),
      save: (key: string) => { secrets.set(id, key); },
      delete: () => { secrets.delete(id); },
    }) as CredentialStore);

    const primary = settings.saveProfile({
      name: '主中转站',
      baseUrl: 'https://primary.example.invalid/v1',
      apiKey: 'sk-primary-secret-123456',
      models: ['gpt-5.4', 'gpt-5.4-mini'],
    });
    const backup = settings.saveProfile({
      name: '备用中转站',
      baseUrl: 'https://backup.example.invalid/v1',
      apiKey: 'sk-backup-secret-123456',
      models: ['claude-sonnet-4-5', 'gemini-2.5-pro'],
    });

    assert.equal(settings.snapshot().sessionModelDefaults, undefined);
    assert.equal(settings.defaultProvider().model, 'gpt-5.4');

    const saved = settings.saveSessionModelDefaults({
      providerId: backup.id,
      model: 'gemini-2.5-pro',
      reasoningEffort: 'high',
    });
    assert.deepEqual(saved, { providerId: backup.id, model: 'gemini-2.5-pro', reasoningEffort: 'high' });
    assert.deepEqual(settings.snapshot().sessionModelDefaults, saved);
    assert.deepEqual(settings.defaultProvider(), {
      baseUrl: 'https://backup.example.invalid/v1',
      model: 'gemini-2.5-pro',
      hasKey: true,
    });

    assert.throws(() => settings.saveSessionModelDefaults({ providerId: '99999999-9999-4999-8999-999999999999', model: 'gpt-5.4' }), /模型中转站不存在/);
    assert.throws(() => settings.saveSessionModelDefaults({ providerId: backup.id, model: 'gpt-5.4' }), /所选模型不在该中转站的模型列表中/);

    // 编辑中转站移除默认模型后，自动清理失效默认配置并回退到首个中转站。
    settings.saveProfile({
      id: backup.id,
      name: '备用中转站',
      baseUrl: 'https://backup.example.invalid/v1',
      models: ['claude-sonnet-4-5'],
    });
    assert.equal(settings.snapshot().sessionModelDefaults, undefined);
    assert.equal(settings.defaultProvider().baseUrl, primary.baseUrl);

    // 重新设置后删除对应中转站，默认配置也会被清理。
    settings.saveSessionModelDefaults({ providerId: backup.id, model: 'claude-sonnet-4-5' });
    assert.deepEqual(settings.snapshot().sessionModelDefaults, { providerId: backup.id, model: 'claude-sonnet-4-5' });
    settings.deleteProfile(backup.id);
    assert.equal(settings.snapshot().sessionModelDefaults, undefined);
    assert.equal(settings.defaultProvider().baseUrl, primary.baseUrl);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});
