import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const MAX_LOCAL_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_WEB_IMAGE_BYTES = 2 * 1024 * 1024;
const WEB_IMAGE_TIMEOUT_MS = 6000;
const WEB_IMAGE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const WEB_IMAGE_NEGATIVE_TTL_MS = 5 * 60 * 1000;

export type CardImageSearchResult =
  | { ok: true; dataUrl: string; source?: string }
  | { ok: false; reason: 'disabled' | 'unavailable' };

export type ImageResizer = (bytes: Buffer, mimeType: string, maxWidth: number, maxHeight: number) => { bytes: Buffer; mimeType: string } | null;

export function detectImageMimeType(bytes: Buffer): string | undefined {
  if (bytes.byteLength < 12) return undefined;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png';
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return 'image/gif';
  }
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp';
  }
  return undefined;
}

export function normalizeLocalImageFileTarget(rawFile: string, platform = process.platform): string {
  let target = rawFile.trim();
  if (/^file:\/\//i.test(target)) {
    try {
      const url = new URL(target);
      const pathname = decodeURIComponent(url.pathname);
      target = url.hostname && url.hostname !== 'localhost'
        ? `\\\\${url.hostname}${pathname.replaceAll('/', '\\')}`
        : pathname.replace(/^\/([A-Za-z]:\/)/, '$1');
    } catch {
      throw new Error('图片路径格式无效');
    }
  }
  const file = target.replaceAll('\\', '/');
  const drivePath = /^[A-Za-z]:\//.test(file);
  const sharePath = /^\/\/[^/]+\/[^/]+\//.test(file);
  if ((platform === 'win32' && !drivePath && !sharePath && file.startsWith('/'))
    || /[:*?"<>|]/.test(drivePath ? file.slice(2) : file)
    || /^\/\/[.?]\//.test(file)) {
    throw new Error('图片路径无效，请使用本机文件路径');
  }
  return file;
}

export async function readLocalImageAsDataUrl(options: {
  file: string;
  resolveRelativePath: (relativeFile: string) => Promise<string>;
  fullSize?: boolean;
  resizeImage?: ImageResizer;
  platform?: NodeJS.Platform;
}): Promise<string> {
  const normalized = normalizeLocalImageFileTarget(options.file, options.platform);
  const filename = path.isAbsolute(normalized)
    ? path.normalize(normalized)
    : await options.resolveRelativePath(normalized.replace(/^\.\//, ''));
  const ext = path.extname(filename).toLowerCase();
  if (!['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(ext)) {
    throw new Error('仅支持预览 PNG、JPG、GIF 或 WebP 图片');
  }
  const info = await lstat(filename).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new Error('图片文件不存在，请检查路径');
    throw error;
  });
  if (!info.isFile()) throw new Error('目标不是普通图片文件');
  if (info.size <= 0 || info.size > MAX_LOCAL_IMAGE_BYTES) {
    throw new Error('图片文件大小超出预览限制（最大 10 MB）');
  }
  const bytes = await readFile(filename);
  const mimeType = detectImageMimeType(bytes);
  if (!mimeType) throw new Error('文件内容不是受支持的图片格式');
  if (!options.fullSize && options.resizeImage && mimeType !== 'image/gif') {
    const resized = options.resizeImage(bytes, mimeType, 720, 540);
    if (resized) {
      return `data:${resized.mimeType};base64,${resized.bytes.toString('base64')}`;
    }
  }
  return `data:${mimeType};base64,${bytes.toString('base64')}`;
}

async function readBoundedResponse(response: Response, maxBytes: number): Promise<Buffer | null> {
  if (!response.ok || !response.body) return null;
  const contentLength = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    void response.body.cancel().catch(() => undefined);
    return null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)));
}

async function fetchBingThumbnail(query: string, fetcher: typeof fetch): Promise<{ bytes: Buffer; mimeType: string; source: string } | null> {
  const url = `https://tse2.mm.bing.net/th?q=${encodeURIComponent(query)}&w=240&h=240&c=7&rs=1&p=0&dpr=1.5`;
  const response = await fetcher(url, {
    method: 'GET',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Accept: 'image/webp,image/jpeg,image/png,image/*;q=0.8',
    },
    signal: AbortSignal.timeout(WEB_IMAGE_TIMEOUT_MS),
  });
  const bytes = await readBoundedResponse(response, MAX_WEB_IMAGE_BYTES);
  if (!bytes || bytes.byteLength < 400) return null;
  const mimeType = detectImageMimeType(bytes);
  if (!mimeType) return null;
  return { bytes, mimeType, source: 'bing' };
}

async function fetchWikimediaThumbnail(query: string, fetcher: typeof fetch): Promise<{ bytes: Buffer; mimeType: string; source: string } | null> {
  const apiUrl = `https://zh.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(query)}&gsrlimit=3&prop=pageimages&pithumbsize=320&format=json&origin=*`;
  const metaResponse = await fetcher(apiUrl, {
    method: 'GET',
    headers: { 'User-Agent': 'JinggongAgent/1.0', Accept: 'application/json' },
    signal: AbortSignal.timeout(WEB_IMAGE_TIMEOUT_MS),
  });
  if (!metaResponse.ok) return null;
  const payload = await metaResponse.json() as { query?: { pages?: Record<string, { thumbnail?: { source?: string } }> } };
  const pages = Object.values(payload?.query?.pages ?? {});
  const thumbUrl = pages.map(page => page.thumbnail?.source).find(item => typeof item === 'string' && /^https:\/\//i.test(item));
  if (!thumbUrl) return null;
  const imgResponse = await fetcher(thumbUrl, {
    method: 'GET',
    headers: { 'User-Agent': 'JinggongAgent/1.0', Accept: 'image/*' },
    signal: AbortSignal.timeout(WEB_IMAGE_TIMEOUT_MS),
  });
  const bytes = await readBoundedResponse(imgResponse, MAX_WEB_IMAGE_BYTES);
  if (!bytes || bytes.byteLength < 400) return null;
  const mimeType = detectImageMimeType(bytes);
  if (!mimeType) return null;
  return { bytes, mimeType, source: 'wikimedia' };
}

export class WebCardImageService {
  private readonly inflight = new Map<string, Promise<CardImageSearchResult>>();
  private readonly negativeCache = new Map<string, number>();
  private readonly cacheDir: string;

  constructor(
    dataRoot: string,
    private readonly isEnabled: () => boolean,
    private readonly fetcher: typeof fetch = fetch,
    private readonly resizeImage?: ImageResizer,
  ) {
    this.cacheDir = path.join(dataRoot, 'cache', 'web-images');
  }

  async search(rawQuery: string): Promise<CardImageSearchResult> {
    if (!this.isEnabled()) return { ok: false, reason: 'disabled' };
    const query = rawQuery.trim().replace(/\s+/g, ' ').slice(0, 120);
    if (!query) return { ok: false, reason: 'unavailable' };
    const key = createHash('sha256').update(query.toLowerCase()).digest('hex').slice(0, 32);
    const negativeUntil = this.negativeCache.get(key);
    if (negativeUntil && negativeUntil > Date.now()) {
      return { ok: false, reason: 'unavailable' };
    }
    const running = this.inflight.get(key);
    if (running) return running;
    const task = this.resolve(key, query).finally(() => { this.inflight.delete(key); });
    this.inflight.set(key, task);
    return task;
  }

  private async resolve(key: string, query: string): Promise<CardImageSearchResult> {
    const cachePath = path.join(this.cacheDir, `${key}.json`);
    try {
      const info = await stat(cachePath);
      if (Date.now() - info.mtimeMs < WEB_IMAGE_CACHE_TTL_MS) {
        const cached = JSON.parse(await readFile(cachePath, 'utf8')) as { dataUrl?: string; source?: string };
        if (typeof cached.dataUrl === 'string' && /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(cached.dataUrl)) {
          return { ok: true, dataUrl: cached.dataUrl, source: cached.source };
        }
      }
    } catch {
      // 缓存未命中或损坏时继续拉取。
    }

    const fetched = await fetchBingThumbnail(query, this.fetcher).catch(() => null)
      ?? await fetchWikimediaThumbnail(query, this.fetcher).catch(() => null);
    if (!fetched) {
      this.negativeCache.set(key, Date.now() + WEB_IMAGE_NEGATIVE_TTL_MS);
      return { ok: false, reason: 'unavailable' };
    }
    let finalBytes = fetched.bytes;
    let finalMime = fetched.mimeType;
    if (this.resizeImage && finalMime !== 'image/gif') {
      const resized = this.resizeImage(finalBytes, finalMime, 320, 320);
      if (resized) {
        finalBytes = resized.bytes;
        finalMime = resized.mimeType;
      }
    }
    const dataUrl = `data:${finalMime};base64,${finalBytes.toString('base64')}`;
    try {
      await mkdir(this.cacheDir, { recursive: true });
      await writeFile(cachePath, JSON.stringify({ query, source: fetched.source, dataUrl }), 'utf8');
    } catch {
      // 缓存写入失败不影响本次图片展示。
    }
    return { ok: true, dataUrl, source: fetched.source };
  }
}
