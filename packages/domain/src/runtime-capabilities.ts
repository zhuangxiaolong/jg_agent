import type { ActiveRuntimeKind, RuntimeKind } from './index';

export interface RuntimeCapability {
  kind: RuntimeKind;
  displayName: string;
  processReuse: boolean;
  nativeMultiAgent: boolean;
  computerUse: boolean;
  structuredToolEvents: boolean;
  tokenUsageReporting: boolean;
  steerTurn: boolean;
  approvalGranularity: 'tool_call' | 'turn_only' | 'none';
  pluginSupport: 'native_profile' | 'skill_tools' | 'none';
}

export const RUNTIME_CAPABILITIES: Record<ActiveRuntimeKind, RuntimeCapability> = {
  codex: {
    kind: 'codex',
    displayName: 'Codex Runtime',
    processReuse: true,
    nativeMultiAgent: true,
    computerUse: true,
    structuredToolEvents: true,
    tokenUsageReporting: true,
    steerTurn: true,
    approvalGranularity: 'tool_call',
    pluginSupport: 'native_profile',
  },
  claude_agent_sdk: {
    kind: 'claude_agent_sdk',
    displayName: 'Claude Agent SDK Runtime',
    processReuse: false,
    nativeMultiAgent: true,
    computerUse: false,
    structuredToolEvents: true,
    tokenUsageReporting: true,
    steerTurn: false,
    approvalGranularity: 'tool_call',
    pluginSupport: 'skill_tools',
  },
  antigravity_sdk: {
    kind: 'antigravity_sdk',
    displayName: 'Antigravity SDK',
    processReuse: true,
    nativeMultiAgent: true,
    computerUse: false,
    structuredToolEvents: true,
    tokenUsageReporting: true,
    steerTurn: false,
    approvalGranularity: 'tool_call',
    pluginSupport: 'skill_tools',
  },
  antigravity_cli: {
    kind: 'antigravity_cli',
    displayName: 'Antigravity CLI',
    processReuse: false,
    nativeMultiAgent: false,
    computerUse: false,
    structuredToolEvents: false,
    tokenUsageReporting: false,
    steerTurn: false,
    approvalGranularity: 'none',
    pluginSupport: 'none',
  },
};

const RETIRED_JINGGONG_CAPABILITY: RuntimeCapability = {
  kind: 'jinggong',
  displayName: '精工 Runtime（兼容）',
  processReuse: false,
  nativeMultiAgent: false,
  computerUse: false,
  structuredToolEvents: true,
  tokenUsageReporting: true,
  steerTurn: false,
  approvalGranularity: 'tool_call',
  pluginSupport: 'skill_tools',
};

export function getRuntimeCapabilities(kind: RuntimeKind | undefined): RuntimeCapability {
  if (!kind) return RUNTIME_CAPABILITIES.codex;
  if (kind === 'jinggong') return RETIRED_JINGGONG_CAPABILITY;
  return RUNTIME_CAPABILITIES[kind] ?? RUNTIME_CAPABILITIES.codex;
}
