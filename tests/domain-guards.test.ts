import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateDomainGuards, parseDiffAddedLines } from '../packages/verification/src';
import { evaluateVerificationGate } from '../apps/desktop/src/main/verification-gate';
import type { VerificationRunRecord } from '../apps/desktop/src/main/verification-service';

function makePassedRecord(fingerprint: string, finishedAt: string): VerificationRunRecord {
  return {
    version: 1,
    runId: '11111111-1111-4111-8111-111111111111',
    projectId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    projectName: 'MES6',
    sessionId: '22222222-2222-4222-8222-222222222222',
    runType: 'build',
    executable: 'dotnet',
    args: ['build', 'IMES.sln'],
    cwd: 'd:/repo',
    startedAt: finishedAt,
    finishedAt,
    durationMs: 1200,
    processStarted: true,
    processStatus: 'completed',
    exitCode: 0,
    stdoutBytes: 10,
    stderrBytes: 0,
    stdoutTruncated: false,
    stderrTruncated: false,
    fingerprintBefore: fingerprint,
    fingerprintAfter: fingerprint,
    headSha: 'abc123',
    status: 'passed',
    evidenceManifestSha256: '0'.repeat(64),
    limitations: [],
  };
}

test('parseDiffAddedLines 准确解析统一 Diff 新增行与行号', () => {
  const diff = [
    'diff --git a/Test.cs b/Test.cs',
    '--- a/Test.cs',
    '+++ b/Test.cs',
    '@@ -10,2 +10,4 @@ public class Test',
    ' var a = 1;',
    '+var b = 2;',
    '+var c = 3;',
    ' var d = 4;',
  ].join('\n');
  const added = parseDiffAddedLines(diff);
  assert.deepEqual(added, [
    { line: 11, text: 'var b = 2;' },
    { line: 12, text: 'var c = 3;' },
  ]);
});

test('MES6 4 条红线正反用例覆盖', () => {
  const positive = evaluateDomainGuards({
    system: 'MES6',
    diffs: [
      {
        path: 'BaseDDD/LegacyService.cs',
        status: 'A',
        addedLines: [{ line: 1, text: 'public class LegacyService {}' }],
      },
      {
        path: 'ProductionManagement/IMES.ProductionManagement.Domain/StationService.cs',
        status: 'M',
        addedLines: [
          { line: 20, text: 'var copy = _db.CopyNew();' },
          { line: 21, text: 'var list = await copy.Queryable<WorkOrder>().WithCache(60).ToListAsync();' },
        ],
      },
      {
        path: 'ProductionManagement/IMES.ProductionManagement.Domain/SqlHelper.cs',
        status: 'M',
        addedLines: [{ line: 45, text: 'var sql = "SELECT NVL(QTY, 0) FROM SFCS_RUNCARD WHERE ROWNUM <= 10";' }],
      },
      {
        path: 'ProductionManagement/IMES.ProductionManagement.Domain/BizServices/ProductOperationService.cs',
        status: 'M',
        addedLines: [
          { line: 88, text: 'foreach (var sn in snList) {' },
          { line: 89, text: '  var item = await _db.Queryable<Runcard>().FirstAsync(x => x.Sn == sn);' },
          { line: 90, text: '}' },
        ],
      },
    ],
  });

  const ruleIds = new Set(positive.map(item => item.ruleId));
  assert.ok(ruleIds.has('MES6_NO_BASEDDD_NEW_FILE'));
  assert.ok(ruleIds.has('MES6_COPYNEW_WITH_CACHE'));
  assert.ok(ruleIds.has('MES6_HARDCODED_SQL_DIALECT'));
  assert.ok(ruleIds.has('MES6_LOOP_DB_QUERY_IN_STATION'));
  assert.equal(positive.find(i => i.ruleId === 'MES6_NO_BASEDDD_NEW_FILE')?.severity, 'blocker');
  assert.equal(positive.find(i => i.ruleId === 'MES6_COPYNEW_WITH_CACHE')?.severity, 'blocker');
  assert.equal(positive.find(i => i.ruleId === 'MES6_HARDCODED_SQL_DIALECT')?.severity, 'warning');
  assert.equal(positive.find(i => i.ruleId === 'MES6_LOOP_DB_QUERY_IN_STATION')?.severity, 'warning');

  // 反例：合规代码不误报
  const negative = evaluateDomainGuards({
    system: 'MES6',
    diffs: [
      {
        path: 'ProductionManagement/IMES.ProductionManagement.Domain/NewService.cs',
        status: 'A',
        addedLines: [{ line: 1, text: 'var list = await _db.Queryable<WorkOrder>().WithCache(60).ToListAsync();' }],
      },
      {
        path: 'ProductionManagement/IMES.ProductionManagement.Domain/DialectSafe.cs',
        status: 'M',
        fullContent: 'if (db.CurrentConnectionConfig.DbType == DbType.Oracle) { sql = "SELECT NVL(A, 0) FROM T"; }',
        addedLines: [{ line: 1, text: 'if (db.CurrentConnectionConfig.DbType == DbType.Oracle) { sql = "SELECT NVL(A, 0) FROM T"; }' }],
      },
      {
        path: 'ProductionManagement/IMES.ProductionManagement.Domain/BizServices/ProductOperationService.cs',
        status: 'M',
        addedLines: [
          { line: 10, text: 'var all = await _db.Queryable<Runcard>().In(snList).ToListAsync();' },
          { line: 11, text: 'foreach (var item in all) { Process(item); }' },
        ],
      },
    ],
  });
  assert.equal(negative.length, 0);
});

test('MES5 2 条红线正反用例覆盖', () => {
  const positive = evaluateDomainGuards({
    system: 'MES5',
    diffs: [
      {
        path: 'JZ.IMS.ViewModels/OrderDto.cs',
        status: 'A',
        addedLines: [
          { line: 1, text: 'namespace JZ.IMS.ViewModels;' },
          { line: 2, text: 'public record OrderDto(string Code);' },
        ],
      },
      {
        path: 'JZ.IMS.Repository.Oracle/SfcsRuncardRepository.cs',
        status: 'M',
        addedLines: [
          { line: 30, text: 'await _dbConnection.ExecuteAsync(sql1, param1);' },
          { line: 31, text: 'await _dbConnection.ExecuteAsync(sql2, param2);' },
        ],
      },
    ],
  });
  assert.ok(positive.some(item => item.ruleId === 'MES5_CSHARP9_SYNTAX' && item.severity === 'blocker'));
  assert.ok(positive.some(item => item.ruleId === 'MES5_MULTI_WRITE_NO_TRAN' && item.severity === 'warning'));

  const negative = evaluateDomainGuards({
    system: 'MES5',
    diffs: [
      {
        path: 'JZ.IMS.ViewModels/OrderDto.cs',
        status: 'A',
        addedLines: [
          { line: 1, text: 'namespace JZ.IMS.ViewModels {' },
          { line: 2, text: '  public class OrderDto { public string Code { get; set; } }' },
          { line: 3, text: '}' },
        ],
      },
      {
        path: 'JZ.IMS.Repository.Oracle/SfcsRuncardRepository.cs',
        status: 'M',
        fullContent: 'using (var tran = _dbConnection.BeginTransaction()) { _dbConnection.Execute(s1, p1, tran); _dbConnection.Execute(s2, p2, tran); tran.Commit(); }',
        addedLines: [
          { line: 1, text: '_dbConnection.Execute(s1, p1, tran);' },
          { line: 2, text: '_dbConnection.Execute(s2, p2, tran);' },
        ],
      },
    ],
  });
  assert.equal(negative.length, 0);
});

test('VerificationGate 支持 blocker 阻断、warning 不阻断与审计豁免', () => {
  const now = '2026-12-12T10:00:00.000Z';
  const record = makePassedRecord('fp-1', '2026-12-12T09:50:00.000Z');
  const blockerFindings = evaluateDomainGuards({
    system: 'MES6',
    diffs: [{ path: 'BaseDDD/Bad.cs', status: 'A', addedLines: [{ line: 1, text: 'class Bad {}' }] }],
  });
  const warningFindings = evaluateDomainGuards({
    system: 'MES6',
    diffs: [{ path: 'Sql.cs', status: 'M', addedLines: [{ line: 5, text: 'var s = "SELECT SYSDATE FROM DUAL";' }] }],
  });

  // Blocker 阻断
  const blocked = evaluateVerificationGate({
    records: [record],
    currentFingerprint: 'fp-1',
    now,
    maxAgeHours: 24,
    domainGuardFindings: blockerFindings,
  });
  assert.equal(blocked.passed, false);
  assert.equal(blocked.blockedFindings.length, 1);
  assert.ok(blocked.reasons.some(r => r.includes('MES6_NO_BASEDDD_NEW_FILE')));

  // 审计豁免后放行
  const waived = evaluateVerificationGate({
    records: [record],
    currentFingerprint: 'fp-1',
    now,
    maxAgeHours: 24,
    domainGuardFindings: blockerFindings,
    waivers: [{
      ruleId: 'MES6_NO_BASEDDD_NEW_FILE',
      filePath: 'BaseDDD/Bad.cs',
      reason: '老客户兼容补丁，经架构师审批临时保留',
      approvedBy: '张工',
      approvedAt: now,
    }],
  });
  assert.equal(waived.passed, true);
  assert.equal(waived.blockedFindings.length, 0);
  assert.equal(waived.waivedFindings.length, 1);

  // Warning 不阻断
  const warned = evaluateVerificationGate({
    records: [record],
    currentFingerprint: 'fp-1',
    now,
    maxAgeHours: 24,
    domainGuardFindings: warningFindings,
  });
  assert.equal(warned.passed, true);
});
