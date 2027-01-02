import { z } from 'zod';
import type { CrossRuntimeReviewConfig, Session } from '../../../../../packages/domain/src';
import type { CrossRuntimeReviewService } from '../cross-runtime-review-service';

const reviewConfigSchema = z.object({
  enabled: z.boolean(),
  providerId: z.string().max(128),
  runtimeKind: z.enum(['codex', 'claude_agent_sdk', 'antigravity_sdk']).optional(),
  model: z.string().max(160),
  autoRepair: z.boolean().default(false),
  maxRepairRounds: z.number().int().min(0).max(5).default(2),
  autoRepairMaxSeverity: z.enum(['low', 'medium', 'high']).default('medium'),
  onReviewIncomplete: z.enum(['block_verified', 'warn_only']).default('block_verified'),
}).strict();

const runReviewSchema = z.object({
  goal: z.string().max(20000).optional(),
  configOverride: reviewConfigSchema.partial().optional(),
}).strict();

export function registerCrossRuntimeReviewIpc(options: {
  handle: (channel: string, fn: (...args: any[]) => any) => void;
  service: CrossRuntimeReviewService;
  session: (value: unknown) => Session;
}): void {
  const { handle, service } = options;

  handle('cross-review:config-get', () => service.getConfig());
  handle('cross-review:config-save', (value: unknown) => {
    const parsed = reviewConfigSchema.parse(value) as CrossRuntimeReviewConfig;
    return service.saveConfig(parsed);
  });
  handle('cross-review:runs', (sessionId: unknown) => {
    const session = options.session(sessionId);
    return service.listRuns(session.id);
  });
  handle('cross-review:start', (sessionId: unknown, payload: unknown) => {
    const session = options.session(sessionId);
    const parsed = payload ? runReviewSchema.parse(payload) : {};
    return service.runReview(session, parsed.goal ?? '', parsed.configOverride);
  });
  handle('cross-review:cancel', (sessionId: unknown) => {
    const session = options.session(sessionId);
    return service.cancelReview(session.id);
  });
}
