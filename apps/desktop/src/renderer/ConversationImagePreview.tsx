import { useEffect, useState, type MouseEvent as ReactMouseEvent } from 'react';
import type { ConversationAttachment } from '../../../../packages/domain/src';
import { Icon } from './ui';

interface Props {
  sessionId: string;
  attachment: ConversationAttachment;
  onRemove?: () => void;
  onContextMenu?: (x: number, y: number) => void;
  onCopy?: () => void;
  onSaveAs?: () => void;
  onOpenExternal?: () => void;
}

export function ConversationImagePreview({ sessionId, attachment, onRemove, onContextMenu, onCopy, onSaveAs, onOpenExternal }: Props) {
  const [preview, setPreview] = useState('');
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [fullImage, setFullImage] = useState('');
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    setPreview('');
    setError('');
    window.jinggong.getConversationImage(sessionId, attachment.id).then(source => {
      if (active) setPreview(source);
    }).catch(reason => {
      if (active) setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => { active = false; };
  }, [sessionId, attachment.id, revision]);

  useEffect(() => {
    if (!expanded) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [expanded]);

  async function openFullImage() {
    if (expanded || loading) return;
    setExpanded(true);
    setLoading(true);
    setFullImage('');
    try {
      setFullImage(await window.jinggong.getConversationImage(sessionId, attachment.id, true));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setExpanded(false);
    } finally {
      setLoading(false);
    }
  }

  function handleContextMenu(event: ReactMouseEvent) {
    if (!onContextMenu) return;
    event.preventDefault();
    event.stopPropagation();
    onContextMenu(event.clientX, event.clientY);
  }

  return <figure className={'conversation-image-card' + (onRemove ? ' composer-image-card' : ' message-image-card')} onContextMenu={handleContextMenu}>
    {error
      ? <div className="conversation-image-error" role="alert"><span>图片加载失败：{error}</span><button type="button" className="text-button" onClick={() => setRevision(value => value + 1)}>重试图片</button></div>
      : <button type="button" className="conversation-image-trigger" aria-label={'放大图片 ' + attachment.name} title="点击放大图片，右键可复制或另存为" onClick={() => { void openFullImage(); }}>
          {preview ? <img src={preview} alt={attachment.name} /> : <span className="conversation-image-loading">正在加载图片…</span>}
          <span className="conversation-image-name">{attachment.name}</span>
        </button>}
    {onRemove && <button type="button" className="conversation-image-remove" aria-label={'移除附件 ' + attachment.name} title="移除附件" onClick={onRemove}><Icon name="close" /></button>}
    {expanded && <div className="conversation-image-overlay" role="dialog" aria-modal="true" aria-label={'图片查看 ' + attachment.name} onClick={() => setExpanded(false)}>
      <div onClick={event => event.stopPropagation()} onContextMenu={handleContextMenu}>
        <header>
          <strong>{attachment.name}</strong>
          <div className="conversation-overlay-actions">
            {onCopy && <button type="button" className="secondary-button" onClick={onCopy}><Icon name="copy" />复制图片</button>}
            {onSaveAs && <button type="button" className="secondary-button" onClick={onSaveAs}><Icon name="download" />另存为</button>}
            {onOpenExternal && <button type="button" className="secondary-button" onClick={onOpenExternal}><Icon name="file" />默认程序打开</button>}
            <button type="button" className="icon-button" autoFocus aria-label="关闭图片查看" onClick={() => setExpanded(false)}><Icon name="close" /></button>
          </div>
        </header>
        {loading ? <p className="conversation-image-loading">正在加载原图…</p> : fullImage && <img src={fullImage} alt={attachment.name} />}
      </div>
    </div>}
  </figure>;
}
