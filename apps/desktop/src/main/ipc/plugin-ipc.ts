import { dialog } from 'electron';
import { z } from 'zod';
import { idSchema, pluginIdentifierSchema } from '../security';
import type { MainIpcContext } from './context';

const profileKeySchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const mcpCredentialRefSchema = z.string().regex(/^(env|header):[A-Za-z_][A-Za-z0-9_.-]{0,127}$/);

export function registerPluginIpc(ctx: MainIpcContext): void {
  const { handle, getWindow, assertIdle, pluginManager, sessionById } = ctx;

  handle('plugin:select-path', async (value: unknown) => {
    const sourceType = z.enum(['zip', 'folder']).parse(value);
    const selected = await dialog.showOpenDialog(getWindow(), sourceType === 'zip'
      ? { title: '选择 Codex 插件 ZIP', properties: ['openFile'], filters: [{ name: 'ZIP 插件包', extensions: ['zip'] }] }
      : { title: '选择 Codex 插件目录', properties: ['openDirectory'] });
    return selected.canceled ? null : selected.filePaths[0] ?? null;
  });
  handle('plugin:import', async (value: unknown) => {
    assertIdle();
    const input = z.object({ path: z.string().trim().min(1).max(4000), sourceType: z.enum(['zip', 'folder']) }).strict().parse(value);
    return pluginManager.importPlugin(input);
  });
  handle('plugin:import-codex', async () => {
    assertIdle();
    return pluginManager.importCodexPlugins();
  });
  handle('plugin:list', () => pluginManager.listPlugins());
  handle('plugin:detail', (value: unknown) => pluginManager.getPluginDetail(pluginIdentifierSchema.parse(value)));
  handle('plugin:validate', async (value: unknown) => pluginManager.validatePlugin(pluginIdentifierSchema.parse(value)));
  handle('plugin:trust', async (value: unknown, scopeValue: unknown) => {
    assertIdle();
    return pluginManager.trustPlugin(pluginIdentifierSchema.parse(value), z.enum(['install', 'execute_mcp']).parse(scopeValue));
  });
  handle('plugin:install', async (value: unknown, profileValue: unknown) => {
    assertIdle();
    return pluginManager.installForCodex(pluginIdentifierSchema.parse(value), profileKeySchema.parse(profileValue));
  });
  handle('plugin:uninstall', async (value: unknown, profileValue: unknown) => {
    assertIdle();
    return pluginManager.uninstallFromCodex(pluginIdentifierSchema.parse(value), profileKeySchema.parse(profileValue));
  });
  handle('plugin:enable', async (value: unknown, enabledValue: unknown) => {
    assertIdle();
    if (typeof enabledValue !== 'boolean') throw new Error('插件启用状态无效');
    return pluginManager.enablePlugin(pluginIdentifierSchema.parse(value), enabledValue);
  });
  handle('plugin:skills', (value?: unknown) => pluginManager.listSkills(value === undefined ? undefined : pluginIdentifierSchema.parse(value)));
  handle('plugin:skill-scopes', () => pluginManager.listSkillScopes());
  handle('plugin:skill-scope-set', (value: unknown) => {
    const input = z.object({ skillId: pluginIdentifierSchema, scope: z.enum(['disabled', 'global', 'project']), projectId: idSchema.optional() }).strict().parse(value);
    return pluginManager.setSkillScope(input);
  });
  handle('plugin:skill-events', (value?: unknown) => pluginManager.listSkillUsageEvents(value === undefined ? 100 : z.number().int().min(1).max(500).parse(value)));
  handle('plugin:skill-preview', (value: unknown) => pluginManager.previewSkill(pluginIdentifierSchema.parse(value)));
  handle('plugin:skill-delete', (value: unknown) => pluginManager.deleteSkill(pluginIdentifierSchema.parse(value)));
  handle('plugin:mcp-list', (value?: unknown) => pluginManager.listMcpServers(value === undefined ? undefined : pluginIdentifierSchema.parse(value)));
  handle('plugin:mcp-enable', async (value: unknown, enabledValue: unknown) => {
    assertIdle();
    if (typeof enabledValue !== 'boolean') throw new Error('MCP Server 启用状态无效');
    return pluginManager.setMcpServerEnabled(pluginIdentifierSchema.parse(value), enabledValue);
  });
  handle('plugin:mcp-credential-save', async (value: unknown) => {
    assertIdle();
    const input = z.object({ serverId: pluginIdentifierSchema, reference: mcpCredentialRefSchema, secret: z.string().min(1).max(16384) }).strict().parse(value);
    return pluginManager.saveMcpCredential(input.serverId, input.reference, input.secret);
  });
  handle('plugin:mcp-credential-clear', async (value: unknown) => {
    assertIdle();
    const input = z.object({ serverId: pluginIdentifierSchema, reference: mcpCredentialRefSchema }).strict().parse(value);
    return pluginManager.clearMcpCredential(input.serverId, input.reference);
  });
  handle('plugin:mcp-test', async (value: unknown) => {
    assertIdle();
    return pluginManager.testMcpServer(pluginIdentifierSchema.parse(value));
  });
  handle('plugin:session-snapshot', (value: unknown) => {
    const session = sessionById(value);
    return pluginManager.getSessionPluginSnapshot(session.id);
  });
  handle('plugin:session-selection', async (value: unknown) => {
    assertIdle();
    const input = z.object({ sessionId: idSchema.optional(), profileId: profileKeySchema, pluginIds: z.array(pluginIdentifierSchema).max(100), skillIds: z.array(pluginIdentifierSchema).max(2000) }).strict().parse(value);
    return pluginManager.updateSessionPluginSelection(input);
  });
  handle('plugin:sync', async (value: unknown) => {
    assertIdle();
    return pluginManager.syncCodexProfile(profileKeySchema.parse(value));
  });
}
