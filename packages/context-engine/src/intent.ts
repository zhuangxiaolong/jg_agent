import { isNoiseTerm, normalizeText } from './tokenizer';

export type ContextIntent =
  | 'continuation'
  | 'public_research'
  | 'business_manual'
  | 'code_dev'
  | 'diagnostic';

export interface ContextIntentDecision {
  intent: ContextIntent;
  reason: string;
  /** 本轮是否允许检索操作手册（支持返回 0 条手册）。 */
  allowOperationManual: boolean;
  /** 续办指令是否直接继承上一轮检索结果。 */
  inheritPrevious: boolean;
  /** 手册最小有效词项命中门槛（避免单泛词误召回）。 */
  minManualMatches: number;
}

const CONTINUATION_PATTERNS = [
  /^(继续|接着|再继续|往下|继续做|继续吧|继续工作|继续执行|继续推进|继续完善|继续处理|继续优化|接着做|接着来|接着处理)[。！!，,\s]*$/i,
  /^(输出|生成|导出|保存|整理成|写成|转成|做成)(一下)?\s*(?:md|markdown)?\s*(?:文档|报告|表格|excel|ppt|word|总结|摘要|清单|md|markdown)[。！!，,\s]*$/i,
  /^(可以|好的|好|行|ok|嗯|没问题)[，,\s]*(继续|开始|输出|生成|执行|推进|做吧|搞吧)[。！!，,\s]*$/i,
];

const PUBLIC_RESEARCH_PATTERNS = [
  /(市场|竞品|行业|类似.*(工具|产品|平台|agent)|有没有类似|对比.*竞品|调研|开源|github|替代品|商业化|定价)/i,
];

const DIAGNOSTIC_PATTERNS = [
  /(报错|异常|失败|崩溃|超时|锁表|慢\s*sql|空指针|null|exception|error|traceback|stack\s*trace|500|404|403|未收到|没收到|回传|卡住|数据不一致|差异|故障|排查|诊断|日志)/i,
  /\b[A-Z]{2,6}[-_]\d{2,6}\b/,
];

const MANUAL_DOMAIN_PATTERNS = [
  /(pda|操作手册|手册|步骤|怎么操作|如何操作|界面|菜单|按钮|捡料|拣料|复核|出库|入库|上架|下架|移库|盘点|调拨|收货|发货|质检|来料|退料|补料|发料|报工|过站|条码|扫描|扫码|标签|打印|电子料架|库位|批次|sn|装箱|拆箱|并箱|绑定|解绑|工单)/i,
];

const CODE_DEV_PATTERNS = [
  /(代码|源码|函数|方法|接口|api|类|模块|组件|重构|提交|commit|git|pr|分支|编译|打包|回归|单元测试|eslint|tsconfig|sql|表结构|字段|枚举|控制器|service|repository|dto|路由|前端|后端|jira|缺陷|需求|修复|bug)/i,
  /[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z0-9_]+/,
  /\b[A-Z][a-z]+[A-Z][A-Za-z0-9]*\b/,
  /\b[A-Z]{2,}_[A-Z0-9_]+\b/,
];

const EXPLICIT_MANUAL_MENTION = /(操作手册|手册|sop|操作指南|使用说明|作业指导)/i;

/**
 * 识别当前提问的检索意图，用于决定是否允许召回操作手册及是否继承上一轮上下文。
 */
export function classifyContextIntent(rawText: string, hasPrevious = false): ContextIntentDecision {
  const text = rawText.trim();
  const normalized = normalizeText(text);

  if (CONTINUATION_PATTERNS.some(pattern => pattern.test(text))) {
    return {
      intent: 'continuation',
      reason: '识别为续办或格式输出指令',
      allowOperationManual: false,
      inheritPrevious: hasPrevious,
      minManualMatches: 2,
    };
  }

  // 用户显式提到手册/SOP时，始终允许手册检索
  if (EXPLICIT_MANUAL_MENTION.test(text)) {
    return {
      intent: 'business_manual',
      reason: '用户显式指定查询操作手册',
      allowOperationManual: true,
      inheritPrevious: false,
      minManualMatches: 1,
    };
  }

  const isPublicResearch = PUBLIC_RESEARCH_PATTERNS.some(pattern => pattern.test(text));
  const isManualDomain = MANUAL_DOMAIN_PATTERNS.some(pattern => pattern.test(normalized));
  const isDiagnostic = DIAGNOSTIC_PATTERNS.some(pattern => pattern.test(text));
  const isCodeDev = CODE_DEV_PATTERNS.some(pattern => pattern.test(text));

  if (isPublicResearch && !isManualDomain) {
    return {
      intent: 'public_research',
      reason: '识别为市场竞品或公开信息查询，跳过操作手册召回',
      allowOperationManual: false,
      inheritPrevious: false,
      minManualMatches: 2,
    };
  }

  if (isDiagnostic) {
    return {
      intent: 'diagnostic',
      reason: '识别为故障诊断或异常排查，优先代码/字典/案例，手册需明确业务命中',
      allowOperationManual: isManualDomain,
      inheritPrevious: false,
      minManualMatches: isManualDomain ? 1 : 2,
    };
  }

  if (isManualDomain && !isCodeDev) {
    return {
      intent: 'business_manual',
      reason: '识别为业务操作手册问答',
      allowOperationManual: true,
      inheritPrevious: false,
      minManualMatches: 1,
    };
  }

  if (isCodeDev) {
    return {
      intent: 'code_dev',
      reason: '识别为源码开发或接口需求任务',
      allowOperationManual: isManualDomain,
      inheritPrevious: false,
      minManualMatches: isManualDomain ? 1 : 2,
    };
  }

  // 默认普通问答：允许仅在强相关（非泛词且至少匹配 2 个有效词项）时召回手册，否则返回 0 条手册
  return {
    intent: 'business_manual',
    reason: '默认问答：需满足强相关性门槛才召回操作手册',
    allowOperationManual: true,
    inheritPrevious: false,
    minManualMatches: 2,
  };
}

/** 过滤操作手册词项中的停用词和碎片化噪声词。 */
export function filterManualTerms(terms: string[]): string[] {
  const seen = new Set<string>();
  const filtered: string[] = [];
  for (const term of terms) {
    const clean = normalizeText(term).trim();
    if (!clean || isNoiseTerm(clean) || seen.has(clean)) continue;
    seen.add(clean);
    filtered.push(clean);
  }
  return filtered;
}
