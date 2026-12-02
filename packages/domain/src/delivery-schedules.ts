import type { RuntimeKind, SessionStatus } from './index';

export type DeliveryScheduleTime =
  | { frequency: 'once'; dateTime: string }
  | { frequency: 'daily'; time: string }
  | { frequency: 'weekly'; time: string; weekday: number };

export interface DeliveryScheduleInput {
  name: string;
  prompt: string;
  deliveryProjectId?: string;
  runtimeKind: RuntimeKind;
  schedule: DeliveryScheduleTime;
}

export interface DeliverySchedule extends DeliveryScheduleInput {
  id: string;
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
