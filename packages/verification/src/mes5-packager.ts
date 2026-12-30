import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** MES5 标准 API 发布 zip 允许包含的 14 个文件白名单（严禁混入 pdb / appsettings*.json / deps.json）。 */
export const MES5_PACKAGE_WHITELIST: readonly string[] = [
  'JZ.IMS.WebApi.Views.dll',
  'JZ.IMS.WebApi.dll',
  'JZ.IMS.WebApi.exe',
  'JZ.IMS.WebApi.xml',
  'JZ.IMS.Repository.Oracle.dll',
  'JZ.IMS.Services.dll',
  'JZ.IMS.IRepository.dll',
  'JZ.IMS.IServices.dll',
  'JZ.IMS.Job.dll',
  'JZ.IMS.MongoModels.dll',
  'JZ.IMS.ViewModels.dll',
  'JZ.IMS.ViewModels.xml',
  'JZ.IMS.Models.dll',
  'JZ.IMS.Models.xml',
];

const MES5_WHITELIST_SET = new Set(MES5_PACKAGE_WHITELIST.map(name => name.toLowerCase()));

export interface Mes5PackageAuditResult {
  valid: boolean;
  outputDir: string;
  presentFiles: string[];
  missingFiles: string[];
  forbiddenExtras: string[];
  summary: string;
}

/** 校验 MES5 构建输出目录或候选打包文件清单是否严格符合 14 文件合规要求。 */
export function auditMes5PackageFiles(input: { outputDir: string; candidateFiles: readonly string[] }): Mes5PackageAuditResult {
  const normalized = input.candidateFiles.map(file => path.basename(file.trim())).filter(Boolean);
  const presentLower = new Set(normalized.map(name => name.toLowerCase()));

  const presentFiles = MES5_PACKAGE_WHITELIST.filter(name => presentLower.has(name.toLowerCase()));
  const missingFiles = MES5_PACKAGE_WHITELIST.filter(name => !presentLower.has(name.toLowerCase()));
  const forbiddenExtras = normalized.filter(name => !MES5_WHITELIST_SET.has(name.toLowerCase()));

  const valid = missingFiles.length === 0 && forbiddenExtras.length === 0;
  const summary = valid
    ? `MES5 API 打包清单合规：14 个白名单文件齐全，无违规夹带文件。`
    : `MES5 API 打包清单不合规：缺失 ${missingFiles.length} 个必需文件，违规夹带 ${forbiddenExtras.length} 个禁止文件。`;

  return { valid, outputDir: input.outputDir, presentFiles, missingFiles, forbiddenExtras, summary };
}

/** 直接扫描本机 MES5 `JZ.IMS.WebApi/bin/Debug/netcoreapp3.1` 目录并筛选待打包的 14 个标准文件。 */
export function inspectMes5BuildOutput(repoRoot: string): Mes5PackageAuditResult {
  const outputDir = path.join(repoRoot, 'JZ.IMS.WebApi', 'bin', 'Debug', 'netcoreapp3.1');
  if (!existsSync(outputDir)) {
    return {
      valid: false,
      outputDir,
      presentFiles: [],
      missingFiles: [...MES5_PACKAGE_WHITELIST],
      forbiddenExtras: [],
      summary: '未找到 MES5 构建输出目录 JZ.IMS.WebApi/bin/Debug/netcoreapp3.1，请先执行 dotnet build JZ.IMS.sln。',
    };
  }
  const existing = readdirSync(outputDir, { withFileTypes: true }).filter(e => e.isFile()).map(e => e.name);
  const selected = existing.filter(name => MES5_WHITELIST_SET.has(name.toLowerCase()));
  return auditMes5PackageFiles({ outputDir, candidateFiles: selected });
}

export interface ApiContractEdge {
  frontendFile: string;
  frontendLine: number;
  url: string;
  method?: string;
  backendFile?: string;
  backendLine?: number;
  backendRoute?: string;
}

/**
 * 多仓前后端 API 契约简易扫描器：
 * 提取前端请求路径与后端 `[Route]` / `[HttpGet|Post]` 路由并建立映射关系。
 */
export function extractApiContractEdges(input: {
  frontendFiles: Array<{ path: string; content: string }>;
  backendFiles: Array<{ path: string; content: string }>;
}): ApiContractEdge[] {
  const backendRoutes: Array<{ file: string; line: number; route: string }> = [];
  for (const file of input.backendFiles) {
    const lines = file.content.split(/\r?\n/);
    let controllerPrefix = '';
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const routeMatch = /\[\s*Route\s*\(\s*"([^"]+)"\s*\)\s*\]/i.exec(line);
      if (routeMatch) {
        controllerPrefix = routeMatch[1].replace(/^\/+/, '');
      }
      const httpMatch = /\[\s*Http(?:Get|Post|Put|Delete|Patch)\s*\(\s*"([^"]+)"\s*\)\s*\]/i.exec(line);
      if (httpMatch) {
        const sub = httpMatch[1].replace(/^\/+/, '');
        const full = `/${[controllerPrefix, sub].filter(Boolean).join('/')}`.replace(/\/+/g, '/');
        backendRoutes.push({ file: file.path, line: i + 1, route: full.toLowerCase() });
      }
    }
  }

  const edges: ApiContractEdge[] = [];
  const callPattern = /(?:axios|request|http|api|\$http)\s*\.\s*(get|post|put|delete|patch)\s*(?:<[^>]+>)?\s*\(\s*['"`](\/[^'"`?\s]+)['"`]/gi;
  for (const file of input.frontendFiles) {
    const lines = file.content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      callPattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = callPattern.exec(line)) !== null) {
        const method = match[1].toUpperCase();
        const url = match[2];
        const lower = url.toLowerCase();
        const matched = backendRoutes.find(b => b.route === lower || lower.endsWith(b.route) || b.route.endsWith(lower));
        edges.push({
          frontendFile: file.path,
          frontendLine: i + 1,
          url,
          method,
          ...(matched ? { backendFile: matched.file, backendLine: matched.line, backendRoute: matched.route } : {}),
        });
      }
    }
  }
  return edges;
}

export function scanFileIfExists(filePath: string): string | undefined {
  try {
    return existsSync(filePath) ? readFileSync(filePath, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}
