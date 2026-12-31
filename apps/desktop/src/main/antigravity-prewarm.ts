import { existsSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import type { RuntimeLifecycleEvent } from '../../../../packages/agent-runtime/src';
import { AntigravityRuntimeAdapter, type AntigravityOptions } from '../../../../packages/agent-runtime/src/antigravity-adapter';

export interface AntigravityPrewarmPolicy { enabled: boolean; idleTtlMs: number; maxIdleInstances: number; }
export interface AntigravityPrewarmSpan { stage: 'runtime.spawn' | 'runtime.initialize'; durationMs: number; }
export interface AntigravityPrewarmResult { adapter: AntigravityRuntimeAdapter; spans: AntigravityPrewarmSpan[]; }

/** Antigravity 预热默认值：默认关闭以彻底消除空闲 python.exe / localharness.exe 占用，会话实际发送时按需加载。 */
export const ANTIGRAVITY_PREWARM_DEFAULTS: Readonly<AntigravityPrewarmPolicy> = Object.freeze({ enabled: false, idleTtlMs: 5 * 60 * 1000, maxIdleInstances: 1 });

/** 共享的 Codex Runtime 复用设置不会默认开启 Antigravity 预热，避免无 Antigravity 会话时常驻 Python 与 localharness。 */
export function resolveAntigravityPrewarmPolicy(shared: { runtimeReuseEnabled: boolean; runtimeReuseIdleTtlMs: number; runtimeReuseMaxIdleInstances: number }): AntigravityPrewarmPolicy {
  return {
    enabled: false,
    idleTtlMs: Math.min(60 * 60 * 1000, Math.max(ANTIGRAVITY_PREWARM_DEFAULTS.idleTtlMs, shared.runtimeReuseIdleTtlMs)),
    maxIdleInstances: Math.min(10, Math.max(ANTIGRAVITY_PREWARM_DEFAULTS.maxIdleInstances, Math.min(shared.runtimeReuseMaxIdleInstances, 1))),
  };
}

interface StandbyEntry {
  adapter: AntigravityRuntimeAdapter;
  promise: Promise<void>;
  spans: AntigravityPrewarmSpan[];
  ready: boolean;
  readyAt?: number;
  disposed: boolean;
  /** 已移交给会话：此后预热池不得再回收或给它挂空闲定时器。 */
  taken: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
}

export interface AntigravityPrewarmOptions {
  executable: string;
  sidecar: string;
  home: string;
  isEnabled?: () => boolean;
  getBaseUrl?: () => string;
  createAdapter?: (options: AntigravityOptions) => AntigravityRuntimeAdapter;
}

/** 应用启动即预热多个常驻 Antigravity SDK Sidecar + localharness + SSE 代理，供新会话直接接管。 */
export class AntigravityPrewarmPool {
  private policy: AntigravityPrewarmPolicy = { ...ANTIGRAVITY_PREWARM_DEFAULTS };
  private standby: StandbyEntry[] = [];
  private filling?: Promise<void>;
  private closed = false;
  private readonly createAdapter: (options: AntigravityOptions) => AntigravityRuntimeAdapter;

  constructor(private readonly options: AntigravityPrewarmOptions) {
    this.createAdapter = options.createAdapter ?? (opts => new AntigravityRuntimeAdapter(opts));
  }

  getPolicy(): AntigravityPrewarmPolicy { return { ...this.policy }; }

  /** 当前待命（含正在预热）实例数量。 */
  get size(): number { return this.standby.length; }

  async updatePolicy(policy: AntigravityPrewarmPolicy): Promise<void> {
    if (typeof policy.enabled !== 'boolean' || !Number.isInteger(policy.idleTtlMs) || policy.idleTtlMs < 1000 || policy.idleTtlMs > 60 * 60 * 1000 || !Number.isInteger(policy.maxIdleInstances) || policy.maxIdleInstances < 1 || policy.maxIdleInstances > 10) {
      throw new Error('Antigravity Runtime 预热策略无效');
    }
    this.policy = { ...policy };
    if (!policy.enabled || this.options.isEnabled?.() === false) {
      await this.clear();
      return;
    }
    // 收缩上限时优先回收尚未就绪、最新创建的实例，保留已就绪的待命实例。
    const overflow = this.standby.length - policy.maxIdleInstances;
    if (overflow > 0) {
      const victims = [...this.standby].sort((left, right) => Number(left.ready) - Number(right.ready) || this.standby.indexOf(right) - this.standby.indexOf(left)).slice(0, overflow);
      await Promise.allSettled(victims.map(entry => this.dispose(entry)));
    }
    for (const entry of this.standby) this.scheduleExpiry(entry);
    if (!this.closed) void this.warm().catch(() => undefined);
  }

  /** 逐个补热到 maxIdleInstances，串行启动避免多进程同时抢占 CPU。 */
  warm(): Promise<void> {
    if (this.filling) return this.filling;
    this.filling = this.fill().finally(() => { this.filling = undefined; });
    return this.filling;
  }

  private canWarm(): boolean {
    return !this.closed && this.policy.enabled && this.options.isEnabled?.() !== false;
  }

  private async fill(): Promise<void> {
    while (this.canWarm()) {
      const dead = this.standby.filter(entry => entry.ready && !entry.adapter.isWorkerAlive());
      if (dead.length) await Promise.allSettled(dead.map(entry => this.dispose(entry)));
      if (this.standby.length >= this.policy.maxIdleInstances) return;
      const entry = this.spawn();
      if (!entry) return;
      await entry.promise;
      // 预热失败时停止本轮补热，避免组件损坏时无限重启进程。
      if (!entry.ready && !entry.taken) return;
    }
  }

  private spawn(): StandbyEntry | undefined {
    if (!this.options.createAdapter && (!existsSync(this.options.executable) || !existsSync(this.options.sidecar))) return undefined;
    let spawnStart: number | undefined;
    let initStart: number | undefined;
    const spans: AntigravityPrewarmSpan[] = [];
    const onLifecycle = (event: RuntimeLifecycleEvent) => {
      const now = performance.now();
      if (event === 'app_server_spawn_start') spawnStart = now;
      else if (event === 'app_server_spawned' && spawnStart !== undefined) { spans.push({ stage: 'runtime.spawn', durationMs: Math.max(0, now - spawnStart) }); spawnStart = undefined; }
      else if (event === 'app_server_initialize_start') initStart = now;
      else if (event === 'app_server_initialized' && initStart !== undefined) { spans.push({ stage: 'runtime.initialize', durationMs: Math.max(0, now - initStart) }); initStart = undefined; }
    };
    const baseUrl = (this.options.getBaseUrl?.() ?? '').replace(/\/v1(?:beta)?\/?$/i, '').replace(/\/$/, '');
    const adapter = this.createAdapter({
      executable: this.options.executable,
      sidecar: this.options.sidecar,
      home: this.options.home,
      baseUrl,
      model: '',
      apiKey: '',
      persistent: true,
      onLifecycle,
    });
    const entry: StandbyEntry = { adapter, promise: Promise.resolve(), spans, ready: false, disposed: false, taken: false };
    this.standby.push(entry);
    entry.promise = adapter.prewarm().then(async () => {
      if (entry.disposed) return;
      // 已被会话接管的实例归会话所有，即使策略变化也不由预热池回收。
      if (this.closed || (!entry.taken && (!this.policy.enabled || !this.standby.includes(entry)))) { await this.dispose(entry); return; }
      entry.ready = true;
      entry.readyAt = performance.now();
      this.scheduleExpiry(entry);
    }, async () => {
      await this.dispose(entry);
    });
    return entry;
  }

  async take(): Promise<AntigravityPrewarmResult | undefined> {
    if (!this.canWarm()) return undefined;
    // 优先取已就绪且存活的实例；没有时接管最早一个正在预热的实例，仍比冷启动快。
    const entry = this.standby.find(item => item.ready && !item.disposed && item.adapter.isWorkerAlive())
      ?? this.standby.find(item => !item.ready && !item.disposed);
    if (!entry) {
      void this.warm().catch(() => undefined);
      return undefined;
    }
    this.standby.splice(this.standby.indexOf(entry), 1);
    entry.taken = true;
    this.clearIdleTimer(entry);
    await entry.promise.catch(() => undefined);
    // 等待期间若预热完成会再次尝试挂定时器，这里再清一次保证移交后绝无定时回收。
    this.clearIdleTimer(entry);
    if (entry.disposed || !entry.ready || !entry.adapter.isWorkerAlive() || this.closed || !this.policy.enabled) {
      await this.dispose(entry);
      if (this.canWarm()) void this.warm().catch(() => undefined);
      return undefined;
    }
    // 立即在后台补热，确保后续新开会话也能零冷启动。
    void this.warm().catch(() => undefined);
    return { adapter: entry.adapter, spans: [...entry.spans] };
  }

  async clear(): Promise<void> {
    const current = this.standby;
    this.standby = [];
    await Promise.allSettled(current.map(entry => this.dispose(entry)));
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.clear();
    await this.filling?.catch(() => undefined);
  }

  private clearIdleTimer(entry: StandbyEntry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }

  private async dispose(entry: StandbyEntry): Promise<void> {
    const index = this.standby.indexOf(entry);
    if (index >= 0) this.standby.splice(index, 1);
    this.clearIdleTimer(entry);
    if (entry.disposed) return;
    entry.disposed = true;
    await entry.adapter.close().catch(() => undefined);
  }

  private scheduleExpiry(entry: StandbyEntry): void {
    this.clearIdleTimer(entry);
    if (entry.taken || entry.disposed || !entry.ready || entry.readyAt === undefined || !this.standby.includes(entry)) return;
    const remaining = Math.max(0, this.policy.idleTtlMs - (performance.now() - entry.readyAt));
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      if (!entry.taken) void this.dispose(entry);
    }, remaining);
    entry.idleTimer.unref?.();
  }
}
