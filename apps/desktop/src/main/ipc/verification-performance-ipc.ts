import { dialog } from 'electron';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { taskContentHash } from '../../../../../packages/agent-orchestrator/src';
import type { Session, VerificationRunSummary } from '../../../../../packages/domain/src';
import { recommendTests, type RegisteredTestCommand } from '../../../../../packages/performance/src';
import { idSchema, projectIdSchema, projectNameSchema } from '../security';
import { resolveAntigravityPrewarmPolicy } from '../antigravity-prewarm';
import { inspectVerificationHistory, verificationHistoryMarkdown, verificationHistorySummary } from '../verification-history';
import { listVerificationHistory, readVerificationArtifact, verificationProfile, type VerificationProfileId, type VerificationRunRecord } from '../verification-service';
import type { MainIpcContext } from './context';

export function registerVerificationPerformanceIpc(ctx: MainIpcContext): void {
  const {
    handle, getWindow, dataRoot, store, settings, git, runs, runtimes,
    performanceService, codexAppServerPrewarm, antigravityPrewarm, verificationService, creating,
    activeVerifications, verificationStarting, isGitBusy, isJiraFlowBusy,
    assertIdle, assertSessionIdle, clean, sessionById, sessionWithWorkspace,
    projectDevelopmentSession, emit, publishVerification, diagnosticsForSession,
  } = ctx;

  handle('delivery-project:create', (nameValue: unknown) => {
    const name = projectNameSchema.parse(nameValue);
    settings.assertCleanText(name);
    return store.createDeliveryTaskProject(name);
  });
  handle('delivery-project:collapse', (value: unknown, collapsed: unknown) => {
    if (typeof collapsed !== 'boolean') throw new Error('项目收放状态无效');
    return store.setDeliveryTaskProjectCollapsed(idSchema.parse(value), collapsed);
  });
  handle('delivery-project:delete', (value: unknown) => {
    assertIdle();
    store.deleteDeliveryTaskProject(idSchema.parse(value));
  });

  handle('performance:report', (value: unknown) => performanceService!.telemetry.report(sessionById(value).id));
  handle('performance:ui-render', (value: unknown) => performanceService!.markFirstUiRender(sessionById(value).id));
  handle('performance:export', (value: unknown) => performanceService!.telemetry.export(sessionById(value).id));
  handle('performance:export-diagnostics', async (value: unknown) => {
    const session = sessionById(value);
    const result = await dialog.showSaveDialog(getWindow(), { defaultPath: `精工Agent-${session.id.slice(0, 8)}-diagnostics.json`, filters: [{ name: 'JSON', extensions: ['json'] }] });
    if (result.canceled || !result.filePath) return null;
    await writeFile(result.filePath, await diagnosticsForSession(session), 'utf8');
    return result.filePath;
  });
  handle('performance:clear', (value: unknown) => {
    const session = sessionById(value);
    assertSessionIdle(session.id);
    performanceService!.telemetry.clear(session.id);
  });
  handle('performance:settings', async (value: unknown) => {
    assertIdle();
    const result = performanceService!.telemetry.updateSettings(value as never);
    await runtimes.updateCodexPolicy({ enabled: result.runtimeReuseEnabled, idleTtlMs: result.runtimeReuseIdleTtlMs, maxIdleInstances: result.runtimeReuseMaxIdleInstances });
    await codexAppServerPrewarm?.updatePolicy({ enabled: result.runtimeReuseEnabled, idleTtlMs: result.runtimeReuseIdleTtlMs, maxIdleInstances: result.runtimeReuseMaxIdleInstances });
    await antigravityPrewarm?.updatePolicy(resolveAntigravityPrewarmPolicy(result));
    performanceService!.stopIndexes();
    performanceService!.telemetry.flush();
    return result;
  });
  handle('performance:reset', async () => {
    assertIdle();
    performanceService!.stopIndexes();
    const result = performanceService!.telemetry.resetSettings();
    await runtimes.updateCodexPolicy({ enabled: result.runtimeReuseEnabled, idleTtlMs: result.runtimeReuseIdleTtlMs, maxIdleInstances: result.runtimeReuseMaxIdleInstances });
    await codexAppServerPrewarm?.updatePolicy({ enabled: result.runtimeReuseEnabled, idleTtlMs: result.runtimeReuseIdleTtlMs, maxIdleInstances: result.runtimeReuseMaxIdleInstances });
    await antigravityPrewarm?.updatePolicy(resolveAntigravityPrewarmPolicy(result));
    performanceService!.telemetry.flush();
    return result;
  });
  handle('performance:index-status', (value: unknown) => performanceService!.indexStatus(sessionById(value)));
  handle('performance:index-rebuild', async (value: unknown) => {
    const session = await projectDevelopmentSession(value);
    assertSessionIdle(session.id);
    await performanceService!.rebuild(session);
  });
  handle('performance:test-plan', async (value: unknown, fullValue?: unknown) => {
    const session = await projectDevelopmentSession(value);
    const fullRequested = z.boolean().optional().parse(fullValue) ?? false;
    const commands: RegisteredTestCommand[] = [];
    const warnings: string[] = [];
    for (const id of ['typecheck', 'tests', 'dotnet-tests'] as const) {
      try {
        const profile = await verificationProfile(id, session.workspacePath);
        commands.push({ id, repositoryId: session.projectId, name: id === 'typecheck' ? '项目类型检查' : id === 'dotnet-tests' ? '.NET 全量测试' : '项目全量测试', level: id === 'typecheck' ? 'build' : 'full', executable: profile.executable, args: profile.args, workingDirectory: session.workspacePath, timeoutMs: profile.timeoutMs ?? 600000, requiresNetwork: false, requiresDatabase: false, sideEffectLevel: 'local', enabled: true });
      } catch (error) { warnings.push(clean(error instanceof Error ? error.message : String(error))); }
    }
    const changedFiles = (await git.diff(session.workspacePath, true)).map(file => file.path);
    const fastVerify = performanceService!.telemetry.getSettings().testStrategy === 'targeted';
    const plan = recommendTests({ commands, changedFiles, fullRequested, fastVerify });
    return { ...plan, warnings: [...plan.warnings, ...warnings] };
  });

  handle('verification:start', async (value: unknown, profileValue: unknown) => {
    if (runs.size || isGitBusy() || creating.size || isJiraFlowBusy() || activeVerifications.size || verificationStarting.size) throw new Error('请等待当前 Agent、验证、Jira、会话创建或 Git 操作结束后再启动验证');
    const session = await projectDevelopmentSession(value);
    const profileId = z.enum(['build', 'typecheck', 'tests', 'dotnet-tests']).parse(profileValue) as VerificationProfileId;
    if (activeVerifications.has(session.id) || verificationStarting.has(session.id)) throw new Error('该会话已有验证正在执行');
    const project = store.listProjects().find(item => item.id === session.projectId);
    if (!project) throw new Error('验证所属项目不存在');
    verificationStarting.add(session.id);
    try {
      const profile = await verificationProfile(profileId, session.workspacePath);
      const confirmation = await dialog.showMessageBox(getWindow(), {
        type: 'warning', title: '确认运行工作区验证',
        message: `${profileId === 'tests' || profileId === 'dotnet-tests' ? '测试' : profileId === 'build' ? '构建' : '类型检查'}将在当前项目目录中执行。`,
        detail: `项目：${project.name}\n工作区：${session.workspacePath}\n命令：${profile.executable} ${profile.args.join(' ')}\n\n验证命令会运行工作区内的代码，请确认来源可信。`,
        buttons: ['取消', '确认运行'], defaultId: 0, cancelId: 0,
      });
      if (confirmation.response !== 1) throw new Error('已取消验证');
      const runId = randomUUID();
      const controller = new AbortController();
      const promise = verificationService.execute({
        runId, projectId: project.id, projectName: project.name, sessionId: session.id,
        workspacePath: session.workspacePath, evidenceRoot: path.join(dataRoot, 'verification'),
        runType: profile.runType, executable: profile.executable, args: profile.args,
        ...(profile.testReportPath ? { testReportPath: profile.testReportPath } : {}),
        branch: session.branch,
        ...(session.jiraIssue?.key ? { jiraIssueKey: session.jiraIssue.key } : {}),
        timeoutMs: profile.timeoutMs, signal: controller.signal, environment: profile.environment,
      });
      activeVerifications.set(session.id, { runId, controller, promise });
      publishVerification({ runId, sessionId: session.id, state: 'started', processStatus: 'running' });
      void promise.then(result => {
        store.registerVerificationExecution({ runId: result.record.runId, sessionId: result.record.sessionId, projectId: result.record.projectId, kind: result.record.runType === 'test' ? 'test_report' : 'build_log', recordHash: taskContentHash(result.record), manifestHash: taskContentHash(result.manifest), createdAt: new Date().toISOString() });
        // 自动回填并持久化 FDE 三级证据的「① 静态/编译通过」状态
        const prevFde = store.getFdeEvidence(result.record.sessionId);
        const baseItems = prevFde?.evidence?.filter(item => item.key === 'compile' || item.key === 'api' || item.key === 'database') ?? [
          { key: 'compile' as const, label: '① 静态/编译通过', status: 'pending' as const, detail: '待执行构建/类型检查或单元测试' },
          { key: 'api' as const, label: '② 接口实测通过', status: 'pending_token' as const, detail: '待实测并输出真实请求/响应测试报告' },
          { key: 'database' as const, label: '③ 数据库落账核对', status: 'pending' as const, detail: '测试库可实写并 SELECT 核对；正式库仅只读核对或输出人工 SQL 脚本' },
        ];
        const nextItems = baseItems.map(item => item.key === 'compile'
          ? {
              ...item,
              status: result.record.status === 'passed' ? 'passed' as const : 'failed' as const,
              detail: `${result.record.runType === 'test' ? '测试' : '构建'}退出码 ${result.record.exitCode ?? '未知'}（Run ${result.record.runId.slice(0, 8)}）`,
            }
          : item);
        store.saveFdeEvidence({
          sessionId: result.record.sessionId,
          projectId: result.record.projectId,
          evidence: nextItems,
          testReportSha256: result.record.testReport?.reportSha256 ?? prevFde?.testReportSha256,
          testReportValidated: result.record.runType === 'test' ? result.record.status === 'passed' && Boolean(result.record.testReport?.total) : prevFde?.testReportValidated,
          testReportSummary: result.record.testReport ? `实测总数 ${result.record.testReport.total}，通过 ${result.record.testReport.passed}，失败 ${result.record.testReport.failed}` : prevFde?.testReportSummary,
          manualSqlScript: prevFde?.manualSqlScript,
          updatedAt: new Date().toISOString(),
        });
        publishVerification({ runId, sessionId: session.id, state: 'completed', status: result.record.status, processStatus: result.record.processStatus, exitCode: result.record.exitCode });
      }).catch(error => {
        const message = clean(error instanceof Error ? error.message : String(error));
        emit(session.id, 'message', `验证未能生成完整证据：${message}`);
        publishVerification({ runId, sessionId: session.id, state: 'completed', status: 'indeterminate', processStatus: 'launch_failed', exitCode: null });
      }).finally(() => {
        const current = activeVerifications.get(session.id);
        if (current?.runId === runId) activeVerifications.delete(session.id);
      });
      return { runId };
    } finally { verificationStarting.delete(session.id); }
  });
  handle('verification:cancel', async (value: unknown, runValue: unknown) => {
    const session = sessionById(value);
    const runId = idSchema.parse(runValue);
    const active = activeVerifications.get(session.id);
    if (!active || active.runId !== runId) throw new Error('验证运行不存在或已结束');
    active.controller.abort();
  });
  handle('verification:list', async (value: unknown) => {
    const session = sessionById(value);
    if (!session.projectId) return [];
    const root = path.join(dataRoot, 'verification');
    const records = await listVerificationHistory(root, session.projectId, session.id);
    const reviews = await inspectVerificationHistory(root, session, records.map(item => item.record), store);
    return reviews.map(verificationHistorySummary);
  });
  handle('verification:list-project', async (value: unknown) => {
    const projectId = projectIdSchema.parse(value);
    if (!store.listProjects().some(item => item.id === projectId)) throw new Error('项目未授权，请重新选择');
    const sessions = store.listSessionsByProject(projectId);
    const root = path.join(dataRoot, 'verification');
    const candidates: Array<{ session: Session; record: VerificationRunRecord }> = [];
    for (const session of sessions) {
      const records = await listVerificationHistory(root, projectId, session.id, 6);
      candidates.push(...records.map(item => ({ session, record: item.record })));
    }
    const latest = candidates.sort((left, right) => right.record.startedAt.localeCompare(left.record.startedAt)).slice(0, 6);
    const grouped = new Map<string, { session: Session; records: VerificationRunRecord[] }>();
    for (const item of latest) {
      const group = grouped.get(item.session.id) ?? { session: item.session, records: [] };
      group.records.push(item.record);
      grouped.set(item.session.id, group);
    }
    const summaries: VerificationRunSummary[] = [];
    for (const group of grouped.values()) {
      const reviews = await inspectVerificationHistory(root, group.session, group.records, store, { full: true });
      summaries.push(...reviews.map(verificationHistorySummary));
    }
    return summaries.sort((left, right) => right.startedAt.localeCompare(left.startedAt));
  });
  handle('verification:detail', async (value: unknown, runValue: unknown) => {
    const session = sessionById(value);
    if (!session.projectId) throw new Error('验证记录不存在');
    const runId = idSchema.parse(runValue);
    const item = (await listVerificationHistory(path.join(dataRoot, 'verification'), session.projectId, session.id, 50)).find(entry => entry.record.runId === runId);
    if (!item) throw new Error('验证记录不存在');
    const artifacts: Array<'stdout.log' | 'stderr.log' | 'report.md' | 'manifest.json' | 'test-results/junit.xml' | 'test-results/test.trx'> = ['stdout.log', 'stderr.log', 'report.md', 'manifest.json'];
    if (item.record.testReport) artifacts.push(item.record.testReport.parserId === 'trx-xml' ? 'test-results/test.trx' : 'test-results/junit.xml');
    const [review] = await inspectVerificationHistory(path.join(dataRoot, 'verification'), session, [item.record], store, { full: true });
    return { summary: verificationHistorySummary(review), markdown: verificationHistoryMarkdown(review, clean), artifacts };
  });
  handle('verification:artifact', async (value: unknown, runValue: unknown, artifactValue: unknown) => {
    const session = await sessionWithWorkspace(value);
    if (!session.projectId) throw new Error('验证记录不存在');
    const runId = idSchema.parse(runValue);
    const artifact = z.enum(['stdout.log', 'stderr.log', 'report.md', 'manifest.json', 'test-results/junit.xml', 'test-results/test.trx']).parse(artifactValue);
    const item = (await listVerificationHistory(path.join(dataRoot, 'verification'), session.projectId, session.id, 50)).find(entry => entry.record.runId === runId);
    if (!item) throw new Error('验证记录不存在');
    return readVerificationArtifact(path.join(dataRoot, 'verification'), session.projectId, session.id, runId, artifact);
  });
}
