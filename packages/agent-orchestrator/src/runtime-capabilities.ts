import type { RuntimeCapabilityCertification, RuntimeKind } from '../../domain/src';
import { isAntigravityRuntime } from '../../domain/src/runtime-compatibility';

export type RuntimeCapabilityName = 'native_subagents' | 'independent_agent_context' | 'pause_resume' | 'session_recovery' | 'token_usage' | 'cost_usage' | 'tool_permission_interception' | 'worktree_support' | 'event_stream' | 'structured_result' | 'model_request_interception';
export interface RuntimeGovernanceCapability { readonly supported: boolean | 'partial'; readonly enforcementLayer: 'platform' | 'runtime' | 'adapter' | 'none'; readonly notes: string }
export type RuntimeTestStatus = 'passed' | 'failed' | 'not_run' | 'unsupported' | 'unknown';
export const CONTROLLED_ANALYSIS_TEST_SUITE_VERSION = 'agent-orchestration-p0-1';
export interface RuntimeCapabilityObservation { readonly testStatus: RuntimeTestStatus; readonly lastTestedAt?: string; readonly testRunId?: string; readonly detail?: string }
export interface RuntimeCapabilityView extends RuntimeGovernanceCapability { readonly observation: RuntimeCapabilityObservation }
export type RuntimeGovernanceCapabilities = Readonly<Record<RuntimeCapabilityName, RuntimeGovernanceCapability>>;
function capability(supported: boolean | 'partial', enforcementLayer: RuntimeGovernanceCapability['enforcementLayer'], notes: string): RuntimeGovernanceCapability { return Object.freeze({ supported, enforcementLayer, notes }); }

export function certifiedControlledAnalysisCapabilities(certifications: readonly RuntimeCapabilityCertification[], identity: { runtimeKind: RuntimeKind; runtimeVersion: string; providerId: string; modelId: string; wireApi: string }): ReadonlySet<RuntimeCapabilityName> {
  const matching = certifications.filter(item => item.runtimeKind === identity.runtimeKind && item.runtimeVersion === identity.runtimeVersion && item.providerId === identity.providerId && item.modelId === identity.modelId && item.wireApi === identity.wireApi && item.testSuiteVersion === CONTROLLED_ANALYSIS_TEST_SUITE_VERSION && item.testStatus === 'passed' && item.testRunId && item.evidenceRef?.trim() && Number.isFinite(Date.parse(item.testedAt)) && Date.parse(item.testedAt) <= Date.now());
  const runs = new Map<string, Set<RuntimeCapabilityName>>();
  for (const item of matching) {
    const set = runs.get(item.testRunId) ?? new Set<RuntimeCapabilityName>();
    set.add(item.capability);
    runs.set(item.testRunId, set);
  }
  return [...runs.values()].find(set => ['tool_permission_interception', 'model_request_interception', 'independent_agent_context', 'event_stream'].every(name => set.has(name as RuntimeCapabilityName))) ?? new Set<RuntimeCapabilityName>();
}

/** 依据当前适配器已接入的协议声明能力，不把上游产品能力当成本平台能力。 */
export function runtimeCapabilityMatrix(kind: RuntimeKind, executionMode: 'native' | 'controlled_analysis' = 'native'): RuntimeGovernanceCapabilities {
  if (kind === 'antigravity_cli') {
    return Object.freeze({
      native_subagents: capability(false, 'none', 'Headless CLI 的子 Agent 未接入精工任务图。'),
      independent_agent_context: capability(true, 'adapter', '精工为每个 CLI 会话使用独立目录和会话映射。'),
      pause_resume: capability(false, 'none', '支持取消，尚不支持暂停运行中的 turn。'),
      session_recovery: capability('partial', 'adapter', '映射 CLI conversation ID，不能恢复在途工具调用。'),
      token_usage: capability('partial', 'adapter', '归一化 CLI 返回的 Token 用量，缺失值保留未知。'),
      cost_usage: capability(false, 'none', '中转站实际费用未知。'),
      tool_permission_interception: capability(false, 'none', '使用 CLI 自身 Gemini settings deny 策略，未接精工原生工具审批桥接。'),
      worktree_support: capability(false, 'none', 'CLI Headless 会话不声明隔离写入与合并能力。'),
      event_stream: capability(true, 'adapter', '解析官方 stream-json 事件并映射精工消息。'),
      structured_result: capability('partial', 'adapter', '映射 CLI 终态和 Token 用量。'),
      model_request_interception: capability(false, 'none', 'CLI 内部模型调用不暴露给精工预算网关。'),
    });
  }
  if (isAntigravityRuntime(kind)) {
    const controlled = executionMode === 'controlled_analysis';
    return Object.freeze({
      native_subagents: controlled
        ? capability(false, 'none', '受控分析模式关闭原生子代理，由平台契约与预算编排。')
        : capability(true, 'runtime', 'Antigravity SDK 原生 Subagents 已启用，可分派专业只读子 Agent 并行分析。'),
      independent_agent_context: capability(true, 'adapter', '每个精工会话使用独立的 Antigravity 会话绑定。'),
      pause_resume: capability(false, 'none', '可取消任务，未完成工具不会自动重放。'),
      session_recovery: capability('partial', 'adapter', '恢复已持久化的对话上下文。'),
      token_usage: capability('partial', 'adapter', '归一化 Runtime 返回的用量，缺失字段保留未知。'),
      cost_usage: capability(false, 'none', '中转站实际费用未知。'),
      tool_permission_interception: capability(true, 'platform', '只注册精工平台工具，写入和浏览器操作逐次审批。'),
      worktree_support: capability(true, 'platform', '通过平台绑定隔离工作区。'),
      event_stream: capability(true, 'adapter', '结构化事件映射为精工会话事件。'),
      structured_result: capability('partial', 'adapter', '适配器封装终态和用量。'),
      model_request_interception: capability(false, 'none', '模型请求由 Runtime 内部执行。'),
    });
  }
  if (!['codex', 'jinggong', 'claude_agent_sdk'].includes(kind)) throw new GovernanceError('unsupported_runtime');
  const claude = kind === 'claude_agent_sdk';
  const controlled = executionMode === 'controlled_analysis' && !claude;
  // 受控分析适配器已经接入，但当前版本没有可复现的 Runtime 兼容性实测证据。
  // 能力声明必须以已验证的治理边界为准，不能因为适配器存在就放行严格任务。
  const controlledGovernanceValidated = false;
  const strictControlled = controlled && controlledGovernanceValidated;
  const nativeSubagentCapability = executionMode === 'native' && kind === 'codex'
    ? capability(true, 'runtime', 'Codex 原生 Multi-Agent V2 已启用，可并行派生子 Agent 协作。')
    : executionMode === 'native' && claude
      ? capability(true, 'runtime', 'Claude Agent SDK 原生 Subagents 已启用，可分派专业只读子 Agent 并行分析。')
      : capability(false, 'none', controlled ? '受控分析模式关闭原生子代理，由平台契约与预算编排。' : '当前 Runtime 未启用原生子代理，使用平台受控任务编排。');
  return Object.freeze({
    native_subagents: nativeSubagentCapability,
    independent_agent_context: capability(true, 'platform', '平台为每个任务创建独立 Runtime 会话，上下文由平台编排。'),
    pause_resume: capability(false, 'none', '当前只有取消/中断；不支持保存执行栈后继续，不会自动重放工具调用。'),
    session_recovery: capability(controlled ? false : 'partial', 'adapter', controlled ? '受控分析请求循环不恢复在途请求；中断后保留审计，由平台决定是否重试。' : claude ? '依赖已持久化 native session ID 及 SDK resume；不恢复在途工具执行。' : '支持 thread/resume 恢复会话上下文；不恢复在途工具执行。'),
    token_usage: capability(false, 'none', '当前适配器未归一化并持久化权威 token usage；缺失值保持 unknown。'),
    cost_usage: capability(false, 'none', '当前未采集可审计实际费用；不依据 token 或固定单价伪造费用。'),
    tool_permission_interception: capability(controlled ? strictControlled : 'partial', 'platform', controlled && !strictControlled ? '受控分析适配器虽已接入，但尚无兼容性实测证据，暂不能宣称完整工具权限拦截；自动子 Agent 继续阻塞。' : controlled ? '受控分析仅暴露项目与字典只读工具，全部经契约网关，不提供原生命令、写入、插件或外部工具。' : claude ? 'SDK 普通会话默认完整文件读写与命令访问，按当前系统用户权限直接执行；平台工具网关不覆盖全部原生工具。' : 'Codex/精工普通会话默认完整文件读写与命令访问，不逐次审批；平台动态工具网关及请求归属校验不构成工作区外访问限制。'),
    worktree_support: capability(true, 'platform', '隔离 Git worktree 由平台创建和绑定；不是 Runtime 原生隔离声明。'),
    event_stream: capability(true, 'adapter', '适配器提供消息、工具摘要和终态事件；摘要不是权威工具调用计数。'),
    structured_result: capability('partial', 'adapter', '目前仅有终态及平台结果封装，不保证模型输出符合业务结构化 Schema。'),
    model_request_interception: capability(strictControlled, strictControlled ? 'platform' : 'none', controlled && !strictControlled ? '受控分析适配器虽已接入，但尚无兼容性实测证据，暂不能宣称模型请求限额；自动子 Agent 继续阻塞。' : controlled ? '受控分析的每次 HTTP 请求前由平台预留请求预算，适配器不自动重试，超限不发送。' : '平台可统计启动的 turn，不能拦截 Runtime 内部每个模型请求或内部重试。'),
  });
}

/** 将静态接入声明与本次实测结果分开，未执行时永远保持 unknown/not_run。 */
export function runtimeCapabilityView(kind: RuntimeKind, observations: Partial<Record<RuntimeCapabilityName, RuntimeCapabilityObservation>> = {}, executionMode: 'native' | 'controlled_analysis' = 'native'): Readonly<Record<RuntimeCapabilityName, RuntimeCapabilityView>> {
  const declared = runtimeCapabilityMatrix(kind, executionMode);
  return Object.freeze(Object.fromEntries(Object.entries(declared).map(([name, capability]) => [name, { ...capability, observation: observations[name as RuntimeCapabilityName] ?? { testStatus: capability.supported === false ? 'unsupported' : 'not_run' } }])) as Record<RuntimeCapabilityName, RuntimeCapabilityView>);
}

export class GovernanceError extends Error {
  constructor(readonly code: string) { super(`任务治理拒绝：${code}`); this.name = 'GovernanceError'; }
}

/** Codex 与 Jinggong 子 Agent 不要求 Runtime/模型预认证，任务执行仍受契约网关与预算约束。 */
export function automaticAgentTaskAvailability(kind: RuntimeKind): { available: boolean; reason?: string } {
  if (kind === 'antigravity_cli') return { available: false, reason: 'Antigravity CLI 已停用。' };
  if (isAntigravityRuntime(kind)) return { available: true, reason: 'Antigravity SDK 已支持原生 Subagents 与精工受控子 Agent 协作。' };
  return { available: true, reason: '子 Agent 启动无需 Runtime、Provider 或 Model 预认证，执行时仍按任务契约和预算检查。' };
}
