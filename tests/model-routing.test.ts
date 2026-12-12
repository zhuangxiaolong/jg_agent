import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyModelRouteTask, resolveModelRoute } from '../packages/agent-runtime/src';
import { DEFAULT_MODEL_ROUTING_POLICY, type ModelRoutingPolicy, type ProviderProfile } from '../packages/domain/src';

const providers: ProviderProfile[] = [
  { id: 'p-fast', name: '快速模型', baseUrl: 'https://fast.example.com', models: ['gpt-5-mini'], hasKey: true },
  { id: 'p-pro', name: '深度模型', baseUrl: 'https://pro.example.com', models: ['gpt-5', 'claude-sonnet-4'], hasKey: true },
];

test('classifyModelRouteTask 确定性分类覆盖全部 6 类任务', () => {
  assert.equal(classifyModelRouteTask({ prompt: '查看改动', entrySource: 'code_review' }).taskType, 'code_review');
  assert.equal(classifyModelRouteTask({ prompt: '分析日志', estimatedContextChars: 45000 }).taskType, 'long_context');
  assert.equal(classifyModelRouteTask({ prompt: '分析日志', attachmentsCount: 4 }).taskType, 'long_context');
  assert.equal(classifyModelRouteTask({ prompt: '给我输出下一代架构优化方案' }).taskType, 'architecture');
  assert.equal(classifyModelRouteTask({ prompt: '生成一份项目周报和PRD文档' }).taskType, 'document');
  assert.equal(classifyModelRouteTask({ prompt: '修复过站空指针报错' }).taskType, 'code_change');
  assert.equal(classifyModelRouteTask({ prompt: '你好，今天天气怎么样' }).taskType, 'simple_question');
});

test('resolveModelRoute 支持自动路由命中、手动锁定覆盖与不可用模型回退', () => {
  const policy: ModelRoutingPolicy = {
    ...DEFAULT_MODEL_ROUTING_POLICY,
    enabled: true,
    rules: DEFAULT_MODEL_ROUTING_POLICY.rules.map(rule =>
      rule.taskType === 'architecture'
        ? { ...rule, enabled: true, providerId: 'p-pro', modelId: 'gpt-5', runtimeKind: 'codex' }
        : rule.taskType === 'simple_question'
          ? { ...rule, enabled: true, providerId: 'p-fast', modelId: 'missing-model' }
          : rule,
    ),
  };
  const fallback = { runtimeKind: 'codex' as const, providerId: 'p-fast', modelId: 'gpt-5-mini' };

  // 自动模式命中
  const hit = resolveModelRoute({ policy, routingMode: 'auto', taskType: 'architecture', providers, fallback });
  assert.equal(hit.routed, true);
  assert.equal(hit.providerId, 'p-pro');
  assert.equal(hit.modelId, 'gpt-5');

  // 手动锁定不触发路由
  const manual = resolveModelRoute({ policy, routingMode: 'manual', taskType: 'architecture', providers, fallback });
  assert.equal(manual.routed, false);
  assert.equal(manual.modelId, 'gpt-5-mini');

  // 目标模型不可用时安全回退
  const dropped = resolveModelRoute({ policy, routingMode: 'auto', taskType: 'simple_question', providers, fallback });
  assert.equal(dropped.routed, false);
  assert.equal(dropped.modelId, 'gpt-5-mini');
  assert.ok(dropped.reason.includes('不可用'));
});
