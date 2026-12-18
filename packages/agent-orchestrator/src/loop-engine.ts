import { randomUUID } from 'node:crypto';
import type {
  LoopCategory,
  LoopGateItem,
  LoopNodeDefinition,
  LoopNodeKind,
  LoopNodeRun,
  LoopRun,
  LoopTemplate,
  LoopTemplateInput,
  ResolveLoopGateInput,
  StartLoopRunInput,
} from '../../domain/src/loop';

const NODE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const NODE_KINDS: ReadonlySet<LoopNodeKind> = new Set(['agent', 'script', 'human_gate', 'sub_loop']);
const CATEGORIES: ReadonlySet<LoopCategory> = new Set(['bugfix', 'feature', 'delivery', 'frontend', 'custom']);
const BUILTIN_TIMESTAMP = '2026-12-18T00:00:00.000Z';

export const BUILTIN_LOOP_TEMPLATES: readonly LoopTemplate[] = [
  {
    id: 'builtin-mes-bugfix',
    name: 'MES/WMS 缺陷修复 LOOP',
    category: 'bugfix',
    description: '适用于 MES5/MES6/WMS 产线与业务缺陷：先只读定位根因并人工确认方案，再编码修复、自动构建验证、独立代码审查，最后人工验收放行。',
    builtin: true,
    version: 1,
    workModes: ['development'],
    maxReworkRounds: 3,
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
    nodes: [
      {
        id: 'locate',
        title: '问题定位与影响面排查',
        kind: 'agent',
        description: '只读排查根因、调用链、数据库方言与事务边界，输出带文件行号的修复方案。',
        expertId: 'mes-wms-backend',
        role: 'requirement',
        workspaceMode: 'read',
        promptTemplate: '请围绕以下缺陷目标做只读定位与影响面分析，严禁直接修改代码：\n\n目标：{{goal}}\n项目：{{project_name}} {{jira_key}}\n{{rework_feedback}}\n\n输出要求：\n1. 复现路径与根因定位（必须附实际文件路径与行号）；\n2. 涉及的表结构/事务/数据库方言影响面；\n3. 最小改动修复方案与回归验证清单。',
      },
      {
        id: 'plan-gate',
        title: '修复方案人工确认',
        kind: 'human_gate',
        description: '人工审阅根因与修改方案后再允许改动代码，防止误改产线高风险路径。',
        gateChecklist: [
          '根因定位已提供真实代码路径与行号证据',
          '修复方案符合当前仓库技术栈与数据库方言约定',
          '未扩大事务范围或增加产线热路径串行查询次数',
        ],
        rejectTargetNodeIds: ['locate'],
      },
      {
        id: 'implement',
        title: '编码修复实现',
        kind: 'agent',
        description: '严格按照已确认方案实施最小改动修复，并自查边界条件。',
        expertId: 'mes-wms-backend',
        role: 'developer',
        workspaceMode: 'worktree',
        promptTemplate: '请严格按照已确认的修复方案实施代码修改：\n\n原始目标：{{goal}}\n前序方案与上下文：\n{{prev_output}}\n{{rework_feedback}}\n\n要求：只改必要文件，保持代码风格与仓库既有实现一致，完成后列出变更文件与关键改动点。',
      },
      {
        id: 'verify',
        title: '自动构建与回归检查',
        kind: 'script',
        description: '执行真实构建/测试命令采集退出码与日志作为客观证据。',
        scriptCommand: 'auto-verify',
        scriptTimeoutSec: 240,
      },
      {
        id: 'review',
        title: '独立代码审查',
        kind: 'agent',
        description: '由独立审查角色核查改动是否引入回归、空指针、事务或安全风险。',
        expertId: 'mes-wms-engineering',
        role: 'review',
        workspaceMode: 'read',
        promptTemplate: '请作为独立代码审查专家，对本轮修复改动和构建测试结果进行交叉审查（只读，不修改文件）：\n\n原始目标：{{goal}}\n前序实现与验证记录：\n{{prev_output}}\n{{rework_feedback}}\n\n请按严重级别输出审查结论（阻断项 / 风险提示 / 建议）以及是否建议放行验收。',
      },
      {
        id: 'accept-gate',
        title: '人工验收与交付放行',
        kind: 'human_gate',
        description: '复核构建测试证据与独立审查报告；通过即闭环，不通过可打回实现或重新定位。',
        gateChecklist: [
          '自动构建与回归测试已通过且无新增告警',
          '独立代码审查无未解决的阻断问题',
          '改动范围清晰，可直接提交或回写 Jira',
        ],
        rejectTargetNodeIds: ['implement', 'locate'],
      },
    ],
  },
  {
    id: 'builtin-feature-delivery',
    name: '需求研发交付 LOOP',
    category: 'feature',
    description: '适用于新功能与接口集成需求：需求拆解 → 方案评审关口 → 全栈实现 → 自动构建测试 → 质量交叉评审 → 交付放行。',
    builtin: true,
    version: 1,
    workModes: ['development'],
    maxReworkRounds: 3,
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
    nodes: [
      {
        id: 'analysis',
        title: '需求拆解与影响分析',
        kind: 'agent',
        description: '梳理业务规则、接口契约、数据字段与验收标准。',
        expertId: 'mes-wms-requirements',
        role: 'requirement',
        workspaceMode: 'read',
        promptTemplate: '请拆解以下研发需求并输出可执行的设计方案（只读分析，不改代码）：\n\n需求目标：{{goal}}\n项目：{{project_name}} {{jira_key}}\n{{rework_feedback}}\n\n请明确：1）功能边界与范围外；2）涉及模块、接口与字段契约；3）可验证的验收标准与测试用例。',
      },
      {
        id: 'design-gate',
        title: '方案与边界评审关口',
        kind: 'human_gate',
        description: '确认需求边界与技术方案，避免口头理解偏差导致返工。',
        gateChecklist: [
          '需求范围与范围外边界已明确',
          '接口契约与数据兼容性已核对',
          '验收标准可测试、可量化',
        ],
        rejectTargetNodeIds: ['analysis'],
      },
      {
        id: 'implement',
        title: '分层编码实现',
        kind: 'agent',
        description: '按评审通过的方案完成业务代码与必要测试编写。',
        expertId: 'mes-wms-fullstack',
        role: 'developer',
        workspaceMode: 'worktree',
        promptTemplate: '请按已评审方案落地需求实现：\n\n需求目标：{{goal}}\n评审方案：\n{{prev_output}}\n{{rework_feedback}}\n\n请先核对仓库同类实现再编码，完成后列出改动文件与自测说明。',
      },
      {
        id: 'verify',
        title: '构建与测试门禁',
        kind: 'script',
        description: '自动执行项目构建与测试脚本，记录真实退出码与日志。',
        scriptCommand: 'auto-verify',
        scriptTimeoutSec: 300,
      },
      {
        id: 'review',
        title: '测试质量与交叉评审',
        kind: 'agent',
        description: '对照验收标准检查边界场景、回归风险与遗漏项。',
        expertId: 'mes-wms-quality',
        role: 'testing',
        workspaceMode: 'read',
        promptTemplate: '请作为测试质量专家核对本次实现是否完整满足验收标准：\n\n需求目标：{{goal}}\n前序实现与测试输出：\n{{prev_output}}\n{{rework_feedback}}\n\n请逐条核对验收标准，标注已覆盖、未覆盖及高风险边界用例。',
      },
      {
        id: 'release-gate',
        title: '交付验收放行',
        kind: 'human_gate',
        description: '最终人工签字确认，放行合入或打回返工。',
        gateChecklist: [
          '所有验收标准均有对应实现与验证证据',
          '构建与测试门禁已通过',
          '无未闭环的严重审查问题',
        ],
        rejectTargetNodeIds: ['implement', 'analysis'],
      },
    ],
  },
  {
    id: 'builtin-delivery-doc',
    name: '现场交付方案/汇报 LOOP',
    category: 'delivery',
    description: '适用于项目交付方案、实施排障手册、客户汇报与经营分析：资料核查 → 初稿生成 → 口径与风险自检 → 人工签字放行。',
    builtin: true,
    version: 1,
    workModes: ['delivery', 'development'],
    maxReworkRounds: 3,
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
    nodes: [
      {
        id: 'research',
        title: '资料核查与现状梳理',
        kind: 'agent',
        description: '核实项目资料、产品手册与现场背景，区分事实与待确认项。',
        expertId: 'implementation-engineer',
        role: 'requirement',
        workspaceMode: 'read',
        promptTemplate: '请围绕以下交付目标梳理事实依据与现场背景：\n\n目标：{{goal}}\n项目：{{project_name}}\n{{rework_feedback}}\n\n要求：逐条标明数据来源或缺失项（标“待核/待确认”），不得编造未验证数据。',
      },
      {
        id: 'draft',
        title: '交付方案初稿生成',
        kind: 'agent',
        description: '按精工交付规范输出结构化方案、责任人、时间节点与可追溯证据。',
        expertId: 'project-manager',
        role: 'documentation',
        workspaceMode: 'read',
        promptTemplate: '请基于已核查的现状资料，撰写完整的交付方案/汇报初稿：\n\n目标：{{goal}}\n已核查资料：\n{{prev_output}}\n{{rework_feedback}}\n\n要求：结论先行、务实克制，每项关键行动明确责任人、时间节点和验收证据。',
      },
      {
        id: 'qa-check',
        title: '经营口径与风险校验',
        kind: 'agent',
        description: '核查合同额、交付额、确认收入、实收款口径及风险兜底措施。',
        expertId: 'project-director',
        role: 'review',
        workspaceMode: 'read',
        promptTemplate: '请以项目总监视角复核以下交付方案/汇报初稿：\n\n目标：{{goal}}\n初稿内容：\n{{prev_output}}\n{{rework_feedback}}\n\n重点检查：1）财务与业务口径是否混淆；2）是否有未经证据支撑的结论；3）关键风险是否已有兜底责任人与节点。',
      },
      {
        id: 'signoff-gate',
        title: '人工签字放行',
        kind: 'human_gate',
        description: '交付负责人最终审阅放行或打回修订。',
        gateChecklist: [
          '数据口径一致，缺失项已明确标待核',
          '关键里程碑已落实责任人与验收标准',
          '表达克制专业，可直接对外或向上汇报',
        ],
        rejectTargetNodeIds: ['draft', 'research'],
      },
    ],
  },
  {
    id: 'builtin-frontend-sprint',
    name: '快速前端改造 LOOP',
    category: 'frontend',
    description: '适用于前端页面、组件与交互优化：页面分析 → 组件实现 → 构建与类型检查 → 界面验收放行。',
    builtin: true,
    version: 1,
    workModes: ['development'],
    maxReworkRounds: 3,
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
    nodes: [
      {
        id: 'ui-analysis',
        title: '页面结构与交互分析',
        kind: 'agent',
        description: '识别现有组件、状态流、样式变量与接口契约。',
        expertId: 'mes-wms-frontend',
        role: 'requirement',
        workspaceMode: 'read',
        promptTemplate: '请分析以下前端改造需求并给出组件与状态改造方案（只读分析）：\n\n目标：{{goal}}\n项目：{{project_name}} {{jira_key}}\n{{rework_feedback}}\n\n请明确受影响组件、状态管理、空态/加载/错误态以及样式复用方案。',
      },
      {
        id: 'ui-implement',
        title: '组件与样式实现',
        kind: 'agent',
        description: '复用现有设计系统完成页面与交互实现。',
        expertId: 'mes-wms-frontend',
        role: 'developer',
        workspaceMode: 'worktree',
        promptTemplate: '请按以下前端方案完成编码实现：\n\n目标：{{goal}}\n分析方案：\n{{prev_output}}\n{{rework_feedback}}\n\n注意保持主题兼容与可访问性，完成后汇总修改文件。',
      },
      {
        id: 'ui-build',
        title: '前端构建与类型检查',
        kind: 'script',
        description: '执行 TypeScript 检查与打包构建，确保无编译错误。',
        scriptCommand: 'auto-verify',
        scriptTimeoutSec: 240,
      },
      {
        id: 'ui-accept-gate',
        title: '界面验收放行',
        kind: 'human_gate',
        description: '人工核对界面效果、交互逻辑与构建结果后放行。',
        gateChecklist: [
          '前端构建与类型检查全部通过',
          '交互状态（加载、空态、错误态）完整',
          '浅色/深色主题视觉协调一致',
        ],
        rejectTargetNodeIds: ['ui-implement', 'ui-analysis'],
      },
    ],
  },
];

function cleanText(value: unknown, field: string, maxLength: number, required = true): string {
  if (typeof value !== 'string') {
    if (!required && value === undefined) return '';
    throw new Error(`${field}格式无效`);
  }
  const trimmed = value.trim();
  if (required && !trimmed) throw new Error(`${field}不能为空`);
  if (trimmed.length > maxLength) throw new Error(`${field}长度不能超过 ${maxLength}`);
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(trimmed)) throw new Error(`${field}包含非法控制字符`);
  return trimmed;
}

export function validateLoopTemplate(template: LoopTemplate): LoopTemplate {
  if (!NODE_ID_RE.test(template.id)) throw new Error('LOOP 模板 ID 格式无效');
  cleanText(template.name, 'LOOP 模板名称', 100);
  cleanText(template.description, 'LOOP 模板说明', 2000);
  if (!CATEGORIES.has(template.category)) throw new Error('LOOP 模板分类无效');
  if (!Array.isArray(template.workModes) || !template.workModes.length || template.workModes.some(m => m !== 'development' && m !== 'delivery')) {
    throw new Error('LOOP 适用工作模式无效');
  }
  if (!Number.isInteger(template.version) || template.version < 1) throw new Error('LOOP 模板版本无效');
  if (!Number.isInteger(template.maxReworkRounds) || template.maxReworkRounds < 1 || template.maxReworkRounds > 10) {
    throw new Error('最大打回返工轮次必须在 1 到 10 之间');
  }
  if (!Array.isArray(template.nodes) || template.nodes.length < 1 || template.nodes.length > 20) {
    throw new Error('LOOP 节点数量必须在 1 到 20 之间');
  }
  const seen = new Set<string>();
  const orderMap = new Map<string, number>();
  template.nodes.forEach((node, index) => {
    if (!NODE_ID_RE.test(node.id)) throw new Error(`节点 ID 无效：${node.id}`);
    if (seen.has(node.id)) throw new Error(`节点 ID 重复：${node.id}`);
    if (!NODE_KINDS.has(node.kind)) throw new Error(`节点类型无效：${node.kind}`);
    cleanText(node.title, `节点 ${node.id} 标题`, 100);
    if (node.kind === 'script' && !node.scriptCommand?.trim()) {
      throw new Error(`脚本节点「${node.title}」必须配置执行命令`);
    }
    if (node.kind === 'sub_loop' && !node.subLoopTemplateId?.trim()) {
      throw new Error(`子 LOOP 节点「${node.title}」必须选择子模板`);
    }
    if (node.kind === 'sub_loop' && node.subLoopTemplateId === template.id) {
      throw new Error(`子 LOOP 节点「${node.title}」不能递归引用自身`);
    }
    seen.add(node.id);
    orderMap.set(node.id, index);
  });
  template.nodes.forEach((node, index) => {
    if (node.rejectTargetNodeIds?.length) {
      for (const targetId of node.rejectTargetNodeIds) {
        const targetIndex = orderMap.get(targetId);
        if (targetIndex === undefined || targetIndex >= index) {
          throw new Error(`关口节点「${node.title}」的打回目标 ${targetId} 必须是前置节点`);
        }
      }
    }
  });
  return template;
}

export function buildCustomLoopTemplate(input: LoopTemplateInput, existing?: LoopTemplate, now = new Date().toISOString()): LoopTemplate {
  const id = existing?.id ?? (input.id?.trim() || `loop-${randomUUID().slice(0, 12)}`);
  const template: LoopTemplate = {
    id,
    name: cleanText(input.name, 'LOOP 模板名称', 100),
    category: input.category,
    description: cleanText(input.description, 'LOOP 模板说明', 2000),
    builtin: false,
    version: existing ? existing.version + 1 : 1,
    workModes: [...new Set(input.workModes)],
    maxReworkRounds: input.maxReworkRounds ?? existing?.maxReworkRounds ?? 3,
    nodes: input.nodes.map(node => ({
      ...node,
      id: node.id.trim(),
      title: node.title.trim(),
      ...(node.description !== undefined ? { description: node.description.trim() } : {}),
      ...(node.promptTemplate !== undefined ? { promptTemplate: node.promptTemplate.trim() } : {}),
      ...(node.scriptCommand !== undefined ? { scriptCommand: node.scriptCommand.trim() } : {}),
      ...(node.gateChecklist ? { gateChecklist: node.gateChecklist.map(item => item.trim()).filter(Boolean) } : {}),
    })),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  return validateLoopTemplate(template);
}

export function cloneLoopTemplate(source: LoopTemplate, customName?: string, now = new Date().toISOString()): LoopTemplate {
  const baseName = (customName?.trim() || `${source.name}（副本）`).slice(0, 100);
  return validateLoopTemplate({
    ...JSON.parse(JSON.stringify(source)),
    id: `loop-${randomUUID().slice(0, 12)}`,
    name: baseName,
    builtin: false,
    version: 1,
    createdAt: now,
    updatedAt: now,
  });
}

export function createLoopRun(template: LoopTemplate, input: StartLoopRunInput, now = new Date().toISOString()): LoopRun {
  validateLoopTemplate(template);
  const goal = cleanText(input.goal, '运行目标', 20000);
  const title = (input.title?.trim() || `${template.name} · ${goal.split(/\r?\n/)[0].slice(0, 42)}`).slice(0, 120);
  const runId = `loop-run-${randomUUID().slice(0, 12)}`;
  const nodes: LoopNodeRun[] = template.nodes.map((node, index) => ({
    id: `${runId}-n${index + 1}-${node.id}`,
    runId,
    nodeId: node.id,
    nodeTitle: node.title,
    kind: node.kind,
    order: index,
    status: 'pending',
    attempt: 0,
    ...(node.expertId ? { expertId: node.expertId } : {}),
    ...(node.runtimeKind ?? input.runtimeKind ? { runtimeKind: node.runtimeKind ?? input.runtimeKind } : {}),
    ...(node.model ?? input.model ? { model: node.model ?? input.model } : {}),
    logs: [],
    toolTraces: [],
    artifacts: [],
  }));
  return {
    id: runId,
    templateId: template.id,
    templateName: template.name,
    templateVersion: template.version,
    title,
    goal,
    workMode: input.workMode,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.deliveryProjectId ? { deliveryProjectId: input.deliveryProjectId } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.jiraKey?.trim() ? { jiraKey: input.jiraKey.trim().slice(0, 64) } : {}),
    ...(input.scriptOverrides ? { scriptOverrides: { ...input.scriptOverrides } } : {}),
    ...(input.runtimeKind ? { runtimeKind: input.runtimeKind } : {}),
    ...(input.providerId ? { providerId: input.providerId } : {}),
    ...(input.model ? { model: input.model } : {}),
    status: 'pending',
    reworkCount: 0,
    maxReworkRounds: template.maxReworkRounds,
    nodes,
    createdAt: now,
    updatedAt: now,
  };
}

export function findNextPendingNode(run: LoopRun): LoopNodeRun | undefined {
  return [...run.nodes]
    .sort((a, b) => a.order - b.order)
    .find(node => node.status === 'pending');
}

export function renderLoopNodePrompt(
  run: LoopRun,
  nodeDef: LoopNodeDefinition,
  projectName?: string,
): string {
  const completedNodes = [...run.nodes]
    .sort((a, b) => a.order - b.order)
    .filter(node => node.nodeId !== nodeDef.id && (node.status === 'succeeded' || node.outputSummary));
  const prevOutput = completedNodes.length
    ? completedNodes.map(node => `### [${node.order + 1}] ${node.nodeTitle}\n${node.outputSummary || '（已完成，无文本摘要）'}`).join('\n\n')
    : '（当前为首个执行节点，无前序输出）';
  const reworkFeedback = run.lastFeedback
    ? `\n【人工关口打回返工意见（第 ${run.reworkCount} 轮）】\n${run.lastFeedback}\n请优先逐项响应上述驳回意见。`
    : '';
  const template = nodeDef.promptTemplate?.trim()
    || `请执行 LOOP 节点「${nodeDef.title}」：\n\n目标：{{goal}}\n前序输出：\n{{prev_output}}\n{{rework_feedback}}`;
  return template
    .replaceAll('{{goal}}', run.goal)
    .replaceAll('{{prev_output}}', prevOutput)
    .replaceAll('{{rework_feedback}}', reworkFeedback)
    .replaceAll('{{project_name}}', projectName || '未绑定项目')
    .replaceAll('{{jira_key}}', run.jiraKey ? `(${run.jiraKey})` : '');
}

/** 人工关口审批：放行继续后续节点，或携带返工意见打回指定前置节点。 */
export function applyLoopGateDecision(
  template: LoopTemplate | undefined,
  run: LoopRun,
  input: ResolveLoopGateInput,
  now = new Date().toISOString(),
): LoopRun {
  const ordered = [...run.nodes].sort((a, b) => a.order - b.order);
  const gateIndex = ordered.findIndex(node => node.nodeId === input.nodeId);
  if (gateIndex < 0) throw new Error(`找不到人工关口节点：${input.nodeId}`);
  const gateNode = ordered[gateIndex];
  if (gateNode.kind !== 'human_gate' || gateNode.status !== 'waiting_gate') {
    throw new Error('该节点当前不在等待人工确认状态');
  }
  const reviewer = input.reviewer?.trim() || '本地审批人';
  const comment = input.comment?.trim() || (input.action === 'approve' ? '同意放行' : '');
  if (input.action === 'reject' && !comment) {
    throw new Error('打回返工必须填写驳回意见，以便返工节点明确修正方向');
  }

  if (input.action === 'approve') {
    const nextNodes = ordered.map((node, index) => index !== gateIndex ? node : {
      ...node,
      status: 'succeeded' as const,
      finishedAt: now,
      durationMs: node.startedAt ? Math.max(0, Date.parse(now) - Date.parse(node.startedAt)) : 0,
      outputSummary: `人工放行（${reviewer}）：${comment}`,
      logs: [...node.logs, `[${now}] 人工关口放行（${reviewer}）：${comment}`],
      gateDecision: { action: 'approve' as const, comment, reviewer, decidedAt: now },
    });
    const hasPending = nextNodes.some(node => node.status === 'pending');
    return {
      ...run,
      status: hasPending ? 'running' : 'completed',
      currentNodeId: hasPending ? nextNodes.find(n => n.status === 'pending')?.nodeId : undefined,
      lastFeedback: undefined,
      error: undefined,
      finishedAt: hasPending ? undefined : now,
      updatedAt: now,
      nodes: nextNodes,
    };
  }

  // reject: 打回到指定前置节点返工
  if (run.reworkCount >= run.maxReworkRounds) {
    throw new Error(`已达到最大打回返工轮次（${run.maxReworkRounds} 轮），请人工接管或取消运行`);
  }
  const nodeDef = template?.nodes.find(n => n.id === gateNode.nodeId);
  const allowedTargets = nodeDef?.rejectTargetNodeIds?.length
    ? nodeDef.rejectTargetNodeIds
    : ordered.slice(0, gateIndex).map(n => n.nodeId);
  if (!allowedTargets.length) {
    throw new Error('当前关口前没有可打回的前置节点');
  }
  const targetNodeId = input.targetNodeId?.trim() || allowedTargets[0];
  const targetIndex = ordered.findIndex(node => node.nodeId === targetNodeId);
  if (targetIndex < 0 || targetIndex >= gateIndex || !allowedTargets.includes(targetNodeId)) {
    throw new Error(`打回目标节点无效：${targetNodeId}`);
  }
  const targetNode = ordered[targetIndex];
  const nextNodes = ordered.map((node, index) => {
    if (index < targetIndex) return node;
    if (index === gateIndex) {
      return {
        ...node,
        status: 'pending' as const,
        startedAt: undefined,
        finishedAt: undefined,
        durationMs: undefined,
        error: undefined,
        gateDecision: { action: 'reject' as const, comment, targetNodeId, reviewer, decidedAt: now },
        logs: [...node.logs, `[${now}] 人工关口驳回（${reviewer}）并打回至「${targetNode.nodeTitle}」：${comment}`],
      };
    }
    return {
      ...node,
      status: 'pending' as const,
      startedAt: undefined,
      finishedAt: undefined,
      durationMs: undefined,
      exitCode: undefined,
      error: undefined,
      logs: index === targetIndex
        ? [...node.logs, `[${now}] 收到「${gateNode.nodeTitle}」打回返工：${comment}`]
        : node.logs,
    };
  });
  return {
    ...run,
    status: 'running',
    currentNodeId: targetNodeId,
    reworkCount: run.reworkCount + 1,
    lastFeedback: `[来自 ${gateNode.nodeTitle} · ${reviewer}] ${comment}`,
    error: undefined,
    finishedAt: undefined,
    updatedAt: now,
    nodes: nextNodes,
  };
}

/** 从任意指定节点重跑（或重试失败节点）：保留目标节点之前的产物，重置目标及后续节点为 pending。 */
export function resetLoopRunFromNode(run: LoopRun, targetNodeId: string, now = new Date().toISOString()): LoopRun {
  if (run.status === 'running') {
    throw new Error('运行正在执行中，请先暂停后再从指定节点重跑');
  }
  const ordered = [...run.nodes].sort((a, b) => a.order - b.order);
  const targetIndex = ordered.findIndex(node => node.nodeId === targetNodeId);
  if (targetIndex < 0) throw new Error(`找不到目标节点：${targetNodeId}`);
  const nextNodes = ordered.map((node, index) => {
    if (index < targetIndex) return node;
    return {
      ...node,
      status: 'pending' as const,
      startedAt: undefined,
      finishedAt: undefined,
      durationMs: undefined,
      exitCode: undefined,
      error: undefined,
      logs: index === targetIndex
        ? [...node.logs, `[${now}] 手动触发从节点「${node.nodeTitle}」重跑`]
        : node.logs,
    };
  });
  return {
    ...run,
    status: 'running',
    currentNodeId: targetNodeId,
    error: undefined,
    finishedAt: undefined,
    updatedAt: now,
    nodes: nextNodes,
  };
}

/** 汇总所有处于 waiting_gate 的人工关口，供全局「待我确认」收件箱展示。 */
export function buildPendingLoopGates(templates: readonly LoopTemplate[], runs: readonly LoopRun[]): LoopGateItem[] {
  const templateById = new Map(templates.map(item => [item.id, item]));
  const items: LoopGateItem[] = [];
  for (const run of runs) {
    if (run.status !== 'waiting_gate') continue;
    const ordered = [...run.nodes].sort((a, b) => a.order - b.order);
    const gateIndex = ordered.findIndex(node => node.kind === 'human_gate' && node.status === 'waiting_gate');
    if (gateIndex < 0) continue;
    const gateNode = ordered[gateIndex];
    const template = templateById.get(run.templateId);
    const nodeDef = template?.nodes.find(n => n.id === gateNode.nodeId);
    const previous = ordered.slice(0, gateIndex);
    const rejectIds = nodeDef?.rejectTargetNodeIds?.length
      ? nodeDef.rejectTargetNodeIds
      : previous.map(n => n.nodeId);
    const rejectTargets = rejectIds
      .map(id => previous.find(n => n.nodeId === id))
      .filter((n): n is LoopNodeRun => Boolean(n))
      .map(n => ({ nodeId: n.nodeId, nodeTitle: n.nodeTitle }));
    items.push({
      runId: run.id,
      runTitle: run.title,
      templateName: run.templateName,
      workMode: run.workMode,
      ...(run.projectId ? { projectId: run.projectId } : {}),
      ...(run.jiraKey ? { jiraKey: run.jiraKey } : {}),
      nodeId: gateNode.nodeId,
      nodeTitle: gateNode.nodeTitle,
      nodeOrder: gateNode.order,
      waitingSince: gateNode.startedAt ?? run.updatedAt,
      checklist: nodeDef?.gateChecklist ?? [],
      previousOutputs: previous.map(n => ({
        nodeId: n.nodeId,
        nodeTitle: n.nodeTitle,
        ...(n.outputSummary ? { outputSummary: n.outputSummary } : {}),
        artifacts: n.artifacts,
      })),
      rejectTargets,
    });
  }
  return items.sort((a, b) => Date.parse(b.waitingSince) - Date.parse(a.waitingSince));
}
