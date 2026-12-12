import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inferProjectVerificationCommands, recommendTests } from '../packages/performance/src';
import { VerificationRunService } from '../apps/desktop/src/main/verification-service';

test('inferProjectVerificationCommands 支持 MES6/MES5 .csproj 反查、完整 .sln 门禁与前端脚本推断', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'jg-tier-'));
  try {
    // 构造 MES6 目录结构
    const domainDir = path.join(root, 'ProductionManagement', 'IMES.ProductionManagement.Domain', 'BizServices');
    const testDir = path.join(root, 'ProductionManagement', 'IMES.ProductionManagement.Tests');
    mkdirSync(domainDir, { recursive: true });
    mkdirSync(testDir, { recursive: true });
    writeFileSync(path.join(root, 'IMES.sln'), '');
    writeFileSync(path.join(root, 'ProductionManagement', 'IMES.ProductionManagement.Domain', 'IMES.ProductionManagement.Domain.csproj'), '<Project />');
    writeFileSync(path.join(testDir, 'IMES.ProductionManagement.Tests.csproj'), '<Project />');
    writeFileSync(path.join(domainDir, 'StationService.cs'), 'class StationService {}');
    writeFileSync(path.join(testDir, 'StationTests.cs'), 'class StationTests {}');

    const mes6Commands = inferProjectVerificationCommands({
      system: 'MES6',
      rootPath: root,
      changedFiles: [
        'ProductionManagement/IMES.ProductionManagement.Domain/BizServices/StationService.cs',
        'ProductionManagement/IMES.ProductionManagement.Tests/StationTests.cs',
      ],
    });
    assert.ok(mes6Commands.some(c => c.level === 'targeted' && c.executable === 'dotnet' && c.args[0] === 'build' && c.args[1].endsWith('IMES.ProductionManagement.Domain.csproj')));
    assert.ok(mes6Commands.some(c => c.level === 'targeted' && c.executable === 'dotnet' && c.args[0] === 'test' && c.args[1].endsWith('IMES.ProductionManagement.Tests.csproj')));
    assert.ok(mes6Commands.some(c => c.level === 'build' && c.executable === 'dotnet' && c.args[1] === 'IMES.sln'));

    const plan = recommendTests({
      commands: mes6Commands,
      changedFiles: ['ProductionManagement/IMES.ProductionManagement.Domain/BizServices/StationService.cs'],
    });
    assert.ok(plan.entries.some(e => e.selected && e.command.level === 'targeted'));
    assert.ok(plan.entries.some(e => e.selected && e.command.level === 'build'));

    // 前端项目推断且不覆盖已登记命令
    const feRoot = mkdtempSync(path.join(os.tmpdir(), 'jg-fe-'));
    try {
      writeFileSync(path.join(feRoot, 'package.json'), JSON.stringify({
        scripts: { typecheck: 'tsc --noEmit', test: 'vitest run', build: 'vite build' },
      }));
      const feCommands = inferProjectVerificationCommands({
        system: '前端',
        rootPath: feRoot,
        changedFiles: ['src/App.tsx'],
        registeredCommands: [{
          id: 'custom-build', repositoryId: 'fe', name: '自定义构建', level: 'build',
          executable: process.platform === 'win32' ? 'npm.cmd' : 'npm', args: ['run', 'build'],
          workingDirectory: feRoot, timeoutMs: 60000, requiresNetwork: false, requiresDatabase: false, sideEffectLevel: 'local', enabled: true,
        }],
      });
      assert.equal(feCommands.filter(c => c.level === 'build').length, 1);
      assert.equal(feCommands.find(c => c.level === 'build')?.id, 'custom-build');
      assert.ok(feCommands.some(c => c.level === 'targeted'));
      assert.ok(feCommands.some(c => c.level === 'unit'));
    } finally {
      rmSync(feRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('VerificationRunService.runVerificationPlan 支持顺序执行与失败短路', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'jg-plan-'));
  const evidenceRoot = path.join(root, 'evidence');
  const repo = path.join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  try {
    execFileSync('git', ['init'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, windowsHide: true });
    writeFileSync(path.join(repo, 'index.txt'), 'ok');
    execFileSync('git', ['add', '.'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, windowsHide: true });

    const service = new VerificationRunService();
    const baseInput = {
      projectId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      projectName: 'Demo',
      sessionId: '11111111-1111-4111-8111-111111111111',
      workspacePath: repo,
      evidenceRoot,
    };

    // 1. 第一步失败时短路跳过后续步骤
    const failedPlan = await service.runVerificationPlan({
      ...baseInput,
      steps: [
        { id: 'step-targeted', name: '定向检查', level: 'targeted', runType: 'build', executable: process.execPath, args: ['-e', 'process.exit(1)'] },
        { id: 'step-build', name: '全量构建', level: 'build', runType: 'build', executable: process.execPath, args: ['-e', 'process.exit(0)'] },
      ],
    });
    assert.equal(failedPlan.passed, false);
    assert.equal(failedPlan.shortCircuited, true);
    assert.equal(failedPlan.failedStepId, 'step-targeted');
    assert.deepEqual(failedPlan.skippedStepIds, ['step-build']);
    assert.equal(failedPlan.results.length, 1);

    // 2. 全部步骤通过
    const passedPlan = await service.runVerificationPlan({
      ...baseInput,
      steps: [
        { id: 'step-targeted', name: '定向检查', level: 'targeted', runType: 'build', executable: process.execPath, args: ['-e', 'process.exit(0)'] },
        { id: 'step-build', name: '全量构建', level: 'build', runType: 'build', executable: process.execPath, args: ['-e', 'process.exit(0)'] },
      ],
    });
    assert.equal(passedPlan.passed, true);
    assert.equal(passedPlan.shortCircuited, false);
    assert.deepEqual(passedPlan.skippedStepIds, []);
    assert.equal(passedPlan.results.length, 2);
    assert.equal(passedPlan.finalRecord?.status, 'passed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
