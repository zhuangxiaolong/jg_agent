import type {
  PluginAuditRecord,
  PluginMcpServerRecord,
  PluginRecord,
  PluginSkillRecord,
  PluginVersionRecord,
  RuntimePluginBindingRecord,
  Session,
  SessionPluginSnapshot,
} from '../../../domain/src/index';
import type { SqlValue, StorageDb } from '../db';
import {
  pluginId,
  pluginTimestamp,
  safePluginAudit,
  safePluginMcpServer,
  safePluginRecord,
  safePluginSkill,
  safePluginVersion,
  safeRuntimePluginBinding,
  safeSnapshot,
} from '../validators';

export class PluginRepository {
  constructor(private readonly db: StorageDb) {}

  listPlugins(): PluginRecord[] {
    return this.db.rows<PluginRecord>('SELECT value FROM plugins ORDER BY updated_at DESC, rowid DESC');
  }

  getPlugin(id: string): PluginRecord | undefined {
    return this.db.rows<PluginRecord>('SELECT value FROM plugins WHERE id = ?', [pluginId(id, '插件')])[0];
  }

  savePlugin(record: PluginRecord): void {
    const value = safePluginRecord(record);
    this.db.transaction(() => this.db.run('INSERT INTO plugins(id, name, version, status, trust_status, enabled, content_hash, created_at, updated_at, value) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, version=excluded.version, status=excluded.status, trust_status=excluded.trust_status, enabled=excluded.enabled, content_hash=excluded.content_hash, updated_at=excluded.updated_at, value=excluded.value', [value.id, value.name, value.version, value.status, value.trustStatus, value.enabled ? 1 : 0, value.contentHash, value.createdAt, value.updatedAt, JSON.stringify(value)]));
  }

  deletePlugin(id: string): void {
    const safeId = pluginId(id, '插件');
    if (!this.getPlugin(safeId)) throw new Error('插件不存在');
    this.db.transaction(() => this.db.run('DELETE FROM plugins WHERE id = ?', [safeId]));
  }

  listPluginVersions(pluginIdValue: string): PluginVersionRecord[] {
    return this.db.rows<PluginVersionRecord>('SELECT value FROM plugin_versions WHERE plugin_id = ? ORDER BY installed_at DESC, rowid DESC', [pluginId(pluginIdValue, '插件')]);
  }

  savePluginVersion(record: PluginVersionRecord): void {
    const value = safePluginVersion(record);
    if (!this.getPlugin(value.pluginId)) throw new Error('插件不存在');
    this.db.transaction(() => {
      if (value.isActive) {
        for (const previous of this.listPluginVersions(value.pluginId)) {
          if (previous.isActive && previous.id !== value.id) {
            const inactive = { ...previous, isActive: false };
            this.db.run('UPDATE plugin_versions SET is_active = 0, value = ? WHERE id = ?', [JSON.stringify(inactive), previous.id]);
          }
        }
      }
      this.db.run('INSERT INTO plugin_versions(id, plugin_id, version, installed_at, is_active, value) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET version=excluded.version, installed_at=excluded.installed_at, is_active=excluded.is_active, value=excluded.value', [value.id, value.pluginId, value.version, value.installedAt, value.isActive ? 1 : 0, JSON.stringify(value)]);
    });
  }

  deletePluginVersion(id: string): void {
    this.db.transaction(() => this.db.run('DELETE FROM plugin_versions WHERE id = ?', [pluginId(id, '插件版本')]));
  }

  listPluginSkills(pluginIdValue?: string): PluginSkillRecord[] {
    const params: SqlValue[] = pluginIdValue === undefined ? [] : [pluginId(pluginIdValue, '插件')];
    return this.db.rows<PluginSkillRecord>(pluginIdValue === undefined ? 'SELECT value FROM plugin_skills ORDER BY name, rowid' : 'SELECT value FROM plugin_skills WHERE plugin_id = ? ORDER BY name, rowid', params);
  }

  getPluginSkill(id: string): PluginSkillRecord | undefined {
    return this.db.rows<PluginSkillRecord>('SELECT value FROM plugin_skills WHERE id = ?', [pluginId(id, 'Skill')])[0];
  }

  savePluginSkill(record: PluginSkillRecord): void {
    const value = safePluginSkill(record);
    if (!this.getPlugin(value.pluginId)) throw new Error('插件不存在');
    this.db.transaction(() => this.db.run('INSERT INTO plugin_skills(id, plugin_id, name, enabled, value) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, enabled=excluded.enabled, value=excluded.value', [value.id, value.pluginId, value.name, value.enabled ? 1 : 0, JSON.stringify(value)]));
  }

  deletePluginSkill(id: string): void {
    this.db.transaction(() => this.db.run('DELETE FROM plugin_skills WHERE id = ?', [pluginId(id, 'Skill')]));
  }

  listPluginMcpServers(pluginIdValue?: string): PluginMcpServerRecord[] {
    const params: SqlValue[] = pluginIdValue === undefined ? [] : [pluginId(pluginIdValue, '插件')];
    return this.db.rows<PluginMcpServerRecord>(pluginIdValue === undefined ? 'SELECT value FROM plugin_mcp_servers ORDER BY server_name, rowid' : 'SELECT value FROM plugin_mcp_servers WHERE plugin_id = ? ORDER BY server_name, rowid', params);
  }

  getPluginMcpServer(id: string): PluginMcpServerRecord | undefined {
    return this.db.rows<PluginMcpServerRecord>('SELECT value FROM plugin_mcp_servers WHERE id = ?', [pluginId(id, 'MCP Server')])[0];
  }

  savePluginMcpServer(record: PluginMcpServerRecord): void {
    const value = safePluginMcpServer(record);
    if (!this.getPlugin(value.pluginId)) throw new Error('插件不存在');
    this.db.transaction(() => this.db.run('INSERT INTO plugin_mcp_servers(id, plugin_id, server_name, transport, enabled, health_status, value) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET server_name=excluded.server_name, transport=excluded.transport, enabled=excluded.enabled, health_status=excluded.health_status, value=excluded.value', [value.id, value.pluginId, value.serverName, value.transport, value.enabled ? 1 : 0, value.healthStatus, JSON.stringify(value)]));
  }

  deletePluginMcpServer(id: string): void {
    this.db.transaction(() => this.db.run('DELETE FROM plugin_mcp_servers WHERE id = ?', [pluginId(id, 'MCP Server')]));
  }

  listRuntimePluginBindings(pluginIdValue?: string): RuntimePluginBindingRecord[] {
    const params: SqlValue[] = pluginIdValue === undefined ? [] : [pluginId(pluginIdValue, '插件')];
    return this.db.rows<RuntimePluginBindingRecord>(pluginIdValue === undefined ? 'SELECT value FROM runtime_plugin_bindings ORDER BY profile_id, rowid' : 'SELECT value FROM runtime_plugin_bindings WHERE plugin_id = ? ORDER BY profile_id, rowid', params);
  }

  getRuntimePluginBinding(id: string): RuntimePluginBindingRecord | undefined {
    return this.db.rows<RuntimePluginBindingRecord>('SELECT value FROM runtime_plugin_bindings WHERE id = ?', [pluginId(id, 'Runtime 绑定')])[0];
  }

  saveRuntimePluginBinding(record: RuntimePluginBindingRecord): void {
    const value = safeRuntimePluginBinding(record);
    if (!this.getPlugin(value.pluginId)) throw new Error('插件不存在');
    this.db.transaction(() => this.db.run('INSERT INTO runtime_plugin_bindings(id, plugin_id, runtime_kind, profile_id, install_state, value) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(plugin_id, runtime_kind, profile_id) DO UPDATE SET id=excluded.id, install_state=excluded.install_state, value=excluded.value', [value.id, value.pluginId, value.runtimeKind, value.profileId, value.installState, JSON.stringify(value)]));
  }

  deleteRuntimePluginBinding(id: string): void {
    this.db.transaction(() => this.db.run('DELETE FROM runtime_plugin_bindings WHERE id = ?', [pluginId(id, 'Runtime 绑定')]));
  }

  getSessionPluginSnapshot(sessionId: string): SessionPluginSnapshot | undefined {
    return this.db.rows<SessionPluginSnapshot>('SELECT value FROM session_plugin_snapshots WHERE session_id = ?', [pluginId(sessionId, '会话')])[0];
  }

  saveSessionPluginSnapshot(snapshot: SessionPluginSnapshot): void {
    const value = safeSnapshot(snapshot);
    if (!this.db.rows<Session>('SELECT value FROM sessions WHERE id = ?', [value.sessionId]).length) throw new Error('会话不存在');
    this.db.transaction(() => this.db.run('INSERT INTO session_plugin_snapshots(session_id, profile_id, created_at, value) VALUES (?, ?, ?, ?)', [value.sessionId, value.profileId, value.createdAt, JSON.stringify(value)]));
  }

  deleteSessionPluginSnapshot(sessionId: string): void {
    this.db.transaction(() => this.db.run('DELETE FROM session_plugin_snapshots WHERE session_id = ?', [pluginId(sessionId, '会话')]));
  }

  appendPluginAudit(record: PluginAuditRecord): void {
    const value = safePluginAudit(record);
    this.db.transaction(() => this.db.run('INSERT INTO plugin_audit_logs(id, action, plugin_id, runtime_kind, result, created_at, value) VALUES (?, ?, ?, ?, ?, ?, ?)', [value.id, value.action, value.pluginId ?? null, value.runtimeKind ?? null, value.result, value.createdAt, JSON.stringify(value)]));
  }

  listPluginAudits(options: { pluginId?: string; limit?: number } = {}): PluginAuditRecord[] {
    const limit = options.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('插件审计条数无效');
    if (options.pluginId !== undefined) return this.db.rows<PluginAuditRecord>('SELECT value FROM plugin_audit_logs WHERE plugin_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?', [pluginId(options.pluginId, '插件'), limit]);
    return this.db.rows<PluginAuditRecord>('SELECT value FROM plugin_audit_logs ORDER BY created_at DESC, rowid DESC LIMIT ?', [limit]);
  }

  deletePluginAuditsBefore(cutoffIso: string): number {
    const cutoff = pluginTimestamp(cutoffIso, '插件审计清理');
    let deleted = 0;
    this.db.transaction(() => {
      this.db.run('DELETE FROM plugin_audit_logs WHERE created_at < ?', [cutoff]);
      deleted = this.db.getRowsModified();
    });
    return deleted;
  }
}
