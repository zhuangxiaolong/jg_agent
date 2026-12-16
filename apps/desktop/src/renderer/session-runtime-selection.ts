import type { AgentEvent, ProviderProfile, ReasoningEffort, RuntimeKind, SettingsSnapshot } from '../../../../packages/domain/src';
import { runtimeForModel } from '../../../../packages/domain/src/runtime-compatibility';

export interface SessionProviderChoice { id: string; name: string; baseUrl: string; hasKey: boolean; enabled: boolean; defaultModel?: string; defaultReasoningEffort?: ReasoningEffort; models: Array<{ id: string; name: string; enabled: boolean }> }

export function sessionProviderChoices(settings: SettingsSnapshot | undefined): SessionProviderChoice[] {
  return (settings?.providers ?? []).map((provider: ProviderProfile) => ({
    ...provider,
    enabled: true,
    models: provider.models.map(id => ({ id, name: provider.modelCatalog?.find(model => model.id === id)?.name || id, enabled: true })),
  }));
}

export function pendingRuntimeApprovals(events: AgentEvent[], sessionId: string, active: boolean): AgentEvent[] {
  if (!active || !sessionId) return [];
  const latest = new Map<string, AgentEvent>();
  for (const event of events) {
    if (event.sessionId !== sessionId) continue;
    if (event.type === 'status' && ['completed', 'failed', 'interrupted'].includes(event.text)) latest.clear();
    if (event.type !== 'approval' || !event.approval?.requestId) continue;
    const previous = latest.get(event.approval.requestId);
    if (previous?.approval?.state !== undefined && previous.approval.state !== 'pending') continue;
    latest.set(event.approval.requestId, event);
  }
  return [...latest.values()].filter(event => event.approval?.state === 'pending');
}

/** 根据当前选择的模型标识或显示名称推断默认 Runtime。 */
export function runtimeForSelectedModel(modelId: string, modelName?: string): RuntimeKind | undefined {
  return runtimeForModel(modelId, modelName);
}
