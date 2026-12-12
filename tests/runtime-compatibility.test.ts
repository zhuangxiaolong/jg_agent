import test from 'node:test';
import assert from 'node:assert/strict';
import { isClaudeModel, resolveModelRuntime } from '../packages/domain/src/runtime-compatibility';

test('模型按标识或目录显示名推断默认 Runtime', () => {
  assert.equal(resolveModelRuntime(undefined, 'claude-opus-5-5'), 'claude_agent_sdk');
  assert.equal(resolveModelRuntime({ modelCatalog: [{ id: 'model-42', name: 'Claude Opus 5.5' }] }, 'model-42'), 'claude_agent_sdk');
  assert.equal(resolveModelRuntime({ modelCatalog: [{ id: 'model-42', name: 'Gemini Pro' }] }, 'model-42'), 'antigravity_sdk');
  assert.equal(resolveModelRuntime(undefined, 'custom-4.7'), 'codex');
  assert.equal(resolveModelRuntime(undefined, 'ordinary-model'), 'codex');
});

test('Claude 模型按 ID 或目录显示名识别', () => {
  assert.equal(isClaudeModel({ modelCatalog: [] }, 'claude-opus-5-5'), true);
  assert.equal(isClaudeModel({ modelCatalog: [{ id: 'model-42', name: 'Claude Opus 5.5' }] }, 'model-42'), true);
  assert.equal(isClaudeModel({ modelCatalog: [{ id: 'model-42', name: 'Opus Chat' }] }, 'model-42'), false);
});
