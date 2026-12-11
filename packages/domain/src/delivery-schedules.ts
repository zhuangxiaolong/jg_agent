import type { ReasoningEffort, RuntimeKind, SessionStatus } from './index';

export const deliveryScheduleRuntimes = ['claude_agent_sdk', 'codex'] as const;
export type DeliveryScheduleRuntime = typeof deliveryScheduleRuntimes[number];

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
  schedule: DeliveryScheduleTime;
}

export interface DeliverySchedule extends Omit<DeliveryScheduleInput, 'runtimeKind'> {
  id: string;
  runtimeKind: RuntimeKind;
  enabled: boolean;
  nextRunAt?: string;
  lastRun?: { startedAt: string; sessionId?: string; error?: string };
}

export interface DeliveryScheduleView extends DeliverySchedule {
  runStatus?: SessionStatus | 'starting';
  resultSessionId?: string;
}

export interface DeliverySchedulesApi {
  list(): Promise<DeliveryScheduleView[]>;
  save(input: DeliveryScheduleInput, id?: string): Promise<void>;
  setEnabled(id: string, enabled: boolean): Promise<void>;
  remove(id: string): Promise<void>;
  runNow(id: string): Promise<void>;
  onChanged(listener: () => void): () => void;
}
