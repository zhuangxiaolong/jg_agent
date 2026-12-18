import type { SetStateAction } from 'react';
import type { ConversationAttachment } from '../../../../../packages/domain/src';

export interface SessionDraft {
  prompt: string;
  attachments: ConversationAttachment[];
}

const EMPTY_DRAFT: SessionDraft = Object.freeze({ prompt: '', attachments: [] });

/**
 * 独立于 ModeApp 渲染树的会话草稿存储。
 * 输入框每次击键仅通知 ComposerBar 局部重渲染，避免触发侧栏、消息流与右侧面板整树重渲染。
 */
export class SessionDraftStore {
  private readonly drafts = new Map<string, SessionDraft>();
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  getDraft(sessionId: string): SessionDraft {
    if (!sessionId) return EMPTY_DRAFT;
    return this.drafts.get(sessionId) ?? EMPTY_DRAFT;
  }

  setPrompt(sessionId: string, value: SetStateAction<string>): void {
    if (!sessionId) return;
    const current = this.drafts.get(sessionId) ?? EMPTY_DRAFT;
    const nextPrompt = typeof value === 'function' ? value(current.prompt) : value;
    if (nextPrompt === current.prompt) return;
    this.drafts.set(sessionId, { prompt: nextPrompt, attachments: current.attachments });
    this.emit();
  }

  setAttachments(sessionId: string, value: SetStateAction<ConversationAttachment[]>): void {
    if (!sessionId) return;
    const current = this.drafts.get(sessionId) ?? EMPTY_DRAFT;
    const nextAttachments = typeof value === 'function' ? value(current.attachments) : value;
    if (nextAttachments === current.attachments) return;
    this.drafts.set(sessionId, { prompt: current.prompt, attachments: nextAttachments });
    this.emit();
  }

  setDraft(sessionId: string, next: SessionDraft): void {
    if (!sessionId) return;
    this.drafts.set(sessionId, next);
    this.emit();
  }

  updateDraft(sessionId: string, updater: (current: SessionDraft) => SessionDraft): void {
    if (!sessionId) return;
    const current = this.drafts.get(sessionId) ?? EMPTY_DRAFT;
    const next = updater(current);
    if (next === current) return;
    this.drafts.set(sessionId, next);
    this.emit();
  }

  deleteDraft(sessionId: string): void {
    if (!this.drafts.delete(sessionId)) return;
    this.emit();
  }
}
