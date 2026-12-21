import type { WorkMode } from '../../../../../packages/domain/src';
import { formatUnreadBadgeCount } from '../state/work-mode-unread';

export interface WorkModeSwitchProps {
  mode: WorkMode;
  unreadCounts?: Record<WorkMode, number>;
  onSwitch: (mode: WorkMode) => void;
}

const MODE_ITEMS: ReadonlyArray<{ value: WorkMode; label: string }> = [
  { value: 'delivery', label: '工作模式' },
  { value: 'development', label: '开发模式' },
];

export function WorkModeSwitch({ mode, unreadCounts, onSwitch }: WorkModeSwitchProps) {
  return <div className="work-mode-switch" role="group" aria-label="工作模式">
    {MODE_ITEMS.map(item => {
      const count = unreadCounts?.[item.value] ?? 0;
      const badge = formatUnreadBadgeCount(count);
      const active = mode === item.value;
      return <button
        key={item.value}
        type="button"
        className={active ? 'active' : ''}
        aria-pressed={active}
        title={count > 0 ? `${item.label}（${count} 个已完成未查看会话）` : item.label}
        aria-label={count > 0 ? `${item.label}，${count} 个已完成未查看会话` : item.label}
        onClick={() => onSwitch(item.value)}
      >
        <span className="work-mode-label">{item.label}</span>
        {badge && <span className="work-mode-badge" aria-hidden="true">{badge}</span>}
      </button>;
    })}
  </div>;
}
