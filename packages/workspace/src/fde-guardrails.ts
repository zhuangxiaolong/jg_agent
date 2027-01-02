export type FdeRiskLevel = 'green' | 'yellow' | 'red';

export interface FdeFileRisk {
  path: string;
  level: FdeRiskLevel;
  reason: string;
}

export interface FdeEvidenceItem {
  key: 'compile' | 'api' | 'database';
  label: string;
  status: 'passed' | 'pending_token' | 'pending' | 'failed';
  detail: string;
}

export interface FdeGuardrailSummary {
  overallLevel: FdeRiskLevel;
  files: FdeFileRisk[];
  blockedPaths: string[];
  reviewPaths: string[];
  safePaths: string[];
  requiresDevReview: boolean;
  blockedForFde: boolean;
  headline: string;
}

const RED_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /(?:^|\/)(?:migrations?|ddl|schema)(?:\/|$)|\.(?:ddl|sql\.migration)$/i, reason: '数据库表结构变更/迁移' },
  { pattern: /ProductOperation|AssemblyOperation|PostingService|InventoryPosting/i, reason: '产线过站/库存过账核心流程' },
  { pattern: /(?:^|\/)(?:Auth|Security|Permission|Jwt|Token|Credential)(?:\/|[A-Z._-])/i, reason: '认证鉴权与权限边界' },
  { pattern: /UnitOfWork|Startup\.cs|DbContext|SqlSugar\.Core|BaseExRepository/i, reason: '事务边界/底层 ORM 公共基础设施' },
  { pattern: /appsettings(?:\.[^/]+)?\.json$|\.env(?:\.[^/]+)?$/i, reason: '环境与数据库连接配置' },
];

const GREEN_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\.(?:md|txt|json|yml|yaml)$/i, reason: '文档/字典/配置文件' },
  { pattern: /\.(?:css|scss|less)$/i, reason: '界面样式调整' },
  { pattern: /(?:^|\/)(?:biz-map|i18n|locales?)(?:\/|[._-])/i, reason: '文案/业务地图' },
  { pattern: /\.(?:vue|tsx|jsx|html)$/i, reason: '前端页面/展示组件' },
];

export function classifyFdeFileRisk(filePath: string): FdeFileRisk {
  const normalized = filePath.replace(/\\/g, '/').trim();
  for (const rule of RED_PATTERNS) {
    if (rule.pattern.test(normalized)) return { path: normalized, level: 'red', reason: rule.reason };
  }
  for (const rule of GREEN_PATTERNS) {
    if (rule.pattern.test(normalized)) return { path: normalized, level: 'green', reason: rule.reason };
  }
  return { path: normalized, level: 'yellow', reason: '普通业务逻辑或接口代码（需研发 3 分钟快审）' };
}

export function evaluateFdeGuardrail(paths: readonly string[]): FdeGuardrailSummary {
  const files = [...new Set(paths.map(p => p.replace(/\\/g, '/').trim()).filter(Boolean))].map(classifyFdeFileRisk);
  const blockedPaths = files.filter(f => f.level === 'red').map(f => f.path);
  const reviewPaths = files.filter(f => f.level === 'yellow').map(f => f.path);
  const safePaths = files.filter(f => f.level === 'green').map(f => f.path);
  const overallLevel: FdeRiskLevel = blockedPaths.length ? 'red' : reviewPaths.length ? 'yellow' : 'green';
  const headline = overallLevel === 'red'
    ? `红灯拦截：涉及 ${blockedPaths.length} 个核心高风险文件，建议转研发处理`
    : overallLevel === 'yellow'
      ? `黄灯快审：涉及 ${reviewPaths.length} 个业务代码文件，交付改完需研发 3 分钟评审`
      : `绿灯自助：共 ${safePaths.length} 个安全文件，构建与验收通过后可独立提交`;
  return {
    overallLevel,
    files,
    blockedPaths,
    reviewPaths,
    safePaths,
    requiresDevReview: overallLevel === 'yellow' || overallLevel === 'red',
    blockedForFde: overallLevel === 'red',
    headline,
  };
}

export function inferFdeEvidenceFromEvents(
  events: readonly { type: string; text?: string; expert?: { id?: string } }[],
): Partial<Record<FdeEvidenceItem['key'], { status: FdeEvidenceItem['status']; detail: string }>> {
  const messages: string[] = [];
  let deltaBuf = '';
  let deltaExpertId: string | undefined;
  const flushDelta = () => {
    if (deltaBuf.trim()) messages.push(deltaBuf);
    deltaBuf = '';
    deltaExpertId = undefined;
  };
  for (const ev of events) {
    if (ev.type === 'delta') {
      const expertId = ev.expert?.id;
      if (deltaBuf && deltaExpertId !== expertId) flushDelta();
      deltaExpertId = expertId;
      deltaBuf += ev.text ?? '';
      continue;
    }
    if (ev.type === 'tool') continue;
    if (ev.type === 'status' && ev.text === 'running') continue;
    flushDelta();
    if (ev.type === 'message' && ev.text?.trim()) messages.push(ev.text);
  }
  flushDelta();
  return inferFdeEvidenceFromMessages(messages);
}

export function inferFdeEvidenceFromMessages(
  messages: readonly string[],
): Partial<Record<FdeEvidenceItem['key'], { status: FdeEvidenceItem['status']; detail: string }>> {
  const result: Partial<Record<FdeEvidenceItem['key'], { status: FdeEvidenceItem['status']; detail: string }>> = {};
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const text = messages[i];
    if (!text || text.length < 4) continue;
    const lines = text.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      const isTableRow = line.startsWith('|') && line.endsWith('|') && !/^\|[\s:|\-]+\|$/.test(line);
      const isSummaryLine = /编译.*接口.*数据库|三级验证|三级交付证据|①\s*静态|②\s*接口|③\s*数据库/.test(line);
      if (!isTableRow && !isSummaryLine) continue;

      const passMark = /✅|通过|已审核|未变|一致|退出码\s*0|\b0\s*错误\b/.test(line);
      const failMark = /❌|未通过|失败|退出码\s*[1-9]|\b[1-9]\d*\s*个?错误\b/.test(line);
      const pendingTokenMark = /待补\s*Token|缺少\s*Token|Token\s*缺失/i.test(line);

      if (!result.compile && /解决方案构建|静态\/编译通过|编译通过|dotnet\s+build|npm\s+run\s+build|tsc\b|构建/i.test(line)) {
        if (failMark) result.compile = { status: 'failed', detail: line.slice(0, 120) };
        else if (passMark && !/待核对|未执行/.test(line)) result.compile = { status: 'passed', detail: line.replace(/\|/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) };
      }

      if (!result.api && (/登录接口|接口实测|\b(?:GET|POST|PUT|DELETE|PATCH)\s+2\d{2}\b|\bHTTP\s+2\d{2}\b/i.test(line))) {
        if (failMark && !passMark) result.api = { status: 'failed', detail: line.replace(/\|/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) };
        else if (passMark && !pendingTokenMark) result.api = { status: 'passed', detail: line.replace(/\|/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) };
        else if (pendingTokenMark) result.api = { status: 'pending_token', detail: line.replace(/\|/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) };
      }

      if (!result.database && /数据库落账核对|数据库核对|落账核对|\bSELECT\b/i.test(line)) {
        if (failMark && !passMark) result.database = { status: 'failed', detail: line.replace(/\|/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) };
        else if (passMark && !/待核对|未执行/.test(line)) result.database = { status: 'passed', detail: line.replace(/\|/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) };
      }
    }
    if (!result.compile && !result.api && !result.database && /编译[、,，]?\s*接口实测[、,，]?\s*数据库落账.*(?:全部通过|均已通过)/.test(text)) {
      result.compile = { status: 'passed', detail: '会话报告已注明编译验证通过' };
      result.api = { status: 'passed', detail: '会话报告已注明接口实测通过' };
      result.database = { status: 'passed', detail: '会话报告已注明数据库落账核对通过' };
    }
    if (result.compile && result.api && result.database) break;
  }
  return result;
}

export function buildFdeEvidenceChecklist(input: {
  compileStatus?: 'passed' | 'failed' | 'pending';
  compileDetail?: string;
  apiStatus?: 'passed' | 'pending_token' | 'pending' | 'failed';
  apiDetail?: string;
  dbStatus?: 'passed' | 'pending' | 'failed';
  dbDetail?: string;
}): FdeEvidenceItem[] {
  return [
    {
      key: 'compile',
      label: '① 静态/编译通过',
      status: input.compileStatus ?? 'pending',
      detail: input.compileDetail ?? '待执行构建/类型检查或单元测试',
    },
    {
      key: 'api',
      label: '② 接口实测通过',
      status: input.apiStatus ?? 'pending_token',
      detail: input.apiDetail ?? '若无可用 Token/登录态，可提供 Token 或登录地址+账号密码（由 Agent 自动登录取 Token）后在测试环境实测',
    },
    {
      key: 'database',
      label: '③ 数据库落账核对',
      status: input.dbStatus ?? 'pending',
      detail: input.dbDetail ?? '待在目标库以只读查询核对写入与状态字段',
    },
  ];
}

export function buildFdeChangeBriefMarkdown(input: {
  title: string;
  repoLabel: string;
  branch?: string;
  guardrail: FdeGuardrailSummary;
  evidence: readonly FdeEvidenceItem[];
  summary?: string;
}): string {
  const levelBadge = input.guardrail.overallLevel === 'red' ? '🔴 红灯' : input.guardrail.overallLevel === 'yellow' ? '🟡 黄灯' : '🟢 绿灯';
  const statusText = (status: FdeEvidenceItem['status']) =>
    status === 'passed' ? '✅ 已通过' : status === 'failed' ? '❌ 未通过' : status === 'pending_token' ? '🔑 待补Token/待实测' : '⏳ 待核对';
  return [
    `# FDE 变更与交接说明书：${input.title}`,
    '',
    `- **风险等级**：${levelBadge}（${input.guardrail.headline}）`,
    `- **目标仓库**：${input.repoLabel}${input.branch ? `（分支：\`${input.branch}\`）` : ''}`,
    input.summary ? `- **业务改动说明**：${input.summary}` : '',
    '',
    '## 影响文件清单',
    ...(input.guardrail.files.length
      ? input.guardrail.files.map(f => `- ${f.level === 'red' ? '🔴' : f.level === 'yellow' ? '🟡' : '🟢'} \`${f.path}\` — ${f.reason}`)
      : ['- 暂无已修改文件']),
    '',
    '## 三级交付证据门槛',
    ...input.evidence.map(item => `- **${item.label}**：${statusText(item.status)} — ${item.detail}`),
    '',
    '## 回滚与评审提示',
    '- 如需撤销本次全部改动，可在 Git 面板中逐文件执行「撤销更改」，或切回改动前提交。',
    '- 严禁将 FDE 改动直接推送至 `main`/`master` 主分支，请走独立分支并由研发 3 分钟快审后合并。',
  ].filter(Boolean).join('\n');
}

export interface BizMapEntry {
  menu: string;
  repositoryRole: 'frontend' | 'backend' | 'common' | 'other';
  path: string;
  note?: string;
}

export function buildBizMapTemplate(workspaceName: string, repositories: Array<{ alias: string; role: string; rootPath: string }>): string {
  return [
    `# ${workspaceName} — 业务地图（页面 / 接口 ↔ 代码路径）`,
    '',
    '> 供交付人员（FDE）与精工 Agent 快速定位代码使用。修改业务功能时先查本表。',
    '',
    '## 关联仓库',
    ...repositories.map(repo => `- **[${repo.alias}]**（角色：${repo.role}）\`${repo.rootPath}\``),
    '',
    '## 菜单 / 业务模块映射表',
    '| 业务菜单 / 场景 | 涉及仓库 | 相对路径 | 说明 |',
    '| :--- | :--- | :--- | :--- |',
    '| 示例：过站报工 | backend | `ProductionManagement/` | 核心过站逻辑（红灯，需研发） |',
    '| 示例：报工页面 | frontend | `src/views/` | 前端展示与校验（绿/黄灯） |',
  ].join('\n');
}
