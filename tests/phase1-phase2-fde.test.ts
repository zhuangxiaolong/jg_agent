import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  auditMes5PackageFiles,
  buildRealTestReportMarkdown,
  evaluateDatabaseSqlGuard,
  extractApiContractEdges,
  MES5_PACKAGE_WHITELIST,
  validateRealTestReport,
} from '../packages/verification/src';
import { generateThreeDocsFromSurvey } from '../packages/delivery/src';
import { LocalStore, SCHEMA_VERSION } from '../packages/storage/src';

test('测试库允许写入/更新并给予高危无 WHERE 告警', () => {
  const safeUpdate = evaluateDatabaseSqlGuard({
    sql: "UPDATE SFCS_RUNCARD SET STATUS = 2 WHERE SN = 'SN20261230001'",
    env: 'test',
    dialect: 'oracle',
  });
  assert.equal(safeUpdate.allowed, true);
  assert.equal(safeUpdate.requiresManualExecution, false);
  assert.equal(safeUpdate.statementKind, 'update');

  const unsafeDelete = evaluateDatabaseSqlGuard({
    sql: 'DELETE FROM SFCS_RUNCARD',
    env: 'test',
    dialect: 'oracle',
  });
  assert.equal(unsafeDelete.allowed, true);
  assert.ok(unsafeDelete.warnings.some(w => w.includes('无 WHERE')));
});

test('正式库仅放行带行数上限的只读查询，写操作生成标准人工执行脚本', () => {
  const readResult = evaluateDatabaseSqlGuard({
    sql: 'SELECT SN, STATUS FROM SFCS_RUNCARD',
    env: 'production',
    dialect: 'oracle',
    maxRows: 100,
  });
  assert.equal(readResult.allowed, true);
  assert.equal(readResult.requiresManualExecution, false);
  assert.match(readResult.normalizedSql, /ROWNUM <= 100/i);

  const writeResult = evaluateDatabaseSqlGuard({
    sql: "UPDATE SFCS_RUNCARD SET STATUS = 2 WHERE SN = 'SN001'",
    env: 'production',
    dialect: 'sqlserver',
    databaseName: 'PROD_MES',
    purpose: '修正异常状态 SN',
  });
  assert.equal(writeResult.allowed, false);
  assert.equal(writeResult.requiresManualExecution, true);
  assert.ok(writeResult.manualScript);
  assert.match(writeResult.manualScript!, /BEGIN TRANSACTION;/);
  assert.match(writeResult.manualScript!, /ROLLBACK/);
  assert.match(writeResult.manualScript!, /PROD_MES/);
});

test('真实测试报告校验拦截空用例、占位符与缺少 HTTP 状态码的接口记录', () => {
  const emptyCheck = validateRealTestReport({
    title: '过站接口验证',
    projectName: 'MES6',
    runId: 'run-1',
    status: 'passed',
    executedAt: '2026-12-30T17:00:00+08:00',
    cases: [],
  });
  assert.equal(emptyCheck.valid, false);

  const fakeCheck = validateRealTestReport({
    title: '过站接口验证',
    projectName: 'MES6',
    runId: 'run-2',
    status: 'passed',
    executedAt: '2026-12-30T17:00:00+08:00',
    cases: [{ name: '提交过站', method: 'POST', endpoint: '/api/station/pass', expected: '200', actualResponse: '示例响应待补充', passed: true }],
  });
  assert.equal(fakeCheck.valid, false);
  assert.ok(fakeCheck.reasons.some(r => r.includes('占位')));
  assert.ok(fakeCheck.reasons.some(r => r.includes('HTTP 状态码')));

  const realInput = {
    title: '过站接口实测',
    projectName: 'MES6',
    runId: 'run-3',
    status: 'passed' as const,
    executedAt: '2026-12-30T17:15:00+08:00',
    cases: [{
      name: '正常过站',
      method: 'POST',
      endpoint: '/api/station/pass',
      expected: 'code=200',
      actualResponse: '{"code":200,"data":{"sn":"SN001","nextOp":"OP20"}}',
      statusCode: 200,
      durationMs: 42,
      passed: true,
    }],
    dbEvidence: { env: 'test' as const, dialect: 'postgresql', summary: '已查询 rcard_log 新增 1 条记录', rowCount: 1 },
  };
  const realCheck = validateRealTestReport(realInput);
  assert.equal(realCheck.valid, true);
  assert.equal(realCheck.passedCases, 1);
  const md = buildRealTestReportMarkdown(realInput);
  assert.match(md, /真实测试报告/);
  assert.match(md, /SN001/);
  assert.match(md, /报告指纹/);
});

test('MES5 标准 14 文件打包清单审计能准确识别缺失与夹带禁止文件', () => {
  const ok = auditMes5PackageFiles({ outputDir: 'bin/Debug/netcoreapp3.1', candidateFiles: [...MES5_PACKAGE_WHITELIST] });
  assert.equal(ok.valid, true);

  const bad = auditMes5PackageFiles({
    outputDir: 'bin/Debug/netcoreapp3.1',
    candidateFiles: [...MES5_PACKAGE_WHITELIST.slice(0, 13), 'appsettings.json', 'JZ.IMS.WebApi.pdb'],
  });
  assert.equal(bad.valid, false);
  assert.equal(bad.missingFiles.length, 1);
  assert.deepEqual(bad.forbiddenExtras.sort(), ['JZ.IMS.WebApi.pdb', 'appsettings.json']);
});

test('多仓前后端 API 契约映射能匹配 frontend axios 与 backend Route', () => {
  const edges = extractApiContractEdges({
    frontendFiles: [{ path: 'src/api/station.ts', content: "export const pass = () => request.post('/api/Station/Pass', {})" }],
    backendFiles: [{ path: 'Controllers/StationController.cs', content: '[Route("api/Station")]\n[HttpPost("Pass")]\npublic IActionResult Pass() => Ok();' }],
  });
  assert.equal(edges.length, 1);
  assert.equal(edges[0].backendFile, 'Controllers/StationController.cs');
  assert.equal(edges[0].backendRoute, '/api/station/pass');
});

test('一源三档引擎生成共用 REQ 编号的三份文档与 10% 定制变更警示', () => {
  const bundle = generateThreeDocsFromSurvey({
    projectName: '金尚二期',
    surveyDate: '2026-12-30',
    attendees: ['庄老师', '张少漫'],
    rawNotes: [
      '1. 支持标准工单下发与报工过站',
      '2. 配置客户专属的标签打印模板与预警阈值',
      '3. 定制对接金蝶云星空 ERP 回传接口',
    ].join('\n'),
  });
  assert.equal(bundle.requirements.length, 3);
  assert.equal(bundle.requirements[0].id, 'REQ-001');
  assert.equal(bundle.requirements[0].tier, 'standard_70');
  assert.equal(bundle.requirements[1].tier, 'config_20');
  assert.equal(bundle.requirements[2].tier, 'custom_10');
  assert.ok(bundle.changeOrderWarningMarkdown);
  assert.match(bundle.surveyRecordMarkdown, /REQ-001/);
  assert.match(bundle.meetingMinutesMarkdown, /REQ-002/);
  assert.match(bundle.blueprintDraftMarkdown, /REQ-003/);
});

test('SQLite v36 支持 FDE 四级证据与项目环境保险箱持久化且正式库强制只读', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'jg-fde-v36-'));
  try {
    const store = await LocalStore.open(path.join(dir, 'test.sqlite'));
    assert.equal(SCHEMA_VERSION, 36);
    const savedEvidence = store.saveFdeEvidence({
      sessionId: '11111111-1111-4111-8111-111111111111',
      projectId: 'proj-1',
      evidence: [
        { key: 'compile', label: '① 静态/编译通过', status: 'passed', detail: 'npm run build 退出码 0' },
        { key: 'api', label: '② 接口实测通过', status: 'pending_token', detail: '待补 Token' },
      ],
      testReportValidated: true,
      testReportSummary: '实测 3/3 通过',
      updatedAt: new Date().toISOString(),
    });
    assert.equal(savedEvidence.testReportValidated, true);
    const loaded = store.getFdeEvidence('11111111-1111-4111-8111-111111111111');
    assert.equal(loaded?.evidence[0].status, 'passed');

    const savedVault = store.saveEnvironmentVault({
      projectId: 'proj-1',
      databases: [{
        id: 'db-prod',
        name: '正式库',
        dialect: 'oracle',
        env: 'production',
        host: '10.0.0.10',
        hasPassword: true,
        readonly: false, // 故意传 false，验证后端强制覆盖为 true
        maxRows: 500,
        timeoutMs: 15000,
      }],
      apis: [],
      updatedAt: new Date().toISOString(),
    });
    assert.equal(savedVault.databases[0].readonly, true);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
