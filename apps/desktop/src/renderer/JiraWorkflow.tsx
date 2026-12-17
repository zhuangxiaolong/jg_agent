import { useTransientError } from './use-transient-error';
import { useEffect, useRef, useState } from 'react';
import type { JiraAssignee, JiraIssue, JiraTestImage, JiraTransition } from '../../../../packages/domain/src';
import { readableError } from './dictionary-index';
import { JiraAssigneePicker } from './JiraAssigneePicker';
import { Icon } from './ui';

export function JiraWorkflow({ issue, projectKey, onUpdated }: { issue: JiraIssue; projectKey?: string; onUpdated: (issue?: JiraIssue) => void | Promise<void> }) {
  const [loaded, setLoaded] = useState(false), [pending, setPending] = useState(false), [error, setError] = useTransientError(), [notice, setNotice] = useState('');
  const [transitions, setTransitions] = useState<JiraTransition[]>([]), [users, setUsers] = useState<JiraAssignee[]>([]), [reporter, setReporter] = useState<JiraAssignee>();
  const [transition, setTransition] = useState(''), [assignee, setAssignee] = useState<JiraAssignee>(), [comment, setComment] = useState(''), [sessionId, setSessionId] = useState<string>();
  const [autoReporter, setAutoReporter] = useState(false);
  const [unresolvedAssignee, setUnresolvedAssignee] = useState(false);
  const [images, setImages] = useState<JiraTestImage[]>([]);
  const [dragging, setDragging] = useState(false);
  const [attachmentMenu, setAttachmentMenu] = useState<{ image: JiraTestImage; x: number; y: number } | null>(null);
  const dragDepth = useRef(0), addingAttachments = useRef(false);
  useEffect(() => {
    if (!attachmentMenu) return;
    const closeOnOutside = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest('.jira-attachment-context-menu')) return;
      setAttachmentMenu(null);
    };
    const closeOnKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setAttachmentMenu(null); };
    window.addEventListener('pointerdown', closeOnOutside);
    window.addEventListener('keydown', closeOnKey);
    return () => { window.removeEventListener('pointerdown', closeOnOutside); window.removeEventListener('keydown', closeOnKey); };
  }, [attachmentMenu]);
  function openAttachment(image: JiraTestImage) {
    void window.jinggong.openJiraAttachment(image.id).catch(reason => setError(readableError(reason)));
  }
  function revealAttachment(image: JiraTestImage) {
    void window.jinggong.revealJiraAttachment(image.id).catch(reason => setError(readableError(reason)));
  }
  async function run(action: () => Promise<void>) { setPending(true); setError(''); try { await action(); } catch (error) { setError(readableError(error)); } finally { setPending(false); } }
  async function fetchWorkflow(replace = false) { const result = await window.jinggong.getJiraWorkflow(issue.key, projectKey); setTransitions(result.transitions); setUsers(result.assignees); setReporter(result.reporter); setSessionId(result.sessionId); if (!loaded || replace) setComment(result.testResult); setLoaded(true); setTransition(''); return result; }
  async function load(replace = false) {
    await run(async () => {
      const workflow = await fetchWorkflow(replace);
      if (replace) {
        const targetSessionId = workflow.sessionId;
        const selected = targetSessionId ? await window.jinggong.addJiraSessionMarkdown(issue.key, targetSessionId, projectKey) : [];
        let addedCount = 0;
        if (selected.length) {
          const existingIds = new Set(images.map(item => item.id));
          const existingNames = new Set(images.map(item => item.name));
          const unique = selected.filter(item => !existingIds.has(item.id) && !existingNames.has(item.name));
          const availableSlots = Math.max(0, 20 - images.length);
          const toAppend = unique.slice(0, availableSlots);
          addedCount = toAppend.length;
          if (toAppend.length) setImages(current => [...current, ...toAppend]);
        }
        setNotice(addedCount ? `已识别当前会话生成的 ${addedCount} 个 Markdown / 图片文件，并加入待提交附件。` : selected.length ? `当前会话生成的 ${selected.length} 个 Markdown / 图片文件已在待提交附件中。` : '当前会话没有可带入的 Markdown 文件或图片。');
      }
    });
  }
  async function addAttachments(files?: File[]) {
    if (pending || addingAttachments.current) return;
    if (files && !files.length) return;
    if (files && images.length + files.length > 20) { setError('最多上传 20 个附件'); return; }
    addingAttachments.current = true;
    try {
      await run(async () => {
        const selected = files ? await window.jinggong.addJiraAttachments(files) : await window.jinggong.selectJiraTestImages();
        if (images.length + selected.length > 20) throw new Error('最多上传 20 个附件');
        setImages(current => [...current, ...selected]);
      });
    } finally { addingAttachments.current = false; }
  }
  async function submit() {
    if (!transition || unresolvedAssignee) return;
    const chosen = assignee;
    await run(async () => { const result = await window.jinggong.transitionJira({ key: issue.key, projectKey, transitionId: transition, ...(chosen ? { assignee: chosen } : {}), comment, imageIds: images.map(item => item.id), sessionId }); setNotice(result.message); setImages([]); await onUpdated(result.issue); setTransitions([]); setUsers([]); setAssignee(undefined); setAutoReporter(false); setLoaded(false); await fetchWorkflow(true); });
  }
  return <details className="jira-workflow" onToggle={event => { if (event.currentTarget.open && !loaded && !pending) void load(); }}><summary>任务流转与测试反馈</summary>
    {error && <div className="form-error" role="alert">{error}</div>}{notice && <p role="status">{notice}</p>}
    <div className="workflow-fields"><label>目标状态<select aria-label="Jira 目标状态" value={transition} disabled={pending} onChange={event => { const next = event.target.value; setTransition(next); const target = transitions.find(item => item.id === next); if (target?.status.trim() === '已发布测试' && reporter && (!assignee || autoReporter)) { setAssignee(reporter); setAutoReporter(true); } else if (autoReporter) { setAssignee(undefined); setAutoReporter(false); } }}>{/* 状态列表在每次流转成功后重新从 Jira 获取 */}<option value="">请选择流转状态</option>{transitions.map(item => <option key={item.id} value={item.id}>{item.name} → {item.status}</option>)}</select></label><JiraAssigneePicker issueKey={issue.key} projectKey={projectKey} users={users} selected={assignee} disabled={pending} onChange={user => { setAssignee(user); setAutoReporter(false); }} onUnresolvedChange={setUnresolvedAssignee} /></div>
    <label className="workflow-comment">测试结果与补充说明<textarea aria-label="Jira 测试结果与补充说明" rows={3} value={comment} maxLength={28000} disabled={pending} onChange={event => setComment(event.target.value)} onPaste={event => { const files = Array.from(event.clipboardData.files); if (!files.length) return; event.preventDefault(); void addAttachments(files); }} placeholder="简述测试结论及必要补充，建议不超过 50 字；可 Ctrl+V 粘贴图片或文件" /><small>{Array.from(comment).length} 字 · 建议不超过 50 字{Array.from(comment).length > 50 ? '，请精简' : ''}</small></label>
    <div className={`workflow-attachment-dropzone${dragging ? ' drag-over' : ''}`} role="region" aria-label="Jira 附件上传区域" aria-disabled={pending || images.length >= 20} onDragEnter={event => {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault(); dragDepth.current += 1;
      if (!pending && images.length < 20) setDragging(true);
    }} onDragOver={event => {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault(); event.dataTransfer.dropEffect = pending || images.length >= 20 ? 'none' : 'copy';
    }} onDragLeave={event => {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault(); dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current) setDragging(false);
    }} onDrop={event => {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault(); event.stopPropagation(); dragDepth.current = 0; setDragging(false);
      void addAttachments(Array.from(event.dataTransfer.files));
    }}>
      <div className="workflow-actions"><button className="secondary-button" disabled={pending} onClick={() => void load(true)}>带入最新测试结果</button><button className="secondary-button" disabled={pending || images.length >= 20} title="支持图片、MD 文档及其他文件" onClick={() => void addAttachments()}>上传附件</button></div>
      <p className="workflow-attachment-hint">{dragging ? '松开以添加附件' : '将文件拖到这里，或点击“上传附件”；支持多文件、MD 文档和图片。双击附件可打开查看，右键可打开所在文件夹。'}</p>
      {!!images.length && <div className="workflow-images">{images.map(image => <div
        key={image.id}
        className="workflow-attachment-item"
        title={`${image.name} · 双击打开查看，右键可打开所在文件夹`}
        onDoubleClick={() => openAttachment(image)}
        onContextMenu={event => {
          event.preventDefault();
          event.stopPropagation();
          setAttachmentMenu({ image, x: event.clientX, y: event.clientY });
        }}
      ><div className="workflow-attachment-preview">{image.preview ? <img src={image.preview} alt={image.name} /> : <Icon name="file" />}</div><span title={image.name}>{image.name}</span><button type="button" disabled={pending} aria-label={`移除附件 ${image.name}`} onDoubleClick={event => event.stopPropagation()} onClick={event => { event.stopPropagation(); setImages(current => current.filter(item => item.id !== image.id)); }}>移除</button></div>)}</div>}
      {attachmentMenu && <div
        className="file-context-menu jira-attachment-context-menu"
        role="menu"
        aria-label={`Jira 附件 ${attachmentMenu.image.name} 操作`}
        style={{ left: Math.min(attachmentMenu.x, Math.max(8, window.innerWidth - 230)), top: Math.min(attachmentMenu.y, Math.max(8, window.innerHeight - 135)) }}
        onPointerDown={event => event.stopPropagation()}
        onContextMenu={event => event.preventDefault()}
      >
        <div className="file-context-heading">{attachmentMenu.image.name}</div>
        <button type="button" role="menuitem" onClick={() => { const target = attachmentMenu.image; setAttachmentMenu(null); openAttachment(target); }}><Icon name="file" />打开查看</button>
        <button type="button" role="menuitem" disabled={!attachmentMenu.image.canReveal} title={attachmentMenu.image.canReveal ? '在资源管理器中打开所在文件夹' : '剪贴板粘贴的附件没有对应的本地文件夹'} onClick={() => { const target = attachmentMenu.image; setAttachmentMenu(null); revealAttachment(target); }}><Icon name="folder" />打开所在文件夹</button>
        <button type="button" role="menuitem" className="danger-menu-item" disabled={pending} onClick={() => { const target = attachmentMenu.image; setAttachmentMenu(null); setImages(current => current.filter(item => item.id !== target.id)); }}><Icon name="close" />移除附件</button>
      </div>}
    </div>
    <div className="workflow-actions"><button className="text-button" disabled={pending} onClick={() => void load()}>刷新流转选项</button><button className="primary-button" disabled={pending || !transition || !comment.trim() || unresolvedAssignee} onClick={() => void submit()}>{pending ? '正在处理…' : '流转并提交反馈'}</button></div>
  </details>;
}
