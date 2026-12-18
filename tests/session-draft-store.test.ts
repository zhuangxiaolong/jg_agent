import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionDraftStore } from '../apps/desktop/src/renderer/state/session-draft-store';

test('SessionDraftStore 按会话隔离草稿并仅在内容变化时通知订阅者', () => {
  const store = new SessionDraftStore();
  let calls = 0;
  const unsubscribe = store.subscribe(() => { calls += 1; });

  assert.deepEqual(store.getDraft('s1'), { prompt: '', attachments: [] });
  store.setPrompt('s1', '测试输入');
  assert.equal(store.getDraft('s1').prompt, '测试输入');
  assert.equal(store.getDraft('s2').prompt, '');
  assert.equal(calls, 1);

  // 相同内容不重复触发渲染通知
  store.setPrompt('s1', '测试输入');
  assert.equal(calls, 1);

  store.updateDraft('s1', current => ({ ...current, prompt: `${current.prompt}！` }));
  assert.equal(store.getDraft('s1').prompt, '测试输入！');
  assert.equal(calls, 2);

  store.deleteDraft('s1');
  assert.deepEqual(store.getDraft('s1'), { prompt: '', attachments: [] });
  assert.equal(calls, 3);

  unsubscribe();
  store.setPrompt('s2', '退订后不通知');
  assert.equal(calls, 3);
});
