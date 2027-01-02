import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  defaultCrossRuntimeReviewConfig,
  isSameRuntimeAndModel,
  normalizeCrossRuntimeReviewConfig,
} from '../packages/domain/src';
import {
  parseAndVerifyReviewResultV2,
  type ObservedReadEvidence,
} from '../apps/desktop/src/main/review-result-service';
import { CrossRuntimeReviewService } from '../apps/desktop/src/main/cross-runtime-review-service';
import type { CrossRuntimeReviewRun, Session } from '../packages/domain/src';

function makeEvidence(filePath: string, content: string): Map<string, ObservedReadEvidence> {
  const hash = createHash('sha256').update(content, 'utf8').digest('hex');
  const lines = content.split('\n');
  const key = process.platform === 'win32' ? filePath.toLowerCase() : filePath;
  return new Map([[key, { hash, segments: [{ startLine: 1, endLine: lines.length, content }] }]]);
}

test('normalizeCrossRuntimeReviewConfig 支持多 Runtime 与边界收敛', () => {
  const def = defaultCrossRuntimeReviewConfig();
  assert.equal(def.enabled, false);
  assert.equal(def.runtimeKind, undefined);

  const normalized = normalizeCrossRuntimeReviewConfig({
    enabled: true,
    providerId: 'relay-claude',
    runtimeKind: 'claude_agent_sdk',
    model: 'claude-sonnet-4-5',
    maxRepairRounds: 99,
    onReviewIncomplete: 'warn_only',
  });
  assert.equal(normalized.enabled, true);
  assert.equal(normalized.providerId, 'relay-claude');
  assert.equal(normalized.runtimeKind, 'claude_agent_sdk');
  assert.equal(normalized.model, 'claude-sonnet-4-5');
  assert.equal(normalized.maxRepairRounds, 5);
  assert.equal(normalized.onReviewIncomplete, 'warn_only');

  const codex = normalizeCrossRuntimeReviewConfig({
    enabled: true,
    providerId: 'relay-codex',
    runtimeKind: 'codex',
    model: 'gpt-5-codex',
  });
  assert.equal(codex.runtimeKind, 'codex');

  assert.equal(
    isSameRuntimeAndModel({ runtimeKind: 'codex', model: 'gpt-5-codex' }, { runtimeKind: 'codex', model: 'gpt-5-codex' }),
    true,
  );
  assert.equal(
    isSameRuntimeAndModel({ runtimeKind: 'codex', model: 'gpt-5-codex' }, { runtimeKind: 'claude_agent_sdk', model: 'claude-sonnet-4-5' }),
    false,
  );
});

test('parseAndVerifyReviewResultV2 支持零发现但要求有效 coverage', () => {
  const evidence = makeEvidence('src/demo.ts', 'line1\nline2\nline3');
  const noCoverage = parseAndVerifyReviewResultV2(
    JSON.stringify({
      schemaVersion: 2,
      outcome: 'completed',
      summary: '未发现问题',
      coverage: [],
      findings: [],
      unresolved: [],
    }),
    evidence,
    'snap-1',
  );
  assert.equal(noCoverage.result, undefined);
  assert.match(noCoverage.error ?? '', /coverage/);

  const valid = parseAndVerifyReviewResultV2(
    JSON.stringify({
      schemaVersion: 2,
      outcome: 'completed',
      summary: '未发现阻断问题',
      coverage: [{ path: 'src/demo.ts', lineStart: 1, lineEnd: 3 }],
      findings: [],
      unresolved: [],
    }),
    evidence,
    'snap-1',
  );
  assert.equal(valid.error, undefined);
  assert.equal(valid.result?.outcome, 'completed');
  assert.equal(valid.result?.coverage.length, 1);
  assert.equal(valid.result?.coverage[0].sha256.length, 64);
});

test('parseAndVerifyReviewResultV2 核验 finding 证据并拒绝未读取文件或自报 hash', () => {
  const evidence = makeEvidence('src/service.ts', 'const a = 1;\nconst b = 2;\nreturn a + b;');
  const forged = parseAndVerifyReviewResultV2(
    JSON.stringify({
      schemaVersion: 2,
      outcome: 'completed',
      summary: '发现 1 项问题',
      coverage: [{ path: 'src/service.ts', lineStart: 1, lineEnd: 3 }],
      findings: [{
        title: '空值风险',
        severity: 'high',
        detail: '缺少参数校验',
        evidence: [{ path: 'src/other.ts', lineStart: 1, lineEnd: 1 }],
      }],
      unresolved: [],
    }),
    evidence,
    'snap-2',
  );
  assert.equal(forged.result, undefined);
  assert.match(forged.error ?? '', /未/);

  const valid = parseAndVerifyReviewResultV2(
    JSON.stringify({
      schemaVersion: 2,
      outcome: 'completed',
      summary: '发现 1 项高风险问题',
      coverage: [{ path: 'src/service.ts', lineStart: 1, lineEnd: 3 }],
      findings: [{
        title: '边界检查缺失',
        severity: 'high',
        category: 'validation',
        detail: '未检查输入合法性',
        evidence: [{ path: 'src/service.ts', lineStart: 1, lineEnd: 2 }],
        suggestion: '补充参数校验',
      }],
      unresolved: [],
    }),
    evidence,
    'snap-2',
  );
  assert.equal(valid.error, undefined);
  assert.equal(valid.result?.findings.length, 1);
  assert.match(valid.result?.findings[0].id ?? '', /^F-[a-f0-9]{10}$/);
  assert.equal(valid.result?.findings[0].evidence[0].excerptHash?.length, 64);
});

test('CR-05: 应审文件未全部覆盖时降级为 partial 并输出覆盖缺口', () => {
  const evidence = makeEvidence('src/a.ts', 'export const a = 1;\nexport const b = 2;');
  const partial = parseAndVerifyReviewResultV2(
    JSON.stringify({
      schemaVersion: 2,
      outcome: 'completed',
      summary: '只看了 a.ts',
      coverage: [{ path: 'src/a.ts', lineStart: 1, lineEnd: 2 }],
      findings: [],
      unresolved: [],
    }),
    evidence,
    'snap-cov',
    {
      expectedFiles: [
        { path: 'src/a.ts', status: 'M', sha256: '1'.repeat(64) },
        { path: 'src/b.ts', status: 'M', sha256: '2'.repeat(64) },
      ],
    },
  );
  assert.equal(partial.error, undefined);
  assert.equal(partial.result?.outcome, 'partial');
  assert.equal(partial.result?.coverageSummary?.coveredCount, 1);
  assert.equal(partial.result?.coverageSummary?.expectedCount, 2);
  assert.deepEqual(partial.result?.coverageSummary?.missingFiles, ['src/b.ts']);

  const full = parseAndVerifyReviewResultV2(
    JSON.stringify({
      schemaVersion: 2,
      outcome: 'completed',
      summary: '全部覆盖',
      coverage: [{ path: 'src/a.ts', lineStart: 1, lineEnd: 2 }],
      findings: [],
      unresolved: [],
    }),
    evidence,
    'snap-cov-2',
    {
      expectedFiles: [{ path: 'src/a.ts', status: 'M', sha256: '1'.repeat(64) }],
    },
  );
  assert.equal(full.result?.outcome, 'completed');
  assert.equal(full.result?.coverageSummary?.missingFiles.length, 0);
});

function makeFakeService(overrides: {
  gitDiff?: () => Promise<Array<{ path: string; status: string; diff: string }>>;
  listTreeDiffFiles?: () => Promise<Array<{ path: string; status: string }>>;
  readTreeFile?: () => Promise<{ exists: boolean; content?: string; sha256?: string }>;
  runtimeFactory?: ConstructorParameters<typeof CrossRuntimeReviewService>[0]['runtimeFactory'];
}) {
  const saved: CrossRuntimeReviewRun[] = [];
  const config = normalizeCrossRuntimeReviewConfig({
    enabled: true,
    providerId: 'relay-codex',
    runtimeKind: 'codex',
    model: 'gpt-5-codex',
  });
  const store = {
    getCrossRuntimeReviewConfig: () => config,
    saveCrossRuntimeReviewConfig: (value: typeof config) => value,
    getCrossRuntimeReviewRuns: () => saved,
    saveCrossRuntimeReviewRun: (run: CrossRuntimeReviewRun) => { saved.unshift(run); },
    getAntigravitySettings: () => ({ antigravity_sdk: true }),
    listDocuments: () => [],
  } as any;
  const settings = {
    profiles: () => [{ id: 'relay-codex', name: 'Codex Relay', baseUrl: 'https://relay.example.com/v1', hasKey: true, models: ['gpt-5-codex'] }],
    credential: () => ({ read: () => 'sk-test' }),
    assertCleanValue: (v: unknown) => v,
  } as any;
  const git = {
    diff: overrides.gitDiff ?? (async () => []),
    listTreeDiffFiles: overrides.listTreeDiffFiles ?? (async () => []),
    readTreeFile: overrides.readTreeFile ?? (async () => ({ exists: true, content: 'const x = 1;', sha256: createHash('sha256').update('const x = 1;').digest('hex') })),
  } as any;
  const service = new CrossRuntimeReviewService({
    store,
    settings,
    git,
    dataRoot: 'd:/tmp-review-test',
    codexExecutable: 'codex.exe',
    runtimeFactory: overrides.runtimeFactory,
  });
  return { service, saved };
}

const TEST_SESSION: Session = {
  id: 'sess-review-1',
  projectId: 'proj-1',
  workspacePath: process.cwd(),
  title: 'Test',
  providerId: 'relay-codex',
  model: 'gpt-5-codex',
  runtimeKind: 'codex',
  status: 'completed',
  reasoningEffort: 'medium',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
} as Session;

test('CR-03: Git 失败返回 failed，真正无变更返回 skipped 且不调用模型', async () => {
  let modelCalled = 0;
  const failing = makeFakeService({
    gitDiff: async () => { throw new Error('git unavailable'); },
    runtimeFactory: () => { modelCalled += 1; throw new Error('should not be called'); },
  });
  const failRun = await failing.service.runReview(TEST_SESSION, 'check');
  assert.equal(failRun.status, 'failed');
  assert.match(failRun.error ?? '', /git unavailable/);
  assert.equal(modelCalled, 0);

  const empty = makeFakeService({
    gitDiff: async () => [],
    runtimeFactory: () => { modelCalled += 1; throw new Error('should not be called'); },
  });
  const skipRun = await empty.service.runReview(TEST_SESSION, 'check');
  assert.equal(skipRun.status, 'skipped');
  assert.equal(modelCalled, 0);
});

test('CR-02 & CR-04: turnTrees 模式同时绑定工具与预算网关并固定版本读取', async () => {
  let capturedOptions: any;
  const fileContent = 'export const ok = true;';
  const fileHash = createHash('sha256').update(fileContent, 'utf8').digest('hex');
  const { service } = makeFakeService({
    listTreeDiffFiles: async () => [{ path: 'src/ok.ts', status: 'M' }],
    readTreeFile: async () => ({ exists: true, content: fileContent, sha256: fileHash }),
    runtimeFactory: (_kind, options) => {
      capturedOptions = options;
      let listener: ((event: any) => void) | undefined;
      return {
        version: 'mock-1',
        capabilitiesVersion: '1',
        onEvent: (fn: (event: any) => void) => { listener = fn; return () => { listener = undefined; }; },
        checkRuntime: async () => ({ kind: 'codex', available: true, compatible: true, version: 'mock-1', capabilitiesVersion: '1', detail: '' }),
        start: async () => undefined,
        startSession: async () => 't-1',
        resumeSession: async () => 't-1',
        sendTurn: async () => {
          await options.modelRequestGateway!({ threadId: 't-1', turnId: 'turn-1', requestId: 'req-1' });
          await options.toolGateway!(
            { threadId: 't-1', turnId: 'turn-1', requestId: 'req-1', toolName: 'read_project_file', arguments: { path: 'src/ok.ts' } },
            async () => ({ path: 'src/ok.ts', hash: fileHash, startLine: 1, endLine: 1, content: fileContent }),
          );
          listener?.({
            threadId: 't-1',
            type: 'message',
            text: JSON.stringify({
              schemaVersion: 2,
              outcome: 'completed',
              summary: '核查通过',
              coverage: [{ path: 'src/ok.ts', lineStart: 1, lineEnd: 1 }],
              findings: [],
              unresolved: [],
            }),
          });
        },
        close: async () => undefined,
      } as any;
    },
  });

  const run = await service.runReview(TEST_SESSION, '审查改动', undefined, { before: 'a'.repeat(40), after: 'b'.repeat(40) });
  assert.equal(typeof capturedOptions?.toolGateway, 'function');
  assert.equal(typeof capturedOptions?.modelRequestGateway, 'function');
  assert.equal(run.snapshot.scope, 'turn_tree');
  assert.equal(run.status, 'completed');
  assert.equal(run.result?.coverageSummary?.coveredCount, 1);
  assert.equal(run.result?.coverageSummary?.expectedCount, 1);
});

test('CR-06: 路径归一化支持 ./ 前缀与中文路径，且平台预载快照内容可作为可信证据', async () => {
  const mdPath = 'Doc/接口说明/SfcsWorkAccounting_Audit报工核算审核.md';
  const mdContent = '# 报工核算审核\n\n## 接口说明\n- POST /api/audit';
  const mdHash = createHash('sha256').update(mdContent, 'utf8').digest('hex');
  const evidence = makeEvidence(mdPath, mdContent);
  const normalized = parseAndVerifyReviewResultV2(
    JSON.stringify({
      schemaVersion: 2,
      outcome: 'completed',
      summary: '文档检查通过',
      coverage: [{ path: `./${mdPath}`, lineStart: 1, lineEnd: 4 }],
      findings: [],
      unresolved: [],
    }),
    evidence,
    'snap-md-1',
    { expectedFiles: [{ path: mdPath, status: 'A', sha256: mdHash }] },
  );
  assert.equal(normalized.error, undefined);
  assert.equal(normalized.result?.outcome, 'completed');
  assert.equal(normalized.result?.coverage[0].path, mdPath);

  let capturedPrompt = '';
  const { service } = makeFakeService({
    listTreeDiffFiles: async () => [{ path: mdPath, status: 'A' }],
    readTreeFile: async () => ({ exists: true, content: mdContent, sha256: mdHash }),
    runtimeFactory: () => {
      let listener: ((event: any) => void) | undefined;
      return {
        version: 'mock-1',
        capabilitiesVersion: '1',
        onEvent: (fn: (event: any) => void) => { listener = fn; return () => { listener = undefined; }; },
        checkRuntime: async () => ({ kind: 'codex', available: true, compatible: true, version: 'mock-1', capabilitiesVersion: '1', detail: '' }),
        start: async () => undefined,
        startSession: async () => 't-md',
        resumeSession: async () => 't-md',
        sendTurn: async (_threadId: string, prompt: string) => {
          capturedPrompt = prompt;
          // 模拟模型直接基于平台预载的已校验快照内容输出审查结论（未再额外调用 read_project_file）
          listener?.({
            threadId: 't-md',
            type: 'message',
            text: JSON.stringify({
              schemaVersion: 2,
              outcome: 'completed',
              summary: '报工核算审核文档完整',
              coverage: [{ path: mdPath, lineStart: 1, lineEnd: 4 }],
              findings: [],
              unresolved: [],
            }),
          });
        },
        close: async () => undefined,
      } as any;
    },
  });

  const run = await service.runReview(TEST_SESSION, '审核接口文档', undefined, { before: 'a'.repeat(40), after: 'b'.repeat(40) });
  assert.equal(run.error, undefined);
  assert.equal(run.status, 'completed');
  assert.match(capturedPrompt, /平台已预载并校验的变更文件内容/);
  assert.equal(run.result?.coverage[0].sha256, mdHash);
  assert.equal(run.result?.coverageSummary?.coveredCount, 1);
});
