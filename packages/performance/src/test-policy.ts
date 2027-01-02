import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export type TestLevel = 'smoke' | 'targeted' | 'unit' | 'build' | 'integration' | 'full';
export interface RegisteredTestCommand {
  id: string; repositoryId: string; name: string; level: TestLevel; executable: string; args: string[]; workingDirectory: string;
  timeoutMs: number; requiresNetwork: boolean; requiresDatabase: boolean; sideEffectLevel: 'none' | 'local' | 'external'; enabled: boolean;
  changedPathPrefixes?: string[];
}
export interface TestPlanEntry { command: RegisteredTestCommand; selected: boolean; requiresApproval: boolean; reason: string; status: 'not_run' }
export interface TestPlan { entries: TestPlanEntry[]; missingFull: boolean; warnings: string[] }
const ORDER: Record<TestLevel, number> = { smoke: 0, targeted: 1, unit: 2, build: 3, integration: 4, full: 5 };

/** 沿变更文件路径向上查找最近的 .csproj（不超过 rootPath 边界）。 */
function findNearestCsproj(rootPath: string, changedFile: string): string | undefined {
  const root = path.resolve(rootPath);
  let current = path.dirname(path.resolve(root, changedFile));
  const rootLower = process.platform === 'win32' ? root.toLowerCase() : root;
  while (true) {
    const currentLower = process.platform === 'win32' ? current.toLowerCase() : current;
    if (!currentLower.startsWith(rootLower)) return undefined;
    try {
      const entries = readdirSync(current, { withFileTypes: true });
      const csproj = entries.find(entry => entry.isFile() && /\.csproj$/i.test(entry.name));
      if (csproj) return path.relative(root, path.join(current, csproj.name)).replaceAll('\\', '/');
    } catch { /* 目录不存在时继续向上回溯 */ }
    if (currentLower === rootLower) return undefined;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** 按系统类型与变更文件推断分级验证命令，并与项目已登记命令合并（优先保留用户登记）。 */
export function inferProjectVerificationCommands(input: {
  system: string;
  rootPath: string;
  changedFiles: string[];
  registeredCommands?: RegisteredTestCommand[];
  repositoryId?: string;
}): RegisteredTestCommand[] {
  const root = path.resolve(input.rootPath);
  const repositoryId = input.repositoryId ?? 'default';
  const registered = (input.registeredCommands ?? []).map(cmd => structuredClone(cmd));
  const existingSignatures = new Set(registered.map(cmd => `${cmd.level}|${cmd.executable}|${cmd.args.join(' ')}`));
  const inferred: RegisteredTestCommand[] = [];
  const pushInferred = (cmd: RegisteredTestCommand) => {
    const sig = `${cmd.level}|${cmd.executable}|${cmd.args.join(' ')}`;
    if (existingSignatures.has(sig)) return;
    existingSignatures.add(sig);
    inferred.push(cmd);
  };

  const sys = input.system.trim().toUpperCase();
  if (sys === 'MES5' || sys === 'MES6') {
    const seenProjects = new Set<string>();
    for (const file of input.changedFiles) {
      const csproj = findNearestCsproj(root, file);
      if (!csproj || seenProjects.has(csproj)) continue;
      seenProjects.add(csproj);
      const isTestProject = /Tests?\.csproj$/i.test(csproj);
      pushInferred({
        id: `inferred-targeted-${seenProjects.size}`,
        repositoryId,
        name: isTestProject ? `定向测试 ${path.basename(csproj)}` : `定向构建 ${path.basename(csproj)}`,
        level: 'targeted',
        executable: 'dotnet',
        args: isTestProject ? ['test', csproj, '--no-restore', '--nologo'] : ['build', csproj, '--no-restore', '--nologo', '-v', 'm'],
        workingDirectory: root,
        timeoutMs: 10 * 60 * 1000,
        requiresNetwork: false,
        requiresDatabase: false,
        sideEffectLevel: 'local',
        enabled: true,
        changedPathPrefixes: [path.dirname(csproj).replaceAll('\\', '/')],
      });
    }
    const expectedSln = sys === 'MES5' ? 'JZ.IMS.sln' : 'IMES.sln';
    pushInferred({
      id: `inferred-build-${sys.toLowerCase()}`,
      repositoryId,
      name: `${sys} 完整解决方案构建 (${expectedSln})`,
      level: 'build',
      executable: 'dotnet',
      args: ['build', expectedSln],
      workingDirectory: root,
      timeoutMs: 30 * 60 * 1000,
      requiresNetwork: false,
      requiresDatabase: false,
      sideEffectLevel: 'local',
      enabled: true,
    });
  } else {
    const pkgPath = path.join(root, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
        const scripts = pkg.scripts ?? {};
        const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
        if (typeof scripts.typecheck === 'string' && scripts.typecheck.trim()) {
          pushInferred({
            id: 'inferred-fe-typecheck',
            repositoryId,
            name: '前端类型检查',
            level: 'targeted',
            executable: npmBin,
            args: ['run', 'typecheck'],
            workingDirectory: root,
            timeoutMs: 10 * 60 * 1000,
            requiresNetwork: false,
            requiresDatabase: false,
            sideEffectLevel: 'local',
            enabled: true,
          });
        }
        if (typeof scripts.test === 'string' && scripts.test.trim()) {
          pushInferred({
            id: 'inferred-fe-test',
            repositoryId,
            name: '前端单元测试',
            level: 'unit',
            executable: npmBin,
            args: ['test'],
            workingDirectory: root,
            timeoutMs: 20 * 60 * 1000,
            requiresNetwork: false,
            requiresDatabase: false,
            sideEffectLevel: 'local',
            enabled: true,
          });
        }
        if (typeof scripts.build === 'string' && scripts.build.trim()) {
          pushInferred({
            id: 'inferred-fe-build',
            repositoryId,
            name: '前端生产构建',
            level: 'build',
            executable: npmBin,
            args: ['run', 'build'],
            workingDirectory: root,
            timeoutMs: 20 * 60 * 1000,
            requiresNetwork: false,
            requiresDatabase: false,
            sideEffectLevel: 'local',
            enabled: true,
          });
        }
      } catch { /* 忽略格式异常的 package.json */ }
    }
  }

  return [...registered, ...inferred].sort((a, b) => ORDER[a.level] - ORDER[b.level]);
}

/** 只推荐登记命令，执行继续交给现有 VerificationRunService 采集真实证据。 */
export function recommendTests(input: { commands: RegisteredTestCommand[]; changedFiles: string[]; fullRequested?: boolean; multiRepository?: boolean; fastVerify?: boolean }): TestPlan {
  const documentationOnly = input.changedFiles.length > 0 && input.changedFiles.every(file => /\.(?:md|txt)$/i.test(file));
  const hasTargeted = input.commands.some(command => command.enabled && command.level === 'targeted' && (!command.changedPathPrefixes?.length || input.changedFiles.some(file => command.changedPathPrefixes!.some(prefix => file.startsWith(prefix)))));
  const entries = input.commands.map(command => {
    const relevant = !command.changedPathPrefixes?.length || input.changedFiles.some(file => command.changedPathPrefixes!.some(prefix => file.startsWith(prefix)));
    const skipBuildForFastVerify = input.fastVerify === true && !input.fullRequested && hasTargeted && command.level === 'build';
    let selected = command.enabled && !skipBuildForFastVerify && (relevant || command.level === 'full' && input.fullRequested === true) && (['smoke', 'targeted', 'unit', 'build'].includes(command.level) || command.level === 'integration' && input.multiRepository === true || command.level === 'full' && input.fullRequested === true);
    let reason = selected ? command.level === 'full' ? '用户明确要求全量测试' : command.level === 'build' ? '变更后需要构建验证' : '与变更范围相关，先执行快速验证' : skipBuildForFastVerify ? '开发期快速校验模式：已选中定向项目校验，全量构建留至交付前执行' : !command.enabled ? '登记命令已禁用' : !relevant ? '变更路径不属于该模块' : '当前策略未选择该测试层级';
    if (documentationOnly && command.level !== 'smoke' && !(command.level === 'full' && input.fullRequested)) { selected = false; reason = '仅文档改动，保留用户明确要求的 full，其余代码测试未执行'; }
    const requiresApproval = command.requiresDatabase || command.requiresNetwork || command.sideEffectLevel === 'external' || command.level === 'full';
    if (selected && requiresApproval) reason += '；须通过既有平台审批/验证入口执行';
    return { command: structuredClone(command), selected, requiresApproval, reason, status: 'not_run' as const };
  }).sort((a, b) => ORDER[a.command.level] - ORDER[b.command.level]);
  const missingFull = input.fullRequested === true && !entries.some(entry => entry.command.enabled && entry.command.level === 'full');
  return { entries, missingFull, warnings: [...(input.commands.length ? [] : ['项目没有登记测试命令，未猜测或执行命令']), ...(missingFull ? ['用户要求 full，但没有启用的全量测试登记命令；须明确说明未执行原因'] : [])] };
}
