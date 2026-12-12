import type { DomainGuardFinding, DomainGuardWaiver } from '../../../../packages/verification/src';
import { isVerificationRecordStale, type VerificationRunRecord } from './verification-service';

function isWaived(finding: DomainGuardFinding, waivers: DomainGuardWaiver[]): boolean {
  return waivers.some(waiver =>
    waiver.ruleId === finding.ruleId
    && waiver.reason.trim().length > 0
    && (!waiver.filePath || waiver.filePath.replaceAll('\\', '/') === finding.filePath.replaceAll('\\', '/')),
  );
}

export function evaluateVerificationGate(input: {
  records: VerificationRunRecord[];
  currentFingerprint?: string;
  now: string;
  maxAgeHours: number;
  domainGuardFindings?: DomainGuardFinding[];
  waivers?: DomainGuardWaiver[];
}): {
  passed: boolean;
  reasons: string[];
  record?: VerificationRunRecord;
  blockedFindings: DomainGuardFinding[];
  waivedFindings: DomainGuardFinding[];
} {
  const blockers = (input.domainGuardFindings ?? []).filter(item => item.severity === 'blocker');
  const waivers = input.waivers ?? [];
  const blockedFindings = blockers.filter(item => !isWaived(item, waivers));
  const waivedFindings = blockers.filter(item => isWaived(item, waivers));
  const guardReasons = blockedFindings.map(
    item => `制造域红线阻断 [${item.ruleId}] (${item.filePath}:${item.line})：${item.message}`,
  );

  if (!input.records.length) {
    return {
      passed: false,
      reasons: ['没有可核验的验证执行记录', ...guardReasons],
      blockedFindings,
      waivedFindings,
    };
  }
  const record = [...input.records].sort((left, right) => Date.parse(right.finishedAt) - Date.parse(left.finishedAt))[0];
  const reasons: string[] = [];
  if (!input.currentFingerprint || !record.fingerprintAfter || isVerificationRecordStale(record, input.currentFingerprint)
    || record.fingerprintAfter !== input.currentFingerprint) reasons.push('验证已过期，请重新验证当前工作区');
  const age = Date.parse(input.now) - Date.parse(record.finishedAt);
  if (!Number.isFinite(age) || age < 0 || age > input.maxAgeHours * 3600000) reasons.push('验证超出 ' + input.maxAgeHours + ' 小时时效');
  if (record.status !== 'passed' || record.exitCode !== 0 || record.processStatus !== 'completed') reasons.push('最近验证尚未通过');
  if (record.runType === 'test' && (record.testReport?.status !== 'parsed' || !record.testReport.total
    || record.testReport.failed > 0 || record.testReport.errors > 0)) reasons.push('测试报告缺失或包含失败用例');
  reasons.push(...guardReasons);
  return { passed: reasons.length === 0, reasons, record, blockedFindings, waivedFindings };
}
