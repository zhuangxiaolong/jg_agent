import { app, dialog } from 'electron';
import { z } from 'zod';
import { importDocumentFile, SUPPORTED_DOCUMENT_TEXT_EXTENSIONS } from '../../../../../packages/knowledge/src';
import { parsePolicy } from '../../../../../packages/policy/src';
import { documentImportSchema, idSchema, providerSchema } from '../security';
import { listSystemFonts } from '../system-fonts';
import type { MainIpcContext } from './context';

export function registerSettingsIpc(ctx: MainIpcContext): void {
  const { handle, getWindow, store, settings, runtimes, assertIdle, getUpdateStatus, isUpdaterEnabled, publishUpdate, configureUpdaterMode, setUpdateFeedUrl } = ctx;

  handle('provider:save', async (value: unknown) => {
    assertIdle();
    const input = providerSchema.parse(value);
    const profile = settings.saveProfile({ baseUrl: input.baseUrl, apiKey: input.apiKey, id: 'legacy-default', name: '默认中转站', models: [input.model] });
    const provider = { baseUrl: profile.baseUrl, model: input.model, hasKey: profile.hasKey };
    store.saveProvider(provider);
    for (const session of store.listSessions().filter(item => !item.providerId && !item.model)) {
      store.saveSession({ ...session, providerId: profile.id, model: input.model });
    }
    await runtimes.closeAll();
    return provider;
  });
  handle('settings:get', (modeValue?: unknown) => settings.snapshot(getUpdateStatus(), modeValue === undefined ? 'development' : z.enum(['delivery', 'development']).parse(modeValue)));
  handle('settings:runtime', (value: unknown) => settings.saveRuntimeKind(z.enum(['codex', 'claude_agent_sdk']).parse(value)));
  handle('settings:runtime-access', (value: unknown) => store.setRuntimeAccess(z.enum(['full', 'confirm']).parse(value)));
  handle('settings:system-fonts', () => listSystemFonts());
  handle('settings:preferences', (value: unknown) => {
    const next = settings.savePreferences(value);
    if (process.platform === 'win32') app.setLoginItemSettings({ openAtLogin: next.startWithWindows !== false, args: ['--hidden'] });
    configureUpdaterMode(next.updateMode);
    return next;
  });
  handle('settings:layout', (value: unknown) => settings.saveLayout(value));
  handle('settings:update-url', (value: unknown) => {
    if (['checking', 'downloading', 'downloaded'].includes(getUpdateStatus().state)) throw new Error('请等待当前更新结束后再修改更新地址');
    const url = settings.saveUpdateUrl(value);
    if (isUpdaterEnabled()) {
      setUpdateFeedUrl(url);
      publishUpdate({ state: 'idle', message: '更新地址已保存' });
    }
    return url;
  });
  handle('settings:provider-save', (value: unknown) => {
    const profile = settings.saveProfile(value);
    for (const session of store.listSessions().filter(item => !item.providerId && !item.model)) {
      store.saveSession({ ...session, providerId: profile.id, model: profile.defaultModel || profile.models[0], ...(profile.defaultReasoningEffort ? { reasoningEffort: profile.defaultReasoningEffort } : {}) });
    }
    return profile;
  });
  handle('settings:model-routing-save', (value: unknown) => settings.saveModelRouting(value));
  handle('settings:session-model-defaults-save', (value: unknown) => settings.saveSessionModelDefaults(value));
  handle('settings:provider-models', (value: unknown) => settings.fetchProviderModels(value));
  handle('settings:provider-key', (value: unknown) => settings.revealModelProviderApiKey(value));
  handle('settings:provider-delete', (value: unknown) => settings.deleteProfile(value));
  handle('settings:jira', (value: unknown) => settings.saveJira(value));
  handle('settings:jira-password', (value: unknown) => settings.revealJiraPassword(value));
  handle('settings:claude-credential', (value: unknown) => settings.saveClaudeCredential(value));
  handle('settings:claude-runtime', (value: unknown) => settings.saveClaudeRuntime(value));
  handle('settings:claude-credential-clear', () => settings.clearClaudeCredential());
  handle('settings:wecom-target', (value: unknown) => settings.saveWeComTarget(value));
  handle('settings:wecom-target-delete', (value: unknown) => settings.deleteWeComTarget(value));
  handle('settings:requirement-save', (value: unknown) => settings.saveRequirement(value));
  handle('settings:memory-save', (value: unknown) => settings.saveMemory(value));
  handle('settings:memory-delete', (value: unknown) => settings.deleteMemory(value));
  handle('settings:memory-status', (value: unknown, status: unknown) => settings.setMemoryStatus(value, status));
  handle('settings:memory-settings-save', (value: unknown) => {
    const saved = settings.saveMemorySettings(value);
    ctx.onMemorySettingsChanged?.();
    return saved;
  });
  handle('settings:codex-memory-sync', () => {
    if (!ctx.syncCodexMemories) return { skipped: true, added: 0, updated: 0, unchanged: 0, skippedSensitive: 0, totalSynced: 0 };
    return ctx.syncCodexMemories();
  });
  handle('settings:auto-learning-scan', async () => {
    if (!ctx.runAutoLearningScan) return { scannedCount: 0, memoriesSaved: 0, skillsPublished: 0, skippedReason: 'unavailable' };
    return ctx.runAutoLearningScan();
  });
  handle('settings:document-import', async (value: unknown) => {
    assertIdle();
    const input = documentImportSchema.parse(value);
    if (store.listDocuments().length >= 100) throw new Error('资料最多保存 100 份，请先整理现有资料');
    const selected = await dialog.showOpenDialog(getWindow(), { title: input.kind === 'dictionary' ? '上传数据字典' : '上传强制开发要求', properties: ['openFile'], filters: [{ name: '支持的资料', extensions: SUPPORTED_DOCUMENT_TEXT_EXTENSIONS.map(extension => extension.slice(1)) }] });
    if (selected.canceled) return null;
    const document = await importDocumentFile(selected.filePaths[0], input.kind, input.system);
    assertIdle();
    settings.assertCleanText(document.name);
    if (document.kind === 'requirement') parsePolicy(document);
    store.saveDocument(document);
    return document;
  });
  handle('settings:document-delete', (value: unknown) => {
    assertIdle();
    store.deleteDocument(idSchema.parse(value));
  });
  handle('settings:document-enabled', (value: unknown, enabled: unknown) => {
    assertIdle();
    const id = idSchema.parse(value);
    if (typeof enabled !== 'boolean') throw new Error('无效启用状态');
    store.setDocumentEnabled(id, enabled);
  });
}
