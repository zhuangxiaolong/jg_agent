import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { classifyContextIntent, ContextEngine, contextTerms } from '../packages/context-engine/src';
import { localContextAdapters } from '../packages/context-engine/src/adapters';
import { citationReport, contextInstructions } from '../packages/context-engine/src/citations';
import { LocalStore } from '../packages/storage/src';
import { DesktopContextEngine } from '../apps/desktop/src/main/context-engine-ipc';
import type { ContextResult, ContextRunResult } from '../packages/domain/src/context';
import type { Session } from '../packages/domain/src';

const timestamp = '2026-12-05T08:00:00.000Z';
const digest = 'e'.repeat(64);

test('统一检索同时返回符号、手册、字典、审核案例和记忆并隔离其他项目', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jg-context-'));
  const store = await LocalStore.open(join(dir, 'local.db'));
  try {
    for (const projectId of ['one', 'two']) {
      const sourceId = 'code-' + projectId;
      store.saveKnowledgeSource({ id: sourceId, name: '代码', kind: 'code_index', system: 'MES6',
        projectId, status: 'active', trust: 'untrusted_project_data', createdAt: timestamp, updatedAt: timestamp });
      store.replaceKnowledgeSymbols(projectId, sourceId, [
        { id: projectId, sourceId, projectId, name: 'PassStation', kind: 'method', filePath: 'src/Pass.cs',
          language: 'csharp', line: 12, signature: 'PassStation(过站)', contentHash: digest },
      ]);
    }
    store.saveDocument({ id: 'dictionary', name: '过站字典', system: 'MES6', kind: 'dictionary',
      content: '表名,用途\nPASS_STATION,过站记录', enabled: true, createdAt: timestamp, digest });
    store.completeOperationManualIndex({
      id: 'manual', name: 'MES6 操作手册', originalName: 'manual.pdf', originalStorageKey: '', fileExtension: '.pdf',
      fileSize: 0, sha256: digest, status: 'ready', productType: 'MES6', chunkCount: 1, extractedChars: 17,
      createdAt: timestamp, updatedAt: timestamp,
    }, [{ id: 'chunk', manualId: 'manual', productType: 'MES6', sectionPath: ['过站'], locator: { kind: 'pdf', page: 3 },
      content: '过站时校验工单状态。', contentHash: digest, tokenEstimate: 10, ordinal: 0 }]);
    store.saveDiagnosticBundle({
      cases: [{ id: 'case', code: 'ZD-CASE', title: '过站异常', symptom: '失败', product: 'MES6',
        issueCategory: 'defect', priority: 'medium', status: 'new', planRevision: 0, createdAt: timestamp, updatedAt: timestamp }],
      knowledgeCases: ['approved', 'draft'].map(status => ({
        id: status, sourceCaseId: 'case', title: '过站失败', product: 'MES6', symptom: '启动过站时失败',
        diagnosisPath: '查工单状态', rootCause: '工单关闭', resolution: '选择已上线工单', verification: '状态校验通过',
        status: status as 'approved' | 'draft', anonymizedContentHash: 'b'.repeat(64), constraints: [],
        sharedAcrossProjects: true, createdAt: timestamp, updatedAt: timestamp,
      })),
    });
    store.saveMemory({ id: 'active', title: '过站约定', content: '先核对工单状态', createdAt: timestamp, status: 'active', memorySource: 'explicit_user' });
    store.saveMemory({ id: 'sensitive', title: '过站机密', content: '禁止引用的记录', createdAt: timestamp, status: 'blocked_sensitive' });
    const engine = new ContextEngine(localContextAdapters(store, () => false), () => store.contextRevision(), () => store.listKnowledgeRelations());
    const query = { text: 'PassStation 过站', system: 'MES6' as const, projectId: 'one' };
    const result = await engine.query(query);
    assert.deepEqual(new Set(result.hits.map(item => item.kind)), new Set(['code_symbol', 'business_dictionary', 'operation_manual', 'diagnostic_case', 'memory']));
    assert.ok(result.hits.some(item => item.scoreReasons.some(reason => reason.includes('精确命中'))));
    assert.equal(result.hits.find(item => item.kind === 'code_symbol')?.locator, 'src/Pass.cs:12');
    assert.ok(result.excluded.some(item => item.reason === '超出当前项目范围'));
    assert.ok(result.hits.every(item => !item.id.includes('draft')));
    assert.deepEqual((await engine.query(query)).hits, result.hits);
    const limited = await engine.query({ ...query, maxItems: 2, maxChars: 13 });
    assert.ok(limited.hits.length <= 2 && limited.stats.chars <= 13);
    store.deleteMemory('active');
    store.deleteMemory('sensitive');
    assert.ok(!(await engine.query(query)).hits.some(item => item.kind === 'memory'));
  } finally { store.close(); await rm(dir, { force: true, recursive: true }); }
});

test('交付会话在读库前跳过开发规范，保留交付项目知识、数据字典和操作手册', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'jg-context-delivery-'));
  const store = await LocalStore.open(join(dir, 'local.db'));
  try {
    const project = store.createDeliveryTaskProject('现场交付');
    const base: Session = { id: 'delivery', title: '过站', workspacePath: dir, status: 'idle', model: 'demo', createdAt: timestamp, system: 'MES6' };
    const delivery: Session = { ...base, workMode: 'delivery', deliveryProjectId: project.id };
    const development: Session = { ...base, id: 'development' };
    store.saveSession(delivery);
    store.saveSession(development);
    store.saveProjectKnowledge({ id: 'project', projectId: project.id, title: '过站客户约定', content: '本项目使用专用过站流程',
      confirmed: true, source: 'user_confirmed', createdAt: timestamp, updatedAt: timestamp });
    store.saveDocument({ id: 'rules', name: 'MES6 开发规范', system: 'MES6', kind: 'requirement',
      content: '过站开发规定，请复用主事务。', enabled: true, createdAt: timestamp, digest });
    store.saveDocument({ id: 'dictionary', name: '过站字典', system: 'MES6', kind: 'dictionary',
      content: '表名,用途\nPASS_STATION,过站记录', enabled: true, createdAt: timestamp, digest: 'a'.repeat(64) });
    store.completeOperationManualIndex({
      id: 'manual', name: 'MES6 操作手册', originalName: 'manual.pdf', originalStorageKey: '', fileExtension: '.pdf',
      fileSize: 0, sha256: digest, status: 'ready', productType: 'MES6', chunkCount: 1, extractedChars: 17,
      createdAt: timestamp, updatedAt: timestamp,
    }, [{ id: 'chunk', manualId: 'manual', productType: 'MES6', sectionPath: ['过站'], locator: { kind: 'pdf', page: 3 },
      content: '过站时校验工单状态。', contentHash: 'c'.repeat(64), tokenEstimate: 10, ordinal: 0 }]);

    const reads = t.mock.method(store, 'listDocuments');
    const engine = new DesktopContextEngine(store, () => false);
    const handlers = new Map<string, (input: unknown) => unknown>();
    engine.register((channel, callback) => handlers.set(channel, callback));
    const query = handlers.get('context:query')!;
    const latest = handlers.get('context:latest')!;
    const text = '过站';
    assert.match(await engine.forSession(development, text), /MES6 开发规范/);
    reads.mock.resetCalls();

    const instructions = await engine.forSession(delivery, text);
    assert.doesNotMatch(instructions, /开发规范|主事务/);
    const run = latest(delivery.id) as ContextRunResult;
    assert.deepEqual(new Set(run.result.hits.map(hit => hit.sourceId)), new Set(['project', 'dictionary', 'manual']));
    assert.deepEqual(reads.mock.calls.map(call => call.arguments), [['dictionary']]);

    const requested = await query({ text, sessionId: delivery.id, kinds: ['project_knowledge'] }) as ContextResult;
    assert.deepEqual(requested.hits.map(hit => hit.sourceId), ['project']);
    assert.deepEqual(reads.mock.calls.map(call => call.arguments), [['dictionary']]);
    const devRequested = await query({ text, sessionId: development.id, kinds: ['project_knowledge'] }) as ContextResult;
    assert.deepEqual(devRequested.hits.map(hit => hit.sourceId), ['rules']);
  } finally { store.close(); await rm(dir, { force: true, recursive: true }); }
});

test('引用校验识别未知来源和纯推断，并保留有效引用覆盖率', () => {
  const base = { kind: 'operation_manual' as const, title: '过站手册', locator: '第 3 页' };
  const refs = [{ ...base, id: 'operation_manual:one', trust: 'system' as const }, { ...base, id: 'operation_manual:two', trust: 'inferred' as const }];
  const report = citationReport('已验证。[ref:operation_manual:one]\n\n待核对。[ref:operation_manual:two]\n\n未知。[ref:manual:missing]', refs);
  assert.equal(report.coverage, 1 / 3);
  assert.deepEqual(report.unverifiedParagraphs, [2, 3]);
  assert.deepEqual(report.unknownRefs, ['manual:missing']);
  assert.ok(contextTerms('JZ.IMS.CurrentService 过站报错').includes('jz.ims.currentservice'));
});

test('单源超时明确排除且查询仍可返回，并提示空检索', async () => {
  const engine = new ContextEngine([{ kinds: ['operation_manual'], search: async () => new Promise(() => {}) }], () => '1');
  const result = await engine.query({ text: '过站' });
  assert.deepEqual(result.excluded, [{ kind: 'operation_manual', title: '来源检索', reason: '来源检索超时' }]);
  assert.ok(result.stats.elapsedMs < 800);
  assert.match(contextInstructions(result), /未检索到相关来源/);
});

test('上下文预算支持单条摘录上限，避免交付会话宽泛词召回过多长切片', async () => {
  const items = Array.from({ length: 10 }, (_, index) => ({
    key: `m-${index}`, kind: 'operation_manual' as const, sourceId: 'manual', title: '操作手册',
    snippet: `连接测试说明_${index}_` + '甲'.repeat(1200), locator: `第 ${index + 1} 页`,
    contentHash: String(index).repeat(64).slice(0, 64), trust: 'system' as const,
  }));
  const engine = new ContextEngine([{ kinds: ['operation_manual'], search: async () => items }], () => '1');
  const result = await engine.query({ text: '测试连接', workMode: 'delivery', maxItems: 5, maxChars: 2400, maxItemChars: 600 });
  assert.equal(result.hits.length, 4);
  assert.ok(result.hits.every(hit => hit.snippet.length <= 600));
  assert.equal(result.stats.chars, 2400);
});

test('意图分流与泛词过滤：市场调研与续办指令不误召回 PDA 操作手册，PDA 业务问题正常命中', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jg-context-intent-'));
  const store = await LocalStore.open(join(dir, 'local.db'));
  try {
    const session: Session = { id: 'intent-s1', title: '竞品调研', workspacePath: dir, status: 'idle', model: 'demo', createdAt: timestamp, system: '通用', workMode: 'delivery' };
    store.saveSession(session);
    store.completeOperationManualIndex({
      id: 'pda-manual', name: 'PDA 移动仓库和品质操作手册', originalName: 'pda.docx', originalStorageKey: '', fileExtension: '.docx',
      fileSize: 0, sha256: digest, status: 'ready', productType: 'PDA', chunkCount: 2, extractedChars: 120,
      createdAt: timestamp, updatedAt: timestamp,
    }, [
      { id: 'c1', manualId: 'pda-manual', productType: 'PDA', sectionPath: ['工具栏'], locator: { kind: 'docx', lineStart: 316, lineEnd: 317 },
        content: '工具栏提供物料质检模板功能，可点击按钮打开。', contentHash: '1'.repeat(64), tokenEstimate: 20, ordinal: 0 },
      { id: 'c2', manualId: 'pda-manual', productType: 'PDA', sectionPath: ['捡料'], locator: { kind: 'docx', lineStart: 234, lineEnd: 239 },
        content: '取消捡料时若继续停留当前页面，可返回重新扫码。', contentHash: '2'.repeat(64), tokenEstimate: 20, ordinal: 1 },
    ]);

    // 1. 泛词不应进入 contextTerms
    const terms = contextTerms('搜索一下市场有没有类似的精工agent工具，看有没有需要加的功能和优化点');
    for (const noise of ['工具', '功能', '的功', '继续', '搜索', '优化', '市场']) {
      assert.ok(!terms.includes(noise), `不应保留泛词: ${noise}`);
    }
    assert.deepEqual(contextTerms('继续工作'), []);

    // 2. 意图判定
    assert.equal(classifyContextIntent('搜索一下市场有没有类似的精工agent工具，看有没有需要加的功能和优化点').intent, 'public_research');
    assert.equal(classifyContextIntent('继续工作', true).intent, 'continuation');
    assert.equal(classifyContextIntent('输出 MD 文档', true).intent, 'continuation');
    assert.equal(classifyContextIntent('PDA 如何取消捡料').intent, 'business_manual');
    assert.equal(classifyContextIntent('MES6 过站报错 ORA-00942').intent, 'diagnostic');

    const engine = new DesktopContextEngine(store, () => false);
    const handlers = new Map<string, (input: unknown) => unknown>();
    engine.register((channel, callback) => handlers.set(channel, callback));
    const latest = handlers.get('context:latest')!;

    // 3. 市场竞品查询：返回 0 条 PDA 手册
    const researchPrompt = await engine.forSession(session, '搜索一下市场有没有类似的精工agent工具，看有没有需要加的功能和优化点');
    assert.match(researchPrompt, /未检索到相关来源/);
    assert.equal((latest(session.id) as ContextRunResult).result.hits.length, 0);

    // 4. 续办指令（继续工作 / 输出 MD 文档）：继承上轮结果，不误召回捡料手册
    const contPrompt = await engine.forSession(session, '继续工作');
    assert.match(contPrompt, /未检索到相关来源/);
    assert.equal((latest(session.id) as ContextRunResult).result.hits.length, 0);

    const mdPrompt = await engine.forSession(session, '输出 MD 文档');
    assert.match(mdPrompt, /未检索到相关来源/);
    assert.equal((latest(session.id) as ContextRunResult).result.hits.length, 0);

    // 5. 明确的 PDA 操作问题：正常命中取消捡料手册
    const pdaPrompt = await engine.forSession(session, 'PDA 如何取消捡料');
    assert.match(pdaPrompt, /PDA 移动仓库和品质操作手册/);
    assert.match(pdaPrompt, /取消捡料/);
  } finally { store.close(); await rm(dir, { force: true, recursive: true }); }
});
