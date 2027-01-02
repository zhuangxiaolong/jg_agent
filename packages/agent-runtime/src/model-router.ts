import type { ModelRouteTaskType, ModelRoutingPolicy, ProviderProfile, RuntimeKind } from '../../domain/src';

export type ModelRouteEntrySource = 'chat' | 'jira_requirement' | 'jira_bugfix' | 'code_review' | 'diagnostics';

export type ModelRouteComplexityHint = 'fast' | 'balanced' | 'deep';

export interface ModelRouteClassification {
  taskType: ModelRouteTaskType;
  complexityHint: ModelRouteComplexityHint;
  reason: string;
}

export interface ModelRouteFallback {
  runtimeKind: RuntimeKind;
  providerId: string;
  modelId: string;
}

export interface ModelRouteResolution {
  routed: boolean;
  taskType: ModelRouteTaskType;
  runtimeKind: RuntimeKind;
  providerId: string;
  modelId: string;
  reason: string;
}

/** 本地确定性任务分类器（零模型调用开销，< 1ms）。 */
export function classifyModelRouteTask(input: {
  prompt: string;
  attachmentsCount?: number;
  estimatedContextChars?: number;
  entrySource?: ModelRouteEntrySource;
}): ModelRouteClassification {
  const text = input.prompt.trim();
  const attachments = input.attachmentsCount ?? 0;
  const contextChars = input.estimatedContextChars ?? text.length;

  if (input.entrySource === 'code_review') {
    return { taskType: 'code_review', complexityHint: 'deep', reason: '来自代码审查入口，归类为 code_review' };
  }
  if (contextChars >= 40000 || attachments >= 4) {
    return { taskType: 'long_context', complexityHint: 'deep', reason: `上下文长度(${contextChars})或附件数(${attachments})达到长上下文阈值` };
  }
  if (
    input.entrySource === 'jira_requirement'
    || /(?:架构|技术方案|重构|全链路|系统设计|模块拆分|优化方向|演进方案|死锁|并发冲突|事务边界|根因排查|architecture|refactor|deadlock|root\s*cause)/i.test(text)
  ) {
    return { taskType: 'architecture', complexityHint: 'deep', reason: '命中架构/方案/重构/复杂并发根因关键词或需求入口，归类为 architecture' };
  }
  if (/(?:文档|手册|周报|日报|PRD|需求文档|说明书|markdown|汇报|总结报告)/i.test(text)) {
    return { taskType: 'document', complexityHint: 'balanced', reason: '命中文档/手册/报告生成关键词，归类为 document' };
  }
  if (
    /(?:定位|查找|搜索|哪里定义|在哪|提交信息|commit\s*message|日志初筛|摘要|解释一下|是什么|为什么报错)/i.test(text)
    && !/(?:修改|修复|实现|新增接口|改造|编写|补丁|refactor)/i.test(text)
  ) {
    return { taskType: 'simple_question', complexityHint: 'fast', reason: '命中轻量定位/摘要/解释/提交信息等快轨关键词，归类为 simple_question' };
  }
  if (
    input.entrySource === 'jira_bugfix'
    || /(?:修改|修复|实现|新增接口|改造|编写|补丁|报错|异常|bug|fix|implement)/i.test(text)
  ) {
    return { taskType: 'code_change', complexityHint: 'balanced', reason: '命中代码修改/修复/实现关键词或缺陷入口，归类为 code_change' };
  }
  return { taskType: 'simple_question', complexityHint: 'fast', reason: '未命中复杂任务规则，默认归类为 simple_question' };
}

/** 根据策略与可用 Provider 解析本轮模型路由；手动锁定或规则不可用时安全回退。 */
export function resolveModelRoute(input: {
  policy: ModelRoutingPolicy;
  routingMode?: 'auto' | 'manual';
  taskType: ModelRouteTaskType;
  providers: ProviderProfile[];
  fallback: ModelRouteFallback;
}): ModelRouteResolution {
  const { policy, routingMode, taskType, providers, fallback } = input;
  if (routingMode === 'manual') {
    return { routed: false, taskType, ...fallback, reason: '会话已手动锁定模型，跳过自动路由' };
  }
  const policyEnabled = policy.enabled ?? policy.rules.length > 0;
  if (!policyEnabled || routingMode !== 'auto') {
    return { routed: false, taskType, ...fallback, reason: '未开启自动任务路由，使用会话默认模型' };
  }
  const rule = policy.rules.find(item => item.taskType === taskType && item.enabled !== false);
  if (!rule || !rule.providerId || !rule.modelId) {
    return { routed: false, taskType, ...fallback, reason: `任务类型 ${taskType} 未配置启用路由规则，回退会话默认模型` };
  }
  const provider = providers.find(item => item.id === rule.providerId);
  if (!provider || !provider.models.includes(rule.modelId)) {
    return {
      routed: false,
      taskType,
      ...fallback,
      reason: `路由规则指向的模型(${rule.modelId})在当前 Provider 中不可用，已回退默认模型`,
    };
  }
  return {
    routed: true,
    taskType,
    runtimeKind: rule.runtimeKind ?? fallback.runtimeKind,
    providerId: provider.id,
    modelId: rule.modelId,
    reason: `自动路由命中 ${taskType} -> ${provider.name}/${rule.modelId}`,
  };
}
