import { readdir, realpath, stat, lstat } from 'node:fs/promises';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { inspectGitRepository, type WorkspaceRepositoryRole } from './index';

export interface DiscoveredGitRepository {
  rootPath: string;
  name: string;
  suggestedAlias: string;
  suggestedRole: WorkspaceRepositoryRole;
  suggestedAccess: 'read' | 'write';
  detectedSystem?: string;
  roleReason: string;
  currentBranch: string;
  defaultBranch?: string;
  remoteUrl?: string;
  status: 'clean' | 'dirty' | 'conflicted' | 'unavailable';
  alreadyAdded?: boolean;
}

export interface DiscoverRepositoriesOptions {
  /** 扫描最大深度（相对于根目录），默认 3 层，避免全盘慢扫描。 */
  maxDepth?: number;
  /** 最多返回仓库数量，默认 40。 */
  maxRepositories?: number;
  /** 已加入工作区的仓库路径，用于标记 alreadyAdded。 */
  existingPaths?: string[];
}

export interface DiscoverRepositoriesResult {
  scanRoot: string;
  suggestedWorkspaceName: string;
  suggestedSystem: string;
  repositories: DiscoveredGitRepository[];
  truncated: boolean;
}

const SKIP_DIRS = new Set([
  'node_modules', 'bin', 'obj', 'dist', 'build', 'out', 'release', 'coverage',
  'packages', 'vendor', '.next', '.nuxt', '.output', '.cache', '.turbo',
  '.vs', '.vscode', '.idea', '.git', '__pycache__', '.venv', 'venv',
  'target', 'debug', 'tmp', 'temp', 'logs',
]);

function normalizePath(value: string): string {
  const resolved = path.resolve(value).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 根据文件夹名称生成符合工作区校验规则的别名（仅限字母数字._-）。 */
export function buildSafeRepoAlias(name: string, used: Set<string>): string {
  const cleaned = name
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/-+/g, '-')
    .replace(/[-_.]+$/, '')
    .slice(0, 56);
  const base = cleaned || 'repo';
  let candidate = base;
  let index = 2;
  while (used.has(candidate.toLowerCase())) {
    const suffix = `-${index++}`;
    candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

async function listEntryNames(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

function hasFile(names: string[], predicate: (name: string) => boolean): boolean {
  return names.some(predicate);
}

/** 基于项目指纹自动识别仓库角色与 MES/WMS 系统代际。 */
export async function inferRepositoryMetadata(rootPath: string, repoName: string): Promise<{
  role: WorkspaceRepositoryRole;
  reason: string;
  system?: string;
}> {
  const lowerName = repoName.toLowerCase();
  const topNames = await listEntryNames(rootPath);
  const topLower = new Set(topNames.map(n => n.toLowerCase()));

  // 1. 先检查最可靠的仓库指纹（MES6 / MES5 / WMS）
  let system: string | undefined;
  if (topLower.has('imes.sln') || topLower.has('imes.web.entry') || topLower.has('imes.sqlsugar.core')) {
    system = 'MES6';
  } else if (topLower.has('jz.ims.sln') || topLower.has('jz.ims.webapi') || topLower.has('jz.ims.services')) {
    system = 'MES5';
  } else if (/iwms|wms/i.test(repoName) && hasFile(topNames, n => /\.sln$/i.test(n))) {
    system = 'WMS';
  }

  // 2. 识别角色
  if (system === 'MES6') {
    return { role: 'backend', reason: '检测到 IMES.sln / IMES.Web.Entry（MES6 后端）', system };
  }
  if (system === 'MES5') {
    return { role: 'backend', reason: '检测到 JZ.IMS.sln / JZ.IMS.WebApi（MES5 后端）', system };
  }
  if (system === 'WMS') {
    return { role: 'backend', reason: '检测到 WMS .NET 解决方案', system };
  }

  // 检查前端指纹
  const hasFrontendConfig = hasFile(topNames, n =>
    /^(vite|next|nuxt|vue|svelte|angular|webpack|rollup|astro)\.config\./i.test(n) ||
    /^angular\.json$/i.test(n),
  );
  if (hasFrontendConfig || (topLower.has('package.json') && hasFile(topNames, n => /^index\.html$/i.test(n)))) {
    const inferredSystem = /mes6|imes/i.test(repoName) ? 'MES6' : /mes5|jz\.ims/i.test(repoName) ? 'MES5' : /wms/i.test(repoName) ? 'WMS' : undefined;
    return { role: 'frontend', reason: '检测到前端构建配置 / package.json', system: inferredSystem };
  }

  // 通用 .NET / Java / Go / Python 后端指纹
  if (hasFile(topNames, n => /\.(sln|csproj|slnx)$/i.test(n)) || topLower.has('pom.xml') || topLower.has('build.gradle') || topLower.has('go.mod')) {
    return { role: 'backend', reason: '检测到后端工程文件（.sln/.csproj/pom.xml/go.mod）', system };
  }

  // 名称与内容启发式
  if (/(?:^|[-_.])(web|ui|front|frontend|admin|portal|app|h5|mobile|miniapp|mp|vue|react|client|screen|kanban)(?:$|[-_.])/i.test(lowerName)) {
    return { role: 'frontend', reason: '根据仓库名称识别为前端项目', system };
  }
  if (/(?:^|[-_.])(api|server|back|backend|mes|wms|core|host)(?:$|[-_.])/i.test(lowerName)) {
    return { role: 'backend', reason: '根据仓库名称识别为后端项目', system };
  }
  if (/(?:^|[-_.])(common|shared|sdk|lib|libs|core-lib|proto|contracts)(?:$|[-_.])/i.test(lowerName)) {
    return { role: 'common', reason: '根据仓库名称识别为公共库', system };
  }
  if (/(?:^|[-_.])(service|svc|worker|job|jobs|scheduler|sync|gateway|mq)(?:$|[-_.])/i.test(lowerName)) {
    return { role: 'service', reason: '根据仓库名称识别为服务', system };
  }
  if (/(?:^|[-_.])(test|tests|e2e|qa|spec)(?:$|[-_.])/i.test(lowerName)) {
    return { role: 'test', reason: '根据仓库名称识别为测试仓库', system };
  }
  if (/(?:^|[-_.])(deploy|deployment|docker|k8s|helm|ops|infra|ci|cd)(?:$|[-_.])/i.test(lowerName)) {
    return { role: 'deployment', reason: '根据仓库名称识别为部署仓库', system };
  }
  if (/(?:^|[-_.])(doc|docs|wiki|manual)(?:$|[-_.])/i.test(lowerName)) {
    return { role: 'docs', reason: '根据仓库名称识别为文档仓库', system };
  }

  if (topLower.has('package.json')) {
    return { role: 'frontend', reason: '检测到 package.json', system };
  }
  if (topLower.has('docker-compose.yml') || topLower.has('docker-compose.yaml') || topLower.has('dockerfile')) {
    return { role: 'deployment', reason: '检测到 Docker 部署文件', system };
  }

  return { role: 'other', reason: '未匹配典型指纹，可手动调整角色', system };
}

/** 扫描指定目录（或其本身）下的 Git 仓库，并智能推断工作区名称、系统代际、别名与角色。 */
export async function discoverGitRepositories(
  targetDir: string,
  options: DiscoverRepositoriesOptions = {},
): Promise<DiscoverRepositoriesResult> {
  const maxDepth = Math.max(0, Math.min(options.maxDepth ?? 3, 5));
  const maxRepositories = Math.max(1, Math.min(options.maxRepositories ?? 40, 100));
  const existingSet = new Set((options.existingPaths ?? []).map(normalizePath));

  let scanRoot: string;
  try {
    const resolved = path.resolve(targetDir);
    const info = await stat(resolved);
    if (!info.isDirectory()) throw new Error('所选路径不是目录');
    scanRoot = await realpath(resolved);
  } catch {
    throw new Error('所选目录不存在或不可访问');
  }

  const foundRoots: string[] = [];
  const seenRoots = new Set<string>();
  let truncated = false;

  const visit = async (dir: string, depth: number): Promise<void> => {
    if (foundRoots.length >= maxRepositories) {
      truncated = true;
      return;
    }
    const gitMarker = path.join(dir, '.git');
    if (existsSync(gitMarker)) {
      const normalized = normalizePath(dir);
      if (!seenRoots.has(normalized)) {
        seenRoots.add(normalized);
        foundRoots.push(dir);
      }
      // 命中 Git 仓库根目录后不再往里钻（除非用户直接选的就是包含子仓的根目录且 .git 不存在）
      return;
    }
    if (depth >= maxDepth) return;

    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      return;
    }
    entries.sort((a, b) => a.localeCompare(b));
    for (const entry of entries) {
      if (foundRoots.length >= maxRepositories) {
        truncated = true;
        return;
      }
      if (entry.startsWith('.') || SKIP_DIRS.has(entry.toLowerCase())) continue;
      const child = path.join(dir, entry);
      try {
        const info = await lstat(child);
        if (info.isSymbolicLink() || !info.isDirectory()) continue;
      } catch {
        continue;
      }
      await visit(child, depth + 1);
    }
  };

  await visit(scanRoot, 0);

  // 按目录扫描未找到时，尝试向上识别所选目录是否位于某个 Git 仓库内部
  if (foundRoots.length === 0) {
    try {
      const single = await inspectGitRepository(scanRoot);
      foundRoots.push(single.rootPath);
    } catch {
      // 不是 Git 仓库，返回空列表由前端友好提示
    }
  }

  const usedAliases = new Set<string>();
  const repositories: DiscoveredGitRepository[] = [];
  for (const root of foundRoots) {
    try {
      const inspection = await inspectGitRepository(root);
      const inferred = await inferRepositoryMetadata(inspection.rootPath, inspection.name);
      const suggestedAlias = buildSafeRepoAlias(inspection.name, usedAliases);
      repositories.push({
        rootPath: inspection.rootPath,
        name: inspection.name,
        suggestedAlias,
        suggestedRole: inferred.role,
        suggestedAccess: 'write',
        ...(inferred.system ? { detectedSystem: inferred.system } : {}),
        roleReason: inferred.reason,
        currentBranch: inspection.currentBranch,
        ...(inspection.defaultBranch ? { defaultBranch: inspection.defaultBranch } : {}),
        ...(inspection.remoteUrl ? { remoteUrl: inspection.remoteUrl } : {}),
        status: inspection.status ?? 'unavailable',
        alreadyAdded: existingSet.has(normalizePath(inspection.rootPath)),
      });
    } catch {
      // 跳过损坏、权限受限或符号链接路径上的仓库
    }
  }

  // 按角色排序：后端 -> 前端 -> 服务 -> 公共库 -> 测试 -> 部署 -> 文档 -> 其他
  const roleOrder: Record<WorkspaceRepositoryRole, number> = {
    backend: 0, frontend: 1, service: 2, common: 3, test: 4, deployment: 5, docs: 6, other: 7,
  };
  repositories.sort((a, b) => roleOrder[a.suggestedRole] - roleOrder[b.suggestedRole] || a.name.localeCompare(b.name));

  // 推断整个工作区的系统代际
  const detectedSystems = repositories.map(r => r.detectedSystem).filter((s): s is string => Boolean(s));
  const suggestedSystem = detectedSystems.includes('MES6')
    ? 'MES6'
    : detectedSystems.includes('MES5')
      ? 'MES5'
      : detectedSystems.includes('WMS')
        ? 'WMS'
        : '通用';

  const baseName = path.basename(scanRoot) || '多仓库工作区';
  const suggestedWorkspaceName = baseName.slice(0, 100);

  return {
    scanRoot,
    suggestedWorkspaceName,
    suggestedSystem,
    repositories,
    truncated,
  };
}
