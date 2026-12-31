import { memo, type MouseEvent as ReactMouseEvent, type UIEvent } from 'react';
import type { AgentEvent, ConversationAttachment, DesktopApi, Project, RuntimeKind, Session, SessionStatus, UserProfile } from '../../../../../packages/domain/src';
import { isAntigravityRuntime } from '../../../../../packages/domain/src/runtime-compatibility';
import { engineText, toolPlatformText } from '../branding';
import { ConversationFilePreview } from '../ConversationFilePreview';
import { ConversationImagePreview } from '../ConversationImagePreview';
import { ExpertAvatar } from '../ExpertAvatar';
import { MarkdownContent } from '../MarkdownContent';
import type { InteractiveBlockSubmit } from '../InteractiveBlocks';
import { formatDuration } from '../message-timing';
import { Icon, Mark } from '../ui';
import { displayUserMessageText, runtimeLabel, statusLabels, time } from '../utils/session-format';
import type { TimelineRow } from '../utils/timeline';

function userAvatar(profile: UserProfile) {
  if (profile.avatar.startsWith('data:image/')) return <img src={profile.avatar} alt="" />;
  const glyphs: Record<string, string> = { 'preset-blue': '🧑‍💻', 'preset-orange': '🛠️', 'preset-purple': '📊' };
  return <span>{glyphs[profile.avatar] ?? '👤'}</span>;
}

export interface ConversationPaneProps {
  api: DesktopApi;
  session: Session;
  sessionId: string;
  project?: Project;
  assistantName: string;
  userProfile: UserProfile;
  sessionRuntimeKind: RuntimeKind;
  rows: TimelineRow[];
  runtimeApprovals: AgentEvent[];
  approvalBusy: ReadonlySet<string>;
  approvalSubmitted: ReadonlySet<string>;
  copiedMessage?: { id: string };
  running: boolean;
  workingExpanded: boolean;
  setWorkingExpanded: (value: boolean | ((current: boolean) => boolean)) => void;
  latestWorkingInfo: string;
  workingDetails: Array<{ id: string; type: 'error' | 'tool' | 'response' | 'status'; text: string; createdAt: string }>;
  showReturnLatest: boolean;
  messagesRef: React.RefObject<HTMLDivElement | null>;
  onScroll: (event: UIEvent<HTMLDivElement>) => void;
  onReturnToLatest: () => void;
  onSelectSuggestion: (text: string) => void;
  onInteractiveSubmit?: InteractiveBlockSubmit;
  onCopyMessageMarkdown: (text: string, id: string) => void;
  onCopyUserMessage: (text: string, id: string) => void;
  onShowReplyContextMenu: (event: ReactMouseEvent<HTMLElement>, messageId: string) => void;
  onOpenMessageFile: (filePath: string) => void;
  onShowMessageFileContextMenu: (filePath: string, x: number, y: number) => void;
  onOpenConversationAttachment: (attachment: ConversationAttachment) => void;
  onOpenExternalConversationAttachment: (attachment: ConversationAttachment) => void;
  onCopyConversationAttachment: (attachment: ConversationAttachment, mode?: 'default' | 'file' | 'text') => void;
  onSaveConversationAttachment: (attachment: ConversationAttachment) => void;
  onShowConversationAttachmentContextMenu: (attachment: ConversationAttachment, x: number, y: number) => void;
  onRespondApproval: (requestId: string, decision: 'allow_once' | 'allow_always' | 'reject_once' | 'full') => void;
}

export const ConversationPane = memo(function ConversationPane(props: ConversationPaneProps) {
  const {
    api, session, sessionId, project, assistantName, userProfile, sessionRuntimeKind, rows,
    runtimeApprovals, approvalBusy, approvalSubmitted, copiedMessage, running,
    workingExpanded, setWorkingExpanded, latestWorkingInfo, workingDetails, showReturnLatest,
    messagesRef, onScroll, onReturnToLatest, onSelectSuggestion, onInteractiveSubmit, onCopyMessageMarkdown, onCopyUserMessage,
    onShowReplyContextMenu, onOpenMessageFile, onShowMessageFileContextMenu,
    onOpenConversationAttachment, onOpenExternalConversationAttachment,
    onCopyConversationAttachment, onSaveConversationAttachment,
    onShowConversationAttachmentContextMenu, onRespondApproval,
  } = props;

  let latestInteractiveRowId: string | undefined;
  for (let i = rows.length - 1; i >= 0; i--) {
    const candidate = rows[i];
    if (candidate.type === 'user') break;
    if (candidate.type === 'message' || candidate.type === 'delta') {
      latestInteractiveRowId = candidate.id;
      break;
    }
  }

  return <div className="messages" ref={messagesRef} onScroll={onScroll} aria-live="polite" aria-label="会话消息">
    {!rows.length && <div className="session-welcome">
      <Mark />
      <h1>{project ? '一起理解这个项目' : '开始新的对话'}</h1>
      <p>{project ? '描述您要分析的问题、代码或需求。' : '描述您的问题，也可以添加文本和附件进行分析。'}<br />当前为{session.system || '通用'}，Agent 直接使用所选项目目录。</p>
      <div className="suggestions">
        {(project ? ['梳理项目架构与主要模块', '检查潜在缺陷并说明影响范围', '分析现有测试与构建方式'] : ['帮我整理这份资料的重点', '帮我起草一份工作计划', '分析这个问题并给出建议']).map(text =>
          <button key={text} onClick={() => onSelectSuggestion(text)}>{text}<Icon name="arrow" /></button>)}
      </div>
    </div>}
    {rows.map(row => {
      if (row.type === 'status') return <div className="event-status" key={row.id}><span /><span>{row.text in statusLabels ? statusLabels[row.text as SessionStatus] : engineText(row.text)}</span></div>;
      if (row.type === 'tool-group') return <details className="tool-event tool-event-group" key={row.id}><summary><Icon name="terminal" /><span>工具事件（{row.toolEvents?.length ?? 1} 项）</span><time>{time(row.createdAt)}</time><span className="tool-event-expand">点击展开</span></summary><div className="tool-event-list">{row.toolEvents?.map((tool, index) => <pre key={`${tool.id}-${index}`}>{toolPlatformText(tool.text)}</pre>)}</div></details>;
      const isUser = row.type === 'user';
      const canCopy = (row.type === 'message' || row.type === 'delta' || isUser) && !!(isUser ? displayUserMessageText(row.text) : row.text.trim());
      const copied = copiedMessage?.id === row.id;
      const copyAriaLabel = isUser ? (copied ? '已复制消息（含格式）' : '复制消息（含格式）') : (copied ? '已复制 Markdown 回复' : '复制 Markdown 回复');
      const copyTitle = isUser ? (copied ? '已复制（含格式）' : '复制消息（含格式）') : (copied ? '已复制 Markdown' : '复制 Markdown');
      return <article className={`message ${isUser ? 'user' : row.type === 'error' ? 'error' : 'agent'}`} data-message-id={row.id} key={row.id} onContextMenu={canCopy ? event => onShowReplyContextMenu(event, row.id) : undefined}>
        <div className={`message-avatar ${isUser ? 'user-avatar' : ''}`}>{isUser ? userAvatar(userProfile) : row.type === 'error' ? <Icon name="alert" /> : row.expert ? <ExpertAvatar id={row.expert.id} /> : <Mark small />}</div>
        <div className="message-content">
          <div className="message-meta">
            <strong>{isUser ? userProfile.name : row.expert?.name ?? assistantName}</strong>
            {!isUser && row.durationMs !== undefined && <span className="message-duration" title={`本轮处理用时 ${formatDuration(row.durationMs)}`}>用时 {formatDuration(row.durationMs)}<Icon name="chevron" /></span>}
            <time>{time(row.createdAt)}</time>
            {canCopy && <button type="button" className="icon-button message-copy-button" aria-label={copyAriaLabel} title={copyTitle} onClick={() => isUser ? onCopyUserMessage(row.text, row.id) : onCopyMessageMarkdown(row.text, row.id)}><Icon name={copied ? 'check' : 'copy'} /></button>}
          </div>
          <div className="message-text">{row.type === 'user' ? session?.jiraIssue ? <MarkdownContent text={displayUserMessageText(row.text)} jiraIssue={session.jiraIssue} sessionId={sessionId} onFilePath={onOpenMessageFile} onFileContextMenu={onShowMessageFileContextMenu} /> : displayUserMessageText(row.text) : <MarkdownContent text={row.type === 'error' ? engineText(row.text) : row.text} sessionId={sessionId} onFilePath={onOpenMessageFile} onFileContextMenu={onShowMessageFileContextMenu} interactive={!running && row.type !== 'error' && row.id === latestInteractiveRowId} onInteractiveSubmit={onInteractiveSubmit} />}</div>
          {row.citations && (row.citations.refs.length > 0 || row.citations.report.unknownRefs.length > 0) && <details className="message-citations">
            <summary>来源引用（{row.citations.refs.length} 条） · 覆盖率 {Math.round(row.citations.report.coverage * 100)}%</summary>
            {row.citations.refs.map(ref => <details key={ref.id}><summary>{ref.title}</summary><p>{ref.locator} · {ref.trust}{ref.version ? ' · ' + ref.version : ''}</p></details>)}
            {!!row.citations.report.unverifiedParagraphs.length && <p>未验证段落 · {row.citations.report.unverifiedParagraphs.join('、')}</p>}
            {!!row.citations.report.unknownRefs.length && <p>无法核对的引用 · {row.citations.report.unknownRefs.join('、')}</p>}
          </details>}
          {row.type === 'user' && row.attachments?.length ? <div className="message-images" aria-label="消息附件">{row.attachments.map(attachment => attachment.kind === 'image' ? <ConversationImagePreview key={attachment.id} sessionId={sessionId} attachment={attachment} onContextMenu={(x, y) => onShowConversationAttachmentContextMenu(attachment, x, y)} onCopy={() => onCopyConversationAttachment(attachment, 'default')} onSaveAs={() => onSaveConversationAttachment(attachment)} onOpenExternal={() => onOpenExternalConversationAttachment(attachment)} /> : <ConversationFilePreview key={attachment.id} attachment={attachment} onOpen={() => onOpenConversationAttachment(attachment)} onContextMenu={(x, y) => onShowConversationAttachmentContextMenu(attachment, x, y)} />)}</div> : null}
        </div>
      </article>;
    })}
    {runtimeApprovals.map(event => {
      const approval = event.approval!;
      const marker = `${sessionId}:${approval.requestId}`;
      const decided = approvalSubmitted.has(marker);
      return <section className="runtime-approval" aria-label="运行时工具审批" key={event.id}>
        <strong>{approval.title || '工具执行请求'}</strong><p>{approval.toolName} · {runtimeLabel(sessionRuntimeKind)}</p>
        <pre>{approval.input}</pre>
        {sessionRuntimeKind === 'antigravity_sdk' && ['write_project_file', 'delete_project_file', 'execute_command', 'browser_action'].includes(approval.toolName) && <p>「始终允许」仅记住当前工作区对此工具的选择。</p>}
        <p>选择「完全访问」将允许本次操作，并为本机所有会话保存此设置。</p>
        <div className="runtime-approval-actions">
          {([{ decision: 'allow_once', label: '允许一次' }, { decision: 'allow_always', label: '始终允许' }, { decision: 'full', label: '完全访问' }, { decision: 'reject_once', label: '拒绝' }] as const).filter(({ decision }) => decision !== 'allow_always' || (sessionRuntimeKind === 'antigravity_sdk' && ['write_project_file', 'delete_project_file', 'execute_command', 'browser_action'].includes(approval.toolName))).map(({ decision, label }) =>
            <button key={decision} type="button" className={decision === 'allow_once' ? 'primary-button' : 'secondary-button'} disabled={!api.respondRuntimeApproval || approvalBusy.has(marker) || decided} onClick={() => onRespondApproval(approval.requestId, decision)}>{label}</button>)}
        </div>
      </section>;
    })}
    {running && <div className={`working-indicator ${workingExpanded ? 'expanded' : ''}`}>
      <button type="button" className="working-summary" aria-expanded={workingExpanded} aria-controls="working-details" onClick={() => setWorkingExpanded(value => !value)}>
        <span className="working-dots" aria-hidden="true"><span /><span /><span /></span>
        <span className="working-text">{assistantName} 正在处理任务</span>
        <span className="working-latest" title={latestWorkingInfo}>{latestWorkingInfo}</span>
        <Icon name="chevron" className={`working-chevron ${workingExpanded ? 'expanded' : ''}`} />
      </button>
      {workingExpanded && <div id="working-details" className="working-details" role="status" aria-live="polite">
        {workingDetails.length ? workingDetails.map(item => <div className={`working-detail working-detail-${item.type}`} key={item.id}><span>{item.type === 'error' ? '错误' : item.type === 'tool' ? '工具' : item.type === 'response' ? '回复' : '状态'}</span><p>{item.text}</p><time>{time(item.createdAt)}</time></div>) : <p className="working-detail-empty">正在等待运行时返回最新进度…</p>}
      </div>}
    </div>}
    <div className="messages-jump-wrap">{showReturnLatest && <button type="button" className="messages-jump" onClick={onReturnToLatest}><Icon name="arrow" />回到最新消息</button>}</div>
  </div>;
});
