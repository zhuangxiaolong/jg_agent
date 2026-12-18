import test from 'node:test';
import assert from 'node:assert/strict';
import { ACTIVE_RUNTIME_KINDS, getRuntimeCapabilities, RUNTIME_CAPABILITIES } from '../packages/domain/src';
import { runtimeCapabilityMatrix } from '../packages/agent-orchestrator/src/runtime-capabilities';
import { createRuntimeManager } from '../packages/agent-runtime/src';
import { buildExpertCollaborationGuidance } from '../packages/expert-engine/src';

test('RUNTIME_CAPABILITIES 完整覆盖全部 ACTIVE_RUNTIME_KINDS 且与 RuntimeManager.capabilities 一致', () => {
  const manager = createRuntimeManager();
  for (const kind of ACTIVE_RUNTIME_KINDS) {
    const cap = RUNTIME_CAPABILITIES[kind];
    assert.ok(cap, `缺少 ${kind} 的能力矩阵定义`);
    assert.equal(cap.kind, kind);
    assert.deepEqual(getRuntimeCapabilities(kind), cap);
    assert.deepEqual(manager.capabilities(kind), cap);
  }
  assert.equal(RUNTIME_CAPABILITIES.codex.processReuse, true);
  assert.equal(RUNTIME_CAPABILITIES.codex.nativeMultiAgent, true);
  assert.equal(RUNTIME_CAPABILITIES.antigravity_sdk.processReuse, true);
  assert.equal(RUNTIME_CAPABILITIES.antigravity_sdk.nativeMultiAgent, true);
  assert.equal(RUNTIME_CAPABILITIES.claude_agent_sdk.nativeMultiAgent, true);
  assert.equal(RUNTIME_CAPABILITIES.codex.steerTurn, true);
  assert.equal(RUNTIME_CAPABILITIES.claude_agent_sdk.pluginSupport, 'skill_tools');
  assert.equal(RUNTIME_CAPABILITIES.antigravity_sdk.pluginSupport, 'skill_tools');
  assert.equal(RUNTIME_CAPABILITIES.antigravity_cli.structuredToolEvents, false);
  // 退役兼容 jinggong 仍返回安全能力声明
  assert.equal(getRuntimeCapabilities('jinggong').kind, 'jinggong');
});

test('runtimeCapabilityMatrix 为三大原生运行时声明 native_subagents 支持并在受控模式关闭', () => {
  assert.equal(runtimeCapabilityMatrix('codex', 'native').native_subagents.supported, true);
  assert.equal(runtimeCapabilityMatrix('claude_agent_sdk', 'native').native_subagents.supported, true);
  assert.equal(runtimeCapabilityMatrix('antigravity_sdk', 'native').native_subagents.supported, true);
  assert.equal(runtimeCapabilityMatrix('codex', 'controlled_analysis').native_subagents.supported, false);
  assert.equal(runtimeCapabilityMatrix('claude_agent_sdk', 'controlled_analysis').native_subagents.supported, false);
  assert.equal(runtimeCapabilityMatrix('antigravity_sdk', 'controlled_analysis').native_subagents.supported, false);
  assert.equal(runtimeCapabilityMatrix('jinggong', 'native').native_subagents.supported, false);
});

test('buildExpertCollaborationGuidance 为三大原生运行时输出对应多 Agent 引擎标识', () => {
  const empty = { router: undefined, profile: undefined, scope: [], reason: '', workflowId: '', steps: [] };
  assert.match(buildExpertCollaborationGuidance(empty, 'native', true, 'codex'), /Codex 原生 Multi-Agent/);
  assert.match(buildExpertCollaborationGuidance(empty, 'native', true, 'claude_agent_sdk'), /Claude 原生 Subagents/);
  assert.match(buildExpertCollaborationGuidance(empty, 'native', true, 'antigravity_sdk'), /Antigravity 原生 Subagents/);
});
