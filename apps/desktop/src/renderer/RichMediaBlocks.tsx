import { useEffect, useState } from 'react';
import { readableError } from './dictionary-index';
import { Icon } from './ui';

export type SemanticBadgeTone = 'green' | 'amber' | 'red' | 'blue' | 'purple' | 'neutral';

export interface RichCardItem {
  title: string;
  description?: string;
  badge?: string;
  badgeTone?: SemanticBadgeTone;
  image?: string;
  imageQuery?: string;
  icon?: string;
  meta?: string;
}

export interface RichCardsSpec {
  title?: string;
  description?: string;
  layout?: 'list' | 'grid';
  items: RichCardItem[];
}

const MAX_RICH_CARDS = 12;
const VALID_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;

function cleanText(value: unknown, maxLength = 240): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

export function normalizeBadgeTone(raw?: unknown, label?: string): SemanticBadgeTone {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (['green', 'success', 'ok', 'good', 'safe', 'recommended', 'pass', 'low'].includes(value)) return 'green';
  if (['amber', 'yellow', 'warn', 'warning', 'caution', 'moderate', 'pending', 'medium'].includes(value)) return 'amber';
  if (['red', 'danger', 'error', 'avoid', 'forbidden', 'fail', 'failed', 'high', 'blocked'].includes(value)) return 'red';
  if (['blue', 'info', 'note', 'tip', 'primary'].includes(value)) return 'blue';
  if (['purple', 'violet', 'special', 'accent'].includes(value)) return 'purple';
  if (['neutral', 'gray', 'grey', 'muted', 'default'].includes(value)) return 'neutral';
  const text = (label ?? '').trim();
  if (!text) return 'neutral';
  if (/可以|推荐|适合|适宜|通过|正常|安全|已就绪|低嘌呤|低风险/.test(text)) return 'green';
  if (/注意|适量|谨慎|待确认|中风险|一般|限量|待核/.test(text)) return 'amber';
  if (/禁止|不建议|不宜|避免|失败|高风险|阻塞|慎用|禁喝|高嘌呤/.test(text)) return 'red';
  if (/参考|说明|信息|建议|可选|提示/.test(text)) return 'blue';
  return 'neutral';
}

export function SemanticBadge({ label, tone }: { label: string; tone?: SemanticBadgeTone }) {
  const resolved = normalizeBadgeTone(tone, label);
  return <span className={`semantic-badge tone-${resolved}`}>{label}</span>;
}

export function parseRichCards(rawJson: string): RichCardsSpec | null {
  let parsed: unknown;
  try { parsed = JSON.parse(rawJson.trim()); } catch { return null; }
  let title = '';
  let description = '';
  let layout: 'list' | 'grid' = 'list';
  let rawItems: unknown[] = [];
  if (Array.isArray(parsed)) {
    rawItems = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const record = parsed as Record<string, unknown>;
    title = cleanText(record.title ?? record.heading, 120);
    description = cleanText(record.description ?? record.subtitle, 240);
    if (record.layout === 'grid' || record.layout === 'list') layout = record.layout;
    if (Array.isArray(record.items)) rawItems = record.items;
    else if (Array.isArray(record.cards)) rawItems = record.cards;
  } else {
    return null;
  }
  const items: RichCardItem[] = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const itemTitle = cleanText(item.title ?? item.name ?? item.label, 120);
    if (!itemTitle) continue;
    const itemDesc = cleanText(item.description ?? item.summary ?? item.text ?? item.detail, 400);
    const badge = cleanText(item.badge ?? item.tag ?? item.status, 36);
    const badgeTone = badge ? normalizeBadgeTone(item.badgeTone ?? item.tone ?? item.color, badge) : undefined;
    const image = cleanText(item.image ?? item.imagePath ?? item.localImage, 500);
    const imageQuery = cleanText(item.imageQuery ?? item.query ?? item.photoQuery, 120);
    const icon = cleanText(item.icon ?? item.emoji, 8);
    const meta = cleanText(item.meta ?? item.subtitle, 80);
    items.push({
      title: itemTitle,
      ...(itemDesc ? { description: itemDesc } : {}),
      ...(badge ? { badge, badgeTone } : {}),
      ...(image ? { image } : {}),
      ...(imageQuery ? { imageQuery } : {}),
      ...(icon ? { icon } : {}),
      ...(meta ? { meta } : {}),
    });
    if (items.length >= MAX_RICH_CARDS) break;
  }
  if (!items.length) return null;
  return {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    layout,
    items,
  };
}

function cardGlyph(item: RichCardItem): string {
  if (item.icon) return item.icon;
  const stripped = item.title.replace(/^\d+[.、)\s]+/, '').trim();
  return (stripped || item.title).slice(0, 1).toUpperCase();
}

function RichCardThumb({ item, sessionId }: { item: RichCardItem; sessionId?: string }) {
  const [src, setSrc] = useState('');
  const [loading, setLoading] = useState(Boolean(item.image || item.imageQuery));
  const [expanded, setExpanded] = useState(false);
  const [fullSrc, setFullSrc] = useState('');
  const [loadingFull, setLoadingFull] = useState(false);
  const tone = item.badgeTone ?? 'blue';

  useEffect(() => {
    let alive = true;
    setSrc('');
    setFullSrc('');
    if (item.image && sessionId && window.jinggong?.getMessageLocalImage) {
      setLoading(true);
      window.jinggong.getMessageLocalImage(sessionId, item.image, false).then(value => {
        if (alive && VALID_DATA_IMAGE_RE.test(value)) setSrc(value);
      }).catch(() => undefined).finally(() => {
        if (alive) setLoading(false);
      });
      return () => { alive = false; };
    }
    if (item.imageQuery && window.jinggong?.searchCardImage) {
      setLoading(true);
      window.jinggong.searchCardImage(item.imageQuery).then(result => {
        if (alive && result.ok && VALID_DATA_IMAGE_RE.test(result.dataUrl)) setSrc(result.dataUrl);
      }).catch(() => undefined).finally(() => {
        if (alive) setLoading(false);
      });
      return () => { alive = false; };
    }
    setLoading(false);
    return () => { alive = false; };
  }, [item.image, item.imageQuery, sessionId]);

  useEffect(() => {
    if (!expanded) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [expanded]);

  async function openLightbox() {
    if (!src) return;
    setExpanded(true);
    if (item.image && sessionId && window.jinggong?.getMessageLocalImage && !fullSrc) {
      setLoadingFull(true);
      try {
        const full = await window.jinggong.getMessageLocalImage(sessionId, item.image, true);
        if (VALID_DATA_IMAGE_RE.test(full)) setFullSrc(full);
      } catch {
        // 原图加载失败时沿用缩略图显示。
      } finally {
        setLoadingFull(false);
      }
    }
  }

  if (src) {
    return <>
      <button type="button" className="rich-card-thumb" aria-label={`放大图片 ${item.title}`} title="点击放大图片" onClick={() => { void openLightbox(); }}>
        <img src={src} alt={item.title} />
      </button>
      {expanded && <div className="conversation-image-overlay" role="dialog" aria-modal="true" aria-label={`图片查看 ${item.title}`} onClick={() => setExpanded(false)}>
        <div onClick={event => event.stopPropagation()}>
          <header>
            <strong>{item.title}</strong>
            <button type="button" className="icon-button" autoFocus aria-label="关闭图片查看" onClick={() => setExpanded(false)}><Icon name="close" /></button>
          </header>
          {loadingFull ? <p className="conversation-image-loading">正在加载原图…</p> : <img src={fullSrc || src} alt={item.title} />}
        </div>
      </div>}
    </>;
  }

  if (loading) {
    return <div className="rich-card-thumb rich-card-thumb-skeleton" aria-hidden="true" />;
  }

  return <div className={`rich-card-thumb rich-card-thumb-fallback tone-${tone}`} aria-hidden="true">
    <span>{cardGlyph(item)}</span>
  </div>;
}

export function RichCardsBlock({ spec, sessionId }: { spec: RichCardsSpec; sessionId?: string }) {
  return <section className={`rich-cards-block layout-${spec.layout ?? 'list'}`} aria-label={spec.title || '图文卡片'}>
    {(spec.title || spec.description) && <div className="rich-cards-header">
      {spec.title && <strong className="rich-cards-title">{spec.title}</strong>}
      {spec.description && <p className="rich-cards-desc">{spec.description}</p>}
    </div>}
    <div className="rich-cards-list">
      {spec.items.map((item, idx) => <article className="rich-card-item" key={`${item.title}-${idx}`}>
        <RichCardThumb item={item} sessionId={sessionId} />
        <div className="rich-card-body">
          <div className="rich-card-heading">
            <strong className="rich-card-item-title">{item.title}</strong>
            {item.meta && <span className="rich-card-meta">{item.meta}</span>}
          </div>
          {item.badge && <div className="rich-card-badges"><SemanticBadge label={item.badge} tone={item.badgeTone} /></div>}
          {item.description && <p className="rich-card-desc">{item.description}</p>}
        </div>
      </article>)}
    </div>
  </section>;
}

export function LocalMarkdownImage({
  file,
  alt,
  sessionId,
  onFilePath,
}: {
  file: string;
  alt: string;
  sessionId?: string;
  onFilePath?: (path: string) => void;
}) {
  const [preview, setPreview] = useState('');
  const [fullImage, setFullImage] = useState('');
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [loadingFull, setLoadingFull] = useState(false);
  const [revision, setRevision] = useState(0);
  const displayName = alt.trim() || file.replace(/^.*[\\/]/, '') || '本地图片';

  useEffect(() => {
    let alive = true;
    setPreview('');
    setError('');
    if (!sessionId || !window.jinggong?.getMessageLocalImage) {
      setError('当前视图不支持加载本地图片');
      return () => { alive = false; };
    }
    window.jinggong.getMessageLocalImage(sessionId, file, false).then(value => {
      if (!VALID_DATA_IMAGE_RE.test(value)) throw new Error('图片格式无效，无法展示');
      if (alive) setPreview(value);
    }).catch(reason => {
      if (alive) setError(readableError(reason));
    });
    return () => { alive = false; };
  }, [sessionId, file, revision]);

  useEffect(() => {
    if (!expanded) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [expanded]);

  async function openFull() {
    if (!preview || expanded) return;
    setExpanded(true);
    if (!sessionId || !window.jinggong?.getMessageLocalImage || fullImage) return;
    setLoadingFull(true);
    try {
      const full = await window.jinggong.getMessageLocalImage(sessionId, file, true);
      if (VALID_DATA_IMAGE_RE.test(full)) setFullImage(full);
    } catch {
      // 原图加载失败时沿用缩略图。
    } finally {
      setLoadingFull(false);
    }
  }

  return <figure className="markdown-local-image" data-local-image={file}>
    {error
      ? <div className="conversation-image-error" role="alert">
          <span>图片预览不可用（{displayName}）：{error}</span>
          <button type="button" className="text-button" onClick={() => setRevision(value => value + 1)}>重试</button>
          {onFilePath && <button type="button" className="text-button" onClick={() => onFilePath(file)}>打开路径</button>}
        </div>
      : <button type="button" className="markdown-local-image-trigger" aria-label={`放大图片 ${displayName}`} title="点击放大图片" onClick={() => { void openFull(); }}>
          {preview ? <img src={preview} alt={displayName} /> : <span className="conversation-image-loading">正在加载图片…</span>}
          <figcaption className="markdown-local-image-caption">{displayName}</figcaption>
        </button>}
    {expanded && preview && <div className="conversation-image-overlay" role="dialog" aria-modal="true" aria-label={`图片查看 ${displayName}`} onClick={() => setExpanded(false)}>
      <div onClick={event => event.stopPropagation()}>
        <header>
          <strong>{displayName}</strong>
          <button type="button" className="icon-button" autoFocus aria-label="关闭图片查看" onClick={() => setExpanded(false)}><Icon name="close" /></button>
        </header>
        {loadingFull ? <p className="conversation-image-loading">正在加载原图…</p> : <img src={fullImage || preview} alt={displayName} />}
      </div>
    </div>}
  </figure>;
}
