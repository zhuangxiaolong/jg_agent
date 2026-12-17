import { useEffect } from 'react';
import { Icon } from './ui';
import { MarkdownContent } from './MarkdownContent';
import type { ConversationAttachment } from '../../../../packages/domain/src';

function fileSize(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

export function isMarkdownAttachmentName(name: string): boolean {
  return /\.(?:md|markdown)$/i.test(name);
}

export function attachmentTypeLabel(attachment: ConversationAttachment): string {
  const lower = attachment.name.toLowerCase();
  if (/\.(?:md|markdown)$/.test(lower)) return 'Markdown 文档';
  if (/\.docx?$/.test(lower)) return 'Word 文档';
  if (/\.pptx?$/.test(lower)) return 'PPT 演示文稿';
  if (/\.(?:xlsx?|csv)$/.test(lower)) return 'Excel 表格';
  if (/\.pdf$/.test(lower)) return 'PDF 文档';
  if (/\.(?:txt|log)$/.test(lower)) return '文本文件';
  return attachment.mimeType && attachment.mimeType !== 'application/octet-stream' ? attachment.mimeType : '文件';
}

export function ConversationFilePreview({ attachment, onOpen, onContextMenu }: {
  attachment: ConversationAttachment;
  onOpen?: () => void;
  onContextMenu?: (x: number, y: number) => void;
}) {
  const typeLabel = attachmentTypeLabel(attachment);
  return <button
    type="button"
    className="conversation-file-card"
    aria-label={`查看附件 ${attachment.name}`}
    title={`${attachment.name}（${fileSize(attachment.size)}）· 点击查看，右键可复制或另存为`}
    onClick={onOpen}
    onContextMenu={event => {
      if (!onContextMenu) return;
      event.preventDefault();
      event.stopPropagation();
      onContextMenu(event.clientX, event.clientY);
    }}
  >
    <span className="conversation-file-icon"><Icon name="file" /></span>
    <span className="conversation-file-details"><strong>{attachment.name}</strong><small>{fileSize(attachment.size)} · {typeLabel}</small></span>
  </button>;
}

export interface ConversationAttachmentPreviewState {
  sessionId: string;
  attachment: ConversationAttachment;
  loading: boolean;
  error: string;
  data?: {
    name: string;
    mimeType: string;
    size: number;
    kind: 'markdown' | 'text';
    content: string;
    truncated: boolean;
  };
}

export function ConversationAttachmentPreviewModal({
  preview,
  onClose,
  onCopyText,
  onCopyFile,
  onSaveAs,
  onOpenExternal,
  onOpenMessageFile,
  onShowMessageFileContextMenu,
}: {
  preview: ConversationAttachmentPreviewState;
  onClose: () => void;
  onCopyText: () => void;
  onCopyFile: () => void;
  onSaveAs: () => void;
  onOpenExternal: () => void;
  onOpenMessageFile?: (filePath: string) => void;
  onShowMessageFileContextMenu?: (filePath: string, x: number, y: number) => void;
}) {
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [onClose]);

  return <div className="conversation-image-overlay conversation-doc-overlay" role="dialog" aria-modal="true" aria-label={`附件预览 ${preview.attachment.name}`} onClick={onClose}>
    <div className="conversation-doc-modal" onClick={event => event.stopPropagation()}>
      <header>
        <div className="conversation-doc-title">
          <strong>{preview.attachment.name}</strong>
          <small>{fileSize(preview.attachment.size)} · {attachmentTypeLabel(preview.attachment)}</small>
        </div>
        <div className="conversation-overlay-actions">
          <button type="button" className="secondary-button" onClick={onCopyText}><Icon name="copy" />复制内容</button>
          <button type="button" className="secondary-button" onClick={onCopyFile}><Icon name="copy" />复制文件</button>
          <button type="button" className="secondary-button" onClick={onSaveAs}><Icon name="download" />另存为</button>
          <button type="button" className="secondary-button" onClick={onOpenExternal}><Icon name="file" />默认程序打开</button>
          <button type="button" className="icon-button" autoFocus aria-label="关闭附件预览" onClick={onClose}><Icon name="close" /></button>
        </div>
      </header>
      <div className="conversation-doc-body">
        {preview.loading && <p className="conversation-image-loading">正在加载附件内容…</p>}
        {!preview.loading && preview.error && <div className="conversation-image-error" role="alert"><span>附件预览失败：{preview.error}</span></div>}
        {!preview.loading && !preview.error && preview.data && <>
          {preview.data.truncated && <p className="conversation-doc-truncated">文件内容超过 512 KB，当前仅展示前部内容；可点击“默认程序打开”或“另存为”查看完整文件。</p>}
          {preview.data.kind === 'markdown'
            ? <MarkdownContent text={preview.data.content} onFilePath={onOpenMessageFile} onFileContextMenu={onShowMessageFileContextMenu} />
            : <pre className="conversation-doc-pre">{preview.data.content}</pre>}
        </>}
      </div>
    </div>
  </div>;
}
