import { dialog, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, realpath, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { AgentRunRecord, Session } from '../../../../../packages/domain/src';
import { requiresRequirementAdmission } from '../../../../../packages/domain/src/jira-requirements';
import { isAntigravityRuntime, isRetiredRuntime, resolveModelRuntime } from '../../../../../packages/domain/src/runtime-compatibility';
import { calculateRequirementAdmission, hashRequirementSnapshot, validateRequirementResolution } from '../../../../../packages/requirements/src';
import { detectProductSystem } from '../../../../../packages/system-detection/src';
import { cardImageSearchSchema, gitFileSchema, idSchema, projectIdSchema, requirementResolutionSchema, sessionAliasSchema, sessionAttachmentsSchema, sessionClipboardHtmlImagesSchema, sessionConversationAttachmentCopySchema, sessionConversationAttachmentSchema, sessionConversationImageSchema, sessionMessageImageSchema, sessionOptionsSchema } from '../security';
import { conversationFilename } from '../conversation-attachments';
import { allocateProjectSessionWorkspace, assertCleanSessionWorktree, isManagedWorktreeSession, removeSessionWorktree } from '../session-workspace';
import type { MainIpcContext } from './context';

export function registerSessionIpc(ctx: MainIpcContext): void {
  const {
    handle, getWindow, dataRoot, store, settings, git, sessionGit, browsers,
    runs, runtimes, followups, agentTaskRunner, creating, liveApprovals,
    runtimeEventBuffers, quickChatControllers, terminalSessions, terminalOutcomes,
    isGitBusy, isJiraFlowBusy, assertIdle, assertSessionIdle, sessionById,
    sessionWithWorkspace, projectDevelopmentSession, sameWorkspacePath,
    safeWorkspaceFile, emit, checkRuntime, sessionDelegationMode,
    assertClaudeModelCompatible, prewarmCodexSession, authorizeReadDirectory,
    sessionReadAccess, resetRuntimeAfterReadAccessChange, jiraConnector,
    jiraCacheScope, assertJiraScope, checkedJiraIssue, saveSessionJiraIssue,
    markAdmissionUnavailable, requirementAdmissionFor, failedRequirementAdmission,
    createSession, sendSessionTurn, recordAgentRun, saveAgentRunCheckpoint,
    conversationImageDataUrl, messageLocalImageDataUrl, searchWebCardImage, conversationAttachmentFilePath,
    resolveConversationAttachmentFile, prepareOpenConversationAttachment,
    readConversationAttachmentPreview, copyConversationAttachment,
    addConversationAttachments, addConversationAttachmentPaths, addClipboardHtmlImages,
    clearPendingConversationAttachments, removeConversationAttachments,
    removeEmptyConversationWorkspace, emitToRenderer, images, workspaceService,
  } = ctx;

  handle('session:create', value => createSession(value));
  handle('session:branch', async (value: unknown, branchValue: unknown) => {
    const session = await projectDevelopmentSession(value);
    assertSessionIdle(session.id);
    if (!isManagedWorktreeSession(session, git)) throw new Error('当前会话直接使用项目主目录，不切换隔离分支；请在 Git 面板中处理项目当前分支');
    const baseBranch = z.string().trim().min(1).max(255).parse(branchValue);
    const switched = await git.switchWorkspaceBaseBranch(session.workspacePath, baseBranch);
    const updated: Session = { ...session, branch: switched.branch, baseBranch: switched.baseBranch, runtimeThreadId: undefined, status: 'idle' };
    store.saveSession(updated);
    return updated;
  });
  handle('session:bind-delivery-project', (value: unknown, projectValue: unknown) => {
    const session = sessionById(value);
    assertSessionIdle(session.id);
    if (session.workMode !== 'delivery') throw new Error('仅交付会话可以关联交付项目');
    const deliveryProjectId = z.union([idSchema, z.literal('')]).parse(projectValue) || undefined;
    if (deliveryProjectId === session.deliveryProjectId) return session;
    if (deliveryProjectId && !store.listDeliveryTaskProjects().some(project => project.id === deliveryProjectId)) throw new Error('交付项目不存在');
    const updated: Session = { ...session, deliveryProjectId };
    store.saveSession(updated);
    return updated;
  });
  handle('session:requirement-refresh', async (value: unknown) => {
    assertIdle();
    const session = sessionById(value);
    if (!session.jiraIssue) throw new Error('当前会话未关联 Jira 任务');
    if (!requiresRequirementAdmission(session.jiraIssue)) return saveSessionJiraIssue(session, session.jiraIssue);
    const scope = jiraCacheScope();
    try {
      const connector = jiraConnector();
      const fetched = checkedJiraIssue(await connector.getIssue(session.jiraIssue.key, session.jiraProjectKey));
      const issue = checkedJiraIssue(await images.cacheIssue(connector, fetched, { allowPartial: true, retryFailed: false }));
      assertJiraScope(scope);
      store.saveJiraIssue(scope, issue);
      if (!requiresRequirementAdmission(issue)) return saveSessionJiraIssue(session, issue);
      const previous = session.requirementAdmission;
      const base = requirementAdmissionFor(issue, session.system);
      let requirementAdmission = base;
      if (previous && previous.snapshotHash === base.snapshotHash) {
        const calculation = calculateRequirementAdmission(previous.items, previous.resolutions, true);
        requirementAdmission = { ...base, items: previous.items, resolutions: previous.resolutions, acceptanceCriteria: previous.acceptanceCriteria, status: calculation.status, implementationAllowed: calculation.implementationAllowed, stageBlockers: calculation.stageBlockers };
      }
      const requirementAdmissionHistory = previous && previous.snapshotHash !== base.snapshotHash
        ? [...(session.requirementAdmissionHistory ?? []), previous].slice(-100)
        : session.requirementAdmissionHistory;
      const updated: Session = { ...session, jiraIssue: issue, requirementAdmission, ...(requirementAdmissionHistory ? { requirementAdmissionHistory } : {}) };
      store.saveSession(updated);
      return updated;
    } catch (error) {
      const previous = session.requirementAdmission ?? failedRequirementAdmission(session.jiraIssue, session.system);
      const updated: Session = { ...session, requirementAdmission: markAdmissionUnavailable(previous, 'error') };
      store.saveSession(updated);
      if (error instanceof Error && /Jira 连接已更改/.test(error.message)) throw error;
      return updated;
    }
  });
  handle('session:requirement-resolve', (value: unknown, input: unknown) => {
    const session = sessionById(value);
    if (runs.get(session.id)) throw new Error('当前会话正在运行，结束后再处理需求准入决策');
    if (!session.jiraIssue || !requiresRequirementAdmission(session.jiraIssue) || !session.requirementAdmission) throw new Error('当前会话没有可处理的需求准入记录');
    const parsed = requirementResolutionSchema.parse(input);
    const admission = session.requirementAdmission;
    if (admission.status === 'stale' || admission.status === 'error' || hashRequirementSnapshot(session.jiraIssue) !== admission.snapshotHash) throw new Error('Jira 快照已变化或检查未成功，请重新检查后再决策');
    const resolution = validateRequirementResolution({ id: randomUUID(), itemId: parsed.itemId, action: parsed.action, ...(parsed.valueText !== undefined ? { valueText: parsed.valueText } : {}), ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}), actorLabel: '本机用户', createdAt: new Date().toISOString() }, admission.items);
    const resolutions = [...admission.resolutions, resolution];
    const calculation = calculateRequirementAdmission(admission.items, resolutions, true);
    const updated: Session = { ...session, requirementAdmission: { ...admission, resolutions, status: calculation.status, implementationAllowed: calculation.implementationAllowed, stageBlockers: calculation.stageBlockers } };
    store.saveSession(updated);
    return updated;
  });
  handle('session:events', (value: unknown) => {
    const id = sessionById(value).id;
    const pending = liveApprovals.get(id);
    return store.events(id).flatMap(event => {
      if (event.approval?.state !== 'pending') return [event];
      const approval = pending?.get(event.approval.requestId);
      return approval ? [{ ...event, approval }] : [];
    });
  });
  handle('session:prewarm', (value: unknown) => { void prewarmCodexSession(sessionById(value).id).catch(() => undefined); });
  handle('session:conversation-image', async (value: unknown) => {
    const input = sessionConversationImageSchema.parse(value);
    return conversationImageDataUrl(input.sessionId, input.attachmentId, input.fullSize);
  });
  handle('session:message-image', async (value: unknown) => {
    const input = sessionMessageImageSchema.parse(value);
    return messageLocalImageDataUrl(input.sessionId, input.file, input.fullSize);
  });
  handle('media:search-card-image', async (value: unknown) => {
    const input = cardImageSearchSchema.parse(value);
    return searchWebCardImage(input.query);
  });
  handle('session:attachment-open', async (value: unknown) => {
    const input = sessionConversationAttachmentSchema.parse(value);
    const { filePath } = await prepareOpenConversationAttachment(input.sessionId, input.attachmentId);
    const error = await shell.openPath(filePath);
    if (error) throw new Error(`无法打开会话文件：${error}`);
  });
  handle('session:attachment-reveal', async (value: unknown) => {
    const input = sessionConversationAttachmentSchema.parse(value);
    shell.showItemInFolder(await conversationAttachmentFilePath(input.sessionId, input.attachmentId));
  });
  handle('session:attachment-preview', async (value: unknown) => {
    const input = sessionConversationAttachmentSchema.parse(value);
    return readConversationAttachmentPreview(input.sessionId, input.attachmentId);
  });
  handle('session:attachment-copy', async (value: unknown) => {
    const input = sessionConversationAttachmentCopySchema.parse(value);
    return copyConversationAttachment(input.sessionId, input.attachmentId, input.mode);
  });
  handle('session:attachment-save', async (value: unknown) => {
    const input = sessionConversationAttachmentSchema.parse(value);
    const { attachment, filePath } = await resolveConversationAttachmentFile(input.sessionId, input.attachmentId);
    const defaultName = conversationFilename(attachment.name);
    const ext = path.extname(defaultName).slice(1).toLowerCase();
    const filters = ext
      ? [{ name: `${ext.toUpperCase()} 文件`, extensions: [ext] }, { name: '所有文件', extensions: ['*'] }]
      : [{ name: '所有文件', extensions: ['*'] }];
    const saved = await dialog.showSaveDialog(getWindow(), {
      title: '另存为',
      defaultPath: defaultName,
      filters,
    });
    if (saved.canceled || !saved.filePath) return { saved: false };
    await copyFile(filePath, saved.filePath);
    return { saved: true, path: saved.filePath };
  });
  handle('session:message-file', async (value: unknown) => {
    const input = z.object({
      sessionId: idSchema,
      file: z.string().min(1).max(4096).refine(v => !/[\x00-\x1f\x7f]/.test(v), '文件路径无效'),
      action: z.enum(['open', 'reveal']),
    }).strict().parse(value);
    const session = sessionById(input.sessionId);
    const file = input.file.replaceAll('\\', '/');
    const drivePath = /^[A-Za-z]:\//.test(file);
    const sharePath = /^\/\/[^/]+\/[^/]+\//.test(file);
    if ((process.platform === 'win32' && (!drivePath && !sharePath && file.startsWith('/')))
      || /[:*?"<>|]/.test(drivePath ? file.slice(2) : file)
      || /^\/\/[.?]\//.test(file)) throw new Error('文件路径无效，请使用本机文件路径');
    const isRelative = !path.isAbsolute(file);
    const normalizedRelative = file.replace(/^(?:\.\/)+/, '');
    const hasParentTraversal = normalizedRelative.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git');
    let filename: string;
    let info: Awaited<ReturnType<typeof lstat>>;
    if (!isRelative) {
      filename = path.normalize(file);
      info = await lstat(filename).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new Error('文件不存在，请检查文件路径');
        throw error;
      });
    } else {
      const workspaceSession = await sessionWithWorkspace(session.id);
      const project = session.projectId ? store.listProjects().find(item => item.id === session.projectId) : undefined;
      const candidateRoots = [workspaceSession.workspacePath, project?.path]
        .filter((item): item is string => Boolean(item))
        .filter((item, idx, arr) => arr.findIndex(other => sameWorkspacePath(other, item)) === idx);
      let resolved: { filename: string; info: Awaited<ReturnType<typeof lstat>> } | undefined;
      if (!hasParentTraversal) {
        try {
          const candidate = await safeWorkspaceFile(workspaceSession, normalizedRelative);
          const stat = await lstat(candidate);
          resolved = { filename: candidate, info: stat };
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
        }
      }
      if (!resolved) {
        for (const root of candidateRoots) {
          const candidate = path.resolve(root, file);
          try {
            const stat = await lstat(candidate);
            resolved = { filename: candidate, info: stat };
            break;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
          }
        }
      }
      if (!resolved) throw new Error('文件不存在，请检查文件路径');
      filename = resolved.filename;
      info = resolved.info;
    }
    if (input.action === 'reveal') {
      if (!info.isFile() && !info.isDirectory()) throw new Error('只能定位普通文件或目录');
      shell.showItemInFolder(filename);
      return;
    }
    if (!info.isFile()) throw new Error('只能打开普通文件');
    if (process.platform === 'win32' && /\.(?:appref-ms|bat|cmd|com|cpl|exe|hta|inf|ins|isp|js|jse|lnk|msc|msi|msp|pif|ps1|ps1xml|psd1|psm1|reg|scf|scr|sct|url|vb|vbe|vbs|ws|wsc|wsf|wsh)[. ]*$/i.test(filename)) {
      throw new Error('此类型文件请在资源管理器中定位后处理');
    }
    const error = await shell.openPath(filename);
    if (error) throw new Error('无法打开文件：' + error);
  });
  handle('session:read', (value: unknown, completionValue: unknown) => store.markSessionRead(sessionById(value).id, idSchema.parse(completionValue)));
  handle('session:rename', (value: unknown, aliasValue: unknown) => {
    const session = sessionById(value), alias = sessionAliasSchema.parse(aliasValue);
    assertSessionIdle(session.id);
    settings.assertCleanText(alias);
    return store.renameSession(session.id, alias);
  });
  handle('session:delete', async (value: unknown) => {
    const session = sessionById(value);
    assertSessionIdle(session.id);
    await assertCleanSessionWorktree(session, git);
    await runtimes.closeSession(session.id);
    await removeConversationAttachments(session);
    await sessionGit.remove(session, [...store.listProjects().map(project => project.path), session.workspacePath]);
    await removeSessionWorktree(session, git);
    store.deleteSession(session.id);
    clearPendingConversationAttachments(session.id);
    browsers.closeSession(session.id);
    await removeEmptyConversationWorkspace(session);
  });
  handle('session:authorize-directory', (value: unknown) => authorizeReadDirectory(sessionById(value).id));
  handle('session:revoke-directory', async (value: unknown, grantValue: unknown) => {
    const session = sessionById(value);
    assertSessionIdle(session.id);
    const grantId = idSchema.parse(grantValue);
    const access = sessionReadAccess(session);
    if (!access.directories.some(directory => directory.id === grantId)) throw new Error('只读目录授权不存在');
    const directories = access.directories.filter(directory => directory.id !== grantId);
    const updated = resetRuntimeAfterReadAccessChange({ ...session, readAccess: { mode: 'restricted', directories } });
    store.saveSession(updated);
    emitToRenderer('session:read-access-changed', { id: updated.id, readAccess: updated.readAccess });
    return updated;
  });
  handle('session:restore-full-read-access', async (value: unknown) => {
    const session = sessionById(value);
    assertSessionIdle(session.id);
    if (sessionReadAccess(session).mode === 'full') return session;
    const updated = resetRuntimeAfterReadAccessChange({ ...session, readAccess: { mode: 'full', directories: [] } });
    store.saveSession(updated);
    emitToRenderer('session:read-access-changed', { id: updated.id, readAccess: updated.readAccess });
    return updated;
  });
  handle('session:configure', async (value: unknown, input: unknown) => {
    const session = sessionById(value);
    assertSessionIdle(session.id);
    const options = sessionOptionsSchema.parse(input);
    let runtimeKind = options.runtimeKind ?? session.runtimeKind ?? 'codex';
    if (!options.runtimeKind && !isRetiredRuntime(runtimeKind)) {
      const currentProvider = settings.profiles().find(item => item.id === session.providerId);
      if (currentProvider) runtimeKind = resolveModelRuntime(currentProvider, session.model, runtimeKind);
    }
    const supportsMultiAgent = (kind: string) => kind === 'codex' || kind === 'claude_agent_sdk' || kind === 'antigravity_sdk';
    if (!supportsMultiAgent(runtimeKind) && options.delegationMode !== undefined && options.delegationMode !== 'off') throw new Error('只有 Codex、Claude 或 Antigravity SDK Runtime 可以配置原生或治理型 Multi-Agent');
    if (runtimeKind === 'antigravity_cli' && options.reasoningEffort !== undefined) throw new Error('Antigravity CLI 使用模型默认推理档位');
    if (options.runtimeKind === 'antigravity_cli' && !store.getAntigravitySettings().antigravity_cli) throw new Error('请先在运行时设置中启用 Antigravity CLI');
    if (options.runtimeKind && isRetiredRuntime(runtimeKind)) throw new Error('该运行时已停用，请选择 Codex 或 Claude Runtime');
    if (runtimes.hasActive(session.id)) throw new Error('请等待当前会话任务结束后再修改会话');
    creating.add(session.id);
    try {
      if (Object.keys(options).length === 1 && options.delegationMode !== undefined) {
        if (!supportsMultiAgent(runtimeKind)) throw new Error('只有 Codex、Claude 或 Antigravity SDK Runtime 可以配置 Multi-Agent 委派模式');
        if (sessionDelegationMode(session) === options.delegationMode) return session;
        await runtimes.closeSession(session.id);
        const updated: Session = { ...session, delegationMode: options.delegationMode, runtimeThreadId: undefined, runtimeNativeSessionId: undefined, runtimeVersion: undefined, runtimeCapabilitiesVersion: undefined };
        store.saveSession(updated);
        return updated;
      }
      if (Object.keys(options).length === 1 && options.runtimeKind !== undefined) {
        if (!isRetiredRuntime(session.runtimeKind) && (isAntigravityRuntime(runtimeKind) || isAntigravityRuntime(session.runtimeKind) || runtimeKind === 'antigravity_cli' || session.runtimeKind === 'antigravity_cli')) {
          const provider = settings.profiles().find(item => item.id === session.providerId);
          if (!provider || resolveModelRuntime(provider, session.model, runtimeKind) !== runtimeKind) throw new Error('请同时选择与目标 Runtime 匹配的模型');
        }
        if (runtimeKind === 'claude_agent_sdk' && !isRetiredRuntime(session.runtimeKind)) assertClaudeModelCompatible({ ...session, runtimeKind });
        if (runtimeKind === (session.runtimeKind ?? 'codex')) {
          if (session.modelRouteTaskType) {
            const updated = { ...session, modelRouteTaskType: undefined };
            store.saveSession(updated);
            return updated;
          }
          return session;
        }
        await runtimes.closeSession(session.id);
        const delegationMode = supportsMultiAgent(runtimeKind) ? session.delegationMode ?? 'native' : 'off';
        const updated: Session = { ...session, ...(isRetiredRuntime(session.runtimeKind) ? { providerId: undefined, model: '' } : {}), ...(runtimeKind === 'antigravity_cli' ? { reasoningEffort: undefined } : {}), runtimeKind, delegationMode, modelRouteTaskType: undefined, runtimeThreadId: undefined, runtimeNativeSessionId: undefined, runtimeVersion: undefined, runtimeCapabilitiesVersion: undefined };
        store.saveSession(updated);
        if (isRetiredRuntime(session.runtimeKind)) emit(session.id, 'status', '已确认切换停用的运行时，历史消息已保留。');
        return updated;
      }
      const providerId = options.providerId ?? session.providerId;
      const model = options.model ?? session.model;
      const routeTaskType = options.modelRouteTaskType;
      if (routeTaskType) {
        const route = store.getModelRouting().rules.find(item => item.taskType === routeTaskType);
        if (!route || route.providerId !== providerId || route.modelId !== model || route.runtimeKind !== runtimeKind) throw new Error('所选路由与当前保存的任务路由不一致，请刷新设置后重试');
        const health = await checkRuntime(runtimeKind);
        if (!health.compatible && !health.warmingUp) throw new Error(`目标 Runtime 当前不可用，已取消路由应用：${health.detail || runtimeKind}`);
      }
      const provider = settings.profiles().find(item => item.id === providerId);
      if (!provider || !provider.models.includes(model)) throw new Error(options.providerId !== undefined || options.model !== undefined ? '所选中转站或模型无效' : '请先选择有效的中转站和模型');
      if (routeTaskType && !provider.hasKey) throw new Error('任务路由目标中转站尚未配置 API Key');
      const inferred = resolveModelRuntime(provider, model, options.runtimeKind ?? runtimeKind);
      if ((routeTaskType || isAntigravityRuntime(options.runtimeKind) || options.runtimeKind === 'antigravity_cli') && options.runtimeKind !== inferred) throw new Error('所选模型与目标 Runtime 不匹配');
      runtimeKind = inferred;
      if (runtimeKind === 'claude_agent_sdk') assertClaudeModelCompatible({ ...session, runtimeKind, providerId, model });
      const delegationMode = supportsMultiAgent(runtimeKind) ? options.delegationMode ?? session.delegationMode ?? 'native' : 'off';
      const configurationChanged = runtimeKind !== (session.runtimeKind ?? 'codex') || delegationMode !== sessionDelegationMode(session) || providerId !== session.providerId || model !== session.model || (options.system !== undefined && options.system !== session.system);
      if (configurationChanged) await runtimes.closeSession(session.id);
      const explicitModelChoice = options.providerId !== undefined || options.model !== undefined || options.runtimeKind !== undefined;
      const modelRouteTaskType = routeTaskType ?? (explicitModelChoice ? undefined : session.modelRouteTaskType);
      const updated: Session = !configurationChanged
        ? { ...session, ...options, delegationMode, modelRouteTaskType, runtimeKind }
        : { ...session, ...options, delegationMode, modelRouteTaskType, runtimeKind, runtimeThreadId: undefined, runtimeNativeSessionId: undefined, runtimeVersion: undefined, runtimeCapabilitiesVersion: undefined };
      if (runtimeKind === 'antigravity_cli') updated.reasoningEffort = undefined;
      store.saveSession(updated, { rememberModelDefaults: true });
      if (isRetiredRuntime(session.runtimeKind) && !isRetiredRuntime(runtimeKind)) emit(session.id, 'status', '已确认切换停用的运行时，历史消息已保留。');
      return updated;
    } finally { creating.delete(session.id); agentTaskRunner?.refreshSchedule(); }
  });
  handle('session:bind-project', async (value: unknown, input: unknown) => {
    const session = sessionById(value);
    assertSessionIdle(session.id);
    const parsed = z.object({ projectId: z.union([projectIdSchema, z.literal('')]), workspaceId: idSchema.optional(), baseBranch: z.string().trim().min(1).max(255).optional() }).strict().parse(input);
    const requestedWorkspaceId = parsed.workspaceId;
    const requestedWorkspace = requestedWorkspaceId ? workspaceService.getById(requestedWorkspaceId) : undefined;
    const primaryRepo = requestedWorkspace?.repositories.find(item => item.id === requestedWorkspace.primaryRepositoryId || item.primary) ?? requestedWorkspace?.repositories[0];
    if (requestedWorkspace && !primaryRepo) throw new Error('所选工作区还没有添加 Git 仓库，请先添加仓库');
    const projectId = parsed.projectId || undefined;
    if (!requestedWorkspace && projectId === session.projectId && !session.workspaceId) return session;
    if (requestedWorkspace && requestedWorkspace.id === session.workspaceId) return session;
    if (store.listAgentTasks(session.id).length) throw new Error('当前会话已有子 Agent 任务，项目绑定需要保持不变；请新建会话后选择其他项目');
    const project = !requestedWorkspace && projectId ? store.listProjects().find(item => item.id === projectId) : undefined;
    if (!requestedWorkspace && projectId && !project) throw new Error('项目未授权，请重新选择');
    await assertCleanSessionWorktree(session, git);
    creating.add(session.id);
    let newConversationWorkspace: string | undefined;
    let createdWorktreePath: string | undefined;
    let saved = false;
    try {
      let workspacePath: string;
      let branch: string | undefined;
      let baseBranch: string | undefined;
      if (requestedWorkspace && primaryRepo) {
        workspacePath = primaryRepo.rootPath;
        branch = primaryRepo.currentBranch;
        baseBranch = primaryRepo.defaultBranch ?? primaryRepo.currentBranch;
      } else if (project) {
        const allocated = await allocateProjectSessionWorkspace({ git, store, project, sessionId: session.id, baseBranch: parsed.baseBranch });
        workspacePath = allocated.workspacePath;
        branch = allocated.branch;
        baseBranch = allocated.baseBranch;
        if (allocated.isolated) createdWorktreePath = allocated.workspacePath;
      } else {
        const sessionsRoot = await realpath(path.join(dataRoot, 'sessions'));
        workspacePath = path.join(sessionsRoot, session.id);
        try {
          await mkdir(workspacePath, { recursive: false });
          newConversationWorkspace = workspacePath;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        const stat = await lstat(workspacePath);
        if (!stat.isDirectory() || stat.isSymbolicLink() || !sameWorkspacePath(await realpath(workspacePath), workspacePath)) throw new Error('独立会话目录身份已变化，已保留现有目录并取消切换');
      }
      const detected = await detectProductSystem(workspacePath).catch(() => undefined);
      const updated: Session = {
        ...session,
        workspaceId: requestedWorkspace?.id,
        projectId: requestedWorkspace ? undefined : projectId,
        workspacePath, branch, baseBranch,
        ...(detected ? { system: detected.system } : {}),
        requirementAdmission: requiresRequirementAdmission(session.jiraIssue) && session.requirementAdmission ? markAdmissionUnavailable(session.requirementAdmission, 'stale') : undefined,
        runtimeThreadId: undefined, runtimeNativeSessionId: undefined, runtimeVersion: undefined, runtimeCapabilitiesVersion: undefined, status: 'idle',
      };
      store.saveSession(updated);
      saved = true;
      if (isManagedWorktreeSession(session, git) && !sameWorkspacePath(session.workspacePath, workspacePath)) {
        await removeSessionWorktree(session, git).catch(() => undefined);
      }
      return updated;
    } catch (error) {
      if (!saved && createdWorktreePath) await git.removeWorkspace(createdWorktreePath).catch(() => undefined);
      if (!saved && newConversationWorkspace) await rmdir(newConversationWorkspace).catch(() => undefined);
      throw error;
    } finally {
      creating.delete(session.id);
      agentTaskRunner?.refreshSchedule();
    }
  });
  handle('session:pick-attachments', async (value: unknown) => {
    if (isGitBusy() || creating.size || isJiraFlowBusy()) throw new Error('请等待 Git、Jira 或会话创建操作结束后再选择附件');
    const session = sessionById(value);
    const selected = await dialog.showOpenDialog(getWindow(), { title: '选择会话附件', properties: ['openFile', 'multiSelections'], filters: [{ name: '所有文件', extensions: ['*'] }] });
    if (selected.canceled || !selected.filePaths.length) return [];
    return addConversationAttachmentPaths(session.id, selected.filePaths);
  });
  handle('session:add-attachments', async (value: unknown) => {
    if (isGitBusy() || creating.size || isJiraFlowBusy()) throw new Error('请等待 Git、Jira 或会话创建操作结束后再添加附件');
    const input = sessionAttachmentsSchema.parse(value);
    sessionById(input.sessionId);
    return addConversationAttachments(input.sessionId, input.items);
  });
  handle('session:add-clipboard-html-images', async (value: unknown) => {
    if (isGitBusy() || creating.size || isJiraFlowBusy()) throw new Error('请等待 Git、Jira 或会话创建操作结束后再添加附件');
    const input = sessionClipboardHtmlImagesSchema.parse(value);
    sessionById(input.sessionId);
    return addClipboardHtmlImages ? addClipboardHtmlImages(input.sessionId, input.html) : [];
  });
  handle('session:send', sendSessionTurn);
  handle('session:cancel', async (value: unknown) => {
    const session = sessionById(value);
    const quickChatController = quickChatControllers.get(session.id);
    if (quickChatController) {
      followups.stop(session.id, '用户已停止任务');
      quickChatController.abort();
      return;
    }
    const ticket = runs.get(session.id);
    const mainTicket = ticket && !ticket.cancelled ? ticket : undefined;
    followups.stop(session.id, '用户已停止任务');
    runtimeEventBuffers.get(session.id)?.flush();
    if (mainTicket) {
      runs.cancel(mainTicket);
      recordAgentRun(mainTicket, 'stopping', '用户请求停止当前任务', 'stopping');
      saveAgentRunCheckpoint(mainTicket, [], ['人工复核停止前的工具调用与工作区变化'], ['停止后的终态验证未完成'], ['停止操作可能留下未确认的工具结果']);
    }
    if (mainTicket) await agentTaskRunner?.cancelForOrchestration(session.id, mainTicket.orchestrationId);
    else await agentTaskRunner?.cancelForSession(session.id);
    if (!mainTicket) {
      if (!ticket && (session.status === 'running' || session.status === 'waiting-approval')) {
        store.saveSession({ ...session, status: 'interrupted' });
        emit(session.id, 'status', 'interrupted', undefined, 'session.cancelled');
      }
      return;
    }
    const candidate = runtimes.getForTicket(mainTicket);
    try { if (candidate && session.runtimeThreadId) await candidate.cancelRun(session.runtimeThreadId); }
    catch { emit(session.id, 'error', 'Runtime 中断请求失败，正在关闭任务进程'); }
    finally {
      try { await candidate?.close(); }
      finally {
        if (candidate) runtimes.release(mainTicket, candidate);
        if (runs.isCurrent(mainTicket)) {
          const latest = store.getSession(session.id) ?? session;
          await sessionGit.finish(latest).catch(error => emit(session.id, 'error', String(error)));
          store.saveSession({ ...latest, status: 'interrupted' });
          emit(session.id, 'status', 'interrupted', undefined, 'session.cancelled');
          runs.finish(mainTicket);
          terminalSessions.delete(session.id);
          terminalOutcomes.delete(session.id);
          agentTaskRunner?.refreshSchedule();
        }
      }
    }
  });
  handle('session:diff', async (value: unknown) => sessionGit.diff(await projectDevelopmentSession(value)));
  handle('session:file-diff', async (value: unknown, fileValue: unknown) => {
    const session = await projectDevelopmentSession(value);
    const file = gitFileSchema.parse(fileValue);
    const diff = (await sessionGit.diff(session)).find(item => item.path === file);
    if (!diff) throw new Error('所选文件不属于本次会话变更');
    return diff;
  });
  handle('sessions:manual-knowledge-scope', (sessionValue: unknown, scopeValue: unknown) => {
    const session = store.getSession(idSchema.parse(sessionValue));
    if (!session) throw new Error('会话不存在。');
    const scope = z.enum(['auto', 'MES5', 'MES6', 'WMS', 'SRM', 'JMOM', 'PDA', 'off']).parse(scopeValue);
    const updated = { ...session, manualKnowledgeScope: scope };
    store.saveSession(updated);
    return updated;
  });
  handle('run:list', (value: unknown) => store.listAgentRuns(sessionById(value).id));
  const runForSession = (sessionValue: unknown, runValue: unknown): AgentRunRecord => {
    const session = sessionById(sessionValue);
    const run = store.getAgentRun(idSchema.parse(runValue));
    if (!run || run.sessionId !== session.id) throw new Error('运行记录不存在');
    return run;
  };
  handle('run:events', (sessionValue: unknown, runValue: unknown) => store.listAgentRunEvents(runForSession(sessionValue, runValue).id));
  handle('run:checkpoints', (sessionValue: unknown, runValue: unknown) => store.listAgentRunCheckpoints(runForSession(sessionValue, runValue).id));
}
