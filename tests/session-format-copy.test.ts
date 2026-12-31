import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildUserMessageClipboardPayload,
  displayUserMessageText,
  userMessageToClipboardHtml,
} from '../apps/desktop/src/renderer/utils/session-format';

test('displayUserMessageText 保留正文换行缩进并剥离尾部上传附件说明', () => {
  const raw = '第一行\n  第二行\n\t第三行\n\n【本轮上传附件；共1个】\n- a.png';
  assert.equal(displayUserMessageText(raw), '第一行\n  第二行\n\t第三行');
});

test('userMessageToClipboardHtml 转义 HTML 特殊字符并保留换行与缩进', () => {
  const html = userMessageToClipboardHtml('<script>alert("x")</script>\n  缩进\n\tTab');
  assert.equal(
    html,
    '<div style="white-space:pre-wrap;">&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;<br>&nbsp;&nbsp;缩进<br>&nbsp;&nbsp;&nbsp;&nbsp;Tab</div>',
  );
});

test('buildUserMessageClipboardPayload 在无 Markdown 节点时返回原文与格式 HTML', () => {
  const raw = '## 标题\n- 条目 1\n- 条目 2\n\n【本轮上传附件】\n- doc.pdf';
  const payload = buildUserMessageClipboardPayload(raw, null);
  assert.equal(payload.text, '## 标题\n- 条目 1\n- 条目 2');
  assert.equal(
    payload.html,
    '<div style="white-space:pre-wrap;">## 标题<br>- 条目 1<br>- 条目 2</div>',
  );
});

test('buildUserMessageClipboardPayload 在有 Markdown 节点时剥离内部 button 并返回渲染 HTML', () => {
  let removed = false;
  const fakeClone = {
    innerHTML: '<p><strong>重点</strong>内容</p><pre><code>const a = 1;</code></pre>',
    querySelectorAll(selector: string) {
      assert.equal(selector, 'button');
      return [{ remove() { removed = true; } }];
    },
  };
  const fakeMarkdownEl = {
    cloneNode(deep: boolean) {
      assert.equal(deep, true);
      return fakeClone;
    },
  };
  const fakeMessageEl = {
    querySelector(selector: string) {
      return selector === '.markdown-content' ? fakeMarkdownEl : null;
    },
  } as unknown as Element;

  const payload = buildUserMessageClipboardPayload('**重点**内容\n\n【本轮上传附件】\n- x.txt', fakeMessageEl);
  assert.equal(removed, true);
  assert.equal(payload.text, '**重点**内容');
  assert.equal(payload.html, '<p><strong>重点</strong>内容</p><pre><code>const a = 1;</code></pre>');
});
