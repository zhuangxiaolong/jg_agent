import { existsSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import type { RuntimeLifecycleEvent } from '../../../../packages/agent-runtime/src';
import { AntigravityRuntimeAdapter, type AntigravityOptions } from '../../../../packages/agent-runtime/src/antigravity-adapter';

export interface AntigravityPrewarmPolicy { enabled: boolean; idleTtlMs: number; maxIdleInstances: number; }
export interface AntigravityPrewarmSpan { stage: 'runtime.spawn' | 'runtime.initialize'; durationMs: number; }
export interface AntigravityPrewarmResult { adapter: AntigravityRuntimeAdapter; spans: AntigravityPrewarmSpan[]; }

interface StandbyEntry {
  adapter: AntigravityRuntimeAdapter;
  promise: Promise<void>;
  spans: AntigravityPrewarmSpan[];
  ready: boolean;
  disposed: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
}

export interface AntigravityPrewarmOptions {
  executable: string;
  sidecar: string;
  home: string;
  isEnabled?: () => boolean;
  createAdapter?: (options: AntigravityOptions) => AntigravityRuntimeAdapter;
}

/** 应用启动即预热一个常驻 Antigravity SDK Sidecar + localharness，供首次会话直接接管。 */
export class AntigravityPrewarmPool {
  private policy: AntigravityPrewarmPolicy = { enabled: true, idleTtlMs: 15 * 60 * 1000, maxIdleInstances: 5 };
  private standby?: StandbyEntry;
  private closed = false;
  private readonly createAdapter: (options: AntigravityOptions) => AntigravityRuntimeAdapter;

  constructor(private readonly options: AntigravityPrewarmOptions) {
    this.createAdapter = options.createAdapter ?? (opts => new AntigravityRuntimeAdapter(opts));
  }

  async updatePolicy(policy: AntigravityPrewarmPolicy): Promise<void> {
    if (typeof policy.enabled !== 'boolean' || !Number.isInteger(policy.idleTtlMs) || policy.idleTtlMs < 1000 || policy.idleTtlMs > 60 * 60 * 1000 || !Number.isInteger(policy.maxIdleInstances) || policy.maxIdleInstances < 1 || policy.maxIdleInstances > 10) {
      throw new Error('Antigravity Runtime 预热策略无效');
    }
    this.policy = { ...policy };
    if (this.standby?.ready) this.scheduleExpiry(this.standby);
    if (!policy.enabled || this.options.isEnabled?.() === false) {
      await this.clear();
      return;
    }
    if (!this.closed && !this.standby) void this.warm().catch(() => undefined);
  }

  async warm(): Promise<void> {
    if (this.closed || !this.policy.enabled || this.options.isEnabled?.() === false) return;
    if (this.standby && !this.standby.disposed) {
      if (this.standby.ready && !this.standby.adapter.isWorkerAlive()) {
        await this.dispose(this.standby);
      } else {
        await this.standby.promise.catch(() => undefined);
        return;
      }
    }
    if (!this.options.createAdapter && (!existsSync(this.options.executable) || !existsSync(this.options.sidecar))) return;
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
    const adapter = this.createAdapter({
      executable: this.options.executable,
      sidecar: this.options.sidecar,
      home: this.options.home,
      baseUrl: '',
      model: '',
      apiKey: '',
      persistent: true,
      onLifecycle,
    });
    const entry: StandbyEntry = { adapter, promise: Promise.resolve(), spans, ready: false, disposed: false };
    this.standby = entry;
    entry.promise = adapter.prewarm().then(() => {
      if (entry.disposed || this.closed || !this.policy.enabled || this.standby !== entry) return this.dispose(entry);
      entry.ready = true;
      this.scheduleExpiry(entry);
    }, async () => {
      await this.dispose(entry);
    });
    await entry.promise;
  }

  async take(): Promise<AntigravityPrewarmResult | undefined> {
    if (this.closed || !this.policy.enabled || this.options.isEnabled?.() === false) return undefined;
    const entry = this.standby;
    if (!entry || entry.disposed) return undefined;
    this.standby = undefined;
    await entry.promise.catch(() => undefined);
    if (entry.disposed || !entry.ready || !entry.adapter.isWorkerAlive() || this.closed || !this.policy.enabled) {
      await this.dispose(entry);
      return undefined;
    }
    // 立即在后台补热下一个待命实例，确保新开会话也能零冷启动。
    void this.warm().catch(() => undefined);
    return { adapter: entry.adapter, spans: [...entry.spans] };
  }

  async clear(): Promise<void> {
    const current = this.standby;
    this.standby = undefined;
    if (current) await this.dispose(current);
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.clear();
  }

  private async dispose(entry: StandbyEntry): Promise<void> {
    if (this.standby === entry) this.standby = undefined;
    if (entry.disposed) return;
    entry.disposed = true;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    await entry.adapter.close().catch(() => undefined);
  }

  private scheduleExpiry(entry: StandbyEntry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => { void this.dispose(entry); }, this.policy.idleTtlMs);
    entry.idleTimer.unref?.();
  }
}
