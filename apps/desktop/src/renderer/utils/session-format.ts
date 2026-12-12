import type { LayoutPreferences, ReasoningEffort, RuntimeKind, SessionStatus, UserProfile } from '../../../../../packages/domain/src';
import { isAntigravityRuntime } from '../../../../../packages/domain/src/runtime-compatibility';
import { engineText, reasoningLabels } from '../branding';
import { formatClockTime } from '../message-timing';

export const statusLabels: Record<SessionStatus, string> = {
  idle: '就绪',
  running: '运行中',
  'waiting-approval': '等待审批',
  completed: '已完成',
  failed: '失败',
  interrupted: '已中断',
};

export const defaultUserProfile: UserProfile = { name: '您', avatar: 'preset-green', profession: '' };

export const defaultLayout: LayoutPreferences = {
  leftVisible: true,
  rightVisible: true,
  bottomVisible: false,
  leftWidth: 220,
  rightWidth: 420,
  bottomHeight: 180,
};

export function time(value: string): string {
  return formatClockTime(value);
}

export function message(error: unknown): string {
  return engineText(error instanceof Error ? error.message : String(error));
}

export function activeRuntime(kind?: RuntimeKind): RuntimeKind {
  return isAntigravityRuntime(kind) || kind === 'codex' ? kind : 'claude_agent_sdk';
}

export function runtimeLabel(kind?: RuntimeKind): string {
  if (kind === 'antigravity_sdk') return 'Antigravity SDK';
  return kind === 'claude_agent_sdk' ? 'Claude Agent SDK Runtime' : 'Codex Runtime';
}

export function reasoningLabel(value?: ReasoningEffort): string {
  return value ? reasoningLabels[value] : '模型默认';
}

export function displayUserMessageText(text: string): string {
  return text.replace(/\r?\n\r?\n【本轮上传附件(?:；[^】]*)?】[\s\S]*$/, '').trim();
}
