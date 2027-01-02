import assert from 'node:assert/strict';
import test from 'node:test';
import { isDefaultAppFilePath, isInlineFilePath, projectRelativeMessagePath } from '../apps/desktop/src/renderer/utils/message-file-links';

test('isDefaultAppFilePath matches office, markdown, pdf, image, archive, html, and output files', () => {
  for (const file of [
    '报告.doc',
    'D:\\文档\\方案 2026.docx',
    '台账.xls',
    'docs/预算测算.xlsx',
    '明细.xlsm',
    'export.csv',
    '汇报.ppt',
    'slides/年度规划.pptx',
    '合同.pdf',
    'README.md',
    '说明.markdown',
    '截图.png',
    'photo.jpg',
    'photo.jpeg',
    'anim.gif',
    'banner.webp',
    'diagram.svg',
    'scan.tiff',
    'YSG_MES5_API.zip',
    '../../publish/YSG_MES5_WorkAccounting_PC/YSG_MES5_API.zip',
    'backup.7z',
    'archive.rar',
    'bundle.tar.gz',
    'deliverables/产品分析.html',
    'index.htm',
    'upgrade.sql',
    'SHA256SUMS.txt',
    'result.json',
    'config.xml',
    'report.sha256',
  ]) {
    assert.equal(isDefaultAppFilePath(file), true, `expected true for ${file}`);
  }
  for (const file of ['src/index.ts', 'App.tsx', 'script.ps1', 'setup.exe', 'README']) {
    assert.equal(isDefaultAppFilePath(file), false, `expected false for ${file}`);
  }
});

test('isInlineFilePath supports paths with spaces and bare office/image/md/zip/html filenames', () => {
  assert.equal(isInlineFilePath('D:\\我的云端硬盘\\2026 报告.docx'), true);
  assert.equal(isInlineFilePath('\\\\server\\share\\报告.xlsx'), true);
  assert.equal(isInlineFilePath('docs/季度 汇报.pptx'), true);
  assert.equal(isInlineFilePath('deliverables/产品 分析.html'), true);
  assert.equal(isInlineFilePath('YSG_MES5_API.zip'), true);
  assert.equal(isInlineFilePath('report.html'), true);
  assert.equal(isInlineFilePath('说明.md'), true);
  assert.equal(isInlineFilePath('diagram.png'), true);
  assert.equal(isInlineFilePath('src/index.ts'), true);
  assert.equal(isInlineFilePath('https://www.88code.ai'), false);
  assert.equal(isInlineFilePath('npm run build'), false);
  assert.equal(isInlineFilePath('const a = 1;'), false);
});

test('projectRelativeMessagePath rejects parent traversal and outside paths', () => {
  assert.equal(projectRelativeMessagePath('src/index.ts', 'D:\\JG_GIT\\41-越顺\\jz.ims'), 'src/index.ts');
  assert.equal(projectRelativeMessagePath('./docs/a.md', 'D:\\JG_GIT\\41-越顺\\jz.ims'), 'docs/a.md');
  assert.equal(projectRelativeMessagePath('D:\\JG_GIT\\41-越顺\\jz.ims\\src\\index.ts', 'D:\\JG_GIT\\41-越顺\\jz.ims'), 'src/index.ts');
  assert.equal(projectRelativeMessagePath('../../publish/YSG_MES5_WorkAccounting_PC/YSG_MES5_API.zip', 'D:\\JG_GIT\\41-越顺\\jz.ims'), undefined);
  assert.equal(projectRelativeMessagePath('docs/../publish/a.zip', 'D:\\JG_GIT\\41-越顺\\jz.ims'), undefined);
  assert.equal(projectRelativeMessagePath('D:\\JG_GIT\\publish\\YSG_MES5_API.zip', 'D:\\JG_GIT\\41-越顺\\jz.ims'), undefined);
  assert.equal(projectRelativeMessagePath('.git/config', 'D:\\JG_GIT\\41-越顺\\jz.ims'), undefined);
});
