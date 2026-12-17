import { dialog, shell } from 'electron';
import { z } from 'zod';
import type { JiraIssue } from '../../../../../packages/domain/src';
import { jiraAttachmentSourcesSchema, jiraFlowSchema, sessionTestResult } from '../jira-workflow';
import { requirementsSource, shouldSyncRequirementsOnStartup, updateRequirements } from '../requirements-sync';
import { jiraIssueKeySchema, jiraProjectScopeSchema, jiraSearchSchema } from '../security';
import type { MainIpcContext } from './context';

export function registerJiraRequirementsIpc(ctx: MainIpcContext): void {
  const {
    handle, getWindow, store, settings, sessionGit, runs, images, jiraTestImages,
    isJiraFlowBusy, setJiraFlowBusy, assertIdle, clean, sessionById,
    projectDevelopmentSession, requirements, jiraConnector, jiraCacheScope,
    assertJiraScope, allowedJiraKey, checkedJiraIssue, saveSessionJiraIssue,
  } = ctx;

  handle('requirements:sync-settings', (value: unknown) => {
    assertIdle();
    const input = z.object({ url: z.string().min(1).max(2000), automatic: z.boolean() }).strict().parse(value);
    requirementsSource(input.url);
    settings.assertCleanText(input.url);
    const previous = store.getRequirementsSync();
    const state = previous.url === input.url ? { ...previous, ...input } : input;
    store.saveRequirementsSync(state);
    return state;
  });
  const syncRequirements = async () => {
    assertIdle();
    try { return await updateRequirements(store, assertIdle, text => settings.assertCleanText(text)); }
    catch (error) {
      const state = { ...store.getRequirementsSync(), lastChecked: new Date().toISOString(), error: clean((error as Error).message) };
      store.saveRequirementsSync(state);
      throw error;
    }
  };
  handle('requirements:sync', syncRequirements);
  if (shouldSyncRequirementsOnStartup(store.getRequirementsSync()) && !process.env.JINGGONG_TEST_DATA) {
    const check = setTimeout(() => { if (!runs.size) void syncRequirements().catch(() => undefined); }, 10000);
    check.unref();
  }
  handle('requirements:check', async (value: unknown) => requirements(await projectDevelopmentSession(value)));

  handle('jira:test', async () => {
    const scope = jiraCacheScope(), connector = jiraConnector();
    const result = await connector.testConnection();
    assertJiraScope(scope);
    settings.assertCleanValue(result);
    return result;
  });
  handle('jira:search', async (value: unknown) => {
    const input = jiraSearchSchema.parse(value);
    const scope = jiraCacheScope(), connector = jiraConnector();
    const result = await connector.searchIssues(input);
    assertJiraScope(scope);
    const checked = { ...result, issues: result.issues.map(checkedJiraIssue) };
    store.saveJiraQuery(scope, input, checked);
    return checked;
  });
  handle('jira:history', () => store.listJiraQueries(jiraCacheScope()));
  handle('jira:projects', async () => {
    const scope = jiraCacheScope(), connector = jiraConnector();
    const result = await connector.listProjects();
    assertJiraScope(scope);
    settings.assertCleanValue(result);
    return result;
  });
  handle('jira:open-issue', async (value: unknown, projectValue?: unknown) => {
    const connector = jiraConnector();
    const url = connector.issueUrl(jiraIssueKeySchema.parse(value), jiraProjectScopeSchema.parse(projectValue));
    await shell.openExternal(url);
  });
  handle('jira:issue', async (value: unknown, projectValue?: unknown) => {
    const key = allowedJiraKey(value, projectValue), scope = jiraCacheScope();
    const cached = store.getCachedJiraIssue(scope, key);
    if (cached) return checkedJiraIssue(cached);
    const issue = checkedJiraIssue(await jiraConnector().getIssue(key, jiraProjectScopeSchema.parse(projectValue)));
    assertJiraScope(scope);
    store.saveJiraIssue(scope, issue);
    return issue;
  });
  handle('jira:image', async (value: unknown, attachmentValue: unknown, sessionValue?: unknown) => {
    const key = jiraIssueKeySchema.parse(value);
    if (typeof attachmentValue !== 'string' || !/^\d{1,32}$/.test(attachmentValue)) throw new Error('图片附件 ID 无效');
    const session = sessionValue === undefined ? undefined : sessionById(sessionValue);
    const issue = session ? session.jiraIssue : store.getCachedJiraIssue(jiraCacheScope(), key);
    if (!issue || issue.key !== key) throw new Error('未找到该任务的本地记录，请先抓取任务');
    const attachment = issue.attachments.find(item => item.id === attachmentValue);
    if (!attachment) throw new Error('该图片不属于当前任务');
    if (attachment.localImage) return images.dataUrl(attachment);
    if (new URL(issue.url).origin !== new URL(store.getJira().baseUrl).origin || !issue.url.startsWith(store.getJira().baseUrl + '/')) throw new Error('请先恢复此会话对应的 Jira 连接后下载图片');
    const scope = jiraCacheScope(), connector = jiraConnector();
    const updated = checkedJiraIssue(await images.cacheIssue(connector, checkedJiraIssue(issue), { allowPartial: true }));
    assertJiraScope(scope);
    if (session) saveSessionJiraIssue(session, updated);
    store.saveJiraIssue(scope, updated);
    const image = updated.attachments.find(item => item.id === attachmentValue)!;
    if (!image.localImage) throw new Error(image.imageWarning || '该图片暂不可用，请稍后重试');
    return images.dataUrl(image);
  });
  handle('jira:workflow', async (value: unknown, projectValue?: unknown) => {
    const key = allowedJiraKey(value, projectValue), scope = jiraCacheScope(), connector = jiraConnector();
    const [transitions, assignees, reporter] = await Promise.all([connector.transitions(key), connector.assignees(key), connector.reporter(key)]);
    const matchingReporter = reporter && assignees.find(user => user.id === reporter.id && user.field === reporter.field)
      ? reporter
      : reporter ? (await connector.assignees(key, reporter.displayName)).find(user => user.id === reporter.id && user.field === reporter.field) : undefined;
    assertJiraScope(scope);
    return { transitions, assignees, ...(matchingReporter ? { reporter: matchingReporter } : {}), ...sessionTestResult(store, key) };
  });
  handle('jira:assignees', (value: unknown, query: unknown, projectValue?: unknown) => jiraConnector().assignees(allowedJiraKey(value, projectValue), z.string().max(100).parse(query)));
  handle('jira:test-images', async () => {
    const selected = await dialog.showOpenDialog(getWindow(), { title: '选择 Jira 附件', properties: ['openFile', 'multiSelections'], filters: [{ name: '所有文件', extensions: ['*'] }, { name: 'Markdown 与文本', extensions: ['md', 'txt', 'log', 'csv', 'json', 'sql'] }, { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }] });
    return selected.canceled ? [] : jiraTestImages.add(selected.filePaths);
  });
  handle('jira:add-attachments', (value: unknown) => jiraTestImages.add(jiraAttachmentSourcesSchema.parse(value)));
  handle('jira:session-markdown', async (keyValue: unknown, sessionValue: unknown, projectValue?: unknown) => {
    const key = allowedJiraKey(keyValue, projectValue);
    const session = sessionById(sessionValue);
    if (session.jiraIssue?.key !== key) throw new Error('所选会话不属于此 Jira 任务');
    return jiraTestImages.addSessionMarkdown(session, { sessionGit, store });
  });
  handle('jira:attachment-open', async (value: unknown) => {
    const id = z.string().uuid().parse(value);
    const filePath = await jiraTestImages.resolveOpenPath(id);
    const error = await shell.openPath(filePath);
    if (error) throw new Error(`无法打开附件：${error}`);
  });
  handle('jira:attachment-reveal', async (value: unknown) => {
    const id = z.string().uuid().parse(value);
    const filePath = await jiraTestImages.resolveRevealPath(id);
    shell.showItemInFolder(filePath);
  });
  handle('jira:transition', async (value: unknown) => {
    if (isJiraFlowBusy()) throw new Error('正在提交 Jira 流转，请等待完成');
    const input = jiraFlowSchema.parse(value);
    allowedJiraKey(input.key, input.projectKey);
    settings.assertCleanText(input.comment);
    if (input.sessionId && sessionById(input.sessionId).jiraIssue?.key !== input.key) throw new Error('所选会话不属于此 Jira 任务');
    const scope = jiraCacheScope(), connector = jiraConnector();
    setJiraFlowBusy(true);
    try {
      const message = await jiraTestImages.submit(connector, scope, input);
      assertJiraScope(scope);
      let issue: JiraIssue | undefined;
      try {
        issue = checkedJiraIssue(await connector.getIssue(input.key, input.projectKey));
        store.saveJiraIssue(scope, issue);
        for (const session of store.listSessions().filter(item => item.jiraIssue?.key === input.key)) {
          saveSessionJiraIssue(session, { ...issue, attachments: issue.attachments.map(item => { const cached = session.jiraIssue!.attachments.find(old => old.id === item.id); return cached?.localImage ? { ...item, localImage: cached.localImage } : item; }) });
        }
      } catch { return { message: message + '详情刷新失败，请手动刷新任务。' }; }
      return { message, issue };
    } finally { setJiraFlowBusy(false); }
  });
}
