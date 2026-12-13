import test from 'node:test';
import assert from 'node:assert/strict';
import { ACTIVE_RUNTIME_KINDS, getRuntimeCapabilities, RUNTIME_CAPABILITIES } from '../packages/domain/src';
import { createRuntimeManager } from '../packages/agent-runtime/src';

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
  assert.equal(RUNTIME_CAPABILITIES.codex.steerTurn, true);
  assert.equal(RUNTIME_CAPABILITIES.claude_agent_sdk.pluginSupport, 'skill_tools');
  assert.equal(RUNTIME_CAPABILITIES.antigravity_cli.structuredToolEvents, false);
  // 退役兼容 jinggong 仍返回安全能力声明
  assert.equal(getRuntimeCapabilities('jinggong').kind, 'jinggong');
});
