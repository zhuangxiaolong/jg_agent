import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ConversationAttachment, Session } from '../packages/domain/src';
import { ConversationAttachmentStore, isBlockedWindowsOpenExtension, isMarkdownAttachmentName } from '../apps/desktop/src/main/conversation-attachments';
import { ConversationFilePreview, attachmentTypeLabel } from '../apps/desktop/src/renderer/ConversationFilePreview';

test('会话文件附件卡片渲染为可点击按钮并识别 MD/Word/PPT/Excel 类型', () => {
  const cases: Array<{ name: string; expectedLabel: string }> = [
    { name: '架构说明.md', expectedLabel: 'Markdown 文档' },
    { name: '需求规格书.docx', expectedLabel: 'Word 文档' },
    { name: '季度汇报.pptx', expectedLabel: 'PPT 演示文稿' },
    { name: '成本测算表.xlsx', expectedLabel: 'Excel 表格' },
  ];
  for (const item of cases) {
    const attachment: ConversationAttachment = {
      id: '11111111-1111-4111-8111-111111111111',
      name: item.name,
      mimeType: 'application/octet-stream',
      size: 2048,
      kind: 'file',
    };
    assert.equal(attachmentTypeLabel(attachment), item.expectedLabel);
    const markup = renderToStaticMarkup(createElement(ConversationFilePreview, { attachment, onOpen: () => undefined, onContextMenu: () => undefined }));
    assert.match(markup, /^<button type="button" class="conversation-file-card"/);
    assert.match(markup, new RegExp(`aria-label="查看附件 ${item.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
    assert.match(markup, new RegExp(item.expectedLabel));
  }
});

test('ConversationAttachmentStore 支持图片与文档解析、MD 预览、安全打开副本与可执行拦截', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'jg-conv-att-'));
  try {
    const sessionId = '22222222-2222-4222-8222-222222222222';
    const mdId = '33333333-3333-4333-8333-333333333333';
    const docxId = '44444444-4444-4444-8444-444444444444';
    const imgId = '55555555-5555-4555-8555-555555555555';
    const batId = '66666666-6666-4666-8666-666666666666';

    const sessionDir = path.join(root, 'attachments', 'conversation', sessionId);
    await mkdir(sessionDir, { recursive: true });

    const mdBytes = Buffer.from('# 标题\n\n正文内容', 'utf8');
    const docxBytes = Buffer.from('PK-mock-docx', 'utf8');
    const imgBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const batBytes = Buffer.from('@echo off', 'utf8');

    await writeFile(path.join(sessionDir, `${mdId}.md`), mdBytes);
    await writeFile(path.join(sessionDir, `${docxId}.docx`), docxBytes);
    await writeFile(path.join(sessionDir, `${imgId}.png`), imgBytes);
    await writeFile(path.join(sessionDir, `${batId}.bat`), batBytes);

    const attachments: ConversationAttachment[] = [
      { id: mdId, name: '方案说明.md', mimeType: 'application/octet-stream', size: mdBytes.byteLength, kind: 'file' },
      { id: docxId, name: '交付方案.docx', mimeType: 'application/octet-stream', size: docxBytes.byteLength, kind: 'file' },
      { id: imgId, name: '现场截图.png', mimeType: 'image/png', size: imgBytes.byteLength, kind: 'image' },
      { id: batId, name: 'script.bat', mimeType: 'application/octet-stream', size: batBytes.byteLength, kind: 'file' },
    ];

    const session = { id: sessionId } as Session;
    const store = {
      events: () => [{ id: 'evt-1', type: 'user', text: '测试', createdAt: new Date().toISOString(), attachments }],
    } as unknown as ConstructorParameters<typeof ConversationAttachmentStore>[1] extends () => infer T ? T : never;

    const attachmentStore = new ConversationAttachmentStore(root, () => store, () => session);

    // 1. Markdown 预览
    assert.equal(isMarkdownAttachmentName('方案说明.md'), true);
    const mdPreview = await attachmentStore.readAttachmentPreview(sessionId, mdId);
    assert.equal(mdPreview.kind, 'markdown');
    assert.equal(mdPreview.name, '方案说明.md');
    assert.equal(mdPreview.content, '# 标题\n\n正文内容');
    assert.equal(mdPreview.truncated, false);

    // 2. Office 二进制文件不支持文本预览，但支持按原文件名生成打开副本
    await assert.rejects(() => attachmentStore.readAttachmentPreview(sessionId, docxId), /不支持内置文本预览/);
    const preparedDocx = await attachmentStore.prepareOpenFilePath(sessionId, docxId);
    assert.equal(path.basename(preparedDocx.filePath), '交付方案.docx');
    assert.equal(await readFile(preparedDocx.filePath, 'utf8'), 'PK-mock-docx');

    // 3. 图片附件也可通过 resolveAttachmentFile / prepareOpenFilePath 定位和打开
    const resolvedImg = await attachmentStore.resolveAttachmentFile(sessionId, imgId);
    assert.equal(resolvedImg.attachment.name, '现场截图.png');
    const preparedImg = await attachmentStore.prepareOpenFilePath(sessionId, imgId);
    assert.equal(path.basename(preparedImg.filePath), '现场截图.png');

    // 4. Windows 下拦截可执行脚本打开
    if (process.platform === 'win32') {
      assert.equal(isBlockedWindowsOpenExtension('script.bat'), true);
      await assert.rejects(() => attachmentStore.prepareOpenFilePath(sessionId, batId), /请在资源管理器中定位后处理/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
