import { createHash } from 'node:crypto';
import { CONVERSATION_FONT_SIZE, isFontFamily } from '../../../domain/src/conversation-typography';
import { RUNTIME_KINDS, defaultCrossRuntimeReviewConfig, normalizeCrossRuntimeReviewConfig, type AntigravitySettings, type CrossRuntimeReviewConfig, type CrossRuntimeReviewRun } from '../../../domain/src';
import type {
  ClaudeRuntimeSettings,
  JiraIssue,
  JiraSavedQuery,
  JiraSearchInput,
  JiraSearchPage,
  JiraSettings,
  LayoutPreferences,
  ManagedDocument,
  ModelRoutingPolicy,
  Preferences,
  ProviderProfile,
  ProviderSettings,
  RequirementsSync,
  RuntimeAccess,
  RuntimeKind,
  Session,
  SessionModelDefaults,
} from '../../../domain/src/index';
import type { WeComDeliveryRecord, WeComDeliveryStatus } from '../../../wecom-notification/src/desktop-service';
import { assertDocumentTextSize } from '../../../knowledge/src/limits';
import type { StorageDb } from '../db';
import {
  antigravityToolApprovalKey,
  jiraSnapshot,
  jiraText,
  LEGACY_PROVIDER_ID,
  safeWeComDeliveryRecord,
} from '../validators';

export class SettingsRepository {
  constructor(private readonly db: StorageDb) {}

  getSetting<T = unknown>(key: string): T | undefined {
    return this.db.rows<T>('SELECT value FROM settings WHERE key = ?', [key])[0];
  }

  setSetting(key: string, value: unknown): void {
    this.db.transaction(() => this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [key, JSON.stringify(value)]));
  }

  getUpdateUrl(): string | undefined {
    return this.db.rows<{ url: string }>('SELECT value FROM settings WHERE key = ?', ['update-url'])[0]?.url;
  }

  saveUpdateUrl(url: string): void {
    this.db.transaction(() => this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['update-url', JSON.stringify({ url })]));
  }

  getRequirementsSync(): RequirementsSync {
    return this.db.rows<RequirementsSync>('SELECT value FROM settings WHERE key = ?', ['requirements-sync'])[0] ?? { url: 'https://github.com/zhuangxiaolong/jg_agent', automatic: true };
  }

  saveRequirementsSync(value: RequirementsSync): void {
    this.db.transaction(() => this.db.run('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['requirements-sync', JSON.stringify(value)]));
  }

  applyRequirementUpdate(documents: ManagedDocument[], state: RequirementsSync): void {
    for (const document of documents) assertDocumentTextSize(document.content, 'requirement');
    this.db.transaction(() => {
      for (const document of documents) this.db.run('INSERT INTO documents(id,kind,created_at,value) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value', [document.id, document.kind, document.createdAt, JSON.stringify(document)]);
      this.db.run('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['requirements-sync', JSON.stringify(state)]);
    });
  }

  getProvider(): ProviderSettings {
    return this.db.rows<ProviderSettings>('SELECT value FROM settings WHERE key = ?', ['provider'])[0] ?? { baseUrl: '', model: '', hasKey: false };
  }

  saveProvider(provider: ProviderSettings): void {
    // 只挑选元数据字段，调用方意外传入的 apiKey 等附加属性不会入库。
    const value: ProviderSettings = { baseUrl: provider.baseUrl, model: provider.model, hasKey: provider.hasKey };
    this.db.transaction(() => {
      this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['provider', JSON.stringify(value)]);
      if (value.baseUrl && value.model) {
        const profile: ProviderProfile = { id: LEGACY_PROVIDER_ID, name: '原有模型服务', baseUrl: value.baseUrl, models: [value.model], hasKey: value.hasKey };
        this.db.run('INSERT INTO model_providers(id, value) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET value=excluded.value', [profile.id, JSON.stringify(profile)]);
      }
    });
  }

  getSessionModelDefaults(): SessionModelDefaults | undefined {
    const value = this.db.rows<SessionModelDefaults>('SELECT value FROM settings WHERE key = ?', ['session-model-defaults'])[0];
    if (!value || typeof value.providerId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value.providerId) || typeof value.model !== 'string' || !/^[a-zA-Z0-9._:/-]{1,160}$/.test(value.model) || value.reasoningEffort !== undefined && !['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(value.reasoningEffort)) return undefined;
    return { providerId: value.providerId, model: value.model, ...(value.reasoningEffort !== undefined ? { reasoningEffort: value.reasoningEffort } : {}) };
  }

  saveSessionModelDefaults(defaults?: SessionModelDefaults): SessionModelDefaults | undefined {
    if (!defaults) {
      this.db.transaction(() => this.db.run('DELETE FROM settings WHERE key = ?', ['session-model-defaults']));
      return undefined;
    }
    if (typeof defaults.providerId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(defaults.providerId) || typeof defaults.model !== 'string' || !/^[a-zA-Z0-9._:/-]{1,160}$/.test(defaults.model) || defaults.reasoningEffort !== undefined && !['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(defaults.reasoningEffort)) {
      throw new Error('默认模型与推理配置无效');
    }
    const normalized: SessionModelDefaults = {
      providerId: defaults.providerId,
      model: defaults.model,
      ...(defaults.reasoningEffort !== undefined ? { reasoningEffort: defaults.reasoningEffort } : {}),
    };
    this.db.transaction(() => this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['session-model-defaults', JSON.stringify(normalized)]));
    return normalized;
  }

  /** 本机所有会话共用的执行权限，从下一轮启动时读取。 */
  getRuntimeAccess(): RuntimeAccess {
    const saved = this.db.rows<RuntimeAccess>('SELECT value FROM settings WHERE key = ?', ['runtime-access'])[0];
    return saved === 'confirm' ? 'confirm' : 'full';
  }

  setRuntimeAccess(mode: RuntimeAccess): void {
    if (mode !== 'full' && mode !== 'confirm') throw new Error('无效的会话访问模式');
    this.db.transaction(() => this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['runtime-access', JSON.stringify(mode)]));
  }

  isAntigravityToolAlwaysAllowed(workspacePath: string, toolName: string): boolean {
    const key = antigravityToolApprovalKey(workspacePath, toolName);
    return this.db.rows<boolean>('SELECT value FROM settings WHERE key = ?', [key])[0] === true;
  }

  setAntigravityToolAlwaysAllowed(workspacePath: string, toolName: string, allowed: boolean): void {
    const key = antigravityToolApprovalKey(workspacePath, toolName);
    this.db.transaction(() => {
      if (allowed) this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [key, JSON.stringify(true)]);
      else this.db.run('DELETE FROM settings WHERE key = ?', [key]);
    });
  }

  getRuntimeKind(): RuntimeKind {
    const value = this.db.rows<{ kind?: unknown }>('SELECT value FROM settings WHERE key = ?', ['runtime-kind'])[0];
    if (typeof value?.kind === 'string' && RUNTIME_KINDS.includes(value.kind as RuntimeKind)) return value.kind as RuntimeKind;
    this.saveRuntimeKind('codex');
    return 'codex';
  }

  saveRuntimeKind(kind: RuntimeKind): RuntimeKind {
    if (!RUNTIME_KINDS.includes(kind)) throw new Error('Runtime 类型无效');
    this.db.transaction(() => this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['runtime-kind', JSON.stringify({ kind })]));
    return kind;
  }

  getAntigravitySettings(): AntigravitySettings {
    const value = this.db.rows<Partial<AntigravitySettings>>('SELECT value FROM settings WHERE key = ?', ['antigravity-runtimes'])[0];
    return { antigravity_sdk: value?.antigravity_sdk !== false, antigravity_cli: value?.antigravity_cli !== false, ...(value?.cliExecutablePath ? { cliExecutablePath: value.cliExecutablePath } : {}) };
  }

  saveAntigravitySettings(value: AntigravitySettings): AntigravitySettings {
    this.db.transaction(() => this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['antigravity-runtimes', JSON.stringify(value)]));
    return value;
  }

  getCrossRuntimeReviewConfig(): CrossRuntimeReviewConfig {
    const value = this.db.rows<Partial<CrossRuntimeReviewConfig>>('SELECT value FROM settings WHERE key = ?', ['cross-runtime-review-config'])[0];
    return value ? normalizeCrossRuntimeReviewConfig(value) : defaultCrossRuntimeReviewConfig();
  }

  saveCrossRuntimeReviewConfig(value: Partial<CrossRuntimeReviewConfig>): CrossRuntimeReviewConfig {
    const normalized = normalizeCrossRuntimeReviewConfig(value);
    this.db.transaction(() => this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['cross-runtime-review-config', JSON.stringify(normalized)]));
    return normalized;
  }

  getCrossRuntimeReviewRuns(sessionId: string): CrossRuntimeReviewRun[] {
    const key = `cross-runtime-review-runs:${sessionId}`;
    const value = this.db.rows<CrossRuntimeReviewRun[]>('SELECT value FROM settings WHERE key = ?', [key])[0];
    return Array.isArray(value) ? value : [];
  }

  saveCrossRuntimeReviewRun(run: CrossRuntimeReviewRun): CrossRuntimeReviewRun {
    const key = `cross-runtime-review-runs:${run.sessionId}`;
    const existing = this.getCrossRuntimeReviewRuns(run.sessionId).filter(item => item.id !== run.id);
    const updated = [run, ...existing].slice(0, 30);
    this.db.transaction(() => this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [key, JSON.stringify(updated)]));
    return run;
  }

  getModelRouting(): ModelRoutingPolicy {
    return this.db.rows<ModelRoutingPolicy>('SELECT value FROM settings WHERE key = ?', ['model-routing'])[0] ?? { rules: [] };
  }

  saveModelRouting(policy: ModelRoutingPolicy): ModelRoutingPolicy {
    this.db.transaction(() => this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['model-routing', JSON.stringify(policy)]));
    return policy;
  }

  /** Claude 的模型和可选兼容 Base URL 仅保存为元数据；API Key 不进入 SQLite。 */
  getClaudeRuntime(): Pick<ClaudeRuntimeSettings, 'model' | 'baseUrl'> {
    const value = this.db.rows<Partial<ClaudeRuntimeSettings>>('SELECT value FROM settings WHERE key = ?', ['claude-runtime'])[0];
    return {
      ...(typeof value?.model === 'string' && value.model.trim() ? { model: value.model.trim() } : {}),
      ...(typeof value?.baseUrl === 'string' && value.baseUrl.trim() ? { baseUrl: value.baseUrl.trim() } : {}),
    };
  }

  saveClaudeRuntime(value: Pick<ClaudeRuntimeSettings, 'model' | 'baseUrl'>): void {
    const metadata: Pick<ClaudeRuntimeSettings, 'model' | 'baseUrl'> = { ...(value.model ? { model: value.model.trim() } : {}), ...(value.baseUrl ? { baseUrl: value.baseUrl.trim() } : {}) };
    this.db.transaction(() => this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['claude-runtime', JSON.stringify(metadata)]));
  }

  getPreferences(): Preferences {
    const value = this.db.rows<Partial<Preferences>>('SELECT value FROM settings WHERE key = ?', ['preferences'])[0];
    const profile = value?.userProfile && typeof value.userProfile === 'object' ? value.userProfile : undefined;
    const avatar = typeof profile?.avatar === 'string' && (profile.avatar.startsWith('preset-') || /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(profile.avatar)) ? profile.avatar : 'preset-green';
    const preferences: Preferences = {
      theme: value?.theme ?? 'dark',
      style: value?.style ?? 'jinggong',
      completionSound: value?.completionSound ?? 'chime',
      updateMode: value?.updateMode === 'manual' ? 'manual' : 'automatic',
      ...(typeof value?.skippedUpdateVersion === 'string' ? { skippedUpdateVersion: value.skippedUpdateVersion.slice(0, 100) } : {}),
      ...(value?.verificationMaxAgeHours ? { verificationMaxAgeHours: value.verificationMaxAgeHours } : {}),
      startWithWindows: value?.startWithWindows !== false,
    };
    if (value?.conversationTextTheme === 'semantic' || value?.conversationTextTheme === 'blue' || value?.conversationTextTheme === 'plain') {
      preferences.conversationTextTheme = value.conversationTextTheme;
    }
    if (typeof value?.webImageSearch === 'boolean') {
      preferences.webImageSearch = value.webImageSearch;
    }
    if (isFontFamily(value?.conversationFont)) preferences.conversationFont = value.conversationFont;
    const fontSize = value?.conversationFontSize;
    if (typeof fontSize === 'number' && Number.isInteger(fontSize) && fontSize >= CONVERSATION_FONT_SIZE.min && fontSize <= CONVERSATION_FONT_SIZE.max) {
      preferences.conversationFontSize = fontSize;
    }
    if (profile) preferences.userProfile = {
      name: typeof profile.name === 'string' && profile.name.trim() ? profile.name.trim().slice(0, 40) : '您',
      avatar,
      profession: typeof profile.profession === 'string' ? profile.profession.trim().slice(0, 100) : '',
    };
    const semanticMigrated = this.db.rows<boolean>('SELECT value FROM settings WHERE key = ?', ['conversation-text-theme-semantic-migrated'])[0] === true;
    if (!semanticMigrated) {
      this.db.transaction(() => {
        if (preferences.conversationTextTheme === 'blue') {
          preferences.conversationTextTheme = 'semantic';
          this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['preferences', JSON.stringify(preferences)]);
        }
        this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['conversation-text-theme-semantic-migrated', JSON.stringify(true)]);
      });
    }
    return preferences;
  }

  savePreferences(preferences: Preferences): void {
    const profile = preferences.userProfile;
    const value: Preferences = {
      theme: preferences.theme,
      style: preferences.style,
      completionSound: preferences.completionSound ?? 'chime',
      updateMode: preferences.updateMode === 'manual' ? 'manual' : 'automatic',
      ...(preferences.skippedUpdateVersion ? { skippedUpdateVersion: preferences.skippedUpdateVersion.slice(0, 100) } : {}),
      startWithWindows: preferences.startWithWindows !== false,
    };
    if (preferences.conversationTextTheme) value.conversationTextTheme = preferences.conversationTextTheme;
    if (typeof preferences.webImageSearch === 'boolean') value.webImageSearch = preferences.webImageSearch;
    if (preferences.conversationFont !== undefined) value.conversationFont = preferences.conversationFont;
    if (preferences.conversationFontSize !== undefined) value.conversationFontSize = preferences.conversationFontSize;
    if (preferences.verificationMaxAgeHours !== undefined) value.verificationMaxAgeHours = preferences.verificationMaxAgeHours;
    if (profile) value.userProfile = {
      name: profile.name?.trim() || '您',
      avatar: profile.avatar || 'preset-green',
      profession: profile.profession?.trim() || '',
    };
    this.db.transaction(() => {
      this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['preferences', JSON.stringify(value)]);
      this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['conversation-text-theme-semantic-migrated', JSON.stringify(true)]);
    });
  }

  getLayout(): LayoutPreferences {
    const value = this.db.rows<LayoutPreferences>('SELECT value FROM settings WHERE key = ?', ['layout'])[0];
    return {
      leftVisible: typeof value?.leftVisible === 'boolean' ? value.leftVisible : true,
      rightVisible: typeof value?.rightVisible === 'boolean' ? value.rightVisible : true,
      ...(typeof value?.rightVisibleByMode?.development === 'boolean' && typeof value?.rightVisibleByMode?.delivery === 'boolean' ? { rightVisibleByMode: { development: value.rightVisibleByMode.development, delivery: value.rightVisibleByMode.delivery } } : {}),
      bottomVisible: typeof value?.bottomVisible === 'boolean' ? value.bottomVisible : false,
      leftWidth: Number.isInteger(value?.leftWidth) && value.leftWidth! >= 180 && value.leftWidth! <= 520 ? value.leftWidth : 220,
      rightWidth: Number.isInteger(value?.rightWidth) && value.rightWidth! >= 260 && value.rightWidth! <= 840 ? value.rightWidth : 420,
      bottomHeight: Number.isInteger(value?.bottomHeight) && value.bottomHeight! >= 100 && value.bottomHeight! <= 480 ? value.bottomHeight : 180,
      ...(Number.isInteger(value?.composerHeight) && value.composerHeight! >= 80 && value.composerHeight! <= 400 ? { composerHeight: value.composerHeight } : {}),
      ...(Number.isInteger(value?.standaloneSessionsHeight) && value.standaloneSessionsHeight! >= 15 && value.standaloneSessionsHeight! <= 75 ? { standaloneSessionsHeight: value.standaloneSessionsHeight } : {}),
      ...(Number.isInteger(value?.browserWidthPercent) && value.browserWidthPercent! >= 25 && value.browserWidthPercent! <= 80 ? { browserWidthPercent: value.browserWidthPercent } : {}),
    };
  }

  saveLayout(layout: LayoutPreferences): void {
    if (!layout || [layout.leftVisible, layout.rightVisible, layout.bottomVisible].some(value => typeof value !== 'boolean')) throw new Error('面板显示状态必须为布尔值');
    const leftWidth = layout.leftWidth ?? 220, rightWidth = layout.rightWidth ?? 420, bottomHeight = layout.bottomHeight ?? 180;
    if (!Number.isInteger(leftWidth) || leftWidth < 180 || leftWidth > 520 || !Number.isInteger(rightWidth) || rightWidth < 260 || rightWidth > 840 || !Number.isInteger(bottomHeight) || bottomHeight < 100 || bottomHeight > 480) throw new Error('面板尺寸超出允许范围');
    const value: LayoutPreferences = { leftVisible: layout.leftVisible, rightVisible: layout.rightVisible, bottomVisible: layout.bottomVisible, leftWidth, rightWidth, bottomHeight };
    if (layout.rightVisibleByMode !== undefined) {
      if (typeof layout.rightVisibleByMode?.development !== 'boolean' || typeof layout.rightVisibleByMode?.delivery !== 'boolean') throw new Error('各工作模式的右侧面板显示状态必须为布尔值');
      value.rightVisibleByMode = { development: layout.rightVisibleByMode.development, delivery: layout.rightVisibleByMode.delivery };
    }
    if (layout.composerHeight !== undefined) {
      if (!Number.isInteger(layout.composerHeight) || layout.composerHeight < 80 || layout.composerHeight > 400) throw new Error('输入框尺寸超出允许范围');
      value.composerHeight = layout.composerHeight;
    }
    if (layout.standaloneSessionsHeight !== undefined) {
      if (!Number.isInteger(layout.standaloneSessionsHeight) || layout.standaloneSessionsHeight < 15 || layout.standaloneSessionsHeight > 75) throw new Error('独立会话区域尺寸超出允许范围');
      value.standaloneSessionsHeight = layout.standaloneSessionsHeight;
    }
    if (layout.browserWidthPercent !== undefined) {
      if (!Number.isInteger(layout.browserWidthPercent) || layout.browserWidthPercent < 25 || layout.browserWidthPercent > 80) throw new Error('浏览器面板比例超出允许范围');
      value.browserWidthPercent = layout.browserWidthPercent;
    }
    this.db.transaction(() => this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['layout', JSON.stringify(value)]));
  }

  listProviders(): ProviderProfile[] {
    return this.db.rows<ProviderProfile>('SELECT value FROM model_providers ORDER BY rowid');
  }

  saveModelProvider(provider: ProviderProfile): void {
    const catalog = provider.modelCatalog
      ?.filter(item => provider.models.includes(item.id))
      .map(item => ({ id: item.id, name: item.name }));
    const defaultModel = typeof provider.defaultModel === 'string' && provider.models.includes(provider.defaultModel)
      ? provider.defaultModel
      : undefined;
    const defaultReasoningEffort = provider.defaultReasoningEffort !== undefined && ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(provider.defaultReasoningEffort)
      ? provider.defaultReasoningEffort
      : undefined;
    const value: ProviderProfile = {
      id: provider.id,
      name: provider.name,
      baseUrl: provider.baseUrl,
      models: [...provider.models],
      ...(catalog?.length ? { modelCatalog: catalog } : {}),
      ...(defaultModel ? { defaultModel } : {}),
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
      hasKey: provider.hasKey,
    };
    this.db.transaction(() => {
      this.db.run('INSERT INTO model_providers(id, value) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET value=excluded.value', [value.id, JSON.stringify(value)]);
      if (value.id === LEGACY_PROVIDER_ID) {
        const legacy: ProviderSettings = { baseUrl: value.baseUrl, model: value.models[0] ?? '', hasKey: value.hasKey };
        this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['provider', JSON.stringify(legacy)]);
      }
    });
  }

  deleteModelProvider(id: string): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM model_providers WHERE id = ?', [id]);
      if (id === LEGACY_PROVIDER_ID) this.db.run('DELETE FROM settings WHERE key = ?', ['provider']);
    });
  }

  getJira(): JiraSettings {
    return this.db.rows<JiraSettings>('SELECT value FROM settings WHERE key = ?', ['jira'])[0] ?? { baseUrl: '', account: '', hasPassword: false };
  }

  saveJira(jira: JiraSettings): void {
    const value: JiraSettings = { baseUrl: jira.baseUrl, account: jira.account, hasPassword: jira.hasPassword };
    if (jira.projectKey !== undefined) value.projectKey = jiraText(jira.projectKey, '项目 Key', 100);
    if (jira.dateFieldId !== undefined) value.dateFieldId = jiraText(jira.dateFieldId, '日期字段', 100);
    this.db.transaction(() => this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['jira', JSON.stringify(value)]));
  }

  private jiraScope(scope: string): void {
    if (!/^[a-f0-9]{64}$/.test(scope)) throw new Error('Jira 本地记录连接范围无效');
  }

  listJiraQueries(scope: string): JiraSavedQuery[] {
    this.jiraScope(scope);
    return this.db.rows<JiraSavedQuery>('SELECT value FROM settings WHERE key LIKE ?', [`jira-query:${scope}:%`]).sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  }

  private pruneJiraCache(scope: string): void {
    const queries = this.listJiraQueries(scope);
    for (const record of queries.slice(50)) this.db.run('DELETE FROM settings WHERE key = ?', [`jira-query:${scope}:${record.id}`]);
    const records = this.db.records<{ key: string; value: string }>("SELECT key, value FROM settings WHERE key LIKE 'jira-query:%' OR key LIKE 'jira-detail:%'");
    records.sort((a, b) => String(JSON.parse(a.value).savedAt).localeCompare(String(JSON.parse(b.value).savedAt)));
    let bytes = records.reduce((sum, row) => sum + Buffer.byteLength(row.value), 0);
    let details = records.filter(item => item.key.startsWith('jira-detail:')).length;
    for (const row of records) {
      if (bytes <= 64 * 1024 * 1024 && details <= 200) break;
      if (bytes <= 64 * 1024 * 1024 && !row.key.startsWith('jira-detail:')) continue;
      this.db.run('DELETE FROM settings WHERE key = ?', [row.key]);
      bytes -= Buffer.byteLength(row.value);
      if (row.key.startsWith('jira-detail:')) details--;
    }
  }

  saveJiraQuery(scope: string, input: JiraSearchInput, page: JiraSearchPage): JiraSavedQuery {
    this.jiraScope(scope);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date) || !['daily', 'recent'].includes(input.scope ?? 'daily') || input.projectKey !== undefined && input.projectKey !== '*' && !/^[A-Z][A-Z0-9_]{0,63}$/.test(input.projectKey) || input.priorityFirst !== undefined && typeof input.priorityFirst !== 'boolean') throw new Error('Jira 本地记录查询条件无效');
    if (!Array.isArray(page.issues) || page.issues.length > 50 || !Number.isSafeInteger(page.total) || page.total < 0 || !Number.isSafeInteger(page.startAt) || page.startAt < 0 || !Number.isSafeInteger(page.maxResults) || page.maxResults < 0 || page.maxResults > 1000 || page.startAt !== (input.startAt ?? 0)) throw new Error('Jira 本地记录分页无效');
    const normalized: JiraSearchInput = { date: input.date, startAt: page.startAt, onlyMine: !!input.onlyMine, scope: input.scope ?? 'daily', ...(input.projectKey === undefined ? {} : { projectKey: input.projectKey }), ...(input.priorityFirst ? { priorityFirst: true } : {}) };
    const id = createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
    const record: JiraSavedQuery = { id, input: normalized, page: { startAt: page.startAt, maxResults: page.maxResults, total: page.total, isLast: !!page.isLast, jql: jiraText(page.jql, '查询语句', 2000), timeZone: jiraText(page.timeZone, '时区', 200), fetchedAt: jiraText(page.fetchedAt, '读取时间', 100), issues: page.issues.map(jiraSnapshot) }, savedAt: new Date().toISOString() };
    if (Buffer.byteLength(JSON.stringify(record)) > 16 * 1024 * 1024) throw new Error('单次 Jira 记录超过16 MiB，请缩小查询范围');
    this.db.transaction(() => {
      this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [`jira-query:${scope}:${id}`, JSON.stringify(record)]);
      this.pruneJiraCache(scope);
    });
    return record;
  }

  saveJiraIssue(scope: string, issue: JiraIssue): void {
    this.jiraScope(scope);
    const snapshot = jiraSnapshot(issue);
    if (!/^[A-Z][A-Z0-9_]{0,63}-[1-9]\d{0,18}$/.test(snapshot.key)) throw new Error('Jira 本地记录任务 Key 无效');
    const record = { issue: snapshot, savedAt: new Date().toISOString() };
    this.db.transaction(() => {
      this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [`jira-detail:${scope}:${snapshot.key}`, JSON.stringify(record)]);
      this.pruneJiraCache(scope);
    });
  }

  getCachedJiraIssue(scope: string, key: string): JiraIssue | undefined {
    this.jiraScope(scope);
    const detail = this.db.rows<{ issue: JiraIssue; savedAt: string }>('SELECT value FROM settings WHERE key = ?', [`jira-detail:${scope}:${key}`])[0];
    const queried = this.listJiraQueries(scope).flatMap(record => record.page.issues).filter(issue => issue.key === key).sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt))[0];
    return detail && (!queried || detail.issue.fetchedAt >= queried.fetchedAt) ? detail.issue : queried;
  }

  listWeComTargets<T>(): T[] {
    return this.db.rows<T>('SELECT value FROM wecom_targets ORDER BY rowid');
  }

  saveWeComTarget<T extends { id: string }>(target: T): void {
    if (!target || typeof target.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(target.id)) throw new Error('企业微信目标标识无效');
    // 仅接受安全配置元数据，防止调用方意外把 webhookUrl 写进 SQLite。
    const value = JSON.parse(JSON.stringify(target)) as Record<string, unknown>;
    if ('webhookUrl' in value || 'webhook' in value || 'secret' in value || 'apiKey' in value) throw new Error('企业微信凭据不能写入 SQLite');
    this.db.transaction(() => this.db.run('INSERT INTO wecom_targets(id, value) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET value=excluded.value', [target.id, JSON.stringify(value)]));
  }

  deleteWeComTarget(id: string): void {
    this.db.transaction(() => this.db.run('DELETE FROM wecom_targets WHERE id = ?', [id]));
  }

  listWeComDeliveries(limit = 100): WeComDeliveryRecord[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('企业微信历史条数无效');
    return this.db.rows<WeComDeliveryRecord>('SELECT value FROM wecom_deliveries ORDER BY created_at DESC, rowid DESC LIMIT ?', [limit]);
  }

  listWeComDeliveriesByStatus(status: WeComDeliveryStatus): WeComDeliveryRecord[] {
    if (!['sending', 'sent', 'failed'].includes(status)) throw new Error('企业微信通知状态无效');
    return this.db.rows<WeComDeliveryRecord>('SELECT value FROM wecom_deliveries WHERE status = ? ORDER BY created_at ASC, rowid ASC', [status]);
  }

  /** 删除超出保留期限的已完成记录；发送中的记录由启动恢复流程单独处理。 */
  deleteWeComDeliveriesBefore(cutoffIso: string): number {
    if (typeof cutoffIso !== 'string' || Number.isNaN(Date.parse(cutoffIso))) throw new Error('企业微信历史清理时间无效');
    let deleted = 0;
    this.db.transaction(() => {
      this.db.run("DELETE FROM wecom_deliveries WHERE created_at < ? AND status <> 'sending'", [cutoffIso]);
      deleted = this.db.getRowsModified();
    });
    return deleted;
  }

  cleanupWeComDeliveries(retentionDays = 90, now = new Date()): number {
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650 || !(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error('企业微信历史保留期限无效');
    const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
    return this.deleteWeComDeliveriesBefore(cutoff);
  }

  findWeComDeliveryByIdempotencyKey(key: string): WeComDeliveryRecord | undefined {
    return this.db.rows<WeComDeliveryRecord>('SELECT value FROM wecom_deliveries WHERE idempotency_key = ?', [key])[0];
  }

  findWeComDeliveryById(id: string): WeComDeliveryRecord | undefined {
    return this.db.rows<WeComDeliveryRecord>('SELECT value FROM wecom_deliveries WHERE id = ?', [id])[0];
  }

  insertWeComDeliveryIfAbsent(record: WeComDeliveryRecord): boolean {
    const safe = safeWeComDeliveryRecord(record);
    let inserted = false;
    this.db.transaction(() => {
      this.db.run('INSERT OR IGNORE INTO wecom_deliveries(id, idempotency_key, status, created_at, value) VALUES (?, ?, ?, ?, ?)', [safe.id, safe.idempotencyKey, safe.status, safe.createdAt, JSON.stringify(safe)]);
      inserted = this.db.getRowsModified() === 1;
    });
    return inserted;
  }

  saveWeComDelivery(record: WeComDeliveryRecord): void {
    const safe = safeWeComDeliveryRecord(record);
    this.db.transaction(() => this.db.run('INSERT INTO wecom_deliveries(id, idempotency_key, status, created_at, value) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, value=excluded.value', [safe.id, safe.idempotencyKey, safe.status, safe.createdAt, JSON.stringify(safe)]));
  }
}
