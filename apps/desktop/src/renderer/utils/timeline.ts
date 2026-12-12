import type { AgentEvent, ConversationAttachment, RuntimeKind } from '../../../../../packages/domain/src';
import { compactAgentEvent, hidesRuntimeToolEvents } from '../branding';
import { assistantMessageDurations } from '../message-timing';

export interface TimelineRow {
  id: string;
  type: AgentEvent['type'] | 'tool-group';
  text: string;
  createdAt: string;
  expert?: AgentEvent['expert'];
  durationMs?: number;
  attachments?: ConversationAttachment[];
  toolEvents?: AgentEvent[];
  citations?: AgentEvent['citations'];
}

export function mergeEvents(a: AgentEvent[], b: AgentEvent[]): AgentEvent[] {
  if (!a.length) return [...b];
  if (!b.length) return a;
  const lastCreatedAt = a[a.length - 1]?.createdAt ?? '';
  const appendOnly = b.every((event, index) => event.createdAt >= (index === 0 ? lastCreatedAt : b[index - 1].createdAt));
  if (appendOnly && !b.some(event => a[a.length - 1]?.id === event.id)) return [...a, ...b];
  const events = new Map(a.map(event => [event.id, event]));
  b.forEach(event => events.set(event.id, event));
  return [...events.values()].sort((x, y) => x.createdAt.localeCompare(y.createdAt));
}

export function rendererEvents(events: AgentEvent[], runtimeKind?: RuntimeKind): AgentEvent[] {
  return hidesRuntimeToolEvents(runtimeKind) ? events.filter(event => event.type !== 'tool') : events;
}

export function mergeRendererEvents(saved: AgentEvent[], current: AgentEvent[], runtimeKind?: RuntimeKind): AgentEvent[] {
  return mergeEvents(rendererEvents(saved, runtimeKind), rendererEvents(current, runtimeKind));
}

export function timeline(events: AgentEvent[], runtimeKind?: RuntimeKind): TimelineRow[] {
  const rows: TimelineRow[] = [];
  const durations = assistantMessageDurations(events);
  let currentToolGroup: TimelineRow | undefined;
  for (const event of events) {
    if (event.type === 'approval') {
      if (event.approval && event.approval.state !== 'pending') rows.push({ ...event, type: 'status', text: `工具审批${event.approval.state === 'allowed' ? '已允许一次' : event.approval.state === 'expired' ? '已过期' : '已拒绝'}：${event.approval.title}` });
      continue;
    }
    if (event.type === 'message' && /^### (?:代码变更(?:已)?核验|构建、测试与报告核验)/.test(event.text.trim())) continue;
    if (event.type === 'status' && ['running', 'completed'].includes(event.text)) continue;
    const compactText = compactAgentEvent(event, runtimeKind);
    if (compactText === null) continue;
    const last = rows[rows.length - 1];
    const display: TimelineRow = { ...event, text: compactText, ...(durations.has(event.id) ? { durationMs: durations.get(event.id) } : {}) };
    if (display.type === 'tool') {
      if (!currentToolGroup) {
        currentToolGroup = { ...display, type: 'tool-group', toolEvents: [{ ...event, text: display.text }] };
        rows.push(currentToolGroup);
      } else {
        if (currentToolGroup.toolEvents?.at(-1)?.text !== display.text) currentToolGroup.toolEvents?.push({ ...event, text: display.text });
        currentToolGroup.createdAt = display.createdAt;
      }
      continue;
    }
    if (display.type === 'user' || (display.type === 'status' && ['completed', 'failed', 'interrupted'].includes(display.text))) currentToolGroup = undefined;
    if (display.type === 'delta' && last?.type === 'delta' && last.expert?.id === display.expert?.id) {
      last.text += display.text;
      if (display.durationMs !== undefined) last.durationMs = display.durationMs;
    } else if (display.type === 'message' && last?.type === 'delta' && last.expert?.id === display.expert?.id && last.text.trim() === display.text.trim()) {
      last.type = 'message';
      last.text = display.text;
      last.citations = display.citations;
      if (display.durationMs !== undefined) last.durationMs = display.durationMs;
    } else {
      rows.push(display);
    }
  }
  return rows;
}
