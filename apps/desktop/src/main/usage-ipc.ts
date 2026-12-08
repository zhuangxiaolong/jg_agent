import { z } from 'zod';
import type { LocalStore } from '../../../../packages/storage/src';

const amount = z.number().nonnegative().max(1_000_000).optional();
const settings = z.object({
  prices: z.record(z.string().min(1).max(180), z.object({ inputPerMillion: amount, outputPerMillion: amount, cachedPerMillion: amount }).strict()),
  dailyBudget: amount, monthlyBudget: amount,
}).strict().refine(item => Object.keys(item.prices).length <= 300, '模型价格最多配置 300 项');

export function registerUsageIpc(store: LocalStore, handle: (channel: string, callback: (...args: any[]) => unknown) => void) {
  handle('usage:overview', () => ({ records: store.listUsage(), settings: store.getUsageSettings() }));
  handle('usage:settings', (value: unknown) => {
    const input = settings.parse(value);
    store.saveUsageSettings(input);
    return input;
  });
}
