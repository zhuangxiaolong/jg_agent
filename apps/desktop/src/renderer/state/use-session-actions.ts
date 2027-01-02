import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent, type FormEvent, type SetStateAction } from 'react';
import type { AgentDelegationMode, AgentEvent, Bootstrap, BrowserPanelState, ConversationAttachment, DesktopApi, FileDiff, LayoutPreferences, ProductSystem, ReasoningEffort, RequirementResolutionAction, RuntimeKind, Session, SessionStatus, WorkMode } from '../../../../../packages/domain/src';
import { requiresRequirementAdmission } from '../../../../../packages/domain/src/jira-requirements';
import { isAntigravityRuntime, isRetiredRuntime } from '../../../../../packages/domain/src/runtime-compatibility';
import type { InspectorTab } from '../components/RightInspectorDock';
import { jiraTaskPrompt } from '../JiraIssueDetails';
import { isSessionRunActive } from '../session-run-state';
import { runtimeForSelectedModel, sessionProviderChoices } from '../session-runtime-selection';
import { activeRuntime, message, runtimeLabel } from '../utils/session-format';
import { mergeRendererEvents } from '../utils/timeline';
import { SessionDraftStore, type SessionDraft } from './session-draft-store';
import { resolveSessionProjectId } from './work-mode-guard';

export type { SessionDraft };

export function useSessionActions(options: {
  api: DesktopApi;
  mode: WorkMode;
  data: Bootstrap | null;
  setData: React.Dispatch<React.SetStateAction<Bootstrap | null>>;
  projectId: string;
  setProjectId: (id: string) => void;
  jiraAssociationId: string;
  session?: Session;
  sessionId: string;
  setSessionId: (id: string) => void;
  sessionRuntimeKind: RuntimeKind;
  runtimeRetired: boolean;
  running: boolean;
  busy: string;
  setBusy: (value: string) => void;
  setError: (text: string) => void;
  setNotice: (text: string) => void;
  setSessionSettingsOpen: (value: boolean) => void;
  setNewSessionMenu: (value: { x: number; y: number } | null) => void;
  setInspector: (tab: InspectorTab) => void;
  layoutRef: React.MutableRefObject<LayoutPreferences>;
  changeLayout: (patch: Partial<LayoutPreferences>) => void;
  refresh: () => Promise<Bootstrap>;
  isCurrentMode: (targetMode: WorkMode) => boolean;
  updateSession: (updated: Session) => void;
  modeSwitching: React.MutableRefObject<boolean>;
  setEvents: React.Dispatch<React.SetStateAction<Record<string, AgentEvent[]>>>;
  setStatuses: React.Dispatch<React.SetStateAction<Record<string, SessionStatus>>>;
  clearUnreadSession: (id: string, targetMode?: WorkMode) => void;
  setBrowserStates: React.Dispatch<React.SetStateAction<Record<string, BrowserPanelState>>>;
  sendingSessions: ReadonlySet<string>;
  setSendingSessions: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>;
  pendingSendCounts: { current: Map<string, number> };
  runningSessions: React.MutableRefObject<Set<string>>;
  markSessionRunning: (id: string) => void;
  clearSessionRunning: (id: string) => boolean;
  reconcileRunningSessions: (snapshot: Bootstrap) => void;
  sendingSessionIdsRef: React.MutableRefObject<ReadonlySet<string>>;
  runtimeKindsRef: { current: Map<string, RuntimeKind> };
  selectedSessionRef: React.MutableRefObject<string>;
  sessionNames: { current: Map<string, string> };
  runtimeApprovals: AgentEvent[];
  setWorkingExpanded: (value: boolean) => void;
  setDiffs: (files: FileDiff[]) => void;
  setSelectedFile: (path: string) => void;
  setDiffExpanded: (value: boolean) => void;
  setDiffError: (text: string) => void;
  refreshDiff: (id?: string, background?: boolean) => Promise<void>;
}) {
  const {
    api, mode, data, setData, projectId, setProjectId, jiraAssociationId, session, sessionId,
    setSessionId, sessionRuntimeKind, runtimeRetired, running, busy, setBusy, setError, setNotice,
    setSessionSettingsOpen, setNewSessionMenu, setInspector, layoutRef, changeLayout, refresh,
    isCurrentMode, updateSession, modeSwitching, setEvents, setStatuses, clearUnreadSession, setBrowserStates,
    sendingSessions, setSendingSessions, pendingSendCounts, runningSessions, markSessionRunning, clearSessionRunning, reconcileRunningSessions, sendingSessionIdsRef,
    runtimeKindsRef, selectedSessionRef, sessionNames, runtimeApprovals, setWorkingExpanded,
    setDiffs, setSelectedFile, setDiffExpanded, setDiffError, refreshDiff,
  } = options;

  const draftStoreRef = useRef<SessionDraftStore | null>(null);
  if (!draftStoreRef.current) draftStoreRef.current = new SessionDraftStore();
  const draftStore = draftStoreRef.current;
  const [approvalBusy, setApprovalBusy] = useState<ReadonlySet<string>>(new Set());
  const [approvalSubmitted, setApprovalSubmitted] = useState<ReadonlySet<string>>(new Set());
  const [requirementBusy, setRequirementBusy] = useState(false);
  const [draftProvider, setDraftProvider] = useState('');
  const [draftModel, setDraftModel] = useState('');
  const [draftSystem, setDraftSystem] = useState<ProductSystem>('通用');
  const [draftReasoning, setDraftReasoning] = useState<ReasoningEffort | ''>('');
  const [bindProjectId, setBindProjectId] = useState('');
  const [bindDeliveryProjectId, setBindDeliveryProjectId] = useState('');
  const [baseBranch, setBaseBranch] = useState('');
  const [branchOptions, setBranchOptions] = useState<string[]>([]);
  const [branchLoading, setBranchLoading] = useState(false);
  const currentSessionIdRef = useRef('');
  const emptySessionCleanup = useRef(new Set<string>());

  currentSessionIdRef.current = sessionId;

  const setPrompt = useCallback((value: SetStateAction<string>) => {
    draftStore.setPrompt(currentSessionIdRef.current, value);
  }, [draftStore]);
  const setConversationAttachments = useCallback((value: SetStateAction<ConversationAttachment[]>) => {
    draftStore.setAttachments(currentSessionIdRef.current, value);
  }, [draftStore]);

  const providerChoices = useMemo(() => sessionProviderChoices(data?.settings), [data?.settings]);
  const savedModelDefaults = data?.settings.sessionModelDefaults;
  const defaultProvider = (savedModelDefaults
    ? providerChoices.find(item => item.id === savedModelDefaults.providerId && item.enabled && item.models.some(model => model.id === savedModelDefaults.model && model.enabled))
    : undefined)
    || providerChoices.find(item => item.enabled && item.models.some(model => model.enabled));
  const defaultModel = (savedModelDefaults && defaultProvider?.id === savedModelDefaults.providerId
    ? defaultProvider.models.find(model => model.id === savedModelDefaults.model && model.enabled)
    : defaultProvider?.defaultModel
      ? defaultProvider.models.find(model => model.id === defaultProvider.defaultModel && model.enabled)
      : undefined)
    || defaultProvider?.models.find(model => model.enabled);
  const defaultReasoning = savedModelDefaults && defaultProvider?.id === savedModelDefaults.providerId && defaultModel?.id === savedModelDefaults.model
    ? savedModelDefaults.reasoningEffort || ''
    : defaultProvider?.defaultReasoningEffort || '';
  const configuredProvider = providerChoices.find(item => item.id === session?.providerId) || (!session?.providerId ? defaultProvider : undefined);
  const configuredModel = configuredProvider?.models.find(item => item.id === session?.model);
  const selectedProvider = providerChoices.find(item => item.id === draftProvider);
  const projectBindingChanged = !!session && (mode === 'development'
    ? (bindProjectId.startsWith('workspace:') ? bindProjectId.slice('workspace:'.length) !== (session.workspaceId || '') : (bindProjectId !== (session.projectId || '') || Boolean(session.workspaceId)))
    : bindDeliveryProjectId !== (session.deliveryProjectId || ''));

  useEffect(() => {
    setDraftProvider(session?.providerId || defaultProvider?.id || '');
    setDraftModel(session?.model || defaultModel?.id || '');
    setDraftSystem(session?.system || '通用');
    setDraftReasoning(session?.reasoningEffort || (!session ? defaultReasoning : ''));
    setBindProjectId(session?.workspaceId ? `workspace:${session.workspaceId}` : (session?.projectId || ''));
    setBindDeliveryProjectId(session?.deliveryProjectId || '');
  }, [session?.id, session?.projectId, session?.workspaceId, session?.deliveryProjectId, session?.providerId, session?.model, session?.system, session?.reasoningEffort, sessionRuntimeKind, defaultProvider?.id, defaultModel?.id, defaultReasoning]);

  useEffect(() => {
    let alive = true;
    const target = data?.projects.find(item => item.id === (session ? bindProjectId : projectId));
    if (!target) { setBranchOptions([]); setBaseBranch(''); setBranchLoading(false); return () => { alive = false; }; }
    setBranchOptions([]); setBaseBranch(''); setBranchLoading(true);
    api.listProjectBranches(target.id).then(branches => {
      if (!alive) return;
      const options = [...new Set(branches.filter(value => value.trim()))];
      setBranchOptions(options);
      const preferredBranch = target.id === session?.projectId ? session.baseBranch || target.branch : target.branch;
      setBaseBranch(options.includes(preferredBranch) ? preferredBranch : options[0] || preferredBranch);
    }).catch(() => {
      if (!alive) return;
      setBranchOptions(target.branch && target.branch !== '(detached)' ? [target.branch] : []);
      setBaseBranch(target.branch === '(detached)' ? '' : target.branch);
    }).finally(() => { if (alive) setBranchLoading(false); });
    return () => { alive = false; };
  }, [api, projectId, bindProjectId, session?.id, session?.projectId, session?.baseBranch, data?.projects]);

  async function discardEmptySession(id: string, allowSelected = false) {
    if (!id || emptySessionCleanup.current.has(id)) return;
    const target = data?.sessions.find(item => item.id === id);
    if (!target) return;
    const draft = draftStore.getDraft(id);
    if (draft.prompt.trim() || draft.attachments.length) return;
    if (isSessionRunActive(id, runningSessions.current, sendingSessionIdsRef.current) || pendingSendCounts.current.has(id)) return;
    if (!allowSelected && currentSessionIdRef.current === id) return;
    emptySessionCleanup.current.add(id);
    try {
      const savedEvents = await api.getEvents(id);
      if (savedEvents.some(event => ['user', 'message', 'delta', 'tool', 'error', 'approval'].includes(event.type))) return;
      const latestDraft = draftStore.getDraft(id);
      if (latestDraft.prompt.trim() || latestDraft.attachments.length) return;
      if (isSessionRunActive(id, runningSessions.current, sendingSessionIdsRef.current) || pendingSendCounts.current.has(id)) return;
      if (!allowSelected && currentSessionIdRef.current === id) return;
      await api.deleteSession(id);
      const targetMode: WorkMode = target.workMode === 'delivery' ? 'delivery' : 'development';
      setData(current => current?.mode === targetMode ? { ...current, sessions: current.sessions.filter(item => item.id !== id) } : current);
      setEvents(current => { const next = { ...current }; delete next[id]; return next; });
      draftStore.deleteDraft(id);
      clearUnreadSession(id, targetMode);
      setStatuses(current => { const next = { ...current }; delete next[id]; return next; });
      setBrowserStates(current => { const next = { ...current }; delete next[id]; return next; });
      sessionNames.current.delete(id);
      runtimeKindsRef.current.delete(id);
      if (isCurrentMode(targetMode) && currentSessionIdRef.current === id) setSessionId('');
    } catch (reason) { setError(message(reason)); }
    finally { emptySessionCleanup.current.delete(id); }
  }

  useEffect(() => {
    const leavingSessionId = sessionId;
    return () => {
      if (modeSwitching.current) return;
      if (leavingSessionId) void discardEmptySession(leavingSessionId);
    };
  }, [sessionId, mode, api]);

  async function resolveBaseBranch(targetProjectId: string): Promise<string | undefined> {
    const target = data?.projects.find(item => item.id === targetProjectId);
    if (!target) return undefined;
    if (targetProjectId === (session ? bindProjectId : projectId) && baseBranch) return baseBranch;
    try {
      const options = await api.listProjectBranches(targetProjectId);
      return options.includes(target.branch) ? target.branch : options[0] || undefined;
    } catch { return target.branch === '(detached)' ? undefined : target.branch; }
  }

  async function refreshRequirementAdmission() {
    if (!session || !requiresRequirementAdmission(session.jiraIssue) || requirementBusy || running) return;
    setRequirementBusy(true); setError(''); setNotice('');
    try {
      const updated = await api.refreshRequirementAdmission(session.id);
      updateSession(updated);
      setNotice(requiresRequirementAdmission(updated.jiraIssue)
        ? updated.requirementAdmission?.status === 'error' ? 'Jira 快照获取失败；可检查 Jira 连接后重试，开发会话仍可继续。' : 'Jira 快照已刷新，需求准入提示已更新。'
        : 'Jira 快照已刷新。');
    } catch (reason) { setError(message(reason)); }
    finally { setRequirementBusy(false); }
  }

  async function resolveRequirementItem(itemId: string, action: RequirementResolutionAction, valueText?: string, reason?: string) {
    if (!session || !requiresRequirementAdmission(session.jiraIssue) || requirementBusy || running) return;
    setRequirementBusy(true); setError(''); setNotice('');
    try {
      const updated = await api.resolveRequirementItem(session.id, itemId, action, valueText, reason);
      updateSession(updated);
      setNotice('需求记录已保存，准入提示已更新；该提示不阻断开发。');
    } catch (reason) { setError(message(reason)); }
    finally { setRequirementBusy(false); }
  }

  async function configure(patch: { providerId?: string; model?: string; system?: ProductSystem; reasoningEffort?: ReasoningEffort; runtimeKind?: RuntimeKind; delegationMode?: AgentDelegationMode }, successNotice?: string) {
    if (!session || running || busy) return;
    setBusy('configure'); setError(''); setNotice('');
    let updated: Session;
    try { updated = await api.configureSession(session.id, patch); }
    catch (reason) {
      if ('reasoningEffort' in patch) setDraftReasoning(session.reasoningEffort || '');
      setError(message(reason));
      setBusy('');
      return;
    }
    updateSession(updated);
    try {
      await refresh();
      updateSession(updated);
      if (successNotice && isCurrentMode(mode)) setNotice(successNotice);
    } catch (reason) {
      setError(`会话设置已保存，但界面刷新失败：${message(reason)}`);
    } finally { setBusy(''); }
  }

  function configureSelectedModel(providerId: string, model: { id: string; name: string }) {
    const preferredRuntime = runtimeForSelectedModel(model.id, model.name);
    const runtimeKind = preferredRuntime && preferredRuntime !== sessionRuntimeKind ? preferredRuntime : undefined;
    setDraftProvider(providerId);
    setDraftModel(model.id);
    void configure({ providerId, model: model.id, ...(runtimeKind ? { runtimeKind } : {}) }, runtimeKind ? `已根据所选模型自动切换到 ${runtimeLabel(runtimeKind)}。` : undefined);
  }

  function selectSessionProvider(providerId: string) {
    const provider = providerChoices.find(item => item.id === providerId);
    const model = (provider?.defaultModel ? provider.models.find(item => item.id === provider.defaultModel && item.enabled) : undefined)
      || provider?.models.find(item => item.id === draftModel && item.enabled)
      || provider?.models.find(item => item.enabled);
    if (model) {
      const preferredRuntime = runtimeForSelectedModel(model.id, model.name);
      const runtimeKind = preferredRuntime && preferredRuntime !== sessionRuntimeKind ? preferredRuntime : undefined;
      const reasoningEffort = provider?.defaultReasoningEffort;
      setDraftProvider(providerId);
      setDraftModel(model.id);
      if (reasoningEffort !== undefined) setDraftReasoning(reasoningEffort);
      void configure({
        providerId,
        model: model.id,
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        ...(runtimeKind ? { runtimeKind } : {}),
      }, runtimeKind ? `已根据所选模型自动切换到 ${runtimeLabel(runtimeKind)}。` : undefined);
    } else setDraftProvider(providerId);
  }

  async function switchSessionRuntime(kind: RuntimeKind) {
    if (!session || kind === sessionRuntimeKind || running || busy || isRetiredRuntime(kind)) return;
    const matches = (model: { id: string; name: string; enabled: boolean }) => model.enabled && runtimeForSelectedModel(model.id, model.name) === (kind === 'antigravity_cli' ? 'antigravity_sdk' : kind);
    const requiresMatch = isAntigravityRuntime(kind) || isAntigravityRuntime(sessionRuntimeKind) || kind === 'antigravity_cli' || sessionRuntimeKind === 'antigravity_cli';
    const choices = sessionProviderChoices(data?.settings);
    const usable = choices.filter(item => item.enabled && item.hasKey);
    const matching = usable.filter(item => item.models.some(matches));
    const eligible = (model: Parameters<typeof matches>[0]) => matching.length || requiresMatch ? matches(model) : model.enabled && runtimeForSelectedModel(model.id, model.name) !== 'antigravity_sdk';
    const candidates = matching.length ? matching : usable.filter(item => item.models.some(eligible));
    const provider = candidates.find(item => item.id === session.providerId) ?? candidates[0];
    if (kind === 'claude_agent_sdk' && !provider && !runtimeRetired) { setSessionSettingsOpen(true); setError('Claude Runtime 需要先配置有效的模型中转站和模型。'); return; }
    if (requiresMatch && !provider) { setSessionSettingsOpen(true); setError('请先保存与目标 Runtime 匹配的模型配置。'); return; }
    setBusy('runtime'); setError(''); setNotice('');
    try {
      const model = provider?.models.find(item => item.id === session.model && eligible(item)) || provider?.models.find(eligible);
      const updated = await api.configureSession(session.id, { runtimeKind: kind, ...(provider && model ? { providerId: provider.id, model: model.id } : {}) });
      updateSession(updated);
      setNotice(`当前会话已切换为 ${runtimeLabel(kind)}。`);
    } catch (reason) { setError(message(reason)); }
    finally { setBusy(''); }
  }

  async function respondApproval(requestId: string, decision: 'allow_once' | 'allow_always' | 'reject_once' | 'full') {
    const targetSessionId = sessionId;
    const marker = `${targetSessionId}:${requestId}`;
    if (!api.respondRuntimeApproval || approvalBusy.has(marker) || approvalSubmitted.has(marker) || !runtimeApprovals.some(event => event.approval?.requestId === requestId)) return;
    setApprovalBusy(current => new Set(current).add(marker));
    try {
      await api.respondRuntimeApproval(targetSessionId, requestId, decision);
      setApprovalSubmitted(current => new Set(current).add(marker));
      if (decision === 'allow_always') setNotice('已始终允许当前工作区使用 ' + (runtimeApprovals.find(event => event.approval?.requestId === requestId)?.approval?.toolName || '该工具') + '，后续同工作区请求将自动批准。');
      if (decision === 'full') {
        setData(current => current ? { ...current, settings: { ...current.settings, runtimeAccess: 'full' } } : current);
        setNotice('已允许本次操作，所有会话从下一轮起使用完全访问。');
      }
      const saved = await api.getEvents(targetSessionId);
      setEvents(current => ({ ...current, [targetSessionId]: mergeRendererEvents(saved, current[targetSessionId] || [], sessionRuntimeKind) }));
    } catch (reason) { setError(message(reason)); }
    finally { setApprovalBusy(current => { const next = new Set(current); next.delete(marker); return next; }); }
  }

  async function bindCurrentSession(targetProjectId = bindProjectId) {
    const isWorkspaceTarget = targetProjectId.startsWith('workspace:');
    const targetWorkspaceId = isWorkspaceTarget ? targetProjectId.slice('workspace:'.length) : undefined;
    if (!session || running || busy) return;
    if (isWorkspaceTarget ? targetWorkspaceId === (session.workspaceId || '') : (targetProjectId === (session.projectId || '') && !session.workspaceId)) return;
    const targetProjectName = isWorkspaceTarget ? '多仓工作区' : data?.projects.find(item => item.id === targetProjectId)?.name;
    setBusy('bind-project'); setError(''); setNotice('');
    try {
      const targetBaseBranch = !isWorkspaceTarget && targetProjectId ? await resolveBaseBranch(targetProjectId) : undefined;
      const updated = isWorkspaceTarget
        ? await api.bindSessionProject(session.id, '', undefined, targetWorkspaceId)
        : await api.bindSessionProject(session.id, targetProjectId, targetBaseBranch);
      await refresh();
      if (!isCurrentMode(mode)) return;
      setProjectId(updated.projectId || ''); setSessionId(updated.id); setSessionSettingsOpen(false);
      try {
        const nextDiffs = updated.projectId ? await api.getDiff(updated.id) : [];
        setDiffs(nextDiffs); setSelectedFile(''); setDiffExpanded(false); setDiffError('');
      } catch (reason) { setDiffs([]); setSelectedFile(''); setDiffError(message(reason)); }
      if (isWorkspaceTarget) setNotice('会话已切换到多仓工作区。');
      else if (targetProjectId) setNotice(`会话已切换到项目「${targetProjectName}」。`);
      const savedEvents = await api.getEvents(updated.id);
      setEvents(current => ({ ...current, [updated.id]: mergeRendererEvents(savedEvents, current[updated.id] || [], updated.runtimeKind) }));
    } catch (reason) { setError(message(reason)); }
    finally { setBusy(''); }
  }

  async function bindCurrentDeliveryProject(deliveryProjectId: string) {
    if (!session || mode !== 'delivery' || deliveryProjectId === (session.deliveryProjectId || '') || running || busy) return;
    setBusy('bind-project'); setError(''); setNotice('');
    try {
      const updated = await api.bindSessionDeliveryProject(session.id, deliveryProjectId);
      await refresh();
      if (!isCurrentMode('delivery')) return;
      setProjectId(updated.deliveryProjectId || ''); setSessionId(updated.id);
      const name = data?.deliveryProjects?.find(item => item.id === deliveryProjectId)?.name;
      setNotice(deliveryProjectId ? `会话已归入交付项目「${name || '项目'}」。` : '会话已移出交付项目。');
    } catch (reason) { setError(message(reason)); }
    finally { setBusy(''); }
  }

  async function switchSessionBranch(value: string) {
    if (!session?.projectId || !value || value === session.baseBranch || running) return;
    setBusy('branch'); setError(''); setNotice('');
    try {
      const updated = await api.switchSessionBranch(session.id, value);
      updateSession(updated); setEvents(current => ({ ...current, [updated.id]: [] }));
      setSelectedFile(''); setDiffExpanded(false);
      await refreshDiff(updated.id);
      setNotice(`已切换到基准分支 ${value}，请重新发送任务。`);
    } catch (reason) { setError(message(reason)); }
    finally { setBusy(''); }
  }

  async function pickConversationAttachments() {
    if (!session || busy) return;
    setBusy('attachments'); setError(''); setNotice('');
    try {
      const added = await api.pickAttachments(session.id);
      if (added.length) setConversationAttachments(current => [...current, ...added]);
    } catch (reason) { setError(message(reason)); }
    finally { setBusy(''); }
  }

  async function pasteConversationAttachments(files: File[]) {
    if (!session || !files.length) return;
    if (busy) { setError('当前会话暂不能添加附件，请等待正在进行的操作完成。'); return; }
    setBusy('attachments'); setError(''); setNotice('');
    try {
      const added = await api.addConversationAttachments(session.id, files);
      if (added.length) { setConversationAttachments(current => [...current, ...added]); setNotice(`已添加 ${added.length} 个附件，可检查后发送。`); }
    } catch (reason) { setError(message(reason)); }
    finally { setBusy(''); }
  }

  async function pasteClipboardHtmlImages(html: string, hasImagePlaceholder: boolean) {
    if (!session || !api.addClipboardHtmlImages || busy) return;
    try {
      const added = await api.addClipboardHtmlImages(session.id, html);
      if (added.length) {
        setConversationAttachments(current => [...current, ...added]);
        setNotice(`已添加 ${added.length} 个附件，可检查后发送。`);
      } else if (hasImagePlaceholder) {
        setNotice('检测到粘贴内容包含 [图片]，但剪贴板未提供图片文件或数据；请单独复制或保存图片后粘贴。');
      }
    } catch (reason) {
      setError(message(reason));
    }
  }

  function handleComposerPaste(event: ReactClipboardEvent<HTMLTextAreaElement>) {
    const itemFiles = Array.from(event.clipboardData.items).filter(item => item.kind === 'file').map(item => item.getAsFile()).filter((file): file is File => file !== null);
    const files = itemFiles.length ? itemFiles : Array.from(event.clipboardData.files);
    const clipboardText = event.clipboardData.getData('text/plain');
    if (!files.length) {
      // 微信/企业微信/浏览器等同时复制“文字+图片”时，clipboardData.files 为空，图片仅存在于 text/html 的 <img> 或主进程富文本剪贴板中。
      const clipboardHtml = event.clipboardData.getData('text/html');
      const hasImagePlaceholder = clipboardText.includes('[图片]');
      const mayContainImage = (clipboardHtml && /<img\b/i.test(clipboardHtml))
        || hasImagePlaceholder
        || clipboardText.includes('\uFFFC');
      if (mayContainImage) void pasteClipboardHtmlImages(clipboardHtml, hasImagePlaceholder);
      return;
    }
    const target = event.currentTarget;
    event.preventDefault(); event.stopPropagation();
    if (clipboardText) {
      const start = target.selectionStart; const end = target.selectionEnd;
      const available = Math.max(0, 32000 - target.value.length + end - start);
      const inserted = clipboardText.slice(0, available);
      setPrompt(target.value.slice(0, start) + inserted + target.value.slice(end));
      window.requestAnimationFrame(() => { target.focus(); target.setSelectionRange(start + inserted.length, start + inserted.length); });
    }
    void pasteConversationAttachments(files);
  }
  function handleComposerDragOver(event: ReactDragEvent<HTMLFormElement>) {
    if (!Array.from(event.dataTransfer.types).includes('Files')) return;
    event.preventDefault(); event.dataTransfer.dropEffect = 'copy';
  }
  function handleComposerDrop(event: ReactDragEvent<HTMLFormElement>) {
    const files = Array.from(event.dataTransfer.files);
    if (!files.length) return;
    event.preventDefault(); event.stopPropagation();
    void pasteConversationAttachments(files);
  }

  async function newSession(targetProjectId?: string) {
    const availableProjects = mode === 'delivery' ? data?.deliveryProjects : data?.projects;
    const selectedProjectId = targetProjectId && availableProjects?.some(item => item.id === targetProjectId) ? targetProjectId : undefined;
    setBusy('session'); setError(''); setNotice('');
    try {
      const modelId = session?.model || defaultProvider?.models.find(m => m.enabled)?.id || '';
      const modelName = configuredModel?.name || '';
      const matchedRuntime = runtimeForSelectedModel(modelId, modelName);
      const input = mode === 'delivery'
        ? { workMode: mode, ...(selectedProjectId ? { deliveryProjectId: selectedProjectId } : {}), runtimeKind: activeRuntime(matchedRuntime ?? data?.sessions.filter(s => s.workMode === 'delivery').slice(-1)[0]?.runtimeKind) }
        : { workMode: mode, ...(selectedProjectId ? { projectId: selectedProjectId, baseBranch: await resolveBaseBranch(selectedProjectId) } : {}), runtimeKind: activeRuntime(matchedRuntime ?? session?.runtimeKind ?? data?.settings.runtimeKind ?? 'codex') };
      const created = await api.createSession(input);
      await refresh();
      if (!isCurrentMode(mode)) return;
      setProjectId(created.projectId || created.deliveryProjectId || ''); setSessionId(created.id);
    } catch (reason) { setError(message(reason)); }
    finally { setBusy(''); }
  }

  function openCreateSession(targetProjectId?: string) {
    const availableProjects = mode === 'delivery' ? data?.deliveryProjects : data?.projects;
    const activeSessionProjectId = session
      ? (mode === 'delivery' ? (session.deliveryProjectId ?? '') : (session.projectId ?? ''))
      : undefined;
    const storedLastProject = targetProjectId === undefined ? window.localStorage.getItem(`jinggong-last-project-${mode}`) : undefined;
    const selectedProjectId = resolveSessionProjectId(
      availableProjects ?? [],
      targetProjectId !== undefined ? targetProjectId : (activeSessionProjectId !== undefined ? activeSessionProjectId : (projectId || undefined)),
      storedLastProject,
    );
    if (sessionId) void discardEmptySession(sessionId, true);
    setSessionSettingsOpen(false);
    void newSession(selectedProjectId);
  }

  function openIndependentSession() {
    if (sessionId) void discardEmptySession(sessionId, true);
    setSessionSettingsOpen(false); setNewSessionMenu(null);
    void newSession(undefined);
  }

  async function sessionFromJira(key: string, jiraProjectKey: string) {
    if (!jiraAssociationId) return undefined;
    setBusy('jira-session'); setError(''); setNotice('');
    try {
      const created = await api.createSession({ workMode: 'development', projectId: jiraAssociationId, jiraIssueKey: key, jiraProjectKey, baseBranch: await resolveBaseBranch(jiraAssociationId), runtimeKind: activeRuntime(session?.runtimeKind) });
      await refresh();
      if (!isCurrentMode('development')) return created;
      setProjectId(created.projectId || ''); setSessionId(created.id);
      if (created.jiraIssue) {
        draftStore.setDraft(created.id, { prompt: jiraTaskPrompt(created.jiraIssue!), attachments: [] });
        const unavailable = created.jiraIssue.attachments.filter(item => item.imageWarning).length;
        const status = created.requirementAdmission?.status;
        const admissionNotice = requiresRequirementAdmission(created.jiraIssue) ? `需求准入提示：${status === 'ready' ? '检查完成' : status === 'blocked' ? '存在待确认项' : status === 'error' ? '检查失败' : status === 'stale' ? '需求已变化' : '尚待检查'}，仅供实施参考，不阻断开发。` : '';
        setNotice(`已关联 ${created.jiraIssue.key}。${admissionNotice}${unavailable ? ` ${unavailable} 张图片未能带入，可在关联任务详情中重试。` : ''}`);
      } else { setError('会话已创建，但未返回 Jira 任务快照，请检查任务关联后再发送。'); }
      return created;
    } catch (reason) { setError(message(reason)); }
    finally { setBusy(''); }
  }

  async function send(event?: FormEvent) {
    event?.preventDefault();
    if (!session || busy) return;
    const currentDraft = draftStore.getDraft(session.id);
    const prompt = currentDraft.prompt;
    const conversationAttachments = currentDraft.attachments;
    if (!prompt.trim() && !conversationAttachments.length) return;
    if (runtimeRetired) { setError('该运行时已停用，请先切换为 Claude Runtime。'); return; }
    if (!configuredProvider?.hasKey) { setSessionSettingsOpen(true); setError('请先在当前会话设置中选择已配置密钥的中转站，或管理中转站凭据。'); return; }
    if (projectBindingChanged) { setError('请先应用本地项目选择，再发送任务。'); return; }
    const text = prompt.trim() || '请分析本轮上传的附件。';
    const attachmentIds = conversationAttachments.map(item => item.id);
    const id = session.id;
    const wasRunning = isSessionRunActive(id, runningSessions.current, sendingSessions);
    pendingSendCounts.current.set(id, (pendingSendCounts.current.get(id) ?? 0) + 1);
    markSessionRunning(id);
    setWorkingExpanded(false); setError(''); setNotice('');
    setSendingSessions(current => new Set(current).add(id));
    setStatuses(current => ({ ...current, [id]: 'running' }));
    draftStore.setDraft(id, { prompt: '', attachments: [] });
    try {
      const result = await api.sendTurn(id, text, attachmentIds);
      if (selectedSessionRef.current === id && result?.queued) setNotice('补充任务已排队，将在当前任务结束后依次执行。');
      else if (selectedSessionRef.current === id && result?.steered) setNotice('补充任务已直接插队发送到当前运行任务。');
      const next = await refresh();
      reconcileRunningSessions(next);
      if (!result?.queued && !result?.steered && !(next.activeSessionIds ?? []).includes(id)) clearSessionRunning(id);
      const latest = next.sessions.find(item => item.id === id);
      if (latest) setStatuses(current => ({ ...current, [id]: latest.status }));
      const saved = await api.getEvents(id);
      setEvents(current => ({ ...current, [id]: mergeRendererEvents(saved, current[id] || [], runtimeKindsRef.current.get(id)) }));
    } catch (reason) {
      if (!wasRunning) clearSessionRunning(id);
      if (selectedSessionRef.current === id) setError(message(reason));
      if (!wasRunning) setStatuses(current => ({ ...current, [id]: 'failed' }));
      draftStore.updateDraft(id, draft => ({
        prompt: draft.prompt ? `${text}\n\n${draft.prompt}` : text,
        attachments: [...conversationAttachments.filter(item => !draft.attachments.some(existing => existing.id === item.id)), ...draft.attachments],
      }));
    } finally {
      const remaining = (pendingSendCounts.current.get(id) ?? 1) - 1;
      if (remaining > 0) pendingSendCounts.current.set(id, remaining);
      else { pendingSendCounts.current.delete(id); setSendingSessions(current => { const next = new Set(current); next.delete(id); return next; }); }
    }
  }

  async function sendDirectPrompt(rawText: string): Promise<boolean> {
    if (!session || busy) return false;
    const text = rawText.trim();
    if (!text) return false;
    if (runtimeRetired) { setError('该运行时已停用，请先切换为 Claude Runtime。'); return false; }
    if (!configuredProvider?.hasKey) { setSessionSettingsOpen(true); setError('请先在当前会话设置中选择已配置密钥的中转站，或管理中转站凭据。'); return false; }
    if (projectBindingChanged) { setError('请先应用本地项目选择，再发送任务。'); return false; }
    const id = session.id;
    const wasRunning = isSessionRunActive(id, runningSessions.current, sendingSessions);
    pendingSendCounts.current.set(id, (pendingSendCounts.current.get(id) ?? 0) + 1);
    markSessionRunning(id);
    setWorkingExpanded(false); setError(''); setNotice('');
    setSendingSessions(current => new Set(current).add(id));
    setStatuses(current => ({ ...current, [id]: 'running' }));
    try {
      const result = await api.sendTurn(id, text, []);
      if (selectedSessionRef.current === id && result?.queued) setNotice('补充任务已排队，将在当前任务结束后依次执行。');
      else if (selectedSessionRef.current === id && result?.steered) setNotice('补充任务已直接插队发送到当前运行任务。');
      const next = await refresh();
      reconcileRunningSessions(next);
      if (!result?.queued && !result?.steered && !(next.activeSessionIds ?? []).includes(id)) clearSessionRunning(id);
      const latest = next.sessions.find(item => item.id === id);
      if (latest) setStatuses(current => ({ ...current, [id]: latest.status }));
      const saved = await api.getEvents(id);
      setEvents(current => ({ ...current, [id]: mergeRendererEvents(saved, current[id] || [], runtimeKindsRef.current.get(id)) }));
      return true;
    } catch (reason) {
      if (!wasRunning) clearSessionRunning(id);
      if (selectedSessionRef.current === id) setError(message(reason));
      if (!wasRunning) setStatuses(current => ({ ...current, [id]: 'failed' }));
      return false;
    } finally {
      const remaining = (pendingSendCounts.current.get(id) ?? 1) - 1;
      if (remaining > 0) pendingSendCounts.current.set(id, remaining);
      else { pendingSendCounts.current.delete(id); setSendingSessions(current => { const next = new Set(current); next.delete(id); return next; }); }
    }
  }

  async function sendGovernancePrompt(targetSessionId: string, text: string) {
    if (isSessionRunActive(targetSessionId, runningSessions.current, sendingSessionIdsRef.current) || pendingSendCounts.current.has(targetSessionId)) throw new Error('当前会话已有任务运行，请等待结束后再执行计划阶段');
    pendingSendCounts.current.set(targetSessionId, 1);
    markSessionRunning(targetSessionId);
    setSendingSessions(current => new Set(current).add(targetSessionId));
    setStatuses(current => ({ ...current, [targetSessionId]: 'running' }));
    let dispatched = false;
    try {
      await api.sendTurn(targetSessionId, text);
      dispatched = true;
      const next = await refresh();
      reconcileRunningSessions(next);
      if (!(next.activeSessionIds ?? []).includes(targetSessionId)) clearSessionRunning(targetSessionId);
      const latest = next.sessions.find(item => item.id === targetSessionId);
      if (latest) setStatuses(current => ({ ...current, [targetSessionId]: latest.status }));
      const saved = await api.getEvents(targetSessionId);
      setEvents(current => ({ ...current, [targetSessionId]: mergeRendererEvents(saved, current[targetSessionId] || [], runtimeKindsRef.current.get(targetSessionId)) }));
    } catch (reason) {
      if (!dispatched) { clearSessionRunning(targetSessionId); setStatuses(current => ({ ...current, [targetSessionId]: 'failed' })); }
      if (selectedSessionRef.current === targetSessionId) setError(message(reason));
      throw reason;
    } finally {
      pendingSendCounts.current.delete(targetSessionId);
      setSendingSessions(current => { const next = new Set(current); next.delete(targetSessionId); return next; });
    }
  }

  async function executeGovernanceStep(input: { taskId: string; prompt: string }) {
    if (busy || running) throw new Error('当前会话仍在处理其他操作');
    setBusy('task-plan'); setError(''); setNotice('');
    try { await sendGovernancePrompt(input.taskId, input.prompt); }
    finally { setBusy(''); }
  }

  async function resumeGovernedTask(input: { projectId?: string; prompt: string }) {
    if (!input.projectId) throw new Error('检查点未关联项目，无法创建恢复会话');
    if (busy || running) throw new Error('当前会话仍在处理其他操作');
    setBusy('task-resume'); setError(''); setNotice('');
    try {
      const created = await api.createSession({ projectId: input.projectId, baseBranch: await resolveBaseBranch(input.projectId), runtimeKind: activeRuntime(sessionRuntimeKind) });
      let target = created;
      try {
        target = await api.configureSession(created.id, { runtimeKind: activeRuntime(sessionRuntimeKind), ...(session?.providerId ? { providerId: session.providerId } : {}), ...(session?.model ? { model: session.model } : {}), ...(session?.system ? { system: session.system } : {}), ...(session?.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}) });
      } catch (reason) { await api.deleteSession(created.id).catch(() => undefined); throw reason; }
      runtimeKindsRef.current.set(target.id, target.runtimeKind ?? 'codex');
      await refresh();
      if (isCurrentMode(mode)) {
        setProjectId(target.projectId ?? ''); setSessionId(target.id); setInspector('iteration');
        if (!layoutRef.current.rightVisible) changeLayout({ rightVisible: true });
      }
      await sendGovernancePrompt(target.id, input.prompt);
      if (isCurrentMode(mode)) setNotice('已在新会话启动平台级任务恢复。');
    } finally { setBusy(''); }
  }

  async function cancel() {
    if (!sessionId) return;
    const id = sessionId;
    try {
      await api.cancelRun(id);
      const next = await refresh();
      reconcileRunningSessions(next);
      if (!(next.activeSessionIds ?? []).includes(id)) {
        clearSessionRunning(id);
        const latest = next.sessions.find(item => item.id === id);
        if (latest) setStatuses(current => ({ ...current, [id]: latest.status }));
        setNotice('当前会话已停止。');
      } else {
        setNotice('取消请求已发送，正在等待精工Agent引擎停止。');
      }
    } catch (reason) { setError(message(reason)); }
  }

  return {
    draftStore, setPrompt, setConversationAttachments,
    approvalBusy, approvalSubmitted, requirementBusy,
    providerChoices, defaultProvider, configuredProvider, selectedProvider, projectBindingChanged,
    draftProvider, draftModel, setDraftModel, draftSystem, setDraftSystem, draftReasoning, setDraftReasoning,
    bindProjectId, bindDeliveryProjectId, baseBranch, setBaseBranch, branchOptions, branchLoading,
    discardEmptySession, refreshRequirementAdmission, resolveRequirementItem,
    configure, configureSelectedModel, selectSessionProvider, switchSessionRuntime,
    respondApproval, bindCurrentSession, bindCurrentDeliveryProject, switchSessionBranch,
    pickConversationAttachments, handleComposerPaste, handleComposerDragOver, handleComposerDrop,
    openCreateSession, openIndependentSession, sessionFromJira, send, sendDirectPrompt,
    executeGovernanceStep, resumeGovernedTask, cancel,
  };
}
