import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ProviderProfile, RuntimeKind, Session } from '../../../../packages/domain/src';
import type { DeliverySchedule, DeliveryScheduleRunRecord, DeliveryScheduleRunView, DeliveryScheduleTime, DeliveryScheduleView } from '../../../../packages/domain/src/delivery-schedules';
import { deliveryScheduleNotificationModes, deliveryScheduleRuntimes, isDeliveryScheduleRuntime, resolveDeliveryScheduleNotificationMode } from '../../../../packages/domain/src/delivery-schedules';
import { resolveModelRuntime } from '../../../../packages/domain/src/runtime-compatibility';
import type { LocalStore } from '../../../../packages/storage/src';
import { idSchema, modelSchema, profileIdSchema, promptSchema, reasoningEffortSchema, sessionAliasSchema } from './security';

const timeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, '请输入有效的执行时间');
const inputSchema = z.object({
  name: sessionAliasSchema.refine(value => !!value, '请输入任务名称'),
  prompt: promptSchema,
  deliveryProjectId: idSchema.optional(),
  providerId: profileIdSchema.optional(),
  model: modelSchema.optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
  runtimeKind: z.enum(deliveryScheduleRuntimes, '请选择 Claude Runtime 或 Codex Runtime'),
  notificationMode: z.enum(deliveryScheduleNotificationModes, '请选择有效的消息提示方式').optional(),
  schedule: z.discriminatedUnion('frequency', [
    z.object({ frequency: z.literal('once'), dateTime: z.string().regex(/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/, '请选择执行日期和时间') }).strict(),
    z.object({ frequency: z.literal('daily'), time: timeSchema }).strict(),
    z.object({ frequency: z.literal('weekly'), time: timeSchema, weekday: z.number().int().min(0).max(6) }).strict(),
  ]),
}).strict().refine(input => !input.model || !!input.providerId, '指定模型前请选择中转站');

export function resolveDeliveryScheduleProvider(profiles: ProviderProfile[], providerId: string, runtimeKind: RuntimeKind, model?: string): ProviderProfile {
  const provider = profiles.find(item => item.id === providerId);
  if (!provider) throw new Error('定时任务指定的中转站已删除，请重新选择');
  if (!provider.hasKey) throw new Error('请为定时任务指定的中转站配置 API Key');
  const models = provider.models.filter(id => resolveModelRuntime(provider, id) === runtimeKind);
  if (model && !models.includes(model)) throw new Error('定时任务指定的模型已停用、移除或与运行引擎不兼容，请重新选择');
  if (!models.length) throw new Error('定时任务指定的中转站没有与运行引擎兼容的已启用模型');
  return { ...provider, models: model ? [model] : models };
}

export function nextDeliveryRun(schedule: DeliveryScheduleTime, now: Date): string | undefined {
  if (schedule.frequency === 'once') {
    const at = new Date(schedule.dateTime);
    if (!Number.isFinite(at.getTime())) return undefined;
    const roundTrip = new Date(at.getTime() - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
    return roundTrip === schedule.dateTime && at > now ? at.toISOString() : undefined;
  }
  const [hours, minutes] = schedule.time.split(':').map(Number);
  const offset = schedule.frequency === 'daily' ? 0 : (schedule.weekday - now.getDay() + 7) % 7;
  const next = new Date(now);
  next.setDate(now.getDate() + offset);
  next.setHours(hours, minutes, 0, 0);
  if (next <= now) {
    next.setDate(next.getDate() + (schedule.frequency === 'daily' ? 1 : 7));
    next.setHours(hours, minutes, 0, 0);
  }
  return next.toISOString();
}

function scheduledDeliveryPrompt(prompt: string): string {
  return `【精工Agent交付定时任务】本轮已经由应用内定时任务调度器按用户设定的时间触发。请直接执行下面的交付任务并汇报结果。不要创建、修改或配置 Windows 任务计划程序、schtasks 或其他操作系统级定时任务，也不要把设定重复交给用户配置。\n\n【本次交付任务】\n${prompt}`;
}

const MAX_RUN_RECORDS = 200;

interface Dependencies {
  store: Pick<LocalStore, 'listDeliverySchedules' | 'saveDeliverySchedules' | 'listDeliveryScheduleRuns' | 'saveDeliveryScheduleRuns' | 'listDeliveryTaskProjects' | 'getSession'>
    & Partial<Pick<LocalStore, 'backfillLegacyScheduledSessions'>>;
  providers: () => ProviderProfile[];
  handle: (channel: string, fn: (...args: any[]) => unknown) => void;
  createSession: (task: DeliverySchedule) => Promise<Session>;
  sendTurn: (sessionId: string, prompt: string) => Promise<unknown>;
  canStart: () => boolean;
  isSessionRunning: (sessionId: string) => boolean;
  onSessionCreated: (session: Session) => void;
  onChanged: () => void;
  onError?: (task: DeliverySchedule, errorMessage: string) => void;
  assertCleanText: (value: string) => void;
  clean: (value: string) => string;
}

export class DeliverySchedules {
  private readonly starting = new Set<string>();
  private readonly startingRuns = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private legacyBackfilled = false;

  constructor(private readonly deps: Dependencies) {
    const { handle, store } = deps;
    handle('delivery-schedule:list', () => store.listDeliverySchedules().map(task => this.view(task)));
    handle('delivery-schedule:runs', () => this.listRuns());
    handle('delivery-schedule:save', (value: unknown, idValue: unknown) => this.save(value, idValue));
    handle('delivery-schedule:enable', (idValue: unknown, enabledValue: unknown) => {
      const task = this.get(idValue);
      const enabled = z.boolean().parse(enabledValue);
      if (enabled && !isDeliveryScheduleRuntime(task.runtimeKind)) throw new Error('请先编辑任务并选择受支持的运行引擎');
      if (task.enabled === enabled) return;
      const nextRunAt = enabled ? nextDeliveryRun(task.schedule, new Date()) : undefined;
      if (enabled && !nextRunAt) throw new Error('请编辑任务并选择将来的执行时间');
      this.update({ ...task, enabled, nextRunAt });
    });
    handle('delivery-schedule:remove', (idValue: unknown) => {
      const task = this.get(idValue);
      if (this.active(task)) throw new Error('请等待当前执行结束后再删除定时任务');
      store.saveDeliverySchedules(store.listDeliverySchedules().filter(item => item.id !== task.id));
      deps.onChanged();
    });
    handle('delivery-schedule:run', (idValue: unknown) => {
      const task = this.get(idValue);
      if (!isDeliveryScheduleRuntime(task.runtimeKind)) throw new Error('请先编辑任务并选择受支持的运行引擎');
      if (this.active(task)) throw new Error('此任务仍在运行，请等待当前执行结束');
      if (!deps.canStart()) throw new Error('暂时无法创建会话，请稍后重试');
      this.launch(task, new Date(), false);
    });
  }

  start(): void {
    if (this.timer || this.stopped) return;
    this.ensureLegacyBackfill();
    this.timer = setInterval(() => this.tick(), 5_000);
    this.tick();
  }

  recordSessionTerminal(sessionId: string, status: 'completed' | 'failed' | 'interrupted', finishedAt: string, errorMessage?: string): void {
    const runs = this.deps.store.listDeliveryScheduleRuns();
    const index = runs.findIndex(item => item.sessionId === sessionId);
    if (index === -1) return;
    const current = runs[index];
    const nextError = status === 'failed' && !current.error && errorMessage ? this.errorMessage(errorMessage) : current.error;
    const nextFinishedAt = current.finishedAt ?? finishedAt;
    if (nextError === current.error && nextFinishedAt === current.finishedAt) return;
    const updated = [...runs];
    updated[index] = { ...current, finishedAt: nextFinishedAt, ...(nextError ? { error: nextError } : {}) };
    this.deps.store.saveDeliveryScheduleRuns(updated);
    this.deps.onChanged();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
  }

  private tick(): void {
    if (this.stopped || !this.deps.canStart()) return;
    try {
      const now = new Date();
      const task = this.deps.store.listDeliverySchedules().find(item =>
        item.enabled && isDeliveryScheduleRuntime(item.runtimeKind) && item.nextRunAt && Date.parse(item.nextRunAt) <= now.getTime() && !this.active(item));
      if (task) this.launch(task, now, true);
    } catch (error) {
      console.warn('[delivery-schedule]', this.errorMessage(error));
    }
  }

  private get(value: unknown): DeliverySchedule {
    const id = z.string().uuid().parse(value);
    const task = this.deps.store.listDeliverySchedules().find(item => item.id === id);
    if (!task) throw new Error('定时任务不存在');
    return task;
  }

  private save(value: unknown, idValue: unknown): void {
    const input = inputSchema.parse(value);
    const existing = idValue === undefined ? undefined : this.get(idValue);
    this.deps.assertCleanText(input.name);
    this.deps.assertCleanText(input.prompt);
    if (input.providerId) resolveDeliveryScheduleProvider(this.deps.providers(), input.providerId, input.runtimeKind, input.model);
    if (input.deliveryProjectId && !this.deps.store.listDeliveryTaskProjects().some(item => item.id === input.deliveryProjectId)) {
      throw new Error('交付项目不存在');
    }
    const scheduleChanged = !existing || JSON.stringify(existing.schedule) !== JSON.stringify(input.schedule);
    const upcoming = scheduleChanged ? nextDeliveryRun(input.schedule, new Date()) : existing?.nextRunAt;
    if (scheduleChanged && !upcoming) throw new Error('请选择有效且尚未到达的执行时间');
    const enabled = existing ? existing.enabled && isDeliveryScheduleRuntime(existing.runtimeKind) : true;
    this.update({
      ...input,
      notificationMode: resolveDeliveryScheduleNotificationMode(input.notificationMode),
      id: existing?.id ?? randomUUID(),
      enabled,
      lastRun: existing?.lastRun,
      nextRunAt: enabled ? upcoming : undefined,
    });
  }

  private update(task: DeliverySchedule): void {
    const { store, onChanged } = this.deps;
    const tasks = store.listDeliverySchedules();
    const index = tasks.findIndex(item => item.id === task.id);
    if (index === -1) tasks.unshift(task);
    else tasks[index] = task;
    store.saveDeliverySchedules(tasks);
    onChanged();
  }

  private active(task: DeliverySchedule): boolean {
    return this.starting.has(task.id) || !!(task.lastRun?.sessionId && this.deps.isSessionRunning(task.lastRun.sessionId));
  }

  private view(task: DeliverySchedule): DeliveryScheduleView {
    const normalized: DeliverySchedule = { ...task, notificationMode: resolveDeliveryScheduleNotificationMode(task.notificationMode) };
    if (!isDeliveryScheduleRuntime(normalized.runtimeKind)) {
      task = { ...normalized, enabled: false, nextRunAt: undefined };
    } else {
      task = normalized;
    }
    if (!task.lastRun) return task;
    const session = task.lastRun.sessionId ? this.deps.store.getSession(task.lastRun.sessionId) : undefined;
    const runStatus = task.lastRun.error ? 'failed' : this.starting.has(task.id) && (!session || session.status === 'idle')
      ? 'starting' : session && session.status !== 'idle' ? session.status : 'interrupted';
    return { ...task, runStatus, resultSessionId: session?.id };
  }

  private listRuns(): DeliveryScheduleRunView[] {
    this.ensureLegacyBackfill();
    const runs = this.deps.store.listDeliveryScheduleRuns();
    return [...runs]
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt))
      .map(record => this.viewRun(record));
  }

  private ensureLegacyBackfill(): void {
    if (this.legacyBackfilled) return;
    this.legacyBackfilled = true;
    try {
      const existing = this.deps.store.listDeliveryScheduleRuns();
      const knownSessionIds = new Set(existing.map(item => item.sessionId).filter((id): id is string => Boolean(id)));
      const knownKeys = new Set(existing.map(item => `${item.scheduleId}:${item.startedAt}`));
      const tasks = this.deps.store.listDeliverySchedules();
      const taskById = new Map(tasks.map(item => [item.id, item]));
      const added: DeliveryScheduleRunRecord[] = [];

      for (const task of tasks) {
        const last = task.lastRun;
        if (!last) continue;
        const key = `${task.id}:${last.startedAt}`;
        if (knownKeys.has(key) || (last.sessionId && knownSessionIds.has(last.sessionId))) continue;
        knownKeys.add(key);
        if (last.sessionId) knownSessionIds.add(last.sessionId);
        added.push({
          id: randomUUID(),
          scheduleId: task.id,
          scheduleName: task.name,
          trigger: 'scheduled',
          startedAt: last.startedAt,
          ...(task.deliveryProjectId ? { deliveryProjectId: task.deliveryProjectId } : {}),
          runtimeKind: task.runtimeKind,
          ...(task.providerId ? { providerId: task.providerId } : {}),
          ...(task.model ? { model: task.model } : {}),
          ...(task.reasoningEffort ? { reasoningEffort: task.reasoningEffort } : {}),
          ...(last.sessionId ? { sessionId: last.sessionId } : {}),
          ...(last.error ? { error: last.error } : {}),
        });
      }

      const legacySessions = this.deps.store.backfillLegacyScheduledSessions?.() ?? [];
      for (const session of legacySessions) {
        if (knownSessionIds.has(session.id)) continue;
        knownSessionIds.add(session.id);
        const task = taskById.get(session.scheduleId);
        added.push({
          id: randomUUID(),
          scheduleId: session.scheduleId,
          scheduleName: task?.name ?? session.alias ?? (session.title || '历史定时任务'),
          trigger: 'scheduled',
          startedAt: session.createdAt,
          ...(session.deliveryProjectId ? { deliveryProjectId: session.deliveryProjectId } : {}),
          runtimeKind: session.runtimeKind ?? task?.runtimeKind ?? 'codex',
          ...(session.providerId ? { providerId: session.providerId } : {}),
          ...(session.model ? { model: session.model } : {}),
          ...(session.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}),
          sessionId: session.id,
        });
      }

      if (added.length) {
        const merged = [...existing, ...added]
          .sort((left, right) => right.startedAt.localeCompare(left.startedAt))
          .slice(0, MAX_RUN_RECORDS);
        this.deps.store.saveDeliveryScheduleRuns(merged);
      }
    } catch (error) {
      console.warn('[delivery-schedule] 回填历史运行记录失败', this.errorMessage(error));
    }
  }

  private saveRun(record: DeliveryScheduleRunRecord): void {
    const runs = this.deps.store.listDeliveryScheduleRuns();
    const index = runs.findIndex(item => item.id === record.id);
    const next = index === -1
      ? [record, ...runs].sort((left, right) => right.startedAt.localeCompare(left.startedAt)).slice(0, MAX_RUN_RECORDS)
      : runs.map((item, idx) => idx === index ? record : item);
    this.deps.store.saveDeliveryScheduleRuns(next);
  }

  private updateRun(id: string, patch: Partial<DeliveryScheduleRunRecord>): void {
    const runs = this.deps.store.listDeliveryScheduleRuns();
    const index = runs.findIndex(item => item.id === id);
    if (index === -1) return;
    const next = [...runs];
    next[index] = { ...next[index], ...patch };
    this.deps.store.saveDeliveryScheduleRuns(next);
  }

  private viewRun(record: DeliveryScheduleRunRecord): DeliveryScheduleRunView {
    const session = record.sessionId ? this.deps.store.getSession(record.sessionId) : undefined;
    const sessionDeleted = Boolean(record.sessionId && !session);
    const status: DeliveryScheduleRunView['status'] = record.error
      ? 'failed'
      : this.startingRuns.has(record.id) && (!session || session.status === 'idle')
        ? 'starting'
        : session
          ? session.status !== 'idle'
            ? session.status
            : this.deps.isSessionRunning(session.id)
              ? 'running'
              : 'interrupted'
          : 'interrupted';
    return {
      ...record,
      status,
      ...(session ? { resultSessionId: session.id } : {}),
      ...(sessionDeleted ? { sessionDeleted: true } : {}),
    };
  }

  private launch(task: DeliverySchedule, now: Date, scheduled: boolean): void {
    // 先保存本次领取时间与下次执行时间，避免重启后重复提交同一轮任务。
    const startedAt = now.toISOString();
    const runId = randomUUID();
    const runRecord: DeliveryScheduleRunRecord = {
      id: runId,
      scheduleId: task.id,
      scheduleName: task.name,
      trigger: scheduled ? 'scheduled' : 'manual',
      startedAt,
      ...(task.deliveryProjectId ? { deliveryProjectId: task.deliveryProjectId } : {}),
      runtimeKind: task.runtimeKind,
      ...(task.providerId ? { providerId: task.providerId } : {}),
      ...(task.model ? { model: task.model } : {}),
      ...(task.reasoningEffort ? { reasoningEffort: task.reasoningEffort } : {}),
    };
    const nextRunAt = scheduled
      ? task.schedule.frequency === 'once' ? undefined : nextDeliveryRun(task.schedule, now)
      : task.nextRunAt;
    this.starting.add(task.id);
    this.startingRuns.add(runId);
    try {
      this.saveRun(runRecord);
      this.update({ ...task, nextRunAt, enabled: scheduled ? !!nextRunAt : task.enabled, lastRun: { startedAt } });
    } catch (error) {
      this.starting.delete(task.id);
      this.startingRuns.delete(runId);
      throw error;
    }
    void this.dispatch(task, runId).catch(error => console.warn('[delivery-schedule]', this.errorMessage(error)));
  }

  private async dispatch(task: DeliverySchedule, runId: string): Promise<void> {
    try {
      const session = await this.deps.createSession(task);
      if (this.stopped) return;
      this.updateRun(runId, { sessionId: session.id });
      const current = this.get(task.id);
      this.update({ ...current, lastRun: { ...current.lastRun!, sessionId: session.id } });
      this.deps.onSessionCreated(session);
      await this.deps.sendTurn(session.id, scheduledDeliveryPrompt(task.prompt));
    } catch (error) {
      if (this.stopped) return;
      const message = this.errorMessage(error);
      this.updateRun(runId, { error: message, finishedAt: new Date().toISOString() });
      const current = this.get(task.id);
      this.update({ ...current, lastRun: { ...current.lastRun!, error: message } });
      this.deps.onError?.(current, message);
    } finally {
      this.starting.delete(task.id);
      this.startingRuns.delete(runId);
      if (!this.stopped) this.deps.onChanged();
    }
  }

  private errorMessage(error: unknown): string {
    return this.deps.clean(error instanceof Error ? error.message : String(error)).slice(0, 500);
  }
}
