import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { JiraIssue } from '../packages/domain/src';
import { jiraWikiImageAttachments, JiraInlineImagePreview, MarkdownContent, removeJiraWikiImageAttachment } from '../apps/desktop/src/renderer/MarkdownContent';
import { createInitialFormAnswers, formatInteractiveFormSubmission, parseInteractiveFollowups, parseInteractiveForm } from '../apps/desktop/src/renderer/InteractiveBlocks';
import { normalizeBadgeTone, parseRichCards } from '../apps/desktop/src/renderer/RichMediaBlocks';

test('会话 Markdown 中文链接显示可读标题并解码文件路径', () => {
  const html = renderToStaticMarkup(createElement(MarkdownContent, {
    text: '[CD-466_采集过站前端对接说明.md](D:/JG_GIT/42-%E5%B8%8C%E5%A1%94/jz.ims/Doc/%E5%BC%80%E5%8F%91%E6%96%87%E6%A1%A3/CD-466_%E9%87%87%E9%9B%86%E8%BF%87%E7%AB%99%E5%89%8D%E7%AB%AF%E5%AF%B9%E6%8E%A5%E8%AF%B4%E6%98%8E.md)',
  }));

  assert.match(html, />CD-466_采集过站前端对接说明\.md<\/a>/);
  assert.doesNotMatch(html, />[^<]*%E5%/);
  assert.match(html, /file:\/\/\/D:.*CD-466_%E9%87%87%E9%9B%86/);
});

test('Markdown 尖括号链接支持包含空格的 Windows 路径', () => {
  const html = renderToStaticMarkup(createElement(MarkdownContent, {
    text: '[接口说明](<D:/项目 文件/开发文档/接口说明.md>)',
  }));

  assert.match(html, />接口说明<\/a>/);
  assert.match(html, /file:\/\/\/D:.*%E9%A1%B9%E7%9B%AE%20%E6%96%87%E4%BB%B6/);
});

test('会话 Markdown 文件链接交由文件操作回调处理', () => {
  const html = renderToStaticMarkup(createElement(MarkdownContent, {
    text: '[物料信息管理零码开发操作手册](docs/物料信息管理零码开发操作手册.md)',
    onFilePath: () => undefined,
  }));

  assert.match(html, /<button[^>]+class="markdown-path markdown-path-link"[^>]*>物料信息管理零码开发操作手册<\/button>/);
  assert.doesNotMatch(html, /href="docs\/物料/);
});

test('Jira wiki 图片语法按附件名显示会话图片预览组件，而不泄漏为原始标记', () => {
  const issue: JiraIssue = {
    id: '123', key: 'YSG-387', summary: '合成 Jira 任务', description: '', status: '进行中', issueType: '任务',
    url: 'https://jira.example.invalid/browse/YSG-387', fetchedAt: '2026-11-20T00:00:00Z',
    attachments: [{ id: '25', name: 'image-2026-09-19-10-17-25-285.png', mimeType: 'image/png', size: 128, url: 'https://jira.example.invalid/secure/attachment/25/image.png', localImage: { sha256: 'a'.repeat(64), mimeType: 'image/png', size: 128 } }]
  };
  const markup = renderToStaticMarkup(createElement(MarkdownContent, { text: '需求图片：!image-2026-09-19-10-17-25-285.png!', jiraIssue: issue, sessionId: 'session-1' }));
  assert.match(markup, /data-jira-attachment-id="25"/);
  assert.doesNotMatch(markup, /!image-2026-09-19-10-17-25-285\.png!/);
  assert.deepEqual(jiraWikiImageAttachments('正文：!image-2026-09-19-10-17-25-285.png!\n重复：!image-2026-09-19-10-17-25-285.png!', issue), issue.attachments);
  assert.equal(removeJiraWikiImageAttachment('保留 !image-2026-09-19-10-17-25-285.png|thumbnail! 与 !other.png!', issue, '25'), '保留  与 !other.png!');
});

test('Jira 图片卡片支持点击放大并在输入区移除', () => {
  const attachment: JiraIssue['attachments'][number] = { id: '25', name: '需求截图.png', mimeType: 'image/png', size: 128, url: 'https://jira.example.invalid/image.png' };
  const markup = renderToStaticMarkup(createElement(JiraInlineImagePreview, { issueKey: 'YSG-387', attachment, sessionId: 'session-1', onRemove: () => undefined }));
  assert.match(markup, /class="conversation-image-card composer-image-card"/);
  assert.match(markup, /aria-label="放大图片 需求截图\.png"/);
  assert.match(markup, /aria-label="移除附件 需求截图\.png"/);
});

test('未关联到 Jira 图片附件的 wiki 标记保持纯文本，不加载任意图片地址', () => {
  const markup = renderToStaticMarkup(createElement(MarkdownContent, { text: '!https://example.invalid/tracker.png!' }));
  assert.match(markup, /!https:\/\/example\.invalid\/tracker\.png!/);
  assert.doesNotMatch(markup, /<img/);
});

test('jinggong-form 代码块解析、默认值初始化、提交格式化与渲染', () => {
  const rawJson = JSON.stringify({
    title: '细化管理方案',
    submitLabel: '提交，完善管理方案',
    questions: [
      { id: 'weight', label: '1. 你的体重是多少？', type: 'text', placeholder: '例如：75公斤' },
      { id: 'alcohol', label: '2. 平时喝酒吗？', type: 'single', defaultValue: '偶尔喝', options: ['从不喝', '偶尔喝', '经常喝'] },
      { id: 'focus', label: '3. 关注方向', type: 'multi', defaultValues: ['饮食'], options: ['饮食', '运动'], allowCustom: true },
    ],
  });
  const spec = parseInteractiveForm(rawJson);
  assert.ok(spec);
  const initial = createInitialFormAnswers(spec);
  assert.equal(initial.singleValues.alcohol, '偶尔喝');
  assert.deepEqual(initial.multiValues.focus, ['饮食']);
  initial.textValues.weight = '75公斤';
  initial.customValues.focus = '控制尿酸';
  const submitted = formatInteractiveFormSubmission(spec, initial);
  assert.equal(submitted, '【细化管理方案】\n1. 你的体重是多少？：75公斤\n2. 平时喝酒吗？：偶尔喝\n3. 关注方向：饮食、控制尿酸');

  const markup = renderToStaticMarkup(createElement(MarkdownContent, {
    text: `补充以下信息：\n\n\`\`\`jinggong-form\n${rawJson}\n\`\`\``,
    interactive: true,
    onInteractiveSubmit: () => true,
  }));
  assert.match(markup, /细化管理方案/);
  assert.match(markup, /提交，完善管理方案/);
  assert.match(markup, /偶尔喝/);
  assert.match(markup, /interactive-option-label">其他</);
  assert.doesNotMatch(markup, /markdown-code/);

  // 默认单选确认表单也自动提供“其他”选项，选中后可手输自定义内容
  const otherAnswers = createInitialFormAnswers(spec);
  otherAnswers.singleValues.alcohol = '__jg_other__';
  otherAnswers.customValues.alcohol = '仅重要应酬喝';
  assert.match(formatInteractiveFormSubmission(spec, otherAnswers), /2\. 平时喝酒吗？：其他：仅重要应酬喝/);

  // 显式 allowCustom: false 时不强制添加“其他”
  const noOtherSpec = parseInteractiveForm(JSON.stringify({
    questions: [{ id: 'confirm', label: '是否继续', type: 'single', options: ['是', '否'], allowCustom: false }],
  }));
  assert.ok(noOtherSpec);
  assert.equal(noOtherSpec.questions[0].allowCustom, undefined);
});

test('jinggong-followups 代码块渲染、流式未闭合占位与损坏 JSON 回退', () => {
  const rawJson = JSON.stringify({
    title: '接下来想继续哪一步？',
    items: [
      { label: '查未来 7 天天气趋势', prompt: '请继续帮我查询未来 7 天天气趋势', description: '含降水与温差变化' },
      { label: '查看穿衣与出行建议', prompt: '根据天气给出穿衣与出行建议' },
    ],
  });
  const spec = parseInteractiveFollowups(rawJson);
  assert.ok(spec);
  assert.equal(spec.items.length, 2);

  const rendered = renderToStaticMarkup(createElement(MarkdownContent, {
    text: `今天多云 22°C。\n\n\`\`\`jinggong-followups\n${rawJson}\n\`\`\``,
    interactive: true,
    onInteractiveSubmit: () => true,
  }));
  assert.match(rendered, /接下来想继续哪一步？/);
  assert.match(rendered, /查未来 7 天天气趋势/);
  assert.match(rendered, /含降水与温差变化/);

  const streaming = renderToStaticMarkup(createElement(MarkdownContent, {
    text: '今天多云 22°C。\n\n```jinggong-followups\n{"title":"未闭合',
  }));
  assert.match(streaming, /interactive-block-loading/);

  const broken = renderToStaticMarkup(createElement(MarkdownContent, {
    text: '```jinggong-followups\n{bad json}\n```',
  }));
  assert.match(broken, /markdown-code/);
});

test('jinggong-cards 图文卡片解析、渲染、流式占位与损坏 JSON 回退', () => {
  const rawJson = JSON.stringify({
    title: '痛风适合喝哪些茶？',
    items: [
      { title: '1. 绿茶', badge: '可以喝', badgeTone: 'green', imageQuery: '绿茶 茶杯', description: '嘌呤低，适量饮用即可。' },
      { title: '2. 浓茶', badge: '不建议', description: '可能影响休息。' },
    ],
  });
  const spec = parseRichCards(rawJson);
  assert.ok(spec);
  assert.equal(spec.items.length, 2);
  assert.equal(spec.items[0].badgeTone, 'green');
  assert.equal(spec.items[1].badgeTone, 'red');

  const rendered = renderToStaticMarkup(createElement(MarkdownContent, {
    text: `\`\`\`jinggong-cards\n${rawJson}\n\`\`\``,
    sessionId: 'session-1',
  }));
  assert.match(rendered, /rich-cards-block/);
  assert.match(rendered, /1\. 绿茶/);
  assert.match(rendered, /semantic-badge tone-green">可以喝/);
  assert.match(rendered, /semantic-badge tone-red">不建议/);

  const streaming = renderToStaticMarkup(createElement(MarkdownContent, {
    text: '```jinggong-cards\n{"title":"未闭合',
  }));
  assert.match(streaming, /正在生成图文卡片/);

  const broken = renderToStaticMarkup(createElement(MarkdownContent, {
    text: '```jinggong-cards\n{bad}\n```',
  }));
  assert.match(broken, /markdown-code/);
});

test('语义徽章、Callout 提示框与本地/外链 Markdown 图片安全渲染', () => {
  assert.equal(normalizeBadgeTone(undefined, '可以喝'), 'green');
  assert.equal(normalizeBadgeTone(undefined, '适量'), 'amber');
  assert.equal(normalizeBadgeTone(undefined, '禁止'), 'red');

  const html = renderToStaticMarkup(createElement(MarkdownContent, {
    text: [
      '结论：[!badge:green|可以喝] [!badge:amber|注意浓度]',
      '',
      '> [!TIP] 饮茶建议',
      '> 避免空腹喝浓茶。',
      '',
      '![趋势图](docs/chart.png)',
      '',
      '![外链图](https://example.invalid/pic.png)',
    ].join('\n'),
    sessionId: 'session-1',
  }));
  assert.match(html, /semantic-badge tone-green">可以喝/);
  assert.match(html, /semantic-badge tone-amber">注意浓度/);
  assert.match(html, /markdown-callout callout-tip/);
  assert.match(html, /饮茶建议/);
  assert.match(html, /data-local-image="docs\/chart\.png"/);
  assert.match(html, /href="https:\/\/example\.invalid\/pic\.png"/);
  assert.doesNotMatch(html, /<img[^>]+https:\/\/example\.invalid/);
});

test('加粗或斜体包裹的 Markdown 文件链接应递归渲染为可点击超链接', () => {
  const html = renderToStaticMarkup(createElement(MarkdownContent, {
    text: [
      '**[点击查看《精工 Agent 市场竞品调研与功能优化建议 V1.0》](docs/精工Agent_市场竞品调研与功能优化建议_2027-01-02.md)**',
      '',
      '*[斜体文档链接](docs/guide.md)*',
      '',
      '[**加粗文本链接**](docs/bold.md)',
    ].join('\n'),
    onFilePath: () => undefined,
  }));
  assert.match(html, /<strong><button type="button" class="markdown-path markdown-path-link"[^>]*>点击查看《精工 Agent 市场竞品调研与功能优化建议 V1\.0》<\/button><\/strong>/);
  assert.match(html, /<em><button type="button" class="markdown-path markdown-path-link"[^>]*>斜体文档链接<\/button><\/em>/);
  assert.match(html, /<button type="button" class="markdown-path markdown-path-link"[^>]*><strong>加粗文本链接<\/strong><\/button>/);
  assert.doesNotMatch(html, /\]\(docs\//);
});
