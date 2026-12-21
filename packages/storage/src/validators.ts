import { isAbsolute, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { RUNTIME_KINDS } from '../../domain/src';
import type {
  JiraAttachment,
  JiraIssue,
  PluginAuditAction,
  PluginAuditRecord,
  PluginMcpConfigRedacted,
  PluginMcpServerRecord,
  PluginRecord,
  PluginSkillRecord,
  PluginVersionRecord,
  RuntimeApproval,
  RuntimePluginBindingRecord,
  Session,
  SessionPluginSnapshot,
  SkillScopeRecord,
  SkillUsageEvent,
} from '../../domain/src/index';
import type { WeComDeliveryRecord } from '../../wecom-notification/src/desktop-service';

export const EMPTY_TASK_EVENT_HASH = '0'.repeat(64);
export const LEGACY_PROVIDER_ID = 'legacy-default';
const ANTIGRAVITY_ALWAYS_ALLOWED_TOOLS = new Set(['write_project_file', 'delete_project_file', 'execute_command', 'browser_action']);

export function antigravityToolApprovalKey(workspacePath: string, toolName: string): string {
  if (!isAbsolute(workspacePath) || !ANTIGRAVITY_ALWAYS_ALLOWED_TOOLS.has(toolName)) throw new Error('Antigravity 工作区工具授权参数无效');
  const normalizedPath = resolve(workspacePath);
  const workspaceIdentity = process.platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath;
  const digest = createHash('sha256').update(workspaceIdentity + '\0' + toolName).digest('hex');
  return 'antigravity-tool-approval:' + digest;
}

/** 审批事件可用于本地历史展示；完整工具参数只留在当前进程，不写入 SQLite。 */
export function safeRuntimeApproval(value: RuntimeApproval): RuntimeApproval {
  if (!value || typeof value.requestId !== 'string' || !value.requestId || !['pending', 'allowed', 'rejected', 'expired'].includes(value.state)) throw new Error('Runtime 审批事件无效');
  const rawInput = typeof value.input === 'string' ? value.input : '';
  let fields: string[] = [];
  try {
    const parsed = JSON.parse(rawInput) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      fields = Object.keys(parsed).filter(key => /^[A-Za-z0-9_.-]{1,64}$/.test(key)).slice(0, 32).sort();
    }
  } catch { /* 非 JSON 输入按文本摘要保存。 */ }
  const input = JSON.stringify({ redacted: true, fields, bytes: Buffer.byteLength(rawInput, 'utf8') });
  const toolName = /^[A-Za-z0-9_.-]{1,128}$/.test(value.toolName) ? value.toolName : 'runtime_tool';
  return {
    requestId: value.requestId.slice(0, 128),
    title: toolName,
    toolName,
    input,
    state: value.state,
  };
}

export function normalizeSession(session: Session): Session {
  const value = { ...session } as Session & { mode?: unknown };
  delete value.mode;
  value.workMode ??= 'development';
  if (((value.runtimeKind ?? 'codex') === 'codex' || value.runtimeKind === 'claude_agent_sdk' || value.runtimeKind === 'antigravity_sdk') && !value.delegationMode) value.delegationMode = 'native';
  if (value.runtimeKind !== 'codex' && value.runtimeKind !== 'claude_agent_sdk' && value.runtimeKind !== 'antigravity_sdk') value.delegationMode = value.delegationMode === 'off' ? 'off' : undefined;
  if (value.titleSource !== 'content') value.title = value.title.replace(/ · (?:只读分析|代码开发|隔离开发)$/, ' · 会话');
  return value;
}

const PLUGIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PLUGIN_HASH_PATTERN = /^[a-f0-9]{64}$/i;
const PLUGIN_SECRET_KEY_PATTERN = /(?:secret|password|passwd|token|api[_-]?key|authorization|cookie|webhook(?:url)?|private[_-]?key|client[_-]?secret|\benv\b|headers?)/i;
const PLUGIN_SECRET_VALUE_PATTERN = /(?:\bBearer\s+[A-Za-z0-9._~+/-]{8,}|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|authorization)\s*[:=]\s*["']?[^\s"',;}]{6,}|--?(?:api[_-]?key|token|password|secret|authorization)(?:=|\s+)\S+|qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=)/i;

export function pluginId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !PLUGIN_ID_PATTERN.test(value)) throw new Error(`${label}标识无效`);
  return value;
}

export function pluginText(value: unknown, label: string, maximum: number, allowEmpty = false): string {
  if (typeof value !== 'string' || value.length > maximum || (!allowEmpty && !value.trim()) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value) || PLUGIN_SECRET_VALUE_PATTERN.test(value)) throw new Error(`${label}无效或包含未脱敏凭据，未保存插件数据`);
  return value;
}

export function pluginUrl(value: unknown, label: string): string {
  const text = pluginText(value, label, 2000);
  let url: URL;
  try { url = new URL(text); } catch { throw new Error(`${label}必须为有效 HTTP/HTTPS 地址`); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || [...url.searchParams.keys()].some(key => PLUGIN_SECRET_KEY_PATTERN.test(key))) throw new Error(`${label}不能包含授权凭据或敏感查询参数`);
  return text;
}

export function pluginTimestamp(value: unknown, label: string): string {
  const text = pluginText(value, label, 100);
  if (Number.isNaN(Date.parse(text))) throw new Error(`${label}时间无效`);
  return text;
}

function safePluginAuthor(author: PluginRecord['author']): PluginRecord['author'] {
  if (author === undefined) return undefined;
  if (!author || typeof author !== 'object' || Array.isArray(author)) throw new Error('插件作者元数据无效');
  const value: NonNullable<PluginRecord['author']> = {};
  if (author.name !== undefined) value.name = pluginText(author.name, '插件作者', 200);
  if (author.email !== undefined) value.email = pluginText(author.email, '插件作者邮箱', 320);
  if (author.url !== undefined) value.url = pluginUrl(author.url, '插件作者链接');
  return value;
}

export function safePluginRecord(record: PluginRecord): PluginRecord {
  if (!record || typeof record !== 'object' || !['zip', 'folder', 'local_marketplace'].includes(record.sourceType) || !['portable', 'codex-compat'].includes(record.manifestFormat) || !['imported', 'installed', 'disabled', 'error', 'unavailable'].includes(record.status) || !['untrusted', 'reviewed', 'trusted', 'revoked'].includes(record.trustStatus) || typeof record.enabled !== 'boolean' || !PLUGIN_HASH_PATTERN.test(record.contentHash)) throw new Error('插件记录格式无效');
  if (record.enabled && record.trustStatus !== 'trusted') throw new Error('插件必须先标记为 trusted 才能启用');
  const value: PluginRecord = {
    id: pluginId(record.id, '插件'), name: pluginText(record.name, '插件名称', 128),
    version: pluginText(record.version, '插件版本', 100), description: pluginText(record.description, '插件说明', 4000, true),
    sourceType: record.sourceType, manifestPath: pluginText(record.manifestPath, 'Manifest 路径', 2048),
    installPath: pluginText(record.installPath, '插件安装路径', 2048), manifestFormat: record.manifestFormat,
    contentHash: record.contentHash.toLowerCase(), status: record.status, trustStatus: record.trustStatus,
    enabled: record.enabled, createdAt: pluginTimestamp(record.createdAt, '插件创建'), updatedAt: pluginTimestamp(record.updatedAt, '插件更新')
  };
  if (record.sourcePath !== undefined) value.sourcePath = pluginText(record.sourcePath, '插件来源路径', 2048);
  if (record.author !== undefined) value.author = safePluginAuthor(record.author);
  if (record.origin !== undefined) {
    if (!['external', 'builtin', 'learned'].includes(record.origin)) throw new Error('插件来源标记无效');
    value.origin = record.origin;
  }
  if (record.sourceCandidateId !== undefined) value.sourceCandidateId = pluginId(record.sourceCandidateId, '学习候选');
  if (record.sourceTaskIds !== undefined) {
    if (!Array.isArray(record.sourceTaskIds) || record.sourceTaskIds.length > 100) throw new Error('来源任务数量超出限制');
    value.sourceTaskIds = record.sourceTaskIds.map(id => pluginId(id, '来源任务'));
    if (new Set(value.sourceTaskIds).size !== value.sourceTaskIds.length) throw new Error('来源任务不能重复');
  }
  if (record.createdBy !== undefined) value.createdBy = pluginText(record.createdBy, '发布人', 200);
  if (record.publishedAt !== undefined) value.publishedAt = pluginTimestamp(record.publishedAt, '发布时间');
  if (record.previousVersionPluginId !== undefined) value.previousVersionPluginId = pluginId(record.previousVersionPluginId, '前序插件版本');
  if (record.systemScope !== undefined) {
    if (!Array.isArray(record.systemScope) || !record.systemScope.length || record.systemScope.length > 4 || record.systemScope.some(scope => !['MES5', 'MES6', 'WMS', 'GENERAL'].includes(scope)) || new Set(record.systemScope).size !== record.systemScope.length) throw new Error('插件适用系统范围无效');
    value.systemScope = [...record.systemScope];
  }
  if (value.origin === 'learned' && (!value.sourceCandidateId || !value.sourceTaskIds?.length || !value.publishedAt)) throw new Error('学习插件来源信息不完整');
  return value;
}

export function safePluginVersion(record: PluginVersionRecord): PluginVersionRecord {
  if (!record || typeof record !== 'object' || typeof record.isActive !== 'boolean' || !PLUGIN_HASH_PATTERN.test(record.contentHash)) throw new Error('插件版本记录格式无效');
  return {
    id: pluginId(record.id, '插件版本'), pluginId: pluginId(record.pluginId, '插件'), version: pluginText(record.version, '插件版本', 100),
    installPath: pluginText(record.installPath, '插件版本路径', 2048), contentHash: record.contentHash.toLowerCase(),
    installedAt: pluginTimestamp(record.installedAt, '插件安装'), isActive: record.isActive
  };
}

export function safePluginSkill(record: PluginSkillRecord): PluginSkillRecord {
  if (!record || typeof record !== 'object' || typeof record.enabled !== 'boolean' || !PLUGIN_HASH_PATTERN.test(record.contentHash)) throw new Error('Plugin Skill 记录格式无效');
  const value: PluginSkillRecord = {
    id: pluginId(record.id, 'Skill'), pluginId: pluginId(record.pluginId, '插件'), name: pluginText(record.name, 'Skill 名称', 200),
    description: pluginText(record.description, 'Skill 说明', 4000, true), skillDir: pluginText(record.skillDir, 'Skill 目录', 2048),
    skillFile: pluginText(record.skillFile, 'Skill 文件', 2048), contentHash: record.contentHash.toLowerCase(), enabled: record.enabled
  };
  if (record.metadata !== undefined) {
    if (!record.metadata || typeof record.metadata !== 'object' || Array.isArray(record.metadata)) throw new Error('Skill 元数据无效');
    const metadata: NonNullable<PluginSkillRecord['metadata']> = {};
    if (record.metadata.author !== undefined) metadata.author = pluginText(record.metadata.author, 'Skill 作者', 200);
    if (record.metadata.compatibility !== undefined) metadata.compatibility = pluginText(record.metadata.compatibility, 'Skill 兼容信息', 500);
    if (record.metadata.tags !== undefined) {
      if (!Array.isArray(record.metadata.tags) || record.metadata.tags.length > 50) throw new Error('Skill 标签无效');
      metadata.tags = record.metadata.tags.map(tag => pluginText(tag, 'Skill 标签', 80));
    }
    value.metadata = metadata;
  }
  return value;
}

export function safeSkillScope(record: SkillScopeRecord): SkillScopeRecord {
  if (!record || typeof record !== 'object' || !['disabled', 'global', 'project'].includes(record.scope)) throw new Error('Skill 范围记录无效');
  if (record.scope === 'project' && !record.projectId || record.scope !== 'project' && record.projectId !== undefined) throw new Error('Skill 项目范围无效');
  return {
    skillId: pluginId(record.skillId, 'Skill'), scope: record.scope,
    ...(record.projectId ? { projectId: pluginId(record.projectId, '项目') } : {}),
    updatedAt: pluginTimestamp(record.updatedAt, 'Skill 范围'),
  };
}

export function safeSkillUsageEvent(record: SkillUsageEvent): SkillUsageEvent {
  const eventTypes: SkillUsageEvent['eventType'][] = ['skill.recommended', 'skill.selected', 'skill.load_requested', 'skill.loaded', 'skill.load_failed', 'skill.resource_read', 'skill.skipped'];
  if (!record || typeof record !== 'object' || !eventTypes.includes(record.eventType) || !['jinggong', 'codex', 'claude_agent_sdk', 'antigravity_sdk', 'antigravity_cli'].includes(record.runtimeKind) || !['scope', 'manual', 'automatic'].includes(record.selectionSource) || !PLUGIN_HASH_PATTERN.test(record.pluginHash) || !PLUGIN_HASH_PATTERN.test(record.skillHash)) throw new Error('Skill 使用事件格式无效');
  const detail: NonNullable<SkillUsageEvent['detailRedacted']> = {};
  if (record.detailRedacted !== undefined) {
    if (!record.detailRedacted || typeof record.detailRedacted !== 'object' || Array.isArray(record.detailRedacted) || Object.keys(record.detailRedacted).some(key => !['reason', 'score', 'resourcePath', 'errorCode'].includes(key))) throw new Error('Skill 使用事件明细无效');
    if (record.detailRedacted.reason !== undefined) detail.reason = pluginText(record.detailRedacted.reason, 'Skill 事件原因', 100, true);
    if (record.detailRedacted.score !== undefined) {
      if (!Number.isFinite(record.detailRedacted.score) || record.detailRedacted.score < 0 || record.detailRedacted.score > 10000) throw new Error('Skill 事件分数无效');
      detail.score = record.detailRedacted.score;
    }
    if (record.detailRedacted.resourcePath !== undefined) {
      const resourcePath = pluginText(record.detailRedacted.resourcePath, 'Skill 资源路径', 1024);
      if (resourcePath.includes('\\') || resourcePath.includes(':') || resourcePath.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Skill 事件资源路径无效');
      detail.resourcePath = resourcePath;
    }
    if (record.detailRedacted.errorCode !== undefined) detail.errorCode = pluginText(record.detailRedacted.errorCode, 'Skill 错误代码', 80);
  }
  return {
    id: pluginId(record.id, 'Skill 事件'), sessionId: pluginId(record.sessionId, '会话'), turnId: pluginId(record.turnId, 'Runtime Turn'), skillId: pluginId(record.skillId, 'Skill'), pluginId: pluginId(record.pluginId, '插件'),
    runtimeKind: record.runtimeKind, eventType: record.eventType, pluginVersion: pluginText(record.pluginVersion, '插件版本', 100), pluginHash: record.pluginHash.toLowerCase(), skillHash: record.skillHash.toLowerCase(),
    selectionSource: record.selectionSource, ...(Object.keys(detail).length ? { detailRedacted: detail } : {}), createdAt: pluginTimestamp(record.createdAt, 'Skill 事件'),
  };
}

function safeCredentialRefs(refs: unknown): string[] {
  if (!Array.isArray(refs) || refs.length > 100 || refs.some(ref => typeof ref !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(ref) || PLUGIN_SECRET_VALUE_PATTERN.test(ref))) throw new Error('MCP 凭据引用无效');
  return [...new Set(refs)];
}

function safePluginMcpConfig(config: PluginMcpConfigRedacted): PluginMcpConfigRedacted {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('MCP 脱敏配置无效');
  const keys = Object.keys(config);
  if (config.transport === 'stdio') {
    if (keys.some(key => !['transport', 'command', 'args', 'cwd', 'envVarNames'].includes(key)) || !Array.isArray(config.args) || config.args.length > 128) throw new Error('stdio MCP 配置包含不支持的字段');
    const value: Extract<PluginMcpConfigRedacted, { transport: 'stdio' }> = {
      transport: 'stdio', command: pluginText(config.command, 'MCP 命令', 2048),
      args: config.args.map(arg => pluginText(arg, 'MCP 参数', 2048, true))
    };
    if (config.cwd !== undefined) value.cwd = pluginText(config.cwd, 'MCP 工作目录', 2048);
    if (config.envVarNames !== undefined) {
      if (!Array.isArray(config.envVarNames) || config.envVarNames.length > 100 || config.envVarNames.some(name => typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name))) throw new Error('MCP 环境变量名称无效');
      value.envVarNames = [...new Set(config.envVarNames)];
    }
    return value;
  }
  if (config.transport === 'streamable-http') {
    if (keys.some(key => !['transport', 'url', 'headerNames'].includes(key))) throw new Error('HTTP MCP 配置包含不支持的字段');
    const value: Extract<PluginMcpConfigRedacted, { transport: 'streamable-http' }> = { transport: 'streamable-http', url: pluginUrl(config.url, 'MCP 地址') };
    if (config.headerNames !== undefined) {
      if (!Array.isArray(config.headerNames) || config.headerNames.length > 100 || config.headerNames.some(name => typeof name !== 'string' || !/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/.test(name))) throw new Error('MCP Header 名称无效');
      value.headerNames = [...new Set(config.headerNames)];
    }
    return value;
  }
  throw new Error('MCP 传输类型无效');
}

export function safePluginMcpServer(record: PluginMcpServerRecord): PluginMcpServerRecord {
  if (!record || typeof record !== 'object' || typeof record.enabled !== 'boolean' || !['unknown', 'healthy', 'unhealthy', 'auth-required', 'unavailable'].includes(record.healthStatus) || !['stdio', 'streamable-http'].includes(record.transport)) throw new Error('MCP Server 记录格式无效');
  const configRedacted = safePluginMcpConfig(record.configRedacted);
  if (configRedacted.transport !== record.transport) throw new Error('MCP Server 传输类型与脱敏配置不一致');
  const value: PluginMcpServerRecord = {
    id: pluginId(record.id, 'MCP Server'), pluginId: pluginId(record.pluginId, '插件'),
    serverName: pluginText(record.serverName, 'MCP Server 名称', 200), transport: record.transport,
    configRedacted, credentialRefs: safeCredentialRefs(record.credentialRefs), enabled: record.enabled, healthStatus: record.healthStatus
  };
  if (record.configuredCredentialRefs !== undefined) {
    const configured = safeCredentialRefs(record.configuredCredentialRefs);
    if (configured.some(reference => !value.credentialRefs.includes(reference))) throw new Error('MCP Vault 状态引用不存在于 Server 配置');
    value.configuredCredentialRefs = configured;
  }
  if (record.lastCheckedAt !== undefined) value.lastCheckedAt = pluginTimestamp(record.lastCheckedAt, 'MCP 检查');
  if (record.lastError !== undefined) value.lastError = pluginText(record.lastError, 'MCP 错误', 1000, true);
  return value;
}

export function safeRuntimePluginBinding(record: RuntimePluginBindingRecord): RuntimePluginBindingRecord {
  if (!record || typeof record !== 'object' || !['jinggong', 'codex', 'claude_agent_sdk', 'antigravity_sdk', 'antigravity_cli'].includes(record.runtimeKind) || !['not-installed', 'installed', 'disabled', 'error', 'unavailable'].includes(record.installState)) throw new Error('Runtime 插件绑定格式无效');
  const value: RuntimePluginBindingRecord = {
    id: pluginId(record.id, 'Runtime 绑定'), pluginId: pluginId(record.pluginId, '插件'), runtimeKind: record.runtimeKind,
    profileId: pluginId(record.profileId, 'Runtime Profile'), installState: record.installState
  };
  if (record.nativePluginId !== undefined) value.nativePluginId = pluginText(record.nativePluginId, 'Runtime 插件标识', 256);
  if (record.nativePath !== undefined) value.nativePath = pluginText(record.nativePath, 'Runtime 插件路径', 2048);
  if (record.lastSyncAt !== undefined) value.lastSyncAt = pluginTimestamp(record.lastSyncAt, 'Runtime 同步');
  if (record.lastError !== undefined) value.lastError = pluginText(record.lastError, 'Runtime 错误', 1000, true);
  return value;
}

export function safeSnapshot(snapshot: SessionPluginSnapshot): SessionPluginSnapshot {
  if (!snapshot || typeof snapshot !== 'object' || !['jinggong', 'codex', 'claude_agent_sdk', 'antigravity_sdk', 'antigravity_cli'].includes(snapshot.runtimeKind) || !['session', 'runtime-profile'].includes(snapshot.effectiveScope) || !Number.isSafeInteger(snapshot.profileRevision) || snapshot.profileRevision < 0 || !PLUGIN_HASH_PATTERN.test(snapshot.snapshotHash) || !Array.isArray(snapshot.pluginIds) || !Array.isArray(snapshot.skillIds) || !Array.isArray(snapshot.plugins) || snapshot.plugins.length > 500 || snapshot.pluginIds.length > 500 || snapshot.skillIds.length > 2000) throw new Error('Session Plugin Snapshot 格式无效');
  const ids = (values: unknown[], label: string, maximum: number) => {
    if (values.length > maximum) throw new Error(`${label}数量超出限制`);
    const result = values.map(value => pluginId(value, label));
    if (new Set(result).size !== result.length) throw new Error(`${label}不能重复`);
    return result;
  };
  const plugins = snapshot.plugins.map(entry => {
    if (!entry || typeof entry !== 'object' || !PLUGIN_HASH_PATTERN.test(entry.contentHash) || !Array.isArray(entry.skillIds) || !Array.isArray(entry.skillNames) || !Array.isArray(entry.mcpServerIds) || entry.skillNames.length !== entry.skillIds.length) throw new Error('Session Plugin Snapshot 插件项无效');
    return {
      pluginId: pluginId(entry.pluginId, '插件'), name: pluginText(entry.name, '插件名称', 128), version: pluginText(entry.version, '插件版本', 100),
      contentHash: entry.contentHash.toLowerCase(), skillIds: ids(entry.skillIds, 'Skill', 500),
      skillNames: entry.skillNames.map(name => pluginText(name, 'Skill 名称', 200)), mcpServerIds: ids(entry.mcpServerIds, 'MCP Server', 500)
    };
  });
  if (new Set(plugins.map(entry => entry.pluginId)).size !== plugins.length) throw new Error('Session Plugin Snapshot 插件不能重复');
  let skillEntries: NonNullable<SessionPluginSnapshot['skillEntries']> | undefined;
  if (snapshot.skillEntries !== undefined) {
    if (!Array.isArray(snapshot.skillEntries) || snapshot.skillEntries.length > 2000) throw new Error('Session Skill Snapshot 项无效');
    skillEntries = snapshot.skillEntries.map(entry => {
      if (!entry || typeof entry !== 'object' || !PLUGIN_HASH_PATTERN.test(entry.pluginHash) || !PLUGIN_HASH_PATTERN.test(entry.skillHash) || !['scope', 'manual'].includes(entry.selectionSource) || !['global', 'project'].includes(entry.scope) || entry.scope === 'project' && !entry.projectId || entry.scope === 'global' && entry.projectId !== undefined) throw new Error('Session Skill Snapshot 项无效');
      return { skillId: pluginId(entry.skillId, 'Skill'), pluginId: pluginId(entry.pluginId, '插件'), pluginVersion: pluginText(entry.pluginVersion, '插件版本', 100), pluginHash: entry.pluginHash.toLowerCase(), skillHash: entry.skillHash.toLowerCase(), selectionSource: entry.selectionSource, scope: entry.scope, ...(entry.projectId ? { projectId: pluginId(entry.projectId, '项目') } : {}) };
    });
    if (new Set(skillEntries.map(entry => entry.skillId)).size !== skillEntries.length || JSON.stringify(ids(snapshot.skillIds, 'Skill', 2000).slice().sort()) !== JSON.stringify(skillEntries.map(entry => entry.skillId).slice().sort())) throw new Error('Session Skill Snapshot 与 Skill ID 不一致');
  }
  return {
    sessionId: pluginId(snapshot.sessionId, '会话'), profileId: pluginId(snapshot.profileId, 'Runtime Profile'),
    profileRevision: snapshot.profileRevision, runtimeKind: snapshot.runtimeKind, effectiveScope: snapshot.effectiveScope,
    pluginIds: ids(snapshot.pluginIds, '插件', 500), skillIds: ids(snapshot.skillIds, 'Skill', 2000), plugins, ...(skillEntries ? { skillEntries } : {}),
    snapshotHash: snapshot.snapshotHash.toLowerCase(), createdAt: pluginTimestamp(snapshot.createdAt, 'Session Snapshot')
  };
}

export function safePluginAudit(record: PluginAuditRecord): PluginAuditRecord {
  const actions: PluginAuditAction[] = ['import', 'trust', 'install', 'uninstall', 'enable', 'disable', 'mcp-test', 'mcp-enable', 'mcp-disable', 'mcp-credential-save', 'mcp-credential-clear', 'runtime-sync', 'session-selection', 'skill-scope', 'skill-delete'];
  if (!record || typeof record !== 'object' || !actions.includes(record.action) || !['success', 'failure', 'cancelled'].includes(record.result) || !record.detailRedacted || typeof record.detailRedacted !== 'object' || Array.isArray(record.detailRedacted) || !['jinggong', 'codex', 'claude_agent_sdk', 'antigravity_sdk', 'antigravity_cli', undefined].includes(record.runtimeKind)) throw new Error('插件审计记录格式无效');
  const sanitize = (value: unknown, depth: number): unknown => {
    if (depth > 8) throw new Error('插件审计明细层级超出限制');
    if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') return pluginText(value, '插件审计明细', 4000, true);
    if (Array.isArray(value)) {
      if (value.length > 100) throw new Error('插件审计明细数组超出限制');
      return value.map(item => sanitize(item, depth + 1));
    }
    if (value && typeof value === 'object') {
      const entries = Object.entries(value as Record<string, unknown>);
      if (entries.length > 100) throw new Error('插件审计明细字段超出限制');
      const result: Record<string, unknown> = {};
      for (const [key, item] of entries) {
        if (PLUGIN_SECRET_KEY_PATTERN.test(key)) throw new Error('插件审计明细含有凭据字段，未保存');
        result[pluginText(key, '插件审计字段名', 100)] = sanitize(item, depth + 1);
      }
      return result;
    }
    throw new Error('插件审计明细类型无效');
  };
  const detailRedacted = sanitize(record.detailRedacted, 0) as Record<string, unknown>;
  const safe: PluginAuditRecord = {
    id: pluginId(record.id, '插件审计'), action: record.action,
    actor: pluginText(record.actor, '审计操作者', 200), result: record.result, detailRedacted,
    createdAt: pluginTimestamp(record.createdAt, '插件审计')
  };
  if (record.pluginId !== undefined) safe.pluginId = pluginId(record.pluginId, '插件');
  if (record.runtimeKind !== undefined) safe.runtimeKind = record.runtimeKind;
  if (record.target !== undefined) safe.target = pluginText(record.target, '插件审计目标', 500);
  if (Buffer.byteLength(JSON.stringify(safe), 'utf8') > 64 * 1024) throw new Error('单条插件审计记录不能超过 64 KiB');
  return safe;
}

export function jiraText(value: string, name: string, maximum: number): string {
  if (typeof value !== 'string' || value.length > maximum) throw new Error(`Jira ${name}不是文本或超过 ${maximum} 字符，未保存任务快照。`);
  return value;
}

export function jiraUrl(value: string, name: string): string {
  const text = jiraText(value, name, 2000);
  let url: URL;
  try { url = new URL(text); } catch { throw new Error(`Jira ${name}无效，未保存任务快照。`); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || [...url.searchParams.keys()].some(key => /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|auth|authorization|password|signature|jwt)$/i.test(key))) throw new Error(`Jira ${name}必须是无授权凭据的 HTTP/HTTPS 地址，未保存任务快照。`);
  return text;
}

export function safeWeComDeliveryRecord(record: WeComDeliveryRecord): WeComDeliveryRecord {
  if (!record || typeof record !== 'object' || !/^[a-f0-9-]{36}$/i.test(record.id) || typeof record.idempotencyKey !== 'string' || record.idempotencyKey.length > 600 || !['terminal', 'test', 'manual_retry'].includes(record.kind) || !['sending', 'sent', 'failed'].includes(record.status)) throw new Error('企业微信通知记录格式无效');
  const target = record.targetSnapshot;
  if (!target || typeof target !== 'object' || !/^[a-f0-9-]{36}$/i.test(target.id) || !['private_group', 'team_group'].includes(target.purpose) || !/^wecom\.webhook\.[A-Za-z0-9._-]{1,120}$/.test(target.credentialRef)) throw new Error('企业微信通知目标快照无效');
  const targetSnapshot = {
    id: target.id,
    name: String(target.name).slice(0, 120),
    purpose: target.purpose,
    credentialRef: target.credentialRef,
    enabled: !!target.enabled,
    eventPolicy: {
      onCompleted: !!target.eventPolicy?.onCompleted,
      onFailed: !!target.eventPolicy?.onFailed,
      onError: !!target.eventPolicy?.onError,
      onCancelled: !!target.eventPolicy?.onCancelled,
      onInterrupted: !!target.eventPolicy?.onInterrupted,
    },
    ...(target.mentionedUserIds ? { mentionedUserIds: target.mentionedUserIds.map(value => String(value).slice(0, 128)).slice(0, 50) } : {}),
    ...(target.mentionedMobiles ? { mentionedMobiles: target.mentionedMobiles.map(value => String(value).slice(0, 20)).slice(0, 50) } : {}),
    ...(Array.isArray(target.workspaceIds) && target.workspaceIds.length ? { workspaceIds: target.workspaceIds.map(value => String(value).slice(0, 128)).slice(0, 50) } : {}),
    ...(Array.isArray(target.runtimeKinds) && target.runtimeKinds.length ? { runtimeKinds: target.runtimeKinds.filter(value => RUNTIME_KINDS.includes(value)).slice(0, RUNTIME_KINDS.length) } : {}),
  };
  const value: WeComDeliveryRecord = {
    id: record.id,
    idempotencyKey: record.idempotencyKey,
    kind: record.kind,
    status: record.status,
    targetId: targetSnapshot.id,
    targetName: String(record.targetName).slice(0, 120),
    targetSnapshot,
    content: String(record.content).replace(/https:\/\/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=[^\s&]+/gi, '[Webhook 已脱敏]').slice(0, 1800),
    attempts: Number.isInteger(record.attempts) ? Math.max(0, Math.min(3, record.attempts)) : 0,
    createdAt: String(record.createdAt).slice(0, 40),
    updatedAt: String(record.updatedAt).slice(0, 40),
  };
  if (record.eventId) value.eventId = String(record.eventId).slice(0, 120);
  if (record.platformSessionId) value.platformSessionId = String(record.platformSessionId).slice(0, 120);
  if (record.eventType) value.eventType = record.eventType;
  if (record.httpStatus !== undefined && Number.isInteger(record.httpStatus)) value.httpStatus = record.httpStatus;
  if (record.errcode !== undefined && Number.isInteger(record.errcode)) value.errcode = record.errcode;
  if (record.errorCode) value.errorCode = record.errorCode;
  if (record.errorSummary) value.errorSummary = String(record.errorSummary).replace(/https:\/\/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=[^\s&]+/gi, '[Webhook 已脱敏]').slice(0, 320);
  if (record.retryOfId) value.retryOfId = String(record.retryOfId).slice(0, 120);
  return value;
}

/** 只保存任务、附件来源与本机图片摘要；二进制独立存放，不保存凭据和请求头。 */
export function jiraSnapshot(issue: JiraIssue): JiraIssue {
  if (!issue || typeof issue !== 'object' || !Array.isArray(issue.attachments) || issue.attachments.length > 200) throw new Error('Jira 任务附件元数据超过 200 条或格式无效，未保存任务快照。');
  const value: JiraIssue = {
    id: jiraText(issue.id, '任务 ID', 200),
    key: jiraText(issue.key, '任务 Key', 100),
    summary: jiraText(issue.summary, '概要', 2000),
    description: jiraText(issue.description, '描述', 100000),
    status: jiraText(issue.status, '状态', 200),
    issueType: jiraText(issue.issueType, '任务类型', 200),
    url: jiraUrl(issue.url, '来源链接'),
    fetchedAt: jiraText(issue.fetchedAt, '获取时间', 100),
    attachments: issue.attachments.map((attachment): JiraAttachment => {
      if (!attachment || typeof attachment !== 'object' || !Number.isSafeInteger(attachment.size) || attachment.size < 0) throw new Error('Jira 附件大小元数据无效，未保存任务快照。');
      const item: JiraAttachment = { id: jiraText(attachment.id, '附件 ID', 200), name: jiraText(attachment.name, '附件名称', 1024), mimeType: jiraText(attachment.mimeType, '附件类型', 200), size: attachment.size, url: attachment.url === '' ? '' : jiraUrl(attachment.url, '附件来源链接') };
      if (attachment.localImage !== undefined) {
        const image = attachment.localImage;
        if (!image || !/^[a-f0-9]{64}$/.test(image.sha256) || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(image.mimeType) || !Number.isSafeInteger(image.size) || image.size < 1 || image.size > 8 * 1024 * 1024) throw new Error('Jira 本地图片摘要或格式无效');
        item.localImage = { sha256: image.sha256, mimeType: image.mimeType, size: image.size };
      }
      if (attachment.imageWarning !== undefined) item.imageWarning = jiraText(attachment.imageWarning, '图片提示', 500);
      return item;
    })
  };
  if (issue.priority !== undefined) value.priority = jiraText(issue.priority, '优先级', 200);
  if (issue.assignee !== undefined) value.assignee = jiraText(issue.assignee, '负责人', 500);
  if (issue.reporter !== undefined) value.reporter = jiraText(issue.reporter, '报告人', 500);
  if (issue.updated !== undefined) value.updated = jiraText(issue.updated, '更新时间', 100);
  return value;
}

export function iterationValue(value: { id: string }): string {
  if (!value || typeof value.id !== 'string' || !value.id.trim()) throw new Error('第二迭代记录标识无效');
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, 'utf8') > 4 * 1024 * 1024) throw new Error('第二迭代记录不能超过 4 MiB');
  return serialized;
}
