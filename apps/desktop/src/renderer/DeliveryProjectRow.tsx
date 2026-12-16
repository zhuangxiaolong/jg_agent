import type { DeliveryTaskProject } from '../../../../packages/domain/src';
import { useRowActions } from './RowActionsMenu';
import { Icon } from './ui';
import { readableError } from './dictionary-index';
import { useTransientError } from './use-transient-error';

export function DeliveryProjectRow({ project, selected, disabled, unread = false, onSelect, onCreateSession, onDeleted }: {
  project: DeliveryTaskProject; selected: boolean; disabled: boolean; unread?: boolean; onSelect: () => void; onCreateSession: () => void; onDeleted: () => Promise<void>;
}) {
  const [error, setError] = useTransientError();
  const actions = useRowActions({ kind: '项目', name: project.name, disabled, onCreateSession, onDelete: () => { void remove(); } });
  async function remove() {
    if (!window.confirm(`确认删除项目“${project.name}”？关联会话会保留并解除项目关联。`)) return;
    setError('');
    try { await window.jinggong.deleteDeliveryProject(project.id); await onDeleted(); }
    catch (reason) { setError(readableError(reason)); }
  }
  return <div className="delivery-sidebar-project-row" onContextMenu={actions.onContextMenu} onKeyDown={actions.onKeyDown}>
    <button type="button" className={`delivery-sidebar-project ${selected ? 'selected' : ''}`} aria-haspopup="menu" aria-expanded={project.collapsed === false} aria-controls={`delivery-project-sessions-${project.id}`} onClick={onSelect}>
      <Icon name="chevron" className={project.collapsed === false ? 'expanded' : ''} /><Icon name="folder" /><span>{project.name}</span>{unread && <span className="completion-dot" aria-label="项目有已完成会话" />}
    </button>
    <button type="button" className="icon-button" title={`在${project.name}中新建会话`} aria-label={`在${project.name}中新建会话`} onClick={onCreateSession} disabled={disabled}><Icon name="plus" /></button>
    {error && <span className="row-error" role="alert">{error}</span>}{actions.menu}
  </div>;
}
