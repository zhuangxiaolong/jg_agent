import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DesktopContextEngine } from '../apps/desktop/src/main/context-engine-ipc';
import { DeliverySchedules } from '../apps/desktop/src/main/delivery-schedules';
import { registerAllIpc, type MainIpcContext } from '../apps/desktop/src/main/ipc';

const PRELOAD_PATH = path.resolve(process.cwd(), 'apps/desktop/src/preload/index.ts');

function extractPreloadInvokeChannels(source: string): string[] {
  const matches = [...source.matchAll(/\binvoke\s*\(\s*['"]([a-z0-9:_-]+)['"]/gi)];
  return [...new Set(matches.map(match => match[1]))].sort();
}

test('主进程 IPC 注册完整覆盖 Preload 全部 invoke 通道且无重复注册', async () => {
  const preloadSource = await readFile(PRELOAD_PATH, 'utf8');
  const preloadChannels = extractPreloadInvokeChannels(preloadSource);
  assert.ok(preloadChannels.length >= 200, `预期 Preload 至少包含 200 个通道，实际仅 ${preloadChannels.length} 个`);

  const registered = new Map<string, number>();
  const duplicates: string[] = [];
  const handle = (channel: string) => {
    const count = (registered.get(channel) ?? 0) + 1;
    registered.set(channel, count);
    if (count > 1) duplicates.push(channel);
  };

  const mockStore = {
    getRequirementsSync: () => ({ automatic: false, url: '' }),
    contextRevision: () => 'rev-test',
    listKnowledgeRelations: () => [],
    listDeliverySchedules: () => [],
    saveDeliverySchedules: () => undefined,
    listDeliveryScheduleRuns: () => [],
    saveDeliveryScheduleRuns: () => undefined,
    backfillLegacyScheduledSessions: () => [],
    listDeliveryTaskProjects: () => [],
    getSession: () => undefined,
  } as unknown as MainIpcContext['store'];

  const contextEngine = new DesktopContextEngine(mockStore, () => false);

  const mockCtx = {
    handle,
    getWindow: () => ({ isDestroyed: () => true } as unknown as ReturnType<MainIpcContext['getWindow']>),
    dataRoot: path.resolve(process.cwd(), '.tmp-ipc-contract'),
    resourcesRoot: path.resolve(process.cwd(), 'apps/desktop/resources'),
    executable: 'codex.exe',
    jinggongExecutable: 'jinggong-runtime.exe',
    claudeExecutable: 'claude.exe',
    antigravitySdkRoot: 'antigravity_sdk',
    rendererAssetsDir: 'assets',
    store: mockStore,
    settings: { memorySecrets: () => [], redactContent: (v: string) => v, assertCleanText: () => undefined, credentialScanner: () => () => false } as unknown as MainIpcContext['settings'],
    git: {} as MainIpcContext['git'],
    sessionGit: {} as MainIpcContext['sessionGit'],
    browsers: {} as MainIpcContext['browsers'],
    computer: {} as MainIpcContext['computer'],
    workspaceService: {} as MainIpcContext['workspaceService'],
    pluginManager: {} as MainIpcContext['pluginManager'],
    images: {} as MainIpcContext['images'],
    runs: { size: 0, tickets: [], get: () => undefined } as unknown as MainIpcContext['runs'],
    runtimes: { hasActive: () => false } as unknown as MainIpcContext['runtimes'],
    followups: {} as MainIpcContext['followups'],
    contextEngine,
    verificationService: {} as MainIpcContext['verificationService'],
    wecomNotifications: {} as MainIpcContext['wecomNotifications'],
    jiraTestImages: {} as MainIpcContext['jiraTestImages'],
    creating: new Set<string>(),
    activeVerifications: new Map(),
    verificationStarting: new Set<string>(),
    liveApprovals: new Map(),
    runtimeEventBuffers: new Map(),
    quickChatControllers: new Map(),
    terminalSessions: new Set<string>(),
    terminalOutcomes: new Map(),
    isGitBusy: () => false,
    setGitBusy: () => undefined,
    isJiraFlowBusy: () => false,
    setJiraFlowBusy: () => undefined,
    hasTray: () => false,
    getUpdateStatus: () => ({ state: 'disabled', message: '' }),
    isUpdaterEnabled: () => false,
    isUpdateDownloaded: () => false,
    publishUpdate: status => status,
    configureUpdaterMode: () => undefined,
    checkForUpdate: async () => ({ state: 'disabled', message: '' }),
    downloadUpdate: async () => ({ state: 'disabled', message: '' }),
    setUpdateFeedUrl: () => undefined,
    clean: (text: string) => text,
    assertIdle: () => undefined,
    assertSessionIdle: () => undefined,
    gitOperation: async action => action(),
    sessionById: () => { throw new Error('unused'); },
    developmentSessionById: () => { throw new Error('unused'); },
    developmentLearningCandidate: () => undefined,
    developmentSessionInput: () => { throw new Error('unused'); },
    sessionWithWorkspace: async () => { throw new Error('unused'); },
    projectDevelopmentSession: async () => { throw new Error('unused'); },
    sameWorkspacePath: () => false,
    safeWorkspaceFile: async () => '',
    changedContents: async () => { throw new Error('unused'); },
    requirements: async () => { throw new Error('unused'); },
    emit: () => undefined,
    publishVerification: () => undefined,
    checkRuntime: async () => ({ kind: 'codex', available: false, compatible: false, version: '', detail: '' }),
    antigravityDisabledHealth: () => undefined,
    sessionDelegationMode: () => 'native',
    agentOrchestrationAvailability: () => { throw new Error('unused'); },
    assertClaudeModelCompatible: () => undefined,
    prewarmCodexSession: async () => undefined,
    authorizeReadDirectory: async () => { throw new Error('unused'); },
    sessionReadAccess: () => ({ mode: 'full', directories: [] }),
    resetRuntimeAfterReadAccessChange: session => session,
    diagnosticsForSession: async () => '{}',
    jiraConnector: () => { throw new Error('unused'); },
    jiraCacheScope: () => 'scope',
    assertJiraScope: () => undefined,
    allowedJiraKey: () => 'KEY-1',
    checkedJiraIssue: issue => issue,
    saveSessionJiraIssue: session => session,
    markAdmissionUnavailable: admission => admission,
    requirementAdmissionFor: () => { throw new Error('unused'); },
    failedRequirementAdmission: () => { throw new Error('unused'); },
    createSession: async () => { throw new Error('unused'); },
    sendSessionTurn: async () => undefined,
    recordAgentRun: () => undefined,
    saveAgentRunCheckpoint: () => undefined,
    conversationImageDataUrl: async () => '',
    messageLocalImageDataUrl: async () => '',
    searchWebCardImage: async () => ({ ok: false, reason: 'unavailable' }),
    conversationAttachmentFilePath: async () => '',
    resolveConversationAttachmentFile: async () => { throw new Error('unused'); },
    prepareOpenConversationAttachment: async () => { throw new Error('unused'); },
    readConversationAttachmentPreview: async () => { throw new Error('unused'); },
    copyConversationAttachment: async () => ({ copied: 'file', name: '' }),
    addConversationAttachments: async () => [],
    addConversationAttachmentPaths: async () => [],
    clearPendingConversationAttachments: () => undefined,
    removeConversationAttachments: async () => undefined,
    removeEmptyConversationWorkspace: async () => undefined,
    emitToRenderer: () => undefined,
    registerDeliverySchedules: h => {
      new DeliverySchedules({
        store: mockStore,
        handle: h,
        providers: () => [],
        createSession: async () => { throw new Error('unused'); },
        sendTurn: async () => undefined,
        canStart: () => false,
        isSessionRunning: () => false,
        onSessionCreated: () => undefined,
        onChanged: () => undefined,
        assertCleanText: () => undefined,
        clean: text => text,
      });
    },
  } satisfies MainIpcContext;

  registerAllIpc(mockCtx);

  assert.deepEqual(duplicates, [], `发现重复注册的 IPC 通道：${duplicates.join(', ')}`);
  const missing = preloadChannels.filter(channel => !registered.has(channel));
  assert.deepEqual(missing, [], `Preload 通道未在主进程注册：${missing.join(', ')}`);
});
