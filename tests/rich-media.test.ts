import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { detectImageMimeType, readLocalImageAsDataUrl, WebCardImageService } from '../apps/desktop/src/main/rich-media';

// 最小合法 PNG 头（填充至 >= 400 字节用于模拟网络缩略图）
const SAMPLE_PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
  Buffer.alloc(512, 0x41),
]);

test('本地图片读取校验魔数并返回 data URL，拒绝非图片扩展名', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-rich-media-'));
  try {
    const imgPath = path.join(root, 'chart.png');
    const txtPath = path.join(root, 'notes.txt');
    await writeFile(imgPath, SAMPLE_PNG);
    await writeFile(txtPath, 'hello');

    assert.equal(detectImageMimeType(SAMPLE_PNG), 'image/png');
    const dataUrl = await readLocalImageAsDataUrl({
      file: 'chart.png',
      resolveRelativePath: async relative => path.join(root, relative),
    });
    assert.ok(dataUrl.startsWith('data:image/png;base64,'));

    await assert.rejects(
      () => readLocalImageAsDataUrl({
        file: 'notes.txt',
        resolveRelativePath: async relative => path.join(root, relative),
      }),
      /仅支持预览 PNG、JPG、GIF 或 WebP 图片/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('WebCardImageService 支持关闭开关、联网缓存命中与失败降级', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-web-img-'));
  try {
    let enabled = false;
    let fetchCount = 0;
    const fakeFetch: typeof fetch = async () => {
      fetchCount++;
      return new Response(SAMPLE_PNG, { status: 200, headers: { 'content-type': 'image/png' } });
    };
    const service = new WebCardImageService(root, () => enabled, fakeFetch);

    const disabled = await service.search('绿茶');
    assert.deepEqual(disabled, { ok: false, reason: 'disabled' });
    assert.equal(fetchCount, 0);

    enabled = true;
    const first = await service.search('绿茶');
    assert.equal(first.ok, true);
    if (first.ok) assert.ok(first.dataUrl.startsWith('data:image/png;base64,'));
    assert.equal(fetchCount, 1);

    // 第二次命中磁盘缓存，不再发起网络请求
    const second = await service.search('绿茶');
    assert.equal(second.ok, true);
    assert.equal(fetchCount, 1);

    const failingService = new WebCardImageService(root, () => true, async () => new Response('', { status: 503 }));
    const failed = await failingService.search('离线关键词');
    assert.deepEqual(failed, { ok: false, reason: 'unavailable' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
