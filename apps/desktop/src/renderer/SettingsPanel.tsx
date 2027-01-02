import './jira-password.css';
import { useEffect, useRef, useState, type ChangeEvent, type FormEvent, type KeyboardEvent } from 'react';
import { CONVERSATION_FONT_SIZE, type SystemFont } from '../../../../packages/domain/src/conversation-typography';
import { isAntigravityRuntime } from '../../../../packages/domain/src/runtime-compatibility';
import type { CompletionSound, DesktopApi, JiraConnectionResult, ManagedDocument, Memory, MemoryCategory, MemoryScope, MemoryStatus, Preferences, ProductSystem, Project, ProviderModel, ProviderProfile, ReasoningEffort, RuntimeHealth, RuntimeKind, Session, SessionModelDefaults, SettingsSnapshot, UpdateStatus, UserProfile, WorkMode } from '../../../../packages/domain/src';
import { Icon } from './ui';
import { DictionaryPreview } from './DictionaryPreview';
import { readableError } from './dictionary-index';
import { playCompletionSound } from './completion-sound';
import { conversationTypographyStyle } from './conversation-typography';
import { RequirementsSyncPanel } from './RequirementsSyncPanel';
import { PluginManagerPanel } from './PluginManagerPanel';
import { SessionDataSettings } from './SessionDataSettings';
import { ExpertCenter } from './ExpertCenter';
import { CrossRuntimeReviewSettings } from './CrossRuntimeReviewSettings';
import { KnowledgeCenter } from './KnowledgeCenter';
import { SkillsManagerPanel } from './SkillsManagerPanel';
import './provider-models.css';
import './settings-feedback.css';

export type SettingsTab = 'general' | 'providers' | 'appearance' | 'jira' | 'requirements' | 'memories' | 'runtime' | 'wecom' | 'plugins' | 'skills' | 'sessions' | 'experts' | 'knowledge';
type Tab = SettingsTab;
const tabs: { id: Tab; name: string; icon: 'box' | 'layers' | 'branch' | 'file' | 'chat' | 'shield' | 'refresh' | 'terminal' | 'edit' }[] = [
  { id: 'general', name: '通用设置', icon: 'layers' }, { id: 'providers', name: '模型中转站', icon: 'box' }, { id:'experts',name:'专家中心',icon:'layers' }, { id:'knowledge',name:'知识中心',icon:'layers' }, { id: 'memories', name: '记忆', icon: 'chat' }, { id: 'appearance', name: '外观', icon: 'layers' },
  { id: 'jira', name: 'Jira 连接', icon: 'branch' }, { id: 'runtime', name: '运行时', icon: 'terminal' }, { id: 'plugins', name: '插件管理', icon: 'box' }, { id: 'skills', name: '技能管理', icon: 'layers' }, { id: 'sessions', name: '会话与数据', icon: 'chat' }, { id: 'wecom', name: '企业微信通知', icon: 'chat' }, { id: 'requirements', name: '开发要求与规范', icon: 'shield' },
];
const failure = readableError;
type SuccessNotice = string | (() => string);
function validateUrl(value: string) {
  const url = new URL(value.trim());
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('请输入不含认证信息、查询参数的 HTTPS 地址。');
  return value.trim().replace(/\/$/, '');
}
export function SettingsPanel({ settings, sessions, projects, currentProjectId, onImportCompleted, onRuntimeChecked, onChanged, onClose, initialTab = 'providers', mode }: {
  settings: SettingsSnapshot; sessions: Session[]; projects: Project[]; currentProjectId?: string; onImportCompleted?: (sessionId?: string) => Promise<void>; onRuntimeChecked?: (kind: RuntimeKind, health: RuntimeHealth) => void; onChanged: (settings: SettingsSnapshot) => void; onClose: () => void; initialTab?: Tab;
  mode: WorkMode;
}) {
  const api = window.jinggong;
  const [snapshot, setSnapshot] = useState(settings);
  const [tab, setTab] = useState<Tab>(initialTab);
  const visibleTabs = tabs;
  useEffect(() => setSnapshot(settings), [settings]);
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'error' | 'notice'; text: string } | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.querySelector<HTMLInputElement>('input')?.focus();
    return () => previous?.focus();
  }, []);
  async function act(work: () => Promise<unknown>, success: SuccessNotice = '已保存。') {
    setPending(true);
    try {
      await work();
      const next = await api.getSettings(mode); setSnapshot(next); onChanged(next);
      const text = typeof success === 'function' ? success() : success;
      setFeedback(text ? { kind: 'notice', text } : null);
      return true;
    } catch (reason) { setFeedback({ kind: 'error', text: failure(reason) }); return false; }
    finally { setPending(false); }
  }
  function key(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' && !pending) { event.preventDefault(); onClose(); }
    if (event.key !== 'Tab') return;
    const nodes = dialogRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),textarea:not(:disabled),select:not(:disabled),[tabindex="0"]');
    if (!nodes?.length) return;
    const first = nodes[0], last = nodes[nodes.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }
  return <div className="modal-backdrop"><div className={`settings-shell ${tab === 'experts' ? 'expert-settings-shell' : ''}`} ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="settings-title" onKeyDown={key}>
    <header className="settings-header"><div><h2 id="settings-title">设置</h2><p>管理本地偏好与开发环境</p></div><button className="icon-button" aria-label="关闭设置" title="关闭设置" onClick={onClose} disabled={pending}><Icon name="close" /></button></header>
    <div className="settings-body"><nav className="settings-navigation" aria-label="设置分类">{visibleTabs.map(item => <button key={item.id} className={item.id === tab ? 'selected' : ''} onClick={() => setTab(item.id)} disabled={pending}><Icon name={item.icon} />{item.name}</button>)}</nav>
      <div className="settings-content">
        {feedback && <div className={`settings-feedback ${feedback.kind === 'error' ? 'form-error' : 'settings-notice'}`} role={feedback.kind === 'error' ? 'alert' : 'status'}><Icon name={feedback.kind === 'error' ? 'alert' : 'check'} /><span>{feedback.text}</span><button type="button" className="icon-button" aria-label="关闭设置提示" title="关闭提示" onClick={() => setFeedback(null)}><Icon name="close" /></button></div>}
        {tab === 'general' && <GeneralSettings snapshot={snapshot} pending={pending} act={act} api={api} />}
        {tab === 'providers' && <Providers profiles={snapshot.providers} sessionModelDefaults={snapshot.sessionModelDefaults} pending={pending} act={act} api={api} />}
        {tab === 'appearance' && <Appearance preferences={snapshot.preferences} pending={pending} act={act} api={api} />}
        {tab === 'jira' && <Jira snapshot={snapshot} pending={pending} act={act} api={api} />}
        {tab === 'runtime' && <label className="settings-form">交付验证有效期 <select aria-label="交付验证有效期" disabled={pending} value={snapshot.preferences.verificationMaxAgeHours ?? 24} onChange={event => { const verificationMaxAgeHours = Number(event.target.value); void act(() => api.savePreferences({ ...snapshot.preferences, verificationMaxAgeHours }), '交付验证有效期已保存。'); }}>{[1, 6, 12, 24, 48, 72, 168, 720].map(hours => <option key={hours} value={hours}>{hours} 小时</option>)}</select></label>}
        {tab === 'runtime' && <RuntimeSettings access={snapshot.runtimeAccess ?? 'full'} antigravity={snapshot.antigravity} pending={pending} api={api} act={act} onRuntimeChecked={onRuntimeChecked} />}
        {tab === 'plugins' && (api.pluginManager ? <PluginManagerPanel api={api.pluginManager} projects={projects} /> : <p className="settings-empty">插件管理能力当前不可用，请重启应用后重试。</p>)}
        {tab === 'skills' && (api.pluginManager ? <SkillsManagerPanel api={api.pluginManager} projects={projects} onOpenPlugins={() => setTab('plugins')} onOpenGeneral={() => setTab('general')} /> : <p className="settings-empty">技能管理能力当前不可用，请重启应用后重试。</p>)}
         {tab === 'sessions' && <SessionDataSettings sessions={sessions} projects={projects} currentProjectId={currentProjectId} onImportCompleted={onImportCompleted} pending={pending} act={act} api={api} />}
        {tab === 'wecom' && <WeComSettings snapshot={snapshot} pending={pending} act={act} api={api} />}
        {tab === 'experts' && api.experts && <ExpertCenter api={api.experts} sessions={sessions} />}
        {tab === 'knowledge' && <KnowledgeCenter api={api} projects={projects} currentProjectId={currentProjectId} sessions={sessions} documents={snapshot.documents} pending={pending} act={act} />}
        {tab === 'requirements' && <RequirementsSyncPanel api={api} state={snapshot.requirementsSync} pending={pending} act={act} />}
        {tab === 'requirements' && <Documents key="requirement" kind="requirement" documents={snapshot.documents} pending={pending} act={act} api={api} />}
        {tab === 'memories' && <Memories snapshot={snapshot} projects={projects} currentProjectId={currentProjectId} pending={pending} act={act} api={api} />}
      </div>
    </div>
  </div></div>;
}
interface Operations { api: DesktopApi; pending: boolean; act: (work: () => Promise<unknown>, success?: SuccessNotice) => Promise<boolean> }

function updateText(status: UpdateStatus): string {
  return status.message || ({ disabled: '在线更新不可用', idle: '等待检查', checking: '正在检查更新…', available: '发现新版本', downloading: '正在下载更新…', downloaded: '更新已下载', 'not-available': '当前已是最新版本', error: '更新检查失败' } as Record<string, string>)[status.state];
}

function GeneralSettings({ snapshot, api, act, pending }: Operations & { snapshot: SettingsSnapshot }) {
  const savedMemory = snapshot.memorySettings as Partial<SettingsSnapshot['memorySettings']> | undefined;
  const memorySettings: SettingsSnapshot['memorySettings'] = {
    autoCaptureEnabled: savedMemory?.autoCaptureEnabled ?? true,
    globalInjectionEnabled: savedMemory?.globalInjectionEnabled ?? true,
    projectInjectionEnabled: savedMemory?.projectInjectionEnabled ?? true,
    codexMemoryInjectionEnabled: savedMemory?.codexMemoryInjectionEnabled ?? true,
    maxItems: savedMemory?.maxItems ?? 20,
    maxChars: savedMemory?.maxChars ?? 10000,
    autoSkillCaptureEnabled: savedMemory?.autoSkillCaptureEnabled ?? true,
    periodicScanEnabled: savedMemory?.periodicScanEnabled ?? true,
    periodicScanIntervalHours: savedMemory?.periodicScanIntervalHours ?? 4,
    defaultLearnedSkillScope: savedMemory?.defaultLearnedSkillScope ?? 'global',
  };
  return <div className="general-settings-stack">
    <header className="general-settings-intro">
      <h3>通用设置</h3>
      <p>集中管理独立代码审查、自动记忆与技能沉淀、个人信息以及应用更新。</p>
    </header>
    <CrossRuntimeReviewSettings api={api} providers={snapshot.providers} pending={pending} act={act} />
    <section aria-label="自动记忆与技能学习" className="general-card">
      <div className="general-card-header">
        <div className="general-card-title">
          <h4>自动记忆与技能学习</h4>
          <p>支持会话后自动沉淀与后台定时静默扫描，自动提取长期记忆和可复用 Skill。</p>
        </div>
        {snapshot.autoLearningStatus && (
          <span className={`general-card-pill${snapshot.autoLearningStatus.periodicTimerActive ? ' active' : ''}`}>
            {snapshot.autoLearningStatus.periodicTimerActive ? '定时扫描中' : '定时未启用'}
          </span>
        )}
      </div>
      <div className="general-card-toggles">
        <label className="general-toggle-tile">
          <input type="checkbox" checked={memorySettings.autoCaptureEnabled} disabled={pending} onChange={event => void act(() => api.saveMemorySettings({ ...memorySettings, autoCaptureEnabled: event.target.checked }), '自动记忆设置已保存。')} />
          <span>会话后自动提取记忆</span>
        </label>
        <label className="general-toggle-tile">
          <input type="checkbox" checked={memorySettings.autoSkillCaptureEnabled} disabled={pending} onChange={event => void act(() => api.saveMemorySettings({ ...memorySettings, autoSkillCaptureEnabled: event.target.checked }), '自动技能沉淀设置已保存。')} />
          <span>会话后自动沉淀技能</span>
        </label>
        <label className="general-toggle-tile">
          <input type="checkbox" checked={memorySettings.periodicScanEnabled} disabled={pending} onChange={event => void act(() => api.saveMemorySettings({ ...memorySettings, periodicScanEnabled: event.target.checked }), '定期静默扫描设置已保存。')} />
          <span>固定周期静默扫描会话</span>
        </label>
      </div>
      <div className="general-learning-fields">
        <label className="general-card-field">固定扫描周期
          <select aria-label="固定扫描周期" disabled={pending || !memorySettings.periodicScanEnabled} value={memorySettings.periodicScanIntervalHours} onChange={event => void act(() => api.saveMemorySettings({ ...memorySettings, periodicScanIntervalHours: Number(event.target.value) }), '固定扫描周期已保存。')}>
            {[1, 2, 4, 6, 8, 12, 24, 72, 168].map(hours => <option key={hours} value={hours}>每 {hours} 小时{hours === 4 ? '（默认）' : ''}</option>)}
          </select>
        </label>
        <label className="general-card-field">新沉淀 Skill 默认生效范围
          <select aria-label="新沉淀 Skill 默认生效范围" disabled={pending} value={memorySettings.defaultLearnedSkillScope} onChange={event => void act(() => api.saveMemorySettings({ ...memorySettings, defaultLearnedSkillScope: event.target.value as 'global' | 'project' | 'disabled' }), '默认 Skill 生效范围已保存。')}>
            <option value="global">全局生效（默认）</option>
            <option value="project">仅当前项目</option>
            <option value="disabled">暂不启用</option>
          </select>
        </label>
      </div>
      {snapshot.autoLearningStatus && (
        <div className="general-card-status">
          <span>
            已扫描 <strong>{snapshot.autoLearningStatus.scannedSessionsCount}</strong> 个会话 · 生效记忆 <strong>{snapshot.autoLearningStatus.activeMemoriesCount}</strong> 条 · 自动沉淀技能 <strong>{snapshot.autoLearningStatus.learnedSkillsCount}</strong> 个
          </span>
          <span>{snapshot.autoLearningStatus.lastScanAt ? `上次补扫 ${new Date(snapshot.autoLearningStatus.lastScanAt).toLocaleString('zh-CN')}` : '尚未执行定期补扫'}</span>
        </div>
      )}
      <div className="general-card-footer">
        <p className="field-hint">自动跳过一次性查询、Jira 单据、读文件与定时任务，并拦截凭据与敏感信息。</p>
        {api.runAutoLearningScan && (
          <div className="general-card-footer-actions">
            <button type="button" className="secondary-button" disabled={pending} onClick={() => void act(async () => {
              const res = await api.runAutoLearningScan!();
              if (res.skippedReason) throw new Error(`扫描已跳过（${res.skippedReason}）`);
              return res;
            }, '自动记忆与技能扫描已完成。')}>立即扫描已完成会话</button>
          </div>
        )}
      </div>
    </section>
    <ProfileSettings preferences={snapshot.preferences} pending={pending} act={act} api={api} />
    <Updates snapshot={snapshot} pending={pending} act={act} api={api} />
  </div>;
}

const runtimeOptions: { kind: RuntimeKind; name: string; description: string; positioning: string }[] = [
  { kind: 'codex', name: 'Codex Runtime', description: '兼容现有 Codex App Server 会话，可在会话中选择。', positioning: 'Codex 会话兼容与通用代码任务。' },
  { kind: 'claude_agent_sdk', name: 'Claude Agent SDK Runtime', description: '通过官方 Claude Agent SDK 运行，使用模型中转站中的地址、模型和凭据。', positioning: 'Claude Agent SDK 能力与 Anthropic-compatible 模型服务。' },
  { kind: 'antigravity_sdk', name: 'Antigravity SDK', description: '安装包内置。选择 Gemini 模型时自动匹配，使用支持 Gemini 原生 API 的中转站。', positioning: 'Gemini Agent、原生 Subagents 分派、多开发 Agent 并行 Worktree 与受控工作区工具。' },
];

function RuntimeSettings({ api, pending, act, access, antigravity, onRuntimeChecked }: Operations & { access: NonNullable<SettingsSnapshot['runtimeAccess']>; antigravity?: SettingsSnapshot['antigravity']; onRuntimeChecked?: (kind: RuntimeKind, health: RuntimeHealth) => void }) {
  const [health, setHealth] = useState<Partial<Record<RuntimeKind, RuntimeHealth>>>({});
  const [checking, setChecking] = useState<RuntimeKind | ''>('');

  async function check(kind: RuntimeKind) {
    setChecking(kind);
    try {
      const result = await api.checkRuntime(kind);
      setHealth(current => ({ ...current, [kind]: result }));
      onRuntimeChecked?.(kind, result);
    } catch (reason) {
      const result = { available: false, compatible: false, version: '', detail: failure(reason) };
      setHealth(current => ({ ...current, [kind]: result }));
      onRuntimeChecked?.(kind, result);
    } finally {
      setChecking('');
    }
  }
  useEffect(() => {
    let active = true;
    void Promise.all(runtimeOptions.map(async option => {
      try {
        const result = await api.checkRuntime(option.kind);
        if (active) {
          setHealth(current => ({ ...current, [option.kind]: result }));
          onRuntimeChecked?.(option.kind, result);
        }
      } catch (reason) {
        if (active) {
          const result = { available: false, compatible: false, version: '', detail: failure(reason) };
          setHealth(current => ({ ...current, [option.kind]: result }));
          onRuntimeChecked?.(option.kind, result);
        }
      }
    }));
    return () => { active = false; };
  }, [api, onRuntimeChecked]);

  function healthText(value?: RuntimeHealth) {
    if (!value) return '正在检查运行时…';
    if (value.compatible) return `可用 · ${value.version || '版本未知'}${value.buildNumber ? ` · 构建 ${value.buildNumber}` : ''}${value.sandbox === 'unverified' ? ' · 沙箱待验收' : ''}`;
    return value.detail || '运行时不可用';
  }
  return <section aria-label="Runtime 设置">
    <h3>会话执行权限</h3>
    <div className="theme-options" role="group" aria-label="所有会话的执行权限">
      {([{ mode: 'full', label: '完全访问' }, { mode: 'confirm', label: '按需确认' }] as const).map(({ mode, label }) =>
        <button key={mode} type="button" className={access === mode ? 'selected' : ''} aria-pressed={access === mode} disabled={pending}
          onClick={() => act(() => api.setRuntimeAccess(mode), '已保存所有会话的执行权限。')}>{label}{access === mode && <Icon name="check" />}</button>)}
    </div>
    <p className="section-description">Codex、Claude 和 Antigravity SDK 共用全局会话执行权限（默认完全访问），在按需确认模式下也可一键切换为完全访问。</p>
    <div className="section-heading"><div><h3>Runtime 组件状态</h3><p>Runtime 按会话独立选择。请在输入区模型旁或新建会话窗口选择运行时。</p></div></div>
    <div className="runtime-options">
      {runtimeOptions.map(option => {
        const kind = option.kind;
        const experimental = isAntigravityRuntime(kind);
        const flags = antigravity ?? { antigravity_sdk: true };
        const current = health[option.kind];
        return <div className="runtime-choice" key={option.kind}>
          <span className="runtime-choice-body"><strong>{option.name}</strong><small>{option.description}</small><small className="runtime-position">定位：{option.positioning}</small><span className={`runtime-health ${current?.compatible ? 'ready' : 'unready'}`}><span className="status-dot" />{healthText(current)}</span>{current?.upstreamCommit && <small className="runtime-provenance">上游 commit：{current.upstreamCommit}</small>}</span>
          <button type="button" className="icon-button runtime-check" aria-label={`检查 ${option.name}`} title={`检查 ${option.name}`} disabled={pending || checking === option.kind} onClick={event => { event.preventDefault(); void check(option.kind); }}><Icon name="refresh" /></button>
          {experimental && api.saveAntigravitySettings && <label className="checkbox-row"><input type="checkbox" checked={Boolean(flags[kind])} aria-label={`启用 ${option.name}`} disabled={pending} onChange={event => {
            const enabled = event.target.checked;
            void act(() => api.saveAntigravitySettings!({ ...flags, [kind]: enabled }), enabled ? '实验 Runtime 已启用。' : '实验 Runtime 已停用。').then(saved => { if (saved) void check(kind); });
          }} />启用</label>}
        </div>;
      })}
    </div>
    <div className="runtime-note"><Icon name="shield" /><p>运行时不会静默回退。运行时未就绪时，新会话会明确提示原因；请先检查对应组件和凭据后再创建新会话。</p></div>
  </section>;
}

function WeComSettings({ snapshot, api, act, pending }: Operations & { snapshot: SettingsSnapshot }) {
  const settings = snapshot.wecom ?? { targets: [], deliveries: [] };
  const [selectedId, setSelectedId] = useState('');
  const current = settings.targets.find(target => target.id === selectedId);
  const [name, setName] = useState(''); const [purpose, setPurpose] = useState<'private_group' | 'team_group'>('private_group');
  const [webhookUrl, setWebhookUrl] = useState(''); const [enabled, setEnabled] = useState(true);
  const [users, setUsers] = useState(''); const [mobiles, setMobiles] = useState('');
  const [workspaceIds, setWorkspaceIds] = useState<string[]>([]); const [runtimeKinds, setRuntimeKinds] = useState<RuntimeKind[]>([]);
  const [policy, setPolicy] = useState({ onCompleted: true, onFailed: true, onError: true, onCancelled: false, onInterrupted: true });
  useEffect(() => {
    if (!current) { setName(''); setPurpose('private_group'); setWebhookUrl(''); setEnabled(true); setUsers(''); setMobiles(''); setWorkspaceIds([]); setRuntimeKinds([]); setPolicy({ onCompleted: true, onFailed: true, onError: true, onCancelled: false, onInterrupted: true }); return; }
    setName(current.name); setPurpose(current.purpose); setWebhookUrl(''); setEnabled(current.enabled); setUsers(current.mentionedUserIds?.join('\n') ?? ''); setMobiles(current.mentionedMobiles?.join('\n') ?? ''); setWorkspaceIds(current.workspaceIds ?? []); setRuntimeKinds(current.runtimeKinds ?? []); setPolicy(current.eventPolicy);
  }, [selectedId, snapshot.wecom]);
  async function save(event: FormEvent) {
    event.preventDefault();
    const saved = await act(() => api.saveWeComTarget({ ...(current ? { id: current.id } : {}), name: name.trim(), purpose, ...(webhookUrl.trim() ? { webhookUrl: webhookUrl.trim() } : {}), enabled, ...(purpose === 'team_group' ? { mentionedUserIds: users.split(/[\n,;]+/).map(value => value.trim()).filter(Boolean), mentionedMobiles: mobiles.split(/[\n,;]+/).map(value => value.trim()).filter(Boolean) } : {}), workspaceIds, runtimeKinds, eventPolicy: policy }), '企业微信通知目标已保存，Webhook 不会回显。');
    if (saved) setWebhookUrl('');
  }
  return <section aria-label="企业微信通知设置">
    <div className="section-heading"><div><h3>企业微信群机器人</h3><p>通知由本机主进程发送，失败不会改变会话结果。Webhook 密钥使用 Windows 凭据保护。</p></div><button className="secondary-button" disabled={pending} onClick={() => setSelectedId('')}><Icon name="plus" />新增目标</button></div>
    <div className="credential-note"><Icon name="shield" /><p>机器人只能向其所在群发消息，不支持直达个人聊天。专属通知请创建仅包含目标人员的专属群；普通群可填写成员 UserID 或手机号进行 @。</p></div>
    <div className="managed-list">{!settings.targets.length && <div className="settings-empty">尚未配置企业微信群机器人。</div>}{settings.targets.map(target => <div className={`managed-row ${target.id === selectedId ? 'selected' : ''}`} key={target.id}><button className="managed-select" onClick={() => setSelectedId(target.id)}><Icon name="chat" /><span><strong>{target.name}</strong><small>{target.purpose === 'private_group' ? '专属通知群' : '普通群聊'} · {target.hasCredential ? '凭据已保存' : '缺少 Webhook'} · {target.enabled ? '已启用' : '已停用'}</small></span></button><button className="secondary-button" disabled={pending || !target.enabled || !target.hasCredential} onClick={() => void act(async () => { const result = await api.testWeComTarget(target.id); if (result.status !== 'sent') throw new Error(result.errorSummary || '测试消息未发送成功'); }, '测试消息已发送；请确认目标群实际收到。')}>测试发送</button></div>)}</div>
    <form className="settings-form" onSubmit={save}><h4>{current ? '编辑通知目标' : '新增通知目标'}</h4><label htmlFor="wecom-name">目标名称</label><input id="wecom-name" value={name} onChange={event => setName(event.target.value)} maxLength={80} required disabled={pending} placeholder="例如：我的个人通知群" />
      <label htmlFor="wecom-purpose">用途</label><select id="wecom-purpose" value={purpose} onChange={event => setPurpose(event.target.value as typeof purpose)} disabled={pending}><option value="private_group">专属通知群</option><option value="team_group">普通群聊</option></select>
      <label htmlFor="wecom-webhook">群机器人 Webhook{current?.hasCredential && <span className="saved-secret"><Icon name="check" />已安全保存</span>}</label><input id="wecom-webhook" type="password" autoComplete="new-password" value={webhookUrl} onChange={event => setWebhookUrl(event.target.value)} disabled={pending} required={!current?.hasCredential} placeholder={current?.hasCredential ? '留空保留，输入新 Webhook 以替换' : 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…'} />
      <label className="checkbox-row"><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} disabled={pending} />启用该通知目标</label>
      {purpose === 'team_group' && <><label htmlFor="wecom-users">@成员 UserID（每行或逗号分隔）</label><textarea id="wecom-users" rows={3} value={users} onChange={event => setUsers(event.target.value)} disabled={pending} placeholder="企业微信内部 UserID" /><label htmlFor="wecom-mobiles">@成员手机号（可选）</label><textarea id="wecom-mobiles" rows={2} value={mobiles} onChange={event => setMobiles(event.target.value)} disabled={pending} placeholder="仅填写用户主动提供且属于目标群的手机号" /></>}
      <fieldset className="settings-form"><legend>适用 Runtime（全不选表示全部）</legend>{runtimeOptions.map(({ kind, name }) => <label className="checkbox-row" key={kind}><input type="checkbox" checked={runtimeKinds.includes(kind)} onChange={event => setRuntimeKinds(values => event.target.checked ? [...values, kind] : values.filter(value => value !== kind))} disabled={pending} />{name}</label>)}</fieldset>
      <fieldset className="settings-form"><legend>默认通知事件</legend>{([['onCompleted', '会话完成'], ['onFailed', '会话失败'], ['onError', '会话异常'], ['onInterrupted', '会话中断'], ['onCancelled', '用户取消']] as const).map(([key, label]) => <label className="checkbox-row" key={key}><input type="checkbox" checked={policy[key]} onChange={event => setPolicy(value => ({ ...value, [key]: event.target.checked }))} disabled={pending} />{label}</label>)}</fieldset>
      <div className="settings-actions">{current && <><button className="secondary-button" type="button" disabled={pending || !current.enabled || !current.hasCredential} onClick={() => void act(async () => { const result = await api.testWeComTarget(current.id); if (result.status !== 'sent') throw new Error(result.errorSummary || '测试消息未发送成功'); }, '测试消息已发送；请确认目标群实际收到。')}>发送测试</button><button className="danger-button" type="button" disabled={pending} onClick={async () => { if (await act(() => api.deleteWeComTarget(current.id), '目标与本机 Webhook 凭据已删除。')) setSelectedId(''); }}>删除目标</button></>}<button className="primary-button" type="submit" disabled={pending || !name.trim()}>{pending ? '正在保存…' : '保存目标'}<Icon name="check" /></button></div>
    </form>
    <h4>通知历史（最近 {settings.deliveries.length} 条）</h4><div className="managed-list">{!settings.deliveries.length && <div className="settings-empty">暂无通知发送记录。</div>}{settings.deliveries.map(item => <div className="managed-row" key={item.id}><div className="managed-select"><Icon name={item.status === 'sent' ? 'check' : 'alert'} /><span><strong>{item.targetName} · {item.status === 'sent' ? '已发送' : item.status === 'sending' ? '发送中' : '失败'}</strong><small>{new Date(item.createdAt).toLocaleString('zh-CN')} · {item.kind === 'test' ? '测试' : item.kind === 'manual_retry' ? '手动重试' : item.eventType ?? '终态通知'} · 尝试 {item.attempts} 次</small><small>{item.errorSummary || item.content.replace(/\n/g, ' · ')}</small></span></div>{item.status === 'failed' && <button className="secondary-button" disabled={pending} onClick={() => void act(async () => { const result = await api.retryWeComDelivery(item.id); if (result.status !== 'sent') throw new Error(result.errorSummary || '重试未发送成功'); }, '重试操作已完成；请确认目标群实际收到。')}>重试</button>}</div>)}</div>
  </section>;
}

function Updates({ snapshot, api, act, pending }: Operations & { snapshot: SettingsSnapshot }) {
  const [status, setStatus] = useState<UpdateStatus>(snapshot.update);
  const [url, setUrl] = useState(snapshot.updateUrl);
  useEffect(() => setUrl(snapshot.updateUrl), [snapshot.updateUrl]);
  useEffect(() => setStatus(snapshot.update), [snapshot.update]);
  useEffect(() => api.onUpdateStatus(next => setStatus(next)), [api]);
  async function check() { await act(async () => setStatus(await api.checkForUpdate()), '更新检查已完成。'); }
  async function download() { await act(async () => setStatus(await api.downloadUpdate()), '更新下载已开始。'); }
  const mode = snapshot.preferences.updateMode ?? 'automatic';
  const updating = ['checking', 'downloading', 'downloaded'].includes(status.state);
  const changed = url.trim() !== snapshot.updateUrl;
  return <section aria-label="更新设置" className="general-card">
    <div className="general-card-header">
      <div className="general-card-title">
        <h4>应用更新与版本</h4>
        <p>每次启动时自动检查；自动模式后台下载，手动模式需手动确认下载。</p>
      </div>
      <span className="general-card-pill" aria-label="当前应用版本">v{snapshot.appVersion}</span>
    </div>
    <form className="general-card-field" onSubmit={event => { event.preventDefault(); void act(() => api.saveUpdateUrl(url.trim()), '更新地址已保存。'); }}>
      <label htmlFor="update-url">更新地址</label>
      <div className="general-inline-row">
        <input id="update-url" type="url" aria-label="更新地址" value={url} onChange={event => setUrl(event.target.value)} disabled={pending || updating} required maxLength={2000} />
        <button className="secondary-button" type="submit" disabled={pending || updating || !changed}>保存地址</button>
      </div>
    </form>
    <div className="general-card-status">
      <div>
        <strong>{updateText(status)}</strong>
        {status.version && status.version !== snapshot.appVersion && <span> · 可用版本 {status.version}</span>}
      </div>
      <div className="general-mode-group" role="radiogroup" aria-label="更新方式">
        <label className={`general-mode-option${mode === 'automatic' ? ' selected' : ''}`}>
          <input type="radio" name="update-mode" checked={mode === 'automatic'} disabled={pending} onChange={() => { void act(() => api.savePreferences({ ...snapshot.preferences, updateMode: 'automatic' }), '已切换为自动更新。'); }} />自动更新
        </label>
        <label className={`general-mode-option${mode === 'manual' ? ' selected' : ''}`}>
          <input type="radio" name="update-mode" checked={mode === 'manual'} disabled={pending} onChange={() => { void act(() => api.savePreferences({ ...snapshot.preferences, updateMode: 'manual' }), '已切换为手动更新。'); }} />手动更新
        </label>
      </div>
      {status.progress !== undefined && <progress max="100" value={status.progress} />}
    </div>
    <div className="general-card-footer">
      <p className="field-hint">支持 GitHub 仓库或提供 latest.yml 的 HTTPS 目录；更新重启后保留项目、会话和配置。</p>
      <div className="general-card-footer-actions">
        {snapshot.preferences.skippedUpdateVersion && <button type="button" className="secondary-button" disabled={pending} onClick={() => { const { skippedUpdateVersion: _skipped, ...preferences } = snapshot.preferences; void act(() => api.savePreferences(preferences), '已恢复检查所有版本。'); }}>恢复检查已跳过版本</button>}
        <button type="button" className="secondary-button" disabled={pending || updating || changed} onClick={() => { void check(); }}><Icon name="refresh" />检查更新</button>
        {status.state === 'available' && <><button type="button" className="primary-button" disabled={pending || changed} onClick={() => { void download(); }}>下载更新</button><button type="button" className="secondary-button" disabled={pending} onClick={() => { void act(() => api.savePreferences({ ...snapshot.preferences, skippedUpdateVersion: status.version }), `已跳过版本 ${status.version}。`); }}>跳过此版本</button></>}
        {status.state === 'downloaded' && <button type="button" className="primary-button" disabled={pending} onClick={() => { void api.installUpdate(); }}>重启并更新</button>}
      </div>
    </div>
  </section>;
}

const REASONING_EFFORT_OPTIONS: Array<{ value: '' | ReasoningEffort; label: string }> = [
  { value: '', label: '模型默认' },
  { value: 'none', label: '无' },
  { value: 'minimal', label: '最低' },
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
  { value: 'xhigh', label: '超高' },
];

function resolveProviderDefaults(profile?: ProviderProfile, fallbackDefaults?: SessionModelDefaults): { model: string; reasoning: '' | ReasoningEffort } {
  if (!profile) return { model: '', reasoning: '' };
  if (profile.defaultModel && profile.models.includes(profile.defaultModel)) {
    return { model: profile.defaultModel, reasoning: profile.defaultReasoningEffort ?? '' };
  }
  if (fallbackDefaults && fallbackDefaults.providerId === profile.id && profile.models.includes(fallbackDefaults.model)) {
    return { model: fallbackDefaults.model, reasoning: fallbackDefaults.reasoningEffort ?? '' };
  }
  return { model: profile.models[0] || '', reasoning: profile.defaultReasoningEffort ?? '' };
}

function Providers({ profiles, sessionModelDefaults, pending, act, api }: Operations & { profiles: ProviderProfile[]; sessionModelDefaults?: SessionModelDefaults }) {
  const validDefaults = sessionModelDefaults && profiles.some(item => item.id === sessionModelDefaults.providerId && item.models.includes(sessionModelDefaults.model))
    ? sessionModelDefaults
    : undefined;
  const [selected, setSelected] = useState(validDefaults?.providerId || profiles[0]?.id || '');
  const initial = profiles.find(item => item.id === selected);
  const [name, setName] = useState(initial?.name || '默认中转站');
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl || '');
  const [models, setModels] = useState(initial?.models.join('\n') || '');
  const [catalog, setCatalog] = useState<ProviderModel[]>(initial?.modelCatalog || initial?.models.map(id => ({ id, name: id })) || []);
  const [modelSearch, setModelSearch] = useState('');
  const [fetchingModels, setFetchingModels] = useState(false);
  const [key, setKey] = useState('');
  const [savedKey, setSavedKey] = useState('');
  const [keyVisible, setKeyVisible] = useState(false);
  const [revealingKey, setRevealingKey] = useState(false);
  const [keyRevealError, setKeyRevealError] = useState('');
  const keyRevealVersion = useRef(0);
  const [deleting, setDeleting] = useState(false);
  const deleteCancelRef = useRef<HTMLButtonElement>(null);
  const initialDefaults = resolveProviderDefaults(initial, validDefaults);
  const [defaultModel, setDefaultModel] = useState(initialDefaults.model);
  const [defaultReasoning, setDefaultReasoning] = useState<'' | ReasoningEffort>(initialDefaults.reasoning);
  useEffect(() => () => { keyRevealVersion.current++; }, []);
  useEffect(() => {
    if (deleting) deleteCancelRef.current?.focus();
  }, [deleting]);
  useEffect(() => {
    const resolved = resolveProviderDefaults(initial, validDefaults);
    setDefaultModel(resolved.model);
    setDefaultReasoning(resolved.reasoning);
  }, [initial?.id, initial?.defaultModel, initial?.defaultReasoningEffort, validDefaults?.providerId, validDefaults?.model, validDefaults?.reasoningEffort]);
  const parsedModelIds = [...new Set(models.split(/[\r\n,]+/).map(value => value.trim()).filter(Boolean))];
  const selectedModelIds = new Set(parsedModelIds);
  const defaultModelOptions = parsedModelIds.map(id => ({
    id,
    name: catalog.find(item => item.id === id)?.name || id,
  }));
  const effectiveDefaultModel = parsedModelIds.includes(defaultModel) ? defaultModel : parsedModelIds[0] || '';
  const searchTerm = modelSearch.trim().toLocaleLowerCase();
  const visibleCatalog = searchTerm ? catalog.filter(item => `${item.id} ${item.name}`.toLocaleLowerCase().includes(searchTerm)) : catalog;
  let canFetchModels = false;
  try { const url = validateUrl(baseUrl); canFetchModels = !!key.trim() || (!!initial?.hasKey && url === initial.baseUrl.replace(/\/$/, '')); } catch { /* 地址填写完整后再启用获取。 */ }
  function resetKeyState() { keyRevealVersion.current++; setKey(''); setSavedKey(''); setKeyVisible(false); setRevealingKey(false); setKeyRevealError(''); }
  function choose(profile?: ProviderProfile) {
    setSelected(profile?.id || '');
    setName(profile?.name || '');
    setBaseUrl(profile?.baseUrl || '');
    setModels(profile?.models.join('\n') || '');
    setCatalog(profile?.modelCatalog || profile?.models.map(id => ({ id, name: id })) || []);
    const resolved = resolveProviderDefaults(profile, validDefaults);
    setDefaultModel(resolved.model);
    setDefaultReasoning(resolved.reasoning);
    resetKeyState();
    setDeleting(false);
  }
  async function toggleKeyVisibility() {
    if (keyVisible) { keyRevealVersion.current++; setKeyVisible(false); setSavedKey(''); setKeyRevealError(''); return; }
    setKeyRevealError('');
    if (key) { setKeyVisible(true); return; }
    if (!initial?.hasKey) return;
    let url: string;
    try { url = validateUrl(baseUrl); } catch { setKeyRevealError('请先填写有效的中转站地址。'); return; }
    if (url !== initial.baseUrl.replace(/\/$/, '')) { setKeyRevealError('请恢复已保存的中转站地址后再查看该 API Key。'); return; }
    const version = ++keyRevealVersion.current;
    setRevealingKey(true);
    try {
      const value = await api.revealModelProviderApiKey({ id: initial.id, baseUrl: url });
      if (version === keyRevealVersion.current) { setSavedKey(value); setKeyVisible(true); }
    } catch (reason) {
      if (version === keyRevealVersion.current) setKeyRevealError(failure(reason));
    } finally { if (version === keyRevealVersion.current) setRevealingKey(false); }
  }
  async function fetchModels() {
    setFetchingModels(true);
    try { const rows = await api.fetchProviderModels({ ...(selected ? { id: selected } : {}), baseUrl: validateUrl(baseUrl), ...(key.trim() ? { apiKey: key.trim() } : {}) }); setCatalog(rows); setModels(rows.map(item => item.id).join('\n')); }
    finally { setFetchingModels(false); }
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    let savedProfile: ProviderProfile | undefined;
    let savedDefaults = false;
    const ok = await act(async () => {
      const url = validateUrl(baseUrl);
      const ids = [...new Set(models.split(/[\r\n,]+/).map(item => item.trim()).filter(Boolean))];
      if (!name.trim()) throw new Error('请填写中转站名称。');
      if (!ids.length) throw new Error('请至少填写一个模型 ID。');
      if ((!initial?.hasKey || url !== initial.baseUrl.replace(/\/$/, '')) && !key.trim()) throw new Error('新增或更换中转站地址时，请填写独立 API Key。');
      const nextDefaultModel = ids.includes(defaultModel) ? defaultModel : ids[0];
      savedProfile = await api.saveModelProvider({
        ...(selected ? { id: selected } : {}),
        name: name.trim(),
        baseUrl: url,
        models: ids,
        modelCatalog: catalog.filter(item => ids.includes(item.id)),
        ...(nextDefaultModel ? { defaultModel: nextDefaultModel } : {}),
        ...(defaultReasoning ? { defaultReasoningEffort: defaultReasoning } : {}),
        ...(key.trim() ? { apiKey: key.trim() } : {}),
      });
      if (nextDefaultModel && (!validDefaults || validDefaults.providerId === savedProfile.id)) {
        await api.saveSessionModelDefaults({
          providerId: savedProfile.id,
          model: nextDefaultModel,
          ...(defaultReasoning ? { reasoningEffort: defaultReasoning } : {}),
        });
      }
      savedDefaults = Boolean(nextDefaultModel);
    }, () => savedDefaults ? '模型配置与默认模型、推理强度已保存。' : '模型配置已保存。');
    if (ok) {
      if (savedProfile) {
        setSelected(savedProfile.id);
        setModels(savedProfile.models.join('\n'));
        setCatalog(savedProfile.modelCatalog || savedProfile.models.map(id => ({ id, name: id })));
      }
      resetKeyState();
    }
  }
  async function confirmDelete() {
    if (!selected) return;
    const remaining = profiles.filter(item => item.id !== selected);
    const ok = await act(() => api.deleteModelProvider(selected), '中转站已删除。');
    if (ok) {
      setDeleting(false);
      choose(remaining[0]);
    }
  }
  return <section aria-label="模型中转站管理"><div className="section-heading"><div><h3>连接您的模型</h3><p>为不同中转站分别配置模型与加密凭据。</p></div><button className="secondary-button" onClick={() => choose()} disabled={pending}><Icon name="plus" />新增中转站</button></div>
    {profiles.length > 0 && <div className="provider-pills" aria-label="已配置中转站">{profiles.map(profile => <button key={profile.id} className={selected === profile.id ? 'selected' : ''} onClick={() => choose(profile)} disabled={pending}>{profile.name}<span>{profile.models.length} 个模型{validDefaults?.providerId === profile.id ? ' · 默认' : ''}</span></button>)}</div>}
    <form className="settings-form" onSubmit={save}>
      <div className="provider-defaults-card" role="group" aria-label="默认模型与推理配置">
        <div className="provider-defaults-header">
          <h4>默认模型与推理</h4>
        </div>
        {defaultModelOptions.length > 0 ? <div className="provider-defaults-grid">
          <div className="provider-defaults-field"><label htmlFor="default-model">默认模型</label><select id="default-model" value={effectiveDefaultModel} disabled={pending} onChange={event => setDefaultModel(event.target.value)}>{defaultModelOptions.map(item => <option key={item.id} value={item.id}>{item.name === item.id ? item.id : `${item.name}（${item.id}）`}</option>)}</select></div>
          <div className="provider-defaults-field"><label htmlFor="default-reasoning">推理强度</label><select id="default-reasoning" value={defaultReasoning} disabled={pending} onChange={event => setDefaultReasoning(event.target.value as '' | ReasoningEffort)}>{REASONING_EFFORT_OPTIONS.map(option => <option key={option.value || 'default'} value={option.value}>{option.label}</option>)}</select></div>
        </div> : <p className="provider-defaults-empty">请先在下方填写或获取至少一个模型 ID。</p>}
      </div>
      <label htmlFor="provider-name">中转站名称</label><input id="provider-name" value={name} onChange={e => setName(e.target.value)} required maxLength={80} disabled={pending} autoComplete="off" placeholder="例如：研发主中转" />
      <label htmlFor="provider-url">API Base URL<span>HTTPS</span></label><input id="provider-url" type="url" value={baseUrl} onChange={e => { keyRevealVersion.current++; setBaseUrl(e.target.value); setSavedKey(''); setKeyVisible(false); setRevealingKey(false); setKeyRevealError(''); }} placeholder="https://gateway.example/v1" autoComplete="off" required disabled={pending} /><p className="field-hint">需支持 OpenAI Responses API 和流式输出。</p>
      <label htmlFor="provider-key">API Key{initial?.hasKey && <span className="saved-secret"><Icon name="check" />已加密保存</span>}</label><div className="provider-api-key-field"><input id="provider-key" type={keyVisible ? 'text' : 'password'} value={key || savedKey} onChange={e => { setKey(e.target.value); setSavedKey(''); setKeyRevealError(''); }} autoComplete="new-password" spellCheck={false} required={!initial?.hasKey} disabled={pending || revealingKey} placeholder={initial?.hasKey ? '************（留空保留；更换地址时需填写新密钥）' : '请输入独立 API Key'} /><button type="button" className="provider-api-key-toggle" aria-label={keyVisible ? '隐藏 API Key' : '显示 API Key'} title={revealingKey ? '正在读取已保存 API Key…' : keyVisible ? '隐藏 API Key' : '显示 API Key'} aria-pressed={keyVisible} disabled={pending || revealingKey || (!initial?.hasKey && !key)} onClick={() => void toggleKeyVisibility()}><Icon name={keyVisible ? 'eye-off' : 'eye'} /></button></div>{keyRevealError && <p className="field-hint provider-key-error" role="alert">{keyRevealError}</p>}
      <div className="settings-actions model-fetch-actions"><button type="button" className="secondary-button" onClick={() => void act(fetchModels, '已从中转站获取模型列表，默认已全选。')} disabled={pending || fetchingModels || !canFetchModels}>{fetchingModels ? '正在获取模型…' : '从中转站获取模型列表'}<Icon name="refresh" /></button></div>
      <label htmlFor="provider-model">模型 ID<span>每行一个，可配置多个</span></label><textarea id="provider-model" value={models} onChange={e => { setModels(e.target.value); setCatalog(e.target.value.split(/[\r\n,]+/).map(id => id.trim()).filter(Boolean).map(id => ({ id, name: catalog.find(item => item.id === id)?.name || id }))); }} rows={3} required disabled={pending} placeholder="填写实际模型 ID，每行一个" />
      {catalog.length > 0 && <><div className="provider-model-search"><label htmlFor="provider-model-search">搜索模型</label><input id="provider-model-search" type="search" value={modelSearch} onChange={event => setModelSearch(event.target.value)} placeholder="输入模型 ID 或名称" disabled={pending || fetchingModels} /><small aria-live="polite">显示 {visibleCatalog.length} / {catalog.length}</small></div><div className="provider-model-selection" aria-label="模型批量选择"><button type="button" className="secondary-button" disabled={pending || fetchingModels} onClick={() => setModels([...new Set([...catalog.map(item => item.id), ...selectedModelIds])].join('\n'))}>全选</button><button type="button" className="secondary-button" disabled={pending || fetchingModels} onClick={() => setModels([...selectedModelIds].filter(id => !catalog.some(item => item.id === id)).concat(catalog.filter(item => !selectedModelIds.has(item.id)).map(item => item.id)).join('\n'))}>反选</button><small>已启用 {catalog.filter(item => selectedModelIds.has(item.id)).length} / {catalog.length}</small></div><div className="provider-model-table"><table aria-label="模型列表"><thead><tr><th scope="col">启用</th><th scope="col">模型 ID</th><th scope="col">模型名称</th></tr></thead><tbody>{visibleCatalog.map(item => <tr key={item.id}><td><input type="checkbox" aria-label={`启用模型 ${item.id}`} checked={selectedModelIds.has(item.id)} onChange={event => { const ids = new Set(selectedModelIds); event.target.checked ? ids.add(item.id) : ids.delete(item.id); setModels([...ids].join('\n')); }} disabled={pending || fetchingModels} /></td><td><code>{item.id}</code></td><td>{item.name}</td></tr>)}</tbody></table>{visibleCatalog.length === 0 && <p className="provider-model-empty">没有匹配的模型</p>}</div></>}
      <div className="credential-note"><Icon name="shield" /><p>API Key 加密保存在本机，默认以星号遮挡；点击眼睛可查看，留空保存会保留已保存密钥。模型是否支持完整 Agent 能力，需通过真实会话验证。</p></div>
      <div className="settings-actions">{selected && <button type="button" className="danger-button" onClick={() => setDeleting(true)} disabled={pending}>删除中转站</button>}<button className="primary-button" type="submit" disabled={pending}>{pending ? '正在保存…' : '保存配置'}<Icon name="check" /></button></div>
    </form>
    {deleting && initial && <div className="modal-backdrop provider-delete-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !pending) setDeleting(false); }} onKeyDown={event => { if (event.key === 'Escape' && !pending) { event.preventDefault(); event.stopPropagation(); setDeleting(false); } }}>
      <div className="settings-modal provider-delete-modal" role="alertdialog" aria-modal="true" aria-labelledby="provider-delete-title" aria-describedby="provider-delete-desc">
        <div className="modal-heading">
          <span className="modal-icon provider-delete-icon"><Icon name="alert" /></span>
          <div><h2 id="provider-delete-title">确认删除中转站</h2><p>删除后无法撤销</p></div>
          <button type="button" className="icon-button" aria-label="关闭删除确认" disabled={pending} onClick={() => setDeleting(false)}><Icon name="close" /></button>
        </div>
        <p id="provider-delete-desc" className="provider-delete-message">确认删除中转站“{initial.name}”吗？本机加密保存的 API Key 将同步移除，历史会话仍保留来源记录。</p>
        <div className="modal-actions">
          <button ref={deleteCancelRef} type="button" className="secondary-button" onClick={() => setDeleting(false)} disabled={pending}>取消</button>
          <button type="button" className="danger-button provider-delete-confirm-button" disabled={pending} onClick={() => void confirmDelete()}>{pending ? '正在删除…' : '确认删除'}</button>
        </div>
      </div>
    </div>}
  </section>;
}

const conversationFontSizes = Array.from(
  { length: CONVERSATION_FONT_SIZE.max - CONVERSATION_FONT_SIZE.min + 1 },
  (_, index) => CONVERSATION_FONT_SIZE.min + index
);

function ConversationTypography({ preferences, api, pending, act }: Operations & { preferences: Preferences }) {
  const { conversationFont, conversationFontSize } = preferences;
  const [fonts, setFonts] = useState<SystemFont[]>();
  const [fontError, setFontError] = useState('');
  useEffect(() => {
    let active = true;
    void api.listSystemFonts().then(items => {
      if (active) setFonts(items);
    }).catch(reason => {
      if (active) setFontError(failure(reason));
    });
    return () => { active = false; };
  }, [api]);
  function save(font: string | undefined, size: number | undefined, notice = '会话字体与字号已保存。') {
    return act(() => api.savePreferences({ ...preferences, conversationFont: font, conversationFontSize: size }), notice);
  }
  const savedFontMissing = conversationFont && !fonts?.some(font => font.family === conversationFont);
  return <div role="group" aria-labelledby="conversation-typography-heading">
    <h4 id="conversation-typography-heading">会话字体与字号</h4>
    <div className="conversation-typography-controls">
      <div>
        <label htmlFor="conversation-font">字体</label>
        <select id="conversation-font" value={conversationFont ?? ''} disabled={pending || !fonts?.length}
          onChange={event => { void save(event.currentTarget.value || undefined, conversationFontSize); }}>
          <option value="">{fonts ? '默认字体' : fontError ? '字体列表不可用' : '正在加载系统字体…'}</option>
          {savedFontMissing && <option value={conversationFont}>{conversationFont}{fonts ? '（当前不可用）' : ''}</option>}
          {fonts?.map(font => <option key={font.family} value={font.family}>{font.label === font.family ? font.family : `${font.label}（${font.family}）`}</option>)}
        </select>
      </div>
      <div>
        <label htmlFor="conversation-font-size">字号</label>
        <select id="conversation-font-size" value={conversationFontSize ?? ''} disabled={pending} onChange={event => {
          const size = event.currentTarget.value;
          void save(conversationFont, size === '' ? undefined : Number(size));
        }}>
          <option value="">默认字号</option>
          {conversationFontSizes.map(size => <option key={size} value={size}>{size} px</option>)}
        </select>
      </div>
      <button type="button" className="secondary-button" disabled={pending || (!conversationFont && conversationFontSize === undefined)}
        onClick={() => { void save(undefined, undefined, '会话字体与字号已恢复默认。'); }}>恢复默认</button>
    </div>
    {fontError && <p className="field-hint" role="status">{fontError}</p>}
    <p className="conversation-typography-preview" style={conversationTypographyStyle(preferences)}>字体预览 · 精工 Agent 123</p>
  </div>;
}

function Appearance({ preferences, api, pending, act }: Operations & { preferences: Preferences }) {
  const sounds: { value: CompletionSound; label: string; detail: string }[] = [
    { value: 'chime', label: '清脆提示', detail: '默认' },
    { value: 'bright', label: '明亮提示', detail: '三声上扬' },
    { value: 'soft', label: '柔和提示', detail: '轻柔双音' },
    { value: 'off', label: '关闭声音', detail: '仅显示通知' },
  ];
  return <section><div className="section-heading"><div><h3>外观</h3><p>选择适合您的界面风格与主题。</p></div></div><h4>界面风格</h4><div className="style-options">{([{ id: 'jinggong', name: '精工风格', description: '品牌配色与研发工作台' }, { id: 'minimal', name: '极简风格', description: '中性色彩与精简装饰' }] as const).map(option => <button className={`style-choice ${preferences.style === option.id ? 'selected' : ''}`} key={option.id} aria-pressed={preferences.style === option.id} disabled={pending} onClick={() => act(() => api.savePreferences({ ...preferences, style: option.id }), '界面风格已保存。')}><div className={`style-preview preview-${option.id}`}><span /><span /><span /></div><strong>{option.name}</strong><p>{option.description}</p>{preferences.style === option.id && <Icon name="check" />}</button>)}</div>
    <h4>界面主题</h4>
    <div className="theme-options" role="group" aria-label="界面主题">{([{ value: 'dark', label: '深色' }, { value: 'light', label: '浅色' }, { value: 'system', label: '跟随系统' }, { value: 'purple', label: '紫色' }, { value: 'black', label: '黑色' }, { value: 'sky', label: '天空蓝' }, { value: 'grass', label: '草绿色' }] as const).map(option => <button className={preferences.theme === option.value ? 'selected' : ''} key={option.value} aria-pressed={preferences.theme === option.value} disabled={pending} onClick={() => act(() => api.savePreferences({ ...preferences, theme: option.value }), '主题已保存。')}>{option.label}{preferences.theme === option.value && <Icon name="check" />}</button>)}</div>
    <h4>会话文字颜色</h4>
    <div className="theme-options" role="group" aria-label="会话文字颜色">
      {([{ value: 'semantic', label: '多色语义' }, { value: 'blue', label: '蓝色强调' }, { value: 'plain', label: '与正文同色' }] as const).map(option => {
        const selected = (preferences.conversationTextTheme ?? 'semantic') === option.value;
        return <button type="button" key={option.value} className={selected ? 'selected' : ''} aria-pressed={selected} disabled={pending} onClick={() => act(() => api.savePreferences({ ...preferences, conversationTextTheme: option.value }), '会话文字颜色已保存。')}>
          {option.label}{selected && <Icon name="check" />}
        </button>;
      })}
    </div>
    <p className="section-description">应用于助理回复的标题层次与重点文字，多色语义可区分主标题、小标题与加粗重点。</p>
    <h4>图文卡片联网配图</h4>
    <label className="inline-check"><input type="checkbox" checked={preferences.webImageSearch !== false} disabled={pending} onChange={event => void act(() => api.savePreferences({ ...preferences, webImageSearch: event.target.checked }), event.target.checked ? '已开启图文卡片联网配图。' : '已关闭图文卡片联网配图。')} />为助理图文卡片自动联网获取缩略图</label>
    <p className="section-description">由桌面端主进程代理拉取并缓存至本机；内网或离线环境可关闭，关闭后自动降级为彩色图标卡片。</p>
    <ConversationTypography preferences={preferences} api={api} pending={pending} act={act} />
    <h4>会话完成提示音</h4><div className="completion-sounds" aria-label="会话完成提示音">{sounds.map(sound => <button type="button" className={preferences.completionSound === sound.value ? 'selected' : ''} key={sound.value} aria-pressed={preferences.completionSound === sound.value} disabled={pending} onClick={() => act(() => api.savePreferences({ ...preferences, completionSound: sound.value }), '完成提示音已保存。')}><span><strong>{sound.label}</strong><small>{sound.detail}</small></span>{preferences.completionSound === sound.value && <Icon name="check" />}</button>)}</div><button type="button" className="secondary-button sound-preview" disabled={pending} onClick={() => playCompletionSound(preferences.completionSound)}>试听当前提示音</button><p className="section-description">偏好保存在本机，重新启动后仍然生效。提示音在会话完成时播放。</p>
    <h4>启动</h4>
    <label className="inline-check"><input type="checkbox" checked={preferences.startWithWindows !== false} disabled={pending} onChange={event => void act(() => api.savePreferences({ ...preferences, startWithWindows: event.target.checked }), event.target.checked ? '已开启 Windows 启动。' : '已关闭 Windows 启动。')} />随 Windows 启动</label>
    <p className="section-description">开启后，系统登录时自动启动精工Agent，并默认最小化到任务栏。</p>
  </section>;
}

const profilePresets = [
  { id: 'preset-green', label: '精工绿', glyph: '👤' },
  { id: 'preset-blue', label: '研发蓝', glyph: '🧑‍💻' },
  { id: 'preset-orange', label: '交付橙', glyph: '🛠️' },
  { id: 'preset-purple', label: '分析紫', glyph: '📊' },
] as const;

function ProfileSettings({ preferences, api, pending, act }: Operations & { preferences: Preferences }) {
  const initial: UserProfile = preferences.userProfile ?? { name: '您', avatar: 'preset-green', profession: '' };
  const [name, setName] = useState(initial.name);
  const [avatar, setAvatar] = useState(initial.avatar);
  const [profession, setProfession] = useState(initial.profession);
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  function chooseFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.type)) { setError('头像请使用 PNG、JPG、GIF 或 WebP。'); return; }
    const reader = new FileReader();
    reader.onload = () => { if (typeof reader.result === 'string') { setAvatar(reader.result); setError(''); } };
    reader.onerror = () => setError('头像读取失败，请换一张图片。');
    reader.readAsDataURL(file);
  }
  function avatarPreview(value: string) {
    if (value.startsWith('data:image/')) return <img src={value} alt="头像预览" />;
    return <span>{profilePresets.find(item => item.id === value)?.glyph ?? '👤'}</span>;
  }
  return <section aria-label="关于我" className="general-card">
    <div className="general-card-header">
      <div className="general-card-title">
        <h4>关于我</h4>
        <p>显示名称与职业偏向会作为长期背景提供给 Agent；头像仅用于界面展示。</p>
      </div>
    </div>
    <form className="settings-form" onSubmit={event => { event.preventDefault(); void act(() => api.savePreferences({ ...preferences, userProfile: { name: name.trim() || '您', avatar, profession: profession.trim() } }), '个人信息已保存。'); }}>
      <div className="general-card-grid">
        <label className="general-card-field" htmlFor="profile-name">显示名称
          <input id="profile-name" value={name} onChange={event => setName(event.target.value)} maxLength={40} disabled={pending} placeholder="例如：张三" />
        </label>
        <label className="general-card-field" htmlFor="profile-profession">职业偏向
          <input id="profile-profession" value={profession} onChange={event => setProfession(event.target.value)} maxLength={100} disabled={pending} placeholder="例如：MES 项目经理、C# 开发、实施顾问" />
        </label>
      </div>
      <div className="general-card-field">
        <span>头像</span>
        <div className="general-avatar-row">
          <div className="profile-avatar-preview">{avatarPreview(avatar)}<span>{name.trim() || '您'}</span></div>
          <div className="profile-avatar-options" aria-label="选择默认头像">
            {profilePresets.map(item => <button type="button" key={item.id} className={avatar === item.id ? 'selected' : ''} aria-pressed={avatar === item.id} disabled={pending} onClick={() => { setAvatar(item.id); setError(''); }}><span>{item.glyph}</span><small>{item.label}</small></button>)}
            <button type="button" className={`profile-avatar-upload ${avatar.startsWith('data:image/') ? 'selected' : ''}`} disabled={pending} onClick={() => fileRef.current?.click()}><span>{avatar.startsWith('data:image/') ? avatarPreview(avatar) : '＋'}</span><small>上传图片</small></button>
          </div>
          <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden onChange={chooseFile} />
        </div>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="general-card-footer">
        <p className="field-hint">可填写岗位、行业或常用技术方向，帮助会话长期记住您的关注点。</p>
        <div className="general-card-footer-actions">
          <button className="primary-button" type="submit" disabled={pending || !name.trim()}><Icon name="check" />{pending ? '正在保存…' : '保存个人信息'}</button>
        </div>
      </div>
    </form>
  </section>;
}

function Jira({ snapshot, api, act, pending }: Operations & { snapshot: SettingsSnapshot }) {
  const [url, setUrl] = useState(snapshot.jira.baseUrl);
  const [account, setAccount] = useState(snapshot.jira.account);
  const [password, setPassword] = useState('');
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [savedPassword, setSavedPassword] = useState('');
  const [revealing, setRevealing] = useState(false);
  const [passwordError, setPasswordError] = useState('');
  const revealVersion = useRef(0);
  useEffect(() => {
    revealVersion.current++;
    setPasswordVisible(false); setSavedPassword(''); setRevealing(false); setPasswordError('');
    return () => { revealVersion.current++; };
  }, [url, account]);
  async function togglePassword() {
    if (passwordVisible) { setPasswordVisible(false); setSavedPassword(''); return; }
    setPasswordError('');
    if (password || !snapshot.jira.hasPassword) { setPasswordVisible(true); return; }
    const version = ++revealVersion.current;
    setRevealing(true);
    try {
      const value = await api.revealJiraPassword({ baseUrl: url.trim(), account: account.trim() });
      if (version === revealVersion.current) { setSavedPassword(value); setPasswordVisible(true); }
    } catch (reason) {
      if (version === revealVersion.current) setPasswordError(failure(reason));
    } finally { if (version === revealVersion.current) setRevealing(false); }
  }
  const [projectKey, setProjectKey] = useState(snapshot.jira.projectKey || 'NEWDEVGROUP');
  const [dateFieldId, setDateFieldId] = useState(snapshot.jira.dateFieldId || '11116');
  const [testing, setTesting] = useState(false);
  async function save(event: FormEvent) {
    event.preventDefault();
    const saved = await act(async () => {
      let address: URL;
      try { address = new URL(url.trim()); } catch { throw new Error('请输入有效的 Jira HTTP 或 HTTPS 地址。'); }
      if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password) throw new Error('Jira 地址须使用 HTTP 或 HTTPS，且不能包含账号密码。');
      if (!account.trim()) throw new Error('请填写 Jira 账号。');
      if (!snapshot.jira.hasPassword && !password) throw new Error('请填写 Jira 密码。');
      await api.saveJira({ baseUrl: url.trim(), account: account.trim(), projectKey: projectKey.trim() || 'NEWDEVGROUP', dateFieldId: dateFieldId.trim() || '11116', ...(password ? { password } : {}) });
    }, 'Jira 配置已保存，可测试连接或到 Jira 任务页抓取需求。');
    if (saved) { revealVersion.current++; setPassword(''); setPasswordVisible(false); setSavedPassword(''); }
  }
  async function test() {
    setTesting(true);
    let connection: JiraConnectionResult | null = null;
    try { await act(async () => { connection = await api.testJiraConnection(); }, () => connection ? `连接成功：${connection.displayName} · 时区 ${connection.timeZone} · 日报字段 ${connection.fieldName}（${connection.fieldType === 'date' ? '日期' : '日期时间'}）。` : '连接测试完成。'); }
    finally { setTesting(false); }
  }
  return <section><div className="section-heading"><div><h3>Jira 连接</h3><p>保存 Jira 地址和账号，按日报日期抓取真实任务。可直接粘贴 Jira 项目页地址。</p></div></div><form className="settings-form" onSubmit={save}>
    <label htmlFor="jira-url">Jira 域名或项目页地址</label><input id="jira-url" type="url" value={url} onChange={e => setUrl(e.target.value)} placeholder="http://jira.example.com/projects/NEWDEVGROUP" required disabled={pending} autoComplete="off" />
    {/^http:/i.test(url.trim()) && <p className="field-hint jira-http-hint">HTTP 传输未加密，请在可信网络使用。</p>}
    {snapshot.jira.baseUrl && <p className="field-hint">已保存连接：{snapshot.jira.baseUrl}</p>}
    <label htmlFor="jira-account">Jira 账号</label><input id="jira-account" value={account} onChange={e => setAccount(e.target.value)} required disabled={pending} autoComplete="off" />
    <label htmlFor="jira-password">Jira 密码{snapshot.jira.hasPassword && <span className="saved-secret"><Icon name="check" />已安全保存</span>}</label>
    <div className="jira-password-field"><input id="jira-password" type={passwordVisible ? 'text' : 'password'} value={password || savedPassword} onChange={e => { setPassword(e.target.value); setSavedPassword(''); setPasswordError(''); }} required={!snapshot.jira.hasPassword} disabled={pending || revealing} autoComplete="new-password" placeholder={snapshot.jira.hasPassword ? '留空保留，更换地址或账号时重新填写' : '输入密码，保存后可按需查看'} /><button type="button" className="jira-password-toggle" aria-label={passwordVisible ? '隐藏 Jira 密码' : '显示 Jira 密码'} title={revealing ? '正在读取已保存密码…' : passwordVisible ? '隐藏密码' : '显示密码'} aria-pressed={passwordVisible} disabled={pending || revealing} onClick={togglePassword}><Icon name={passwordVisible ? 'eye-off' : 'eye'} /></button></div>
    {passwordError && <p className="form-error" role="alert">{passwordError}</p>}
    <div className="jira-settings-fields"><div><label htmlFor="jira-project-key">默认 Jira 项目（可在任务页切换）</label><input id="jira-project-key" value={projectKey} onChange={e => setProjectKey(e.target.value)} maxLength={80} disabled={pending} placeholder="NEWDEVGROUP" /></div><div><label htmlFor="jira-date-field">日报日期字段 ID</label><input id="jira-date-field" value={dateFieldId} onChange={e => setDateFieldId(e.target.value)} maxLength={80} disabled={pending} placeholder="11116" /></div></div>
    <p className="field-hint">项目页地址只用于提取默认项目，不限制整个任务工作台。默认日期字段 11116；测试连接会核对字段类型与 Jira 账户时区。</p>
    <div className="credential-note"><Icon name="shield" /><p>密码由 Windows 保护。修改连接地址或账号时需重新填写密码。</p></div>
    <div className="settings-actions"><button className="secondary-button" type="button" disabled={pending || revealing || !snapshot.jira.hasPassword} onClick={test}>{testing ? '正在测试…' : '测试已保存连接'}</button><button className="primary-button" type="submit" disabled={pending || revealing}>保存 Jira 配置<Icon name="check" /></button></div>
  </form></section>;
}

export function Documents({ documents, api, act, pending, kind, onKindChange }: Operations & {
  documents: ManagedDocument[]; kind: ManagedDocument['kind']; onKindChange?: (kind: ManagedDocument['kind']) => void;
}) {
  const [system, setSystem] = useState<ProductSystem>(kind === 'requirement' ? '通用' : 'MES5');
  const [selected, setSelected] = useState('');
  const [deleting, setDeleting] = useState('');
  const [importing, setImporting] = useState(false);
  const [editingId, setEditingId] = useState('');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const editorRef = useRef<HTMLDivElement>(null);
  const list = documents.filter(item => item.system === system && item.kind === kind);
  const doc = list.find(item => item.id === selected) || list[0];
  const requirements = kind === 'requirement';
  function resetEditor() { setEditingId(''); setTitle(''); setContent(''); }
  function edit(document: ManagedDocument) { setEditingId(document.id); setTitle(document.name); setContent(document.content); editorRef.current?.scrollIntoView({ block: 'start' }); }
  async function importFile() {
    let result: ManagedDocument | null = null;
    setImporting(true);
    try {
      await act(async () => { result = await api.importDocument({ kind, system }); if (result) { setSelected(result.id); if (requirements) { setEditingId(result.id); setTitle(result.name); setContent(result.content); } } },
        () => result ? `已导入「${result.name}」 · ${result.system} · ${result.content.length.toLocaleString('zh-CN')} 字符（全文已保存）。` : '已取消导入，未新增资料。');
    } finally { setImporting(false); }
  }
  async function saveRequirement(event: FormEvent) {
    event.preventDefault();
    let saved: ManagedDocument | null = null;
    await act(async () => {
      if (!title.trim() || !content.trim()) throw new Error('请填写要求标题和正文。');
      if (content.length > 80000) throw new Error('开发要求正文最多 80,000 字符，请拆分后保存。');
      saved = await api.saveRequirement({ ...(editingId ? { id: editingId } : {}), title: title.trim(), content, system });
      setSelected(saved.id); setEditingId(saved.id); setTitle(saved.name); setContent(saved.content);
    }, () => saved ? `已保存「${saved.name}」 · ${saved.system} · ${saved.content.length.toLocaleString('zh-CN')} 字符。` : '开发要求已保存。');
  }
  return <section aria-label={requirements ? '开发要求与规范管理' : '数据字典管理'}>
    <div className="section-heading"><div><h3>{requirements ? '开发要求与规范' : '数据字典'}</h3><p>{requirements ? '上传文件或直接输入要求，按系统启用，并应用到任务开发与提交检查。' : '按系统维护本地字典，完整资料参与 Agent 全文检索。'}</p></div>{requirements && <button className="secondary-button" disabled={pending} onClick={() => { resetEditor(); editorRef.current?.scrollIntoView({ block: 'start' }); }}><Icon name="plus" />新增要求</button>}</div>
    <div className="document-controls"><label>适用系统<select aria-label="文档适用系统" value={system} onChange={e => { setSystem(e.target.value as ProductSystem); setSelected(''); setDeleting(''); resetEditor(); }} disabled={pending}>{['MES5', 'MES6', 'WMS', '前端', '通用'].map(value => <option key={value}>{value}</option>)}</select></label>{onKindChange && <label>资料类型<select aria-label="文档类型" value={kind} onChange={e => onKindChange(e.target.value as ManagedDocument['kind'])} disabled={pending}><option value="dictionary">数据字典</option><option value="requirement">开发要求与规范</option></select></label>}<button className="primary-button" disabled={pending} onClick={importFile}><Icon name="plus" />{importing ? '正在导入…' : '上传资料'}</button></div>
    <p className="field-hint">{requirements ? '支持上传 TXT、MD、JSON、CSV、SQL、XLSX、DOCX，或在下方直接输入。正文最多 80,000 字符。开发要求供 Agent 参考，提交前不再强制执行规则检查或逐份人工确认。' : '支持 TXT、MD、JSON、CSV、SQL、XLSX、DOCX。大字典按工作表分页，全文保留并可检索。'}</p>
    <div className="managed-list">{!list.length && <div className="settings-empty">暂无{system}{requirements ? '开发要求与规范，请上传文件或直接输入。' : '数据字典，请上传当前有效版本。'}</div>}{list.map(item => <div className={`managed-row ${item.id === doc?.id ? 'selected' : ''}`} key={item.id}><button className="managed-select" aria-label={`查看文档 ${item.name}`} onClick={() => setSelected(item.id)}><Icon name="file" /><span><strong>{item.name}</strong><small>{new Date(item.createdAt).toLocaleString('zh-CN')}</small></span></button><button className="toggle-button" role="switch" aria-checked={item.enabled} aria-label={`${item.enabled ? '停用' : '启用'} ${item.name}`} disabled={pending} onClick={() => act(() => api.setDocumentEnabled(item.id, !item.enabled), item.enabled ? '资料已停用。' : '资料已启用。')}><span />{item.enabled ? '已启用' : '已停用'}</button><button className="danger-button" disabled={pending} onClick={() => setDeleting(item.id)} aria-label={`删除文档 ${item.name}`}>删除</button></div>)}</div>
    {deleting && <div className="delete-confirm"><span>确认删除此资料？已有历史记录仍保留原引用。</span><button onClick={() => setDeleting('')} disabled={pending}>保留</button><button className="danger-button" disabled={pending} onClick={async () => { if (await act(() => api.deleteDocument(deleting), '资料已删除。')) { if (editingId === deleting) resetEditor(); setDeleting(''); } }}>确认删除</button></div>}
    {doc && <div className="document-preview"><div className="preview-heading"><strong>{doc.name}</strong><span>{doc.system} · {doc.enabled ? '已启用' : '已停用'}</span></div><p className="document-digest" title={doc.digest}>校验摘要：{doc.digest.slice(0, 24)}…</p>{doc.kind === 'dictionary' ? <DictionaryPreview key={doc.id} name={doc.name} content={doc.content} /> : <><pre aria-label="文档内容预览">{doc.content}</pre><div className="requirement-preview-actions"><span>{doc.content.length.toLocaleString('zh-CN')} 字符</span><button className="secondary-button" disabled={pending} onClick={() => edit(doc)}>编辑此要求</button></div></>}</div>}
    {requirements && <div className="requirement-editor" ref={editorRef}><form className="settings-form" onSubmit={saveRequirement}><h4>{editingId ? '编辑已有要求' : '直接输入要求'}</h4>{editingId && <p className="field-hint">保存会更新同一份要求，保留其资料 ID。</p>}<label htmlFor="requirement-title">要求标题</label><input id="requirement-title" aria-label="开发要求标题" value={title} onChange={e => setTitle(e.target.value)} disabled={pending} maxLength={200} required placeholder="例如：MES5 开发规范.md" /><p className="field-hint">未填写扩展名时自动保存为 .md；以 .json 结尾时按机器规则格式校验。</p><label htmlFor="requirement-content">要求正文<span>{content.length.toLocaleString('zh-CN')} / 80,000 字符</span></label><textarea id="requirement-content" aria-label="开发要求正文" rows={9} value={content} onChange={e => setContent(e.target.value)} disabled={pending} maxLength={80000} required placeholder="填写项目规范、开发限制和验收要求。" /><div className="settings-actions"><button className="secondary-button" type="button" disabled={pending} onClick={resetEditor}>清空并新建</button><button className="primary-button" disabled={pending || !title.trim() || !content.trim()} type="submit"><Icon name="check" />{pending ? '正在保存…' : '保存开发要求'}</button></div></form></div>}
  </section>;
}

function Memories({ snapshot, projects, currentProjectId, api, act, pending }: Operations & { snapshot: SettingsSnapshot; projects: Project[]; currentProjectId?: string }) {
  const [title, setTitle] = useState(''); const [content, setContent] = useState('');
  const [category, setCategory] = useState<MemoryCategory>('other');
  const [scope, setScope] = useState<MemoryScope>('global');
  const [memoryProjectId, setMemoryProjectId] = useState(currentProjectId || projects[0]?.id || '');
  const [query, setQuery] = useState(''); const [statusFilter, setStatusFilter] = useState<MemoryStatus | 'all'>('all'); const [categoryFilter, setCategoryFilter] = useState<MemoryCategory | 'all'>('all'); const [scopeFilter, setScopeFilter] = useState<MemoryScope | 'all'>('all');
  const [selected, setSelected] = useState(''); const [deleting, setDeleting] = useState('');
  const deleteCancelRef = useRef<HTMLButtonElement>(null);
  const [editing, setEditing] = useState(false);
  const memory = snapshot.memories.find(item => item.id === selected);
  const deletingMemory = snapshot.memories.find(item => item.id === deleting);
  useEffect(() => {
    if (deletingMemory) deleteCancelRef.current?.focus();
  }, [deletingMemory?.id]);
  const projectName = (id?: string) => id ? (projects.find(item => item.id === id)?.name ?? id.slice(0, 8)) : '';
  const sourceLabel = (item: Memory) => {
    const map: Record<string, string> = { manual: '手动录入', explicit_user: '对话明确写入', session_extraction: '会话自动提取', verified_experience: '已验证经验', legacy_session: '旧版会话', legacy_import: '分享导入', codex_sync: 'Codex 只读同步' };
    const key = item.memorySource ?? (item.source === 'session' ? 'legacy_session' : 'manual');
    return map[key] ?? key;
  };
  const scopeLabel = (item: Memory) => {
    const itemScope: MemoryScope = item.scope ?? (item.projectId ? 'project' : 'global');
    return itemScope === 'project' ? `项目：${projectName(item.projectId)}` : '全局';
  };
  async function confirmDelete() {
    if (!deleting) return;
    if (await act(() => api.deleteMemory(deleting), '记忆已删除。')) {
      setDeleting('');
      setSelected('');
      if (editing) { setEditing(false); setTitle(''); setContent(''); setScope('global'); }
    }
  }
  const visibleMemories = snapshot.memories.filter(item => {
    const itemScope: MemoryScope = item.scope ?? (item.projectId ? 'project' : 'global');
    return (!query || `${item.title} ${item.content}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
      && (statusFilter === 'all' || (item.status ?? (item.source === 'session' ? 'pending_review' : 'active')) === statusFilter)
      && (categoryFilter === 'all' || (item.category ?? 'other') === categoryFilter)
      && (scopeFilter === 'all' || itemScope === scopeFilter);
  });
  async function save(event: FormEvent) {
    event.preventDefault();
    const targetProjectId = scope === 'project' ? memoryProjectId : undefined;
    if (await act(() => api.saveMemory({ ...(editing && memory ? { id: memory.id } : {}), title: title.trim(), content: content.trim(), category, scope, ...(targetProjectId ? { projectId: targetProjectId } : {}) }), editing ? '记忆已更新。' : '记忆已保存。')) { setTitle(''); setContent(''); setScope('global'); setEditing(false); setSelected(''); }
  }
  function editMemory(item: Memory) {
    const nextScope: MemoryScope = item.scope ?? (item.projectId ? 'project' : 'global');
    setSelected(item.id); setTitle(item.title); setContent(item.content); setCategory(item.category ?? 'other'); setScope(nextScope);
    if (item.projectId) setMemoryProjectId(item.projectId);
    setEditing(true);
  }
  const codexSync = snapshot.codexMemorySyncStatus;
  return <section aria-label="记忆管理"><div className="section-heading"><div><h3>精工 Agent 本地记忆</h3><p>以精工 Agent 自有记忆库为主记忆源（全局 + 项目级隔离）。对话中明确要求“记住/永久记录”会通过平台记忆工具写入本库，Codex 记忆仅做单向只读同步，绝不反向写入。</p></div></div>
    <div className="memory-controls"><label><input type="checkbox" checked={snapshot.memorySettings.autoCaptureEnabled} disabled={pending} onChange={event => void act(() => api.saveMemorySettings({ ...snapshot.memorySettings, autoCaptureEnabled: event.target.checked }))} />自动学习</label><label><input type="checkbox" checked={snapshot.memorySettings.globalInjectionEnabled} disabled={pending} onChange={event => void act(() => api.saveMemorySettings({ ...snapshot.memorySettings, globalInjectionEnabled: event.target.checked }))} />全局记忆注入</label><label><input type="checkbox" checked={snapshot.memorySettings.projectInjectionEnabled} disabled={pending} onChange={event => void act(() => api.saveMemorySettings({ ...snapshot.memorySettings, projectInjectionEnabled: event.target.checked }))} />项目记忆与上下文注入</label><label><input type="checkbox" checked={snapshot.memorySettings.codexMemoryInjectionEnabled} disabled={pending} onChange={event => void act(() => api.saveMemorySettings({ ...snapshot.memorySettings, codexMemoryInjectionEnabled: event.target.checked }))} />单向同步 Codex 记忆（只读）</label></div>
    <div className="general-learning-fields">
      <label>单轮注入条数上限（1–20）
        <input type="number" min={1} max={20} aria-label="单轮注入条数上限" key={`max-items-${snapshot.memorySettings.maxItems}`} defaultValue={snapshot.memorySettings.maxItems} disabled={pending} onBlur={event => { const next = Math.max(1, Math.min(20, Math.round(Number(event.target.value)))); if (Number.isFinite(next) && next !== snapshot.memorySettings.maxItems) void act(() => api.saveMemorySettings({ ...snapshot.memorySettings, maxItems: next }), '注入条数上限已保存。'); }} />
      </label>
      <label>单轮注入字符上限（500–10000）
        <input type="number" min={500} max={10000} step={500} aria-label="单轮注入字符上限" key={`max-chars-${snapshot.memorySettings.maxChars}`} defaultValue={snapshot.memorySettings.maxChars} disabled={pending} onBlur={event => { const next = Math.max(500, Math.min(10000, Math.round(Number(event.target.value)))); if (Number.isFinite(next) && next !== snapshot.memorySettings.maxChars) void act(() => api.saveMemorySettings({ ...snapshot.memorySettings, maxChars: next }), '注入字符上限已保存。'); }} />
      </label>
    </div>
    <p className="field-hint">单向同步本机 Codex 记忆摘要（优先读取 .codex/memories/memory_summary.md），按章节切片入库并自动匹配对应本地项目；不读取原始记忆，不向 Codex 文件写入任何内容。</p>
    {codexSync && <p className="field-hint">Codex 同步状态：已同步 {codexSync.totalSynced} 条{codexSync.lastSyncAt ? ` · 上次同步 ${new Date(codexSync.lastSyncAt).toLocaleString('zh-CN')}（新增 ${codexSync.lastAdded} / 更新 ${codexSync.lastUpdated} / 敏感跳过 ${codexSync.lastSkippedSensitive}）` : ' · 尚未执行同步'}</p>}
    {snapshot.memoryDiagnostics && <p className="field-hint">最近检索：{snapshot.memoryDiagnostics.injectedCount} 条 / {snapshot.memoryDiagnostics.injectedChars} 字符，耗时 {snapshot.memoryDiagnostics.durationMs.toFixed(1)} ms；跳过 {snapshot.memoryDiagnostics.skippedCount} 条。</p>}
    <div className="settings-actions">
      <input aria-label="搜索记忆" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索标题与内容" />
      <select aria-label="按作用域筛选" value={scopeFilter} onChange={event => setScopeFilter(event.target.value as MemoryScope | 'all')}><option value="all">全部作用域</option><option value="global">全局</option><option value="project">项目级</option></select>
      <select aria-label="按分类筛选" value={categoryFilter} onChange={event => setCategoryFilter(event.target.value as MemoryCategory | 'all')}><option value="all">全部分类</option><option value="preference">偏好</option><option value="working_style">工作方式</option><option value="constraint">约束</option><option value="tool_preference">工具偏好</option><option value="role_context">角色背景</option><option value="reusable_experience">可复用经验</option><option value="other">其他</option></select>
      <select aria-label="按状态筛选" value={statusFilter} onChange={event => setStatusFilter(event.target.value as MemoryStatus | 'all')}><option value="all">全部状态</option><option value="active">生效</option><option value="pending_review">待复核</option><option value="superseded">已替代</option><option value="archived">已归档</option><option value="blocked_sensitive">敏感拦截</option></select>
      {api.syncCodexMemories && <button type="button" className="secondary-button" disabled={pending} onClick={() => { let summary = 'Codex 记忆同步完成。'; void act(async () => { const res = await api.syncCodexMemories!(); summary = res.skipped ? (res.sourceFile ? 'Codex 记忆未变化，无需重复同步。' : '未检测到本机 Codex 记忆摘要文件。') : `Codex 单向同步完成：新增 ${res.added} 条、更新 ${res.updated} 条、未变 ${res.unchanged} 条、敏感跳过 ${res.skippedSensitive} 条。`; return res; }, () => summary); }}>立即同步 Codex 记忆</button>}
      <button className="secondary-button" disabled={pending || !snapshot.memories.length} onClick={() => void act(() => api.exportShare({ kind: 'memories' }), '记忆导出操作已完成。')}>导出全部记忆</button>
      <button className="secondary-button" disabled={pending} onClick={() => void act(() => api.importShare(), '记忆导入操作已完成，重复记忆自动跳过。')}>导入记忆</button>
      {memory && <button className="secondary-button" disabled={pending} onClick={() => void act(() => api.exportShare({ kind: 'memories', memoryIds: [memory.id] }), '所选记忆导出操作已完成。')}>导出所选记忆</button>}
    </div>
    <div className="managed-list">{!visibleMemories.length && <div className="settings-empty">{snapshot.memories.length ? '没有匹配的记忆。' : '暂无本地记忆。可手动添加，或在对话中明确说“记住：……”'}</div>}{visibleMemories.map(item => { const state = item.status ?? (item.source === 'session' ? 'pending_review' : 'active'); return <div className={`managed-row ${selected === item.id ? 'selected' : ''}`} key={item.id}><button className="managed-select" aria-label={`查看记忆 ${item.title}`} onClick={() => setSelected(selected === item.id ? '' : item.id)} aria-expanded={selected === item.id}><Icon name="chat" /><span><strong>{item.title}</strong><small>{scopeLabel(item)} · {item.category ?? 'other'} · {sourceLabel(item)} · {state} · {new Date(item.updatedAt ?? item.createdAt).toLocaleString('zh-CN')}</small></span></button><button className="secondary-button" disabled={pending} onClick={() => void act(() => api.setMemoryStatus(item.id, state === 'active' ? 'archived' : 'active'), state === 'active' ? '记忆已停用。' : '记忆已恢复。')}>{state === 'active' ? '停用' : '恢复'}</button><button className="secondary-button" disabled={pending} onClick={() => editMemory(item)}>编辑</button><button className="danger-button" onClick={() => setDeleting(item.id)} disabled={pending} aria-label={`删除记忆 ${item.title}`}>删除</button></div>; })}</div>
    {memory && <div className="memory-preview"><strong>{memory.title}</strong><small>{scopeLabel(memory)} · {sourceLabel(memory)}{memory.reviewReason ? ` · ${memory.reviewReason}` : ''} · {memory.evidence?.length ? `来源证据：${memory.evidence.map(item => item.sessionId ? `${item.sessionId}/${item.eventId ?? item.sourceId ?? '事件'}` : item.sourceType).join('、')}` : '来源证据：手动记忆或旧版本未记录'}</small><pre aria-label="已保存的记忆内容">{memory.status === 'blocked_sensitive' ? '[敏感内容已拦截，内容隐藏]' : memory.content}</pre></div>}
    {deletingMemory && <div className="modal-backdrop provider-delete-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !pending) setDeleting(''); }} onKeyDown={event => { if (event.key === 'Escape' && !pending) { event.preventDefault(); event.stopPropagation(); setDeleting(''); } }}>
      <div className="settings-modal provider-delete-modal" role="alertdialog" aria-modal="true" aria-labelledby="memory-delete-title" aria-describedby="memory-delete-desc">
        <div className="modal-heading">
          <span className="modal-icon provider-delete-icon"><Icon name="alert" /></span>
          <div><h2 id="memory-delete-title">确认删除记忆</h2><p>删除后无法撤销</p></div>
          <button type="button" className="icon-button" aria-label="关闭删除确认" disabled={pending} onClick={() => setDeleting('')}><Icon name="close" /></button>
        </div>
        <p id="memory-delete-desc" className="provider-delete-message">确认删除记忆“{deletingMemory.title}”吗？删除后将无法恢复。</p>
        <div className="modal-actions">
          <button ref={deleteCancelRef} type="button" className="secondary-button" onClick={() => setDeleting('')} disabled={pending}>取消</button>
          <button type="button" className="danger-button provider-delete-confirm-button" disabled={pending} onClick={() => void confirmDelete()}>{pending ? '正在删除…' : '确认删除'}</button>
        </div>
      </div>
    </div>}
    <form className="settings-form memory-form" onSubmit={save}><h4>{editing ? '编辑记忆' : '新增记忆'}</h4><label htmlFor="memory-title">记忆标题</label><input id="memory-title" value={title} onChange={event => setTitle(event.target.value)} required disabled={pending} maxLength={120} placeholder="例如：回复风格偏好" /><label htmlFor="memory-content">记忆内容</label><textarea id="memory-content" rows={5} value={content} onChange={event => setContent(event.target.value)} required disabled={pending} maxLength={12000} placeholder="填写已确认的信息，避免保存密码或 Token。" /><div className="general-learning-fields"><label>记忆分类<select id="memory-category" value={category} disabled={pending} onChange={event => setCategory(event.target.value as MemoryCategory)}><option value="preference">偏好</option><option value="working_style">工作方式</option><option value="constraint">约束</option><option value="tool_preference">工具偏好</option><option value="role_context">角色背景</option><option value="reusable_experience">可复用经验</option><option value="other">其他</option></select></label><label>作用域<select id="memory-scope" value={scope} disabled={pending} onChange={event => setScope(event.target.value as MemoryScope)}><option value="global">全局（跨项目）</option><option value="project" disabled={!projects.length}>仅当前所选项目</option></select></label>{scope === 'project' && projects.length > 0 && <label>关联项目<select id="memory-project" value={memoryProjectId} disabled={pending} onChange={event => setMemoryProjectId(event.target.value)}>{projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>}</div><div className="settings-actions"><button className="primary-button" type="submit" disabled={pending || !title.trim() || !content.trim() || (scope === 'project' && !memoryProjectId)}>{editing ? '保存修改' : '新增记忆'}<Icon name="plus" /></button>{editing && <button className="secondary-button" type="button" disabled={pending} onClick={() => { setEditing(false); setTitle(''); setContent(''); setScope('global'); }}>取消编辑</button>}</div></form></section>;
}
