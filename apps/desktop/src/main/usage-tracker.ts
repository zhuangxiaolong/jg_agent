import { classifyUsageError, type UsageRecord } from '../../../../packages/domain/src/usage';
import { cleanPerformanceText } from '../../../../packages/performance/src';
import type { LocalStore } from '../../../../packages/storage/src';

const DEFAULT_FLUSH_INTERVAL_MS = 500;
const DEFAULT_MAX_BATCH_SIZE = 50;
const STARTUP_PRUNE_DELAY_MS = 10_000;

/**
 * 异步防抖批量用量采集器。
 * 对话热路径仅入内存队列，500ms 合并一次 SQLite 事务写入，避免阻塞主进程与流式输出。
 */
export class UsageTracker {
  private readonly queue: UsageRecord[] = [];
  private flushTimer?: ReturnType<typeof setTimeout>;
  private pruneTimer?: ReturnType<typeof setTimeout>;
  private enabled = true;
  private closed = false;
  private readonly flushIntervalMs: number;
  private readonly maxBatchSize: number;

  constructor(
    private readonly store: LocalStore,
    private readonly redact: (text: string) => string,
    options?: { flushIntervalMs?: number; maxBatchSize?: number },
  ) {
    this.flushIntervalMs = options?.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.maxBatchSize = options?.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
    this.refreshSettings();
  }

  refreshSettings(): void {
    try {
      this.enabled = this.store.getUsageSettings().enabled !== false;
    } catch {
      this.enabled = true;
    }
  }

  enqueue(record: UsageRecord): void {
    if (this.closed || !this.enabled) return;
    const safeSummary = record.errorSummary
      ? this.redact(cleanPerformanceText(record.errorSummary)).trim().slice(0, 300)
      : undefined;
    const errorCode = record.errorCode ?? classifyUsageError(safeSummary, record.status);
    this.queue.push({
      ...record,
      ...(errorCode ? { errorCode } : {}),
      ...(safeSummary ? { errorSummary: safeSummary } : {}),
    });
    if (this.queue.length >= this.maxBatchSize) {
      this.flush();
      return;
    }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined;
        this.flush();
      }, this.flushIntervalMs);
      this.flushTimer.unref();
    }
  }

  flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (!this.queue.length) return;
    const batch = this.queue.splice(0, this.queue.length);
    try {
      this.store.saveUsageBatch(batch);
    } catch (error) {
      console.warn('[usage-tracker] 批量写入用量记录失败：', error instanceof Error ? error.message : String(error));
    }
  }

  scheduleStartupPrune(): void {
    if (this.closed || this.pruneTimer) return;
    this.pruneTimer = setTimeout(() => {
      this.pruneTimer = undefined;
      if (this.closed) return;
      try {
        this.store.pruneUsage();
      } catch (error) {
        console.warn('[usage-tracker] 过期用量清理失败：', error instanceof Error ? error.message : String(error));
      }
    }, STARTUP_PRUNE_DELAY_MS);
    this.pruneTimer.unref();
  }

  close(): void {
    if (this.pruneTimer) {
      clearTimeout(this.pruneTimer);
      this.pruneTimer = undefined;
    }
    this.flush();
    this.closed = true;
  }
}
