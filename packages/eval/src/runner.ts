import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { createCodexRuntimeAdapter } from '../../agent-runtime/src';
import { citationReport } from '../../context-engine/src/citations';
import { GitConnector } from '../../git-connector/src';
import { VerificationRunService, verificationProfile } from '../../../apps/desktop/src/main/verification-service';
import { scoreEvalCase, sha256, writeEvalResult, type EvalCase, type EvalResult } from './index';

type Options = { output: string; runtime: string; model: string; baseUrl: string; apiKey: string; appVersion: string };

async function prepare(item: EvalCase, base: string, runId: string) {
  const git = new GitConnector(path.join(base, 'worktrees'));
  if (item.workspace.kind === 'git') {
    const project = await git.register(item.workspace.repoPath);
    const workspace = await git.createWorkspace(project, runId, undefined, item.workspace.baseCommit);
    return { workspace: workspace.path, git, projectId: project.id };
  }
  const archive = await readFile(item.workspace.archivePath);
  if (archive.length > 64 * 1024 * 1024 || sha256(archive) !== item.workspace.archiveSha256.toLowerCase()) throw new Error('评测工作区归档超限或哈希不匹配');
  const workspace = path.join(base, 'bundles', runId);
  await mkdir(workspace, { recursive: true });
  let total = 0;
  const files = unzipSync(archive, { filter: item => {
    total += item.originalSize;
    if (total > 128 * 1024 * 1024 || !safeRelative(item.name)) throw new Error('评测工作区归档条目不安全或大小超限');
    return !item.name.endsWith('/');
  } });
  for (const [name, bytes] of Object.entries(files)) {
    const target = path.join(workspace, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes, { flag: 'wx' });
  }
  return { workspace, git: undefined, projectId: sha256(item.id).slice(0, 24) };
}

function safeRelative(name: string): boolean {
  const clean = name.replace(/\/$/, '');
  return !path.isAbsolute(clean) && !/[\\:<>"|?*\x00-\x1f]/.test(clean)
    && clean.split('/').every(part => part && !['.', '..', '.git'].includes(part.toLowerCase()));
}

export async function runEvalCase(item: EvalCase, options: Options): Promise<EvalResult> {
  const runId = randomUUID(), startedAt = new Date().toISOString();
  const runtime = createCodexRuntimeAdapter({ executable: options.runtime, home: path.join(options.output, 'runtime', runId),
    baseUrl: options.baseUrl, model: options.model, apiKey: options.apiKey, runtimeAccess: 'confirm', delegationMode: 'off',
    shellToolEnabled: false, developerInstructions: '在当前隔离评测工作区完成用户任务。以实际文件和验证结果为依据。' });
  const timeout = AbortSignal.timeout(item.timeoutMinutes * 60_000);
  const stop = () => { void runtime.close().catch(() => undefined); };
  timeout.addEventListener('abort', stop, { once: true });
  let answer = '', trackedAnswer = '', buildPassed: boolean | undefined, testsPassed: boolean | undefined;
  let testReport: { total: number; passed: number } | undefined, failure: string | undefined;
  const artifacts: EvalResult['artifacts'] = {};
  const files = new Map<string, string>();
  const off = runtime.onEvent(event => {
    if (event.type === 'delta') trackedAnswer += event.text;
    if (event.type === 'message') answer = event.text;
    if (event.type === 'error') failure = event.text;
  });
  try {
    const { workspace, git, projectId } = await prepare(item, options.output, runId);
    artifacts.workspacePath = workspace;
    await mkdir(path.join(options.output, 'runtime', runId), { recursive: true });
    timeout.throwIfAborted();
    await runtime.start();
    const threadId = await runtime.startSession(workspace);
    await runtime.sendTurn(threadId, item.prompt, workspace);
    timeout.throwIfAborted();
    if (failure) throw new Error(failure);
    const verifier = new VerificationRunService();
    const run = async (profile: 'build' | 'tests') => {
      const command = await verificationProfile(profile, workspace);
      const result = await verifier.execute({ ...command, projectId, projectName: item.title, sessionId: runId,
        workspacePath: workspace, evidenceRoot: path.join(options.output, 'verification'), signal: timeout });
      artifacts.verificationRunId = result.record.runId;
      return result.record;
    };
    if (item.expectations.mustBuild) buildPassed = (await run('build')).status === 'passed';
    if (item.expectations.mustRunTests || item.expectations.expectedTestReport) {
      const record = await run('tests');
      testsPassed = record.status === 'passed';
      if (record.testReport?.status === 'parsed') testReport = record.testReport;
    }
    for (const expected of item.expectations.expectedFiles ?? []) {
      if (!safeRelative(expected.path)) throw new Error('评测检查路径不安全');
      const text = git ? (await git.readFile(workspace, expected.path).catch(() => undefined))?.content
        : await readFile(path.join(workspace, expected.path), 'utf8').catch(() => undefined);
      if (text !== undefined) files.set(expected.path, text.slice(0, 2_000_000));
    }
    if (git) {
      const changes = await git.diff(workspace);
      await writeFile(path.join(options.output, runId + '.diff'), changes.map(change => change.diff).join('\n'));
    }
  } catch (error) { failure = (error instanceof Error ? error.message : String(error)).split(options.apiKey).join('[已脱敏]').slice(0, 2000); }
  finally { timeout.removeEventListener('abort', stop); off(); await runtime.close().catch(() => undefined); }
  const citations = { text: answer || trackedAnswer, refs: [] };
  const checks = scoreEvalCase({ evalCase: item, files, buildPassed, testsPassed, testReport, citations });
  if (failure) checks.unshift({ name: '评测执行', passed: false, detail: failure });
  const finishedAt = new Date().toISOString();
  const result: EvalResult = { caseId: item.id, runId, startedAt, finishedAt, runtimeKind: 'codex', model: options.model, appVersion: options.appVersion,
    passed: !failure && checks.every(item => item.passed), checks, metrics: { durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
      citationCoverage: citationReport(citations.text, citations.refs).coverage }, artifacts, error: failure };
  artifacts.reportPath = path.join(options.output, item.id + '-' + runId + '.json');
  await writeEvalResult(options.output, result);
  return result;
}
