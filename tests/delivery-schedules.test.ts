import test from 'node:test';
import assert from 'node:assert/strict';
import type { Session } from '../packages/domain/src';
import { shouldSuppressScheduleSessionNotification, type DeliverySchedule, type DeliveryScheduleView } from '../packages/domain/src/delivery-schedules';
import { DeliverySchedules, nextDeliveryRun, resolveDeliveryScheduleProvider } from '../apps/desktop/src/main/delivery-schedules';

test('按本机日历计算下一次执行，拒绝无效的一次性日期', () => {
  const now = new Date(2026, 11, 2, 9, 0);
  assert.equal(nextDeliveryRun({ frequency: 'once', dateTime: '2026-12-02T10:00' }, now), new Date(2026, 11, 2, 10).toISOString());
  assert.equal(nextDeliveryRun({ frequency: 'once', dateTime: '2026-11-31T09:00' }, now), undefined);
  assert.equal(nextDeliveryRun({ frequency: 'daily', time: '09:00' }, now), new Date(2026, 11, 3, 9).toISOString());
  assert.equal(nextDeliveryRun({ frequency: 'weekly', weekday: 3, time: '09:00' }, now), new Date(2026, 11, 9, 9).toISOString());
});

test('到点领取一次性任务后立即写入执行进度，同一任务不会重复启动', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: new Date(2026, 11, 2, 8, 59, 55) });
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  let tasks: DeliverySchedule[] = [];
  let session: Session | undefined;
  let createdSessionId = '';
  let finish: (() => void) | undefined;
  const dispatched: string[] = [];
  const providerId = 'legacy-default';
  const model = 'gpt-4.1';
  const profiles = [{ id: providerId, name: '测试中转站', baseUrl: 'https://relay.example.invalid/v1', hasKey: true, models: ['gpt-4.1', 'claude-sonnet', model] }];
  const scheduler = new DeliverySchedules({
    handle: (channel, fn) => handlers.set(channel, fn),
    providers: () => profiles,
    store: {
      listDeliverySchedules: () => structuredClone(tasks),
      saveDeliverySchedules: next => { tasks = structuredClone(next); },
      listDeliveryTaskProjects: () => [],
      getSession: id => session?.id === id ? session : undefined,
    },
    createSession: async task => {
      assert.equal(task.providerId, providerId);
      assert.equal(task.model, model);
      assert.equal(task.reasoningEffort, 'high');
      assert.equal(tasks[0].enabled, false);
      assert.equal(tasks[0].nextRunAt, undefined);
      session = { id: 'session-1', workMode: 'delivery', title: task.name, status: 'idle', workspacePath: '', model: '', createdAt: new Date().toISOString() };
      createdSessionId = session.id;
      return session;
    },
    sendTurn: (_id, prompt) => new Promise<void>(resolve => { dispatched.push(prompt); finish = resolve; }),
    canStart: () => true,
    isSessionRunning: () => false,
    onSessionCreated: () => {},
    onChanged: () => {},
    assertCleanText: () => {},
    clean: value => value,
  });
  try {
    const legacyId = '2dc5ad17-a474-40ad-8948-d618a392492a';
    const legacy: DeliverySchedule = {
      id: legacyId, name: '旧任务', prompt: '汇总交付进展', runtimeKind: 'jinggong', enabled: true,
      schedule: { frequency: 'daily', time: '08:00' }, nextRunAt: new Date(2026, 11, 2, 8).toISOString(),
    };
    tasks.push(legacy);
    assert.throws(() => handlers.get('delivery-schedule:save')!({ name: legacy.name, prompt: legacy.prompt, runtimeKind: 'jinggong', schedule: legacy.schedule }), /Claude Runtime 或 Codex Runtime/);
    assert.throws(() => handlers.get('delivery-schedule:run')!(legacyId), /受支持的运行引擎/);
    assert.throws(() => handlers.get('delivery-schedule:save')!({
      name: legacy.name, prompt: legacy.prompt, runtimeKind: 'codex', schedule: legacy.schedule, providerId: legacyId,
    }), /中转站已删除/);
    assert.deepEqual(resolveDeliveryScheduleProvider(profiles, providerId, 'claude_agent_sdk').models, ['claude-sonnet']);
    assert.deepEqual(resolveDeliveryScheduleProvider(profiles, providerId, 'codex', model).models, [model]);
    const input = {
      name: '到点执行', prompt: '汇总交付进展', runtimeKind: 'codex', providerId, model, reasoningEffort: 'high',
      schedule: { frequency: 'once', dateTime: '2026-12-02T09:00' },
    };
    assert.throws(() => handlers.get('delivery-schedule:save')!({ ...input, providerId: undefined }), /指定模型前请选择中转站/);
    assert.throws(() => handlers.get('delivery-schedule:save')!({ ...input, model: 'removed-model' }), /指定的模型已停用/);
    assert.throws(() => handlers.get('delivery-schedule:save')!({ ...input, runtimeKind: 'claude_agent_sdk', model: 'gpt-4.1' }), /与运行引擎不兼容/);
    handlers.get('delivery-schedule:save')!(input);
    scheduler.start();
    const legacyView = (handlers.get('delivery-schedule:list')!() as DeliveryScheduleView[]).find(task => task.id === legacyId);
    assert.equal(legacyView?.enabled, false);
    assert.equal(legacyView?.nextRunAt, undefined);
    assert.equal(legacyView?.notificationMode, 'error_only');
    assert.equal(tasks[0].notificationMode, 'error_only');
    assert.throws(() => handlers.get('delivery-schedule:save')!({ ...input, notificationMode: 'invalid' }), /有效的消息提示方式/);
    assert.deepEqual(dispatched, []);
    assert.equal(JSON.stringify(tasks[0].lastRun), undefined);
    t.mock.timers.tick(5000);
    await Promise.resolve();
    assert.equal(dispatched.length, 1);
    assert.match(dispatched[0], /已经由应用内定时任务调度器按用户设定的时间触发/);
    assert.match(dispatched[0], /不要创建、修改或配置 Windows 任务计划程序/);
    assert.match(dispatched[0], /【本次交付任务】\n汇总交付进展/);
    assert.equal(tasks[0].lastRun?.sessionId, createdSessionId);
    assert.throws(() => handlers.get('delivery-schedule:run')!(tasks[0].id), /仍在运行/);
    t.mock.timers.tick(15_000);
    assert.equal(dispatched.length, 1);

    if (session) session.status = 'completed';
    finish!();
    await Promise.resolve();
    const [result] = handlers.get('delivery-schedule:list')!() as DeliveryScheduleView[];
    assert.equal(result.runStatus, 'completed');
    assert.equal(result.resultSessionId, createdSessionId);
    assert.equal(result.providerId, providerId);
    assert.equal(result.model, model);
    assert.equal(result.reasoningEffort, 'high');
    const { name, prompt, schedule } = result;
    handlers.get('delivery-schedule:save')!({ name, prompt, schedule, runtimeKind: 'codex', notificationMode: 'always' }, result.id);
    assert.equal(tasks[0].providerId, undefined);
    assert.equal(tasks[0].model, undefined);
    assert.equal(tasks[0].reasoningEffort, undefined);
    assert.equal(tasks[0].notificationMode, 'always');
    handlers.get('delivery-schedule:save')!({ name, prompt, schedule, runtimeKind: 'codex' }, result.id);
    assert.equal(tasks[0].notificationMode, 'error_only');

    handlers.get('delivery-schedule:save')!({ name: legacy.name, prompt: legacy.prompt, runtimeKind: 'claude_agent_sdk', schedule: legacy.schedule }, legacyId);
    assert.equal(tasks[1].enabled, false);
    handlers.get('delivery-schedule:enable')!(legacyId, true);
    assert.equal(tasks[1].enabled, true);
    assert.equal(tasks[1].nextRunAt, new Date(2026, 11, 3, 8).toISOString());
  } finally {
    scheduler.stop();
  }
});

test('定时任务消息提示策略：默认报错才提示并抑制完成与审批提醒', () => {
  assert.equal(shouldSuppressScheduleSessionNotification({ notificationMode: 'error_only', eventType: 'completed' }), true);
  assert.equal(shouldSuppressScheduleSessionNotification({ notificationMode: 'error_only', eventType: 'waiting-approval' }), true);
  assert.equal(shouldSuppressScheduleSessionNotification({ notificationMode: 'error_only', eventType: 'failed' }), false);
  assert.equal(shouldSuppressScheduleSessionNotification({ notificationMode: 'error_only', eventType: 'interrupted' }), false);

  assert.equal(shouldSuppressScheduleSessionNotification({ notificationMode: 'always', eventType: 'completed' }), false);
  assert.equal(shouldSuppressScheduleSessionNotification({ notificationMode: 'always', eventType: 'waiting-approval' }), false);
  assert.equal(shouldSuppressScheduleSessionNotification({ notificationMode: 'always', eventType: 'failed' }), false);
  assert.equal(shouldSuppressScheduleSessionNotification({ notificationMode: 'always', eventType: 'interrupted' }), false);

  assert.equal(shouldSuppressScheduleSessionNotification({ notificationMode: undefined, eventType: 'completed' }), false);
});

test('定时任务启动异常时触发 onError 通知回调', async () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  let tasks: DeliverySchedule[] = [];
  const errors: Array<{ name: string; error: string }> = [];
  const scheduler = new DeliverySchedules({
    handle: (channel, fn) => handlers.set(channel, fn),
    providers: () => [],
    store: {
      listDeliverySchedules: () => structuredClone(tasks),
      saveDeliverySchedules: next => { tasks = structuredClone(next); },
      listDeliveryTaskProjects: () => [],
      getSession: () => undefined,
    },
    createSession: async () => { throw new Error('模拟创建会话失败'); },
    sendTurn: async () => undefined,
    canStart: () => true,
    isSessionRunning: () => false,
    onSessionCreated: () => {},
    onChanged: () => {},
    onError: (task, error) => { errors.push({ name: task.name, error }); },
    assertCleanText: () => {},
    clean: value => value,
  });
  try {
    handlers.get('delivery-schedule:save')!({
      name: '异常任务',
      prompt: '检查状态',
      runtimeKind: 'codex',
      notificationMode: 'error_only',
      schedule: { frequency: 'daily', time: '23:59' },
    });
    handlers.get('delivery-schedule:run')!(tasks[0].id);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(errors.length, 1);
    assert.equal(errors[0].name, '异常任务');
    assert.match(errors[0].error, /模拟创建会话失败/);
    assert.equal(tasks[0].lastRun?.error, '模拟创建会话失败');
  } finally {
    scheduler.stop();
  }
});
