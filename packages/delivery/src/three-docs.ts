export type RequirementFitTier = 'standard_70' | 'config_20' | 'custom_10';

export interface UnifiedRequirementItem {
  id: string;
  title: string;
  rawText: string;
  tier: RequirementFitTier;
  tierLabel: string;
  rationale: string;
  needsChangeOrder: boolean;
}

export interface ThreeDocsBundle {
  projectName: string;
  surveyDate: string;
  requirements: UnifiedRequirementItem[];
  surveyRecordMarkdown: string;
  meetingMinutesMarkdown: string;
  blueprintDraftMarkdown: string;
  changeOrderWarningMarkdown?: string;
}

const CUSTOM_HINTS = /(?:定制|二开|重写|全新模块|新增接口|对接.*(?:ERP|SAP|MES|WMS|SCADA|AGV|WCS|立库)|非标|特殊算法|客户专属|私有协议)/i;
const CONFIG_HINTS = /(?:配置|报表|看板|打印模板|标签|字段|校验规则|审批流|字典|参数|提醒|预警|界面文案|权限)/i;

function classifyTier(text: string): { tier: RequirementFitTier; label: string; rationale: string } {
  const CONFIG_MATCH = /(?:配置|报表|看板|打印模板|标签|字段|校验规则|审批流|字典|参数|提醒|预警|界面文案|权限)/i;
  if (CUSTOM_HINTS.test(text) && !CONFIG_MATCH.test(text)) {
    return {
      tier: 'custom_10',
      label: '10% 定制化',
      rationale: '命中非标/二开/跨系统集成关键词，须走变更评估与客户确认单（严禁口头需求直接开发）。',
    };
  }
  if (CONFIG_HINTS.test(text)) {
    return {
      tier: 'config_20',
      label: '20% 配置化',
      rationale: '可通过系统参数、模板、字段或权限配置实现，无需修改核心主干代码。',
    };
  }
  return {
    tier: 'standard_70',
    label: '70% 标准化',
    rationale: '优先匹配精工标准 MES/WMS/SRM 功能与操作手册流程。',
  };
}

function splitNotesToItems(notes: string): string[] {
  return notes
    .split(/\r?\n/)
    .map(line => line.replace(/^\s*(?:[-*•]|\d+[.、)])\s*/, '').trim())
    .filter(line => line.length >= 4);
}

/**
 * “一源三档”调研文档生成引擎（对齐第二战区 2027 规划）：
 * 从同一份现场调研笔记提取共用 `REQ-001` 编号的需求项，自动按 70%/20%/10% 分级，
 * 一次性生成《调研记录》《会议纪要》《蓝图初稿》三份同源文档及定制项变更警示。
 */
export function generateThreeDocsFromSurvey(input: {
  projectName: string;
  surveyDate: string;
  attendees?: string[];
  rawNotes: string;
  prefix?: string;
}): ThreeDocsBundle {
  const prefix = (input.prefix?.trim() || 'REQ').toUpperCase();
  const lines = splitNotesToItems(input.rawNotes);
  const requirements: UnifiedRequirementItem[] = lines.map((line, index) => {
    const id = `${prefix}-${String(index + 1).padStart(3, '0')}`;
    const fit = classifyTier(line);
    return {
      id,
      title: line.slice(0, 36),
      rawText: line,
      tier: fit.tier,
      tierLabel: fit.label,
      rationale: fit.rationale,
      needsChangeOrder: fit.tier === 'custom_10',
    };
  });

  const stats = {
    standard: requirements.filter(r => r.tier === 'standard_70').length,
    config: requirements.filter(r => r.tier === 'config_20').length,
    custom: requirements.filter(r => r.tier === 'custom_10').length,
  };

  const reqTable = [
    '| 需求编号 | 需求描述 | 交付分级 | 判定依据 | 变更单 |',
    '| :--- | :--- | :--- | :--- | :--- |',
    ...(requirements.length
      ? requirements.map(r => `| \`${r.id}\` | ${r.rawText.replace(/\|/g, '\\|')} | ${r.tierLabel} | ${r.rationale} | ${r.needsChangeOrder ? '需确认单' : '免'} |`)
      : ['| — | 暂无有效需求条目 | — | — | — |']),
  ].join('\n');

  const surveyRecordMarkdown = [
    `# 现场调研记录：${input.projectName}`,
    '',
    `- **调研日期**：${input.surveyDate}`,
    `- **参与人员**：${input.attendees?.length ? input.attendees.join('、') : '待补充'}`,
    `- **分级统计**：共 ${requirements.length} 项（70% 标准化 ${stats.standard} / 20% 配置化 ${stats.config} / 10% 定制化 ${stats.custom}）`,
    '',
    '## 一、调研需求清单（统一编号）',
    '',
    reqTable,
    '',
  ].join('\n');

  const meetingMinutesMarkdown = [
    `# 调研会议纪要：${input.projectName}`,
    '',
    `- **日期**：${input.surveyDate}`,
    `- **参会人**：${input.attendees?.length ? input.attendees.join('、') : '待补充'}`,
    '',
    '## 一、共识与待办（关联统一需求编号）',
    '',
    ...requirements.map(r => `- **\`${r.id}\`（${r.tierLabel}）**：${r.rawText} — *待责任人/节点确认*`),
    '',
    '## 二、管理红线提醒',
    '',
    '- 严禁口头需求直接进入开发；凡标注“10% 定制化”的需求必须先出具变更影响评估与确认单并由双方签字。',
    '',
  ].join('\n');

  const blueprintDraftMarkdown = [
    `# 蓝图设计初稿：${input.projectName}`,
    '',
    `- **基线日期**：${input.surveyDate}`,
    `- **标准/配置/定制比例**：${stats.standard} / ${stats.config} / ${stats.custom}`,
    '',
    '## 一、标准业务流程覆盖（70% 标准化）',
    ...(requirements.filter(r => r.tier === 'standard_70').map(r => `- \`${r.id}\` ${r.rawText}`) || []),
    '',
    '## 二、配置与模板项（20% 配置化）',
    ...(requirements.filter(r => r.tier === 'config_20').map(r => `- \`${r.id}\` ${r.rawText}`) || []),
    '',
    '## 三、定制开发与集成边界（10% 定制化）',
    ...(requirements.filter(r => r.tier === 'custom_10').map(r => `- \`${r.id}\` ${r.rawText}（**需客户签署变更确认单**）`) || []),
    '',
  ].join('\n');

  const customItems = requirements.filter(r => r.needsChangeOrder);
  const changeOrderWarningMarkdown = customItems.length
    ? [
        `# 定制化需求变更警示（共 ${customItems.length} 项）`,
        '',
        ...customItems.map(r => `- \`${r.id}\`：${r.rawText}`),
        '',
        '> 请在进入开发前补齐工期/人天/费用评估并完成客户签字确认。',
      ].join('\n')
    : undefined;

  return {
    projectName: input.projectName,
    surveyDate: input.surveyDate,
    requirements,
    surveyRecordMarkdown,
    meetingMinutesMarkdown,
    blueprintDraftMarkdown,
    ...(changeOrderWarningMarkdown ? { changeOrderWarningMarkdown } : {}),
  };
}
