import type { ReasoningEffort, RuntimeKind, Session, SessionStatus } from './index';

export const deliveryScheduleRuntimes = ['claude_agent_sdk', 'codex'] as const;
export type DeliveryScheduleRuntime = typeof deliveryScheduleRuntimes[number];

export const deliveryScheduleNotificationModes = ['error_only', 'always'] as const;
export type DeliveryScheduleNotificationMode = typeof deliveryScheduleNotificationModes[number];

export const deliveryScheduleNotificationLabels: Record<DeliveryScheduleNotificationMode, string> = {
  error_only: '报错才提示',
  always: '正常提示',
};

export function resolveDeliveryScheduleNotificationMode(mode?: DeliveryScheduleNotificationMode): DeliveryScheduleNotificationMode {
  return mode === 'always' ? 'always' : 'error_only';
}

export function shouldSuppressScheduleSessionNotification(options: {
  notificationMode?: DeliveryScheduleNotificationMode;
  eventType: 'completed' | 'waiting-approval' | 'failed' | 'interrupted';
}): boolean {
  if (options.notificationMode !== 'error_only') return false;
  return options.eventType === 'completed' || options.eventType === 'waiting-approval';
}

export function isDeliveryScheduleRuntime(kind: RuntimeKind | undefined): kind is DeliveryScheduleRuntime {
  return kind === 'claude_agent_sdk' || kind === 'codex';
}

export type DeliveryScheduleTime =
  | { frequency: 'once'; dateTime: string }
  | { frequency: 'daily'; time: string }
  | { frequency: 'weekly'; time: string; weekday: number };

export interface DeliveryScheduleInput {
  name: string;
  prompt: string;
  deliveryProjectId?: string;
  providerId?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  runtimeKind: DeliveryScheduleRuntime;
  notificationMode?: DeliveryScheduleNotificationMode;
  schedule: DeliveryScheduleTime;
}

export interface DeliverySchedule extends Omit<DeliveryScheduleInput, 'runtimeKind'> {
  id: string;
  runtimeKind: RuntimeKind;
  enabled: boolean;
  nextRunAt?: string;
  lastRun?: { startedAt: string; sessionId?: string; error?: string };
}

export function isScheduledDeliverySession(session: Pick<Session, 'deliveryScheduleId' | 'deliveryScheduleNotificationMode'>): boolean {
  return Boolean(session.deliveryScheduleId || session.deliveryScheduleNotificationMode);
}

export type DeliveryScheduleRunTrigger = 'scheduled' | 'manual';

export interface DeliveryScheduleRunRecord {
  id: string;
  scheduleId: string;
  scheduleName: string;
  trigger: DeliveryScheduleRunTrigger;
  startedAt: string;
  finishedAt?: string;
  deliveryProjectId?: string;
  runtimeKind: RuntimeKind;
  providerId?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  sessionId?: string;
  error?: string;
}

export interface DeliveryScheduleRunView extends DeliveryScheduleRunRecord {
  status: SessionStatus | 'starting';
  resultSessionId?: string;
  sessionDeleted?: boolean;
}

export interface DeliveryScheduleView extends DeliverySchedule {
  runStatus?: SessionStatus | 'starting';
  resultSessionId?: string;
}

export interface DeliverySchedulesApi {
  list(): Promise<DeliveryScheduleView[]>;
  listRuns(): Promise<DeliveryScheduleRunView[]>;
  save(input: DeliveryScheduleInput, id?: string): Promise<void>;
  setEnabled(id: string, enabled: boolean): Promise<void>;
  remove(id: string): Promise<void>;
  runNow(id: string): Promise<void>;
  onChanged(listener: () => void): () => void;
}
