import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalStore } from '../packages/storage/src';
import { DesktopContextEngine } from '../apps/desktop/src/main/context-engine-ipc';
import { registerDiagnosticsIpc } from '../apps/desktop/src/main/diagnostics-ipc';
import { VerificationRunService } from '../apps/desktop/src/main/verification-service';
import type { SettingsService } from '../apps/desktop/src/main/settings';

test('现场问题诊断一键转开发会话、验证回填与审核入库 FTS5 秒级可查', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'jg-diag-loop-'));
  const repo = path.join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  const store = await LocalStore.open(path.join(root, 'state.db'));
  try {
    execFileSync('git', ['init'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, windowsHide: true });
    writeFileSync(path.join(repo, 'StationService.cs'), 'public class ProductOperationService {}');
    execFileSync('git', ['add', '.'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, windowsHide: true });

    const project = { id: 'aaaaaaaaaaaaaaaaaaaaaaaa', name: 'MES6主仓', path: repo, branch: 'main' };
    store.saveProject(project);
    const now = new Date().toISOString();
    store.saveKnowledgeSource({ id: `code:${project.id}`, kind: 'code_index', name: project.name, projectId: project.id, system: 'MES6', status: 'active', trust: 'untrusted_project_data', createdAt: now, updatedAt: now });
    store.replaceKnowledgeSymbols(project.id, `code:${project.id}`, [
      { id: 'sym-1', sourceId: `code:${project.id}`, projectId: project.id, name: 'ProductOperationService', kind: 'class', filePath: 'StationService.cs', language: 'csharp', line: 1, signature: 'public class ProductOperationService', contentHash: 'a'.repeat(64) },
    ]);

    const contextEngine = new DesktopContextEngine(store, () => false);
    const handlers = new Map<string, (...args: any[]) => any>();
    const mockSettings = {
      redactContent: (value: string) => value,
      assertCleanText: () => undefined,
    } as unknown as SettingsService;

    registerDiagnosticsIpc({
      handle: (channel, fn) => { handlers.set(channel, fn); },
      store,
      dataRoot: root,
      settings: mockSettings,
      manualEnabled: () => false,
      context: contextEngine,
      runtime: () => ({ runtimeKind: 'codex', model: 'gpt-5', baseUrl: 'https://example.com', apiKey: 'sk-test' }),
      secrets: () => [],
      selectEvidence: async () => [],
      selectSave: async () => undefined,
      gitDiffSummary: async () => 'M StationService.cs',
    });

    // 1. 创建诊断案例
    const created = await handlers.get('diagnostics:create')!({
      title: '过站报错 ProductOperationService 空引用',
      symptom: '产线扫描条码过站时 ProductOperationService 抛出空引用异常，导致工单卡死',
      product: 'MES6',
      module: 'ProductionManagement',
      priority: 'high',
    });

    // 2. 一键转入开发会话
    const opened = await handlers.get('diagnostics:open-dev-session')!({
      caseId: created.id,
      projectId: project.id,
    });
    assert.equal(opened.session.projectId, project.id);
    assert.equal(opened.session.sourceDiagnosticCaseId, created.id);
    assert.ok(opened.initialPrompt.includes('ProductOperationService'));

    // 3. 在开发会话运行一次真实构建验证
    const verificationService = new VerificationRunService();
    const runResult = await verificationService.execute({
      projectId: project.id,
      projectName: project.name,
      sessionId: opened.session.id,
      workspacePath: repo,
      evidenceRoot: path.join(root, 'verification'),
      runType: 'build',
      executable: process.execPath,
      args: ['-e', 'process.exit(0)'],
    });
    assert.equal(runResult.record.status, 'passed');

    // 4. 一键回填验证结果与案例草稿
    const synced = await handlers.get('diagnostics:sync-dev-verification')!({
      caseId: created.id,
      sessionId: opened.session.id,
    });
    assert.equal(synced.verificationRunId, runResult.record.runId);
    assert.equal(synced.resolution.verificationResult, 'passed');
    assert.ok(synced.resolution.actionSummary.includes('StationService.cs'));
    assert.equal(synced.knowledgeCase?.status, 'draft');

    // 5. 流转至 resolved 并提交审核通过，校验 FTS5 立即可查
    await handlers.get('diagnostics:transition')!(created.id, 'triaging');
    await handlers.get('diagnostics:transition')!(created.id, 'diagnosing');
    await handlers.get('diagnostics:transition')!(created.id, 'resolved');
    await handlers.get('diagnostics:submit-knowledge')!(created.id, synced.knowledgeCase.id, { sharedAcrossProjects: true });
    await handlers.get('diagnostics:knowledge-review')!(created.id, synced.knowledgeCase.id, {
      status: 'approved',
      reviewerLabel: '李工',
      reviewNote: '验证充分，批准入库',
    });

    const ftsHits = await contextEngine.query({
      text: 'ProductOperationService 空引用 过站',
      system: 'MES6',
      kinds: ['diagnostic_case'],
      maxItems: 5,
    });
    assert.ok(
      ftsHits.hits.some(hit => hit.sourceId === synced.knowledgeCase.id && hit.scoreReasons.includes('FTS5 BM25 召回')),
      '审核通过的诊断案例应立即可被 FTS5 检索命中',
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
