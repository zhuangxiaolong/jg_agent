import type { PerformanceStage } from '../../../../packages/performance/src';

const ANTIGRAVITY_TIMING_SPANS: ReadonlyArray<[key: string, stage: PerformanceStage, operation: string]> = [
  ['prewarm_proxy_init_ms', 'runtime.initialize', 'antigravity.prewarm_proxy_init'],
  ['proxy_init_ms', 'runtime.initialize', 'antigravity.proxy_init'],
  ['agent_enter_ms', 'runtime.initialize', 'antigravity.agent_enter'],
  ['local_setup_ms', 'runtime.initialize', 'antigravity.local_setup'],
  ['chat_dispatch_ms', 'runtime.initialize', 'antigravity.chat_dispatch'],
  ['model_first_ttfb_ms', 'model.queue', 'antigravity.model_first_ttfb'],
  ['model_first_data_ms', 'model.first_token', 'antigravity.model_first_data'],
  ['first_token_ms', 'model.first_token', 'antigravity.first_token'],
  ['ipc_first_delta_ms', 'model.first_token', 'antigravity.ipc_first_delta'],
  ['model_total_ms', 'model.response', 'antigravity.model_total'],
  ['turn_total_ms', 'model.response', 'antigravity.turn_total'],
];

/** 把 Sidecar 分段耗时写入性能遥测；计数类指标拼进 operation，便于在性能面板区分本地初始化与模型推理/思考耗时。 */
export function recordAntigravityTimings(record: (stage: PerformanceStage, operation: string, durationMs: number) => void, timings: Record<string, number>): void {
  const flag = (key: string, yes: string, no: string) => timings[key] === undefined ? '' : `.${timings[key] ? yes : no}`;
  const suffix: Record<string, string> = {
    agent_enter_ms: flag('agent_reused', 'agent_reused', 'agent_new') + flag('harness_reused', 'harness_warm', 'harness_cold'),
    model_total_ms: `.calls_${timings.model_calls ?? 0}${timings.model_reused_connections !== undefined ? `.keepalive_${timings.model_reused_connections}` : ''}${timings.thoughts_tokens !== undefined ? `.thoughts_${timings.thoughts_tokens}` : ''}`,
  };
  for (const [key, stage, operation] of ANTIGRAVITY_TIMING_SPANS) {
    const value = timings[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) record(stage, operation + (suffix[key] ?? ''), value);
  }
}
