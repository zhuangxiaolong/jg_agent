import type { AntigravityRuntimeKind, ProviderProfile, RuntimeKind } from './index';

export function isClaudeModel(provider: { id?: string; modelCatalog?: ProviderProfile['modelCatalog'] }, modelId: string): boolean {
  const catalogModel = provider.modelCatalog?.find(model => model.id === modelId);
  return runtimeForModel(modelId, catalogModel?.name) === 'claude_agent_sdk';
}
export function isRetiredRuntime(kind?: string): boolean {
  return kind === 'jinggong';
}

export function runtimeForModel(modelId: string, modelName?: string): 'codex' | 'claude_agent_sdk' | 'antigravity_sdk' {
  const identity = `${modelId} ${modelName ?? ''}`;
  if (/(?:^|[^a-z])(?:gemini|gmini)(?:$|[^a-z])/i.test(identity)) return 'antigravity_sdk';
  return /(?:^|[^a-z])claude(?:$|[^a-z])/i.test(identity) ? 'claude_agent_sdk' : 'codex';
}

export function isAntigravityRuntime(kind?: RuntimeKind): kind is AntigravityRuntimeKind {
  return kind === 'antigravity_sdk';
}

export function resolveModelRuntime(provider: { id?: string; modelCatalog?: ProviderProfile['modelCatalog'] } | undefined, model: string, preferred?: RuntimeKind): RuntimeKind {
  const inferred = runtimeForModel(model, provider?.modelCatalog?.find(entry => entry.id === model)?.name);
  return inferred === 'antigravity_sdk' && preferred === 'antigravity_cli' ? preferred : inferred;
}
