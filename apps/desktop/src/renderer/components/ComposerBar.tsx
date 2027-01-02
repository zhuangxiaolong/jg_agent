import { memo, useEffect, useMemo, useState, useSyncExternalStore, type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type SetStateAction } from 'react';
import type { AgentDelegationMode, AgentEvent, Bootstrap, ConversationAttachment, DesktopWorkspace, LayoutPreferences, ProductSystem, ReasoningEffort, RuntimeHealth, RuntimeKind, Session, SessionStatus, WorkMode } from '../../../../../packages/domain/src';
import { getRuntimeCapabilities } from '../../../../../packages/domain/src/runtime-capabilities';
import { isAntigravityRuntime } from '../../../../../packages/domain/src/runtime-compatibility';
import { ConversationImagePreview } from '../ConversationImagePreview';
import { ExpertSession } from '../ExpertSession';
import { JiraInlineImagePreview, jiraWikiImageAttachments, removeJiraWikiImageAttachment } from '../MarkdownContent';
import type { SettingsTab } from '../SettingsPanel';
import type { ResizeKind } from '../state/use-panel-layout';
import type { SessionDraftStore } from '../state/session-draft-store';
import { Icon } from '../ui';
import { reasoningLabel } from '../utils/session-format';

interface ProviderChoice {
  id: string;
  name: string;
  enabled: boolean;
  hasKey: boolean;
  models: Array<{ id: string; name: string; enabled: boolean }>;
}

export interface ComposerBarProps {
  mode: WorkMode;
  data: Bootstrap | null;
  session: Session;
  sessionId: string;
  assistantName: string;
  layout: LayoutPreferences;
  sessionStatus?: SessionStatus;
  running: boolean;
  busy: string;
  showSettings: boolean;
  draftStore: SessionDraftStore;
  setPrompt: (value: SetStateAction<string>) => void;
  setConversationAttachments: (value: SetStateAction<ConversationAttachment[]>) => void;
  latestTurnExpert?: AgentEvent['expert'];
  sessionRuntimeKind: RuntimeKind;
  runtimeRetired: boolean;
  sessionRuntimeHealth?: RuntimeHealth;
  configuredProvider?: ProviderChoice;
  configuredBackend: string;
  providerChoices: ProviderChoice[];
  selectedProvider?: ProviderChoice;
  draftProvider: string;
  draftModel: string;
  draftSystem: ProductSystem;
  draftReasoning: ReasoningEffort | '';
  setDraftModel: (value: string) => void;
  setDraftSystem: (value: ProductSystem) => void;
  setDraftReasoning: (value: ReasoningEffort | '') => void;
  bindProjectId: string;
  bindDeliveryProjectId: string;
  projectBindingChanged: boolean;
  baseBranch: string;
  setBaseBranch: (value: string) => void;
  branchOptions: string[];
  branchLoading: boolean;
  sessionSettingsOpen: boolean;
  setSessionSettingsOpen: (value: boolean | ((current: boolean) => boolean)) => void;
  sessionSettingsRef: React.RefObject<HTMLDivElement | null>;
  sessionSettingsTriggerRef: React.RefObject<HTMLButtonElement | null>;
  onSend: (event?: FormEvent) => void;
  onContinueWork?: () => void;
  onCancel: () => void;
  onInputKey: (event: ReactKeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste: (event: ReactClipboardEvent<HTMLTextAreaElement>) => void;
  onDragOver: (event: ReactDragEvent<HTMLFormElement>) => void;
  onDrop: (event: ReactDragEvent<HTMLFormElement>) => void;
  onPickAttachments: () => void;
  onOpenConversationAttachment: (attachment: ConversationAttachment) => void;
  onOpenExternalConversationAttachment: (attachment: ConversationAttachment) => void;
  onCopyConversationAttachment: (attachment: ConversationAttachment, mode?: 'default' | 'file' | 'text') => void;
  onSaveConversationAttachment: (attachment: ConversationAttachment) => void;
  onShowConversationAttachmentContextMenu: (attachment: ConversationAttachment, x: number, y: number) => void;
  onBindProject: (projectId: string) => void;
  onBindDeliveryProject: (projectId: string) => void;
  onSelectProvider: (providerId: string) => void;
  onConfigureSelectedModel: (providerId: string, model: { id: string; name: string }) => void;
  onConfigure: (patch: { providerId?: string; model?: string; system?: ProductSystem; reasoningEffort?: ReasoningEffort; runtimeKind?: RuntimeKind; delegationMode?: AgentDelegationMode }, successNotice?: string) => void;
  onSwitchRuntime: (kind: RuntimeKind) => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  onBeginResize: (kind: ResizeKind, event: ReactPointerEvent<HTMLButtonElement>) => void;
  onAdjustResize: (kind: ResizeKind, event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  onChangeLayout: (patch: Partial<LayoutPreferences>) => void;
}

export const ComposerBar = memo(function ComposerBar(props: ComposerBarProps) {
  const {
    mode, data, session, sessionId, assistantName, layout, sessionStatus, running, busy, showSettings,
    draftStore, setPrompt, setConversationAttachments,
    latestTurnExpert, sessionRuntimeKind, runtimeRetired, sessionRuntimeHealth,
    configuredProvider, configuredBackend, providerChoices, selectedProvider,
    draftProvider, draftModel, draftSystem, draftReasoning, setDraftModel, setDraftSystem, setDraftReasoning,
    bindProjectId, bindDeliveryProjectId, projectBindingChanged, baseBranch, setBaseBranch,
    branchOptions, branchLoading, sessionSettingsOpen, setSessionSettingsOpen,
    sessionSettingsRef, sessionSettingsTriggerRef, onSend, onContinueWork, onCancel, onInputKey, onPaste,
    onDragOver, onDrop, onPickAttachments, onOpenConversationAttachment,
    onOpenExternalConversationAttachment, onCopyConversationAttachment,
    onSaveConversationAttachment, onShowConversationAttachmentContextMenu,
    onBindProject, onBindDeliveryProject,
    onSelectProvider, onConfigureSelectedModel, onConfigure, onSwitchRuntime, onOpenSettings,
    onBeginResize, onAdjustResize, onChangeLayout,
  } = props;
  const draft = useSyncExternalStore(
    draftStore.subscribe,
    () => draftStore.getDraft(sessionId),
    () => draftStore.getDraft(sessionId),
  );
  const prompt = draft.prompt;
  const conversationAttachments = draft.attachments;
  const [workspaces, setWorkspaces] = useState<DesktopWorkspace[]>([]);
  useEffect(() => {
    if (mode !== 'development') return;
    let alive = true;
    void window.jinggong.listWorkspaces().then(list => { if (alive) setWorkspaces(list); }).catch(() => undefined);
    return () => { alive = false; };
  }, [mode, sessionId]);
  const jiraIssue = session.jiraIssue;
  const jiraDraftImageAttachments = useMemo(() => jiraIssue ? jiraWikiImageAttachments(prompt, jiraIssue) : [], [jiraIssue, prompt]);
  const runtimeCapabilities = getRuntimeCapabilities(sessionRuntimeKind);

  return <div className="composer-container">
    <button type="button" className="panel-resize-handle composer-resize-handle" role="separator" aria-label="调整输入框高度" aria-orientation="horizontal" aria-valuemin={80} aria-valuemax={400} aria-valuenow={layout.composerHeight ?? 110} title="拖动调整输入框高度，双击恢复" onPointerDown={event => onBeginResize('composer', event)} onKeyDown={event => onAdjustResize('composer', event)} onDoubleClick={() => onChangeLayout({ composerHeight: 110 })} />
    {!configuredProvider?.hasKey && <button className="setup-notice" onClick={() => setSessionSettingsOpen(true)}><Icon name="settings" /><span>当前会话尚未配置中转站凭据</span><Icon name="chevron" /></button>}
    {(isAntigravityRuntime(sessionRuntimeKind) || sessionRuntimeKind === 'antigravity_cli') && sessionRuntimeHealth && !sessionRuntimeHealth.compatible && !sessionRuntimeHealth.warmingUp && <p className="field-hint" role="status">{sessionRuntimeHealth.detail}</p>}
    {sessionRuntimeHealth?.warmingUp && <p className="field-hint" role="status">本地组件后台预热中，可直接发送任务。</p>}
    {(sessionStatus === 'interrupted' || sessionStatus === 'failed') && !running && onContinueWork && (
      <div className={`interrupted-notice${sessionStatus === 'failed' ? ' is-failed' : ''}`} role="status">
        <Icon name="alert" />
        <span>{sessionStatus === 'failed' ? '当前会话执行失败' : '当前会话已中断'}</span>
        <button
          type="button"
          className="primary-button interrupted-continue-button"
          disabled={runtimeRetired || !(sessionRuntimeHealth?.compatible || sessionRuntimeHealth?.warmingUp) || projectBindingChanged || !!busy}
          onClick={onContinueWork}
        >
          继续工作
        </button>
      </div>
    )}
    <form className={`composer ${running ? 'is-running' : ''}`} onSubmit={onSend} onDragOver={onDragOver} onDrop={onDrop}>
      <textarea aria-label="输入任务" placeholder={`向 ${assistantName} 描述您的任务…`} value={prompt} onChange={event => setPrompt(event.target.value)} onKeyDown={onInputKey} onPaste={onPaste} rows={3} maxLength={32000} />
      {(jiraDraftImageAttachments.length > 0 || conversationAttachments.length > 0) && <div className="composer-attachments" aria-label="待发送附件">
        {jiraIssue && jiraDraftImageAttachments.map(attachment => <JiraInlineImagePreview key={attachment.id} issueKey={jiraIssue.key} attachment={attachment} sessionId={sessionId} onRemove={() => setPrompt(current => removeJiraWikiImageAttachment(current, jiraIssue, attachment.id))} />)}
        {conversationAttachments.map(attachment => attachment.kind === 'image' ? <ConversationImagePreview key={attachment.id} sessionId={sessionId} attachment={attachment} onRemove={() => setConversationAttachments(current => current.filter(item => item.id !== attachment.id))} onContextMenu={(x, y) => onShowConversationAttachmentContextMenu(attachment, x, y)} onCopy={() => onCopyConversationAttachment(attachment, 'default')} onSaveAs={() => onSaveConversationAttachment(attachment)} onOpenExternal={() => onOpenExternalConversationAttachment(attachment)} /> : <span className="composer-attachment" key={attachment.id} title={`${attachment.name}（${attachment.size} 字节）· 点击查看，右键可复制或另存为`} onContextMenu={event => { event.preventDefault(); event.stopPropagation(); onShowConversationAttachmentContextMenu(attachment, event.clientX, event.clientY); }}><button type="button" className="composer-attachment-open" aria-label={`查看附件 ${attachment.name}`} onClick={() => onOpenConversationAttachment(attachment)}><Icon name="file" /><span>{attachment.name}</span></button><button type="button" aria-label={`移除附件 ${attachment.name}`} title="移除附件" onClick={() => setConversationAttachments(current => current.filter(item => item.id !== attachment.id))}><Icon name="close" /></button></span>)}
      </div>}
      <div className="composer-toolbar">
        <div className="composer-context">
          <button className="attachment-button" type="button" onClick={onPickAttachments} disabled={!!busy} title="上传图片或文件"><Icon name="file" />{busy === 'attachments' ? '选择中…' : '添加附件'}</button>
          <ExpertSession key={session.id} session={session} running={running} latestExpert={latestTurnExpert} settingsOpen={showSettings} open={() => onOpenSettings('experts')} />
          {mode === 'development' ? <>
            <label className="session-branch-picker" title="选择当前会话的项目或工作区"><Icon name="branch" /><select aria-label="当前会话本地项目" value={session?.workspaceId ? `workspace:${session.workspaceId}` : bindProjectId} onChange={event => onBindProject(event.target.value)} disabled={running || !!busy}><option value="">不关联项目</option>{workspaces.length > 0 && <optgroup label="工作区（多仓）">{workspaces.map(ws => <option value={`workspace:${ws.id}`} key={`ws-${ws.id}`}>{ws.name}</option>)}</optgroup>}{(data?.projects.length ?? 0) > 0 && <optgroup label="本地项目">{data?.projects.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</optgroup>}</select></label>
            {bindProjectId && !session?.projectId && !session?.workspaceId && <label className="session-branch-picker" title="选择当前会话的基准分支"><Icon name="branch" /><select aria-label="当前会话基准分支" value={baseBranch} onChange={event => setBaseBranch(event.target.value)} disabled={running || !!busy || branchLoading || !branchOptions.length}>{!branchOptions.length && <option value="">{branchLoading ? '读取分支…' : '默认分支'}</option>}{branchOptions.map(branch => <option key={branch} value={branch}>{branch}</option>)}</select></label>}
          </> : <label className="session-branch-picker" title="选择当前会话的交付项目"><Icon name="folder" /><select aria-label="当前会话交付项目" value={bindDeliveryProjectId} onChange={event => onBindDeliveryProject(event.target.value)} disabled={running || !!busy}><option value="">不归属项目</option>{data?.deliveryProjects?.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>}
        </div>
        {running && <button className="cancel-button" type="button" onClick={onCancel}><Icon name="stop" />停止</button>}
        <button className="send-button" type="submit" disabled={runtimeRetired || (!prompt.trim() && !conversationAttachments.length) || !(sessionRuntimeHealth?.compatible || sessionRuntimeHealth?.warmingUp) || projectBindingChanged || !!busy} aria-label="发送任务" title={projectBindingChanged ? '请先应用项目选择' : running ? runtimeCapabilities.steerTurn ? '直接插队补充当前任务（Enter；即时引导本轮）' : '补充当前任务（Enter；不支持即时补充时排队执行）' : '发送任务（Enter）'}><Icon name="arrow" /></button>
      </div>
    </form>
    <div className="composer-caption"><div className="composer-caption-controls">
      <div className="session-settings-anchor" ref={sessionSettingsRef}>
        <button ref={sessionSettingsTriggerRef} className="session-settings-trigger" type="button" aria-label="打开当前会话设置" title={(configuredProvider?.name || '选择中转站') + ' / ' + (session.model || '选择模型') + ' / ' + configuredBackend} aria-expanded={sessionSettingsOpen} aria-controls="session-configuration" onClick={() => setSessionSettingsOpen(value => !value)}><Icon name="box" /><span>{configuredProvider?.name || '选择中转站'} · {session.model || '选择模型'} · {configuredBackend}</span><Icon name="chevron" /></button>
        {sessionSettingsOpen && <div id="session-configuration" role="region" className="session-configuration" aria-label="会话设置">
          <div className="session-settings-heading"><strong>会话设置</strong><button type="button" className="icon-button" aria-label="关闭会话设置" onClick={() => { setSessionSettingsOpen(false); sessionSettingsTriggerRef.current?.focus(); }}><Icon name="close" /></button></div>
          <label>中转站<select aria-label="会话中转站" value={draftProvider} disabled={running || !!busy} onChange={e => onSelectProvider(e.target.value)}>{!draftProvider && <option value="">请先配置中转站</option>}{draftProvider && !selectedProvider && <option value={draftProvider}>原中转站已删除</option>}{providerChoices.map(item => <option value={item.id} key={item.id} disabled={!item.enabled}>{item.name}{!item.enabled ? '（已停用）' : item.hasKey ? '' : '（未配置密钥）'}</option>)}</select></label>
          <label>模型<select aria-label="会话模型" value={draftModel} disabled={running || !!busy || !selectedProvider} onChange={e => { const modelId = e.target.value; const model = selectedProvider?.models.find(item => item.id === modelId); if (model) onConfigureSelectedModel(draftProvider, model); else { setDraftModel(modelId); onConfigure({ providerId: draftProvider, model: modelId }); } }}>{!draftModel && <option value="">请选择模型</option>}{draftModel && !selectedProvider?.models.some(model => model.id === draftModel) && <option value={draftModel}>{draftModel}（不在当前列表）</option>}{selectedProvider?.models.map(item => <option key={item.id} value={item.id} disabled={!item.enabled}>{item.name || item.id}{item.name && item.name !== item.id ? ` · ${item.id}` : ''}{item.enabled ? '' : '（已停用）'}</option>)}</select></label>
          <p className="field-hint">选择 GPT 或 Claude 模型会自动匹配 Runtime，也可在右侧手动切换。</p>
          <label>系统<select aria-label="会话适用系统" value={draftSystem} disabled={running || !!busy} onChange={e => { const system = e.target.value as ProductSystem; setDraftSystem(system); onConfigure({ system }); }}>{['通用', 'MES5', 'MES6', 'WMS', '前端'].map(item => <option key={item}>{item}</option>)}</select></label>
          {sessionRuntimeKind !== 'antigravity_cli' && <label>推理强度<select aria-label="推理强度" value={draftReasoning} disabled={running || !!busy} onChange={event => { const value = event.target.value as ReasoningEffort | ''; setDraftReasoning(value); onConfigure({ reasoningEffort: value || undefined }); }}>{([{ value: '', label: '模型默认' }, { value: 'none', label: '无' }, { value: 'minimal', label: '最低' }, { value: 'low', label: '低' }, { value: 'medium', label: '中' }, { value: 'high', label: '高' }, { value: 'xhigh', label: '超高' }] as const).map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>}
          {runtimeCapabilities.nativeMultiAgent && <label>任务协作<select aria-label="任务协作模式" value={session?.delegationMode ?? 'native'} disabled={running || !!busy} onChange={event => { const delegationMode = event.target.value as AgentDelegationMode; const nativeLabel = sessionRuntimeKind === 'antigravity_sdk' ? 'Antigravity 原生 Subagents' : sessionRuntimeKind === 'claude_agent_sdk' ? 'Claude 原生 Subagents' : 'Codex 原生 Multi-Agent'; onConfigure({ delegationMode }, `已切换为 ${delegationMode === 'native' ? nativeLabel : delegationMode === 'governed' ? '精工受控任务' : '单 Agent'}。`); }}><option value="native">{sessionRuntimeKind === 'antigravity_sdk' ? 'Antigravity 原生 Subagents' : sessionRuntimeKind === 'claude_agent_sdk' ? 'Claude 原生 Subagents' : 'Codex 原生 Multi-Agent'}</option><option value="governed">精工受控任务</option><option value="off">单 Agent</option></select></label>}
          <button className="text-button session-provider-manage" type="button" onClick={() => onOpenSettings('providers')}>管理中转站与凭据</button>
          <p className="session-requirements-note"><Icon name="shield" />开发任务将参考 {data?.settings.documents.filter(item => item.enabled && item.kind === 'requirement' && (item.system === '通用' || item.system === (session.system || '通用'))).length ?? 0} 份当前系统开发要求；执行时遵循当前 Runtime 配置和本机安全策略；提交前检查规范。</p>
        </div>}
      </div>
      {sessionRuntimeKind !== 'antigravity_cli' && <span className="session-reasoning-indicator" aria-label={`当前会话推理强度：${reasoningLabel(draftReasoning || undefined)}`} title="当前会话推理强度">推理 {reasoningLabel(draftReasoning || undefined)}</span>}
      {runtimeRetired ? <button type="button" className="session-runtime-picker" disabled={running || !!busy} onClick={() => onSwitchRuntime('claude_agent_sdk')}><Icon name="terminal" />该运行时已停用 · 切换到 Claude Runtime</button> : <label className="session-runtime-picker"><Icon name="terminal" /><select aria-label="当前会话运行时" title="仅切换当前会话的 Runtime" value={sessionRuntimeKind} disabled={running || !!busy} onChange={event => onSwitchRuntime(event.target.value as RuntimeKind)}><option value="claude_agent_sdk">Claude Runtime</option><option value="codex">Codex Runtime</option>{(data?.settings.antigravity?.antigravity_sdk || sessionRuntimeKind === 'antigravity_sdk') && <option value="antigravity_sdk">Antigravity SDK</option>}</select></label>}
    </div><span className="composer-shortcuts">Enter 发送 · Shift + Enter 换行</span></div>
  </div>;
});
