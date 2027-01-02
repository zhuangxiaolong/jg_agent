# 跨 Runtime 协同开发与独立审查方案（Codex / Claude / Gemini）

- 文档类型：技术方案
- 状态：方案初稿，待产品确认
- 适用项目：精工 Agent Windows 桌面端
- 方案范围：Codex 开发 → 可配置审查 Runtime（Codex / Claude Agent SDK / Antigravity SDK）独立只读审查 → Codex 核实并修复 → 复审及验证
- 编写日期：2027-01-02
- 实施状态：尚未实施，本文件不代表代码、构建或真实模型联调已完成

## 1. 结论与目标

建议在现有 AgentTask、专家协作、Runtime Adapter、Git 快照和 Verification Service 上增加一层跨 Runtime 工作流编排。用户向 Codex 提出一次开发任务，由精工 Agent 管理后续阶段。

流程目标如下：

1. Codex 按用户任务实施代码。
2. 平台冻结本轮代码版本和需求上下文。
3. 独立审查模型（不限 Gemini，可配置 Codex、Claude 或 Gemini，并支持独立配置审查中转站与 Runtime）在独立上下文、只读权限下审查实际代码与变更。
4. Codex 重新核实每个问题，仅在问题成立且修复权限明确时实施修改。
5. 平台重新审查修复后的版本，并运行项目要求的真实构建、回归和适用的接口验证。
6. 平台依据审查状态和验证证据给出最终结果。模型自述“已修复”不等于问题已关闭。

建议默认最多自动修复 2 轮，最多审查 3 次。达到上限、模型意见冲突、审查不完整或涉及未授权高风险动作时停止自动流程，保留工作区和证据供人工处理。

## 2. 当前实现事实与设计假设

### 2.1 已从当前源码确认的事实

仓库为精工 Agent Electron/React/TypeScript 桌面应用。以下能力已存在：

- Runtime 能力定义支持 Codex 原生多 Agent及 Antigravity SDK 多 Agent，Runtime 会话均支持进程复用。定义位置为 `packages/domain/src/runtime-capabilities.ts`。
- Gemini 模型可路由到 Antigravity SDK。任务运行器能够按任务契约选定 Runtime、模型、Provider 和凭据，位置为 `packages/domain/src/runtime-compatibility.ts`、`apps/desktop/src/main/agent-tasks.ts`。
- 专家任务支持通过 `execution` 指定模型和 Runtime，且可选择只读任务或隔离工作区开发任务，位置为 `apps/desktop/src/main/expert-collaboration.ts`。
- AgentTask 有权限契约、预算、依赖、审计事件和结构化结果；代码证据可关联文件 SHA-256，位置为 `packages/domain/src/engineering.ts`、`apps/desktop/src/main/agent-tasks.ts`。
- Antigravity SDK 支持项目读工具、按条件提供写工具、浏览器和 Windows 命令工具。受控任务可通过工具网关检查权限，位置为 `packages/agent-runtime/src/antigravity-adapter.ts` 和 `apps/desktop/src/main/agent-tasks.ts`。
- SessionGitService 记录会话工作区前后状态并维护变更归属，位置为 `apps/desktop/src/main/session-git.ts`。
- TaskWorkspaceManager 创建任务 Worktree 前要求父工作区干净；任务工作区集成目前是只读预检，没有实际 merge/cherry-pick，位置为 `packages/git-connector/src/task-workspace.ts`。
- VerificationRunService 可按顺序执行验证步骤，失败后停止后续步骤，位置为 `apps/desktop/src/main/verification-service.ts`。
- 会话终态目前会结束 Runtime、检查 Git 变更并触发自动构建流程，位置为 `apps/desktop/src/main/session-turn-service.ts`。
- 当前结构化 AgentTask 结果要求至少有一条有效问题证据。零问题审查没有独立的覆盖证据协议，不能直接可靠表达“审查完整且无发现”。
- Antigravity SDK 的平台治理能力声明中，模型请求拦截能力未认证，Token 用量为部分支持、实际费用未知，位置为 `packages/agent-orchestrator/src/runtime-capabilities.ts`。

以上是静态源码检查结果，尚未在本轮对运行时、中转站或模型进行实测。

### 2.2 设计建议与假设

- 审查模型不限 Gemini，支持配置 `codex`、`claude_agent_sdk`、`antigravity_sdk`（Gemini），并允许为审查阶段单独配置中转站（Provider）、Runtime 与模型。
- 审查 Runtime 仅读取冻结/锁定版本，不修改代码、不运行命令、不提交或推送。
- 若配置的审查 Runtime/模型与开发阶段相同，允许用于“独立上下文复核”，但界面应显式提示“同模型/同 Runtime 审查（非异构跨模型）”。
- 首期在同一主会话工作区中采用单一写入方，避免增加未经验证的 Worktree 合并流程。
- 是否启用自动修复、可自动处理的问题等级、预算和审查配置（中转站 / Runtime / 模型）由用户/项目策略明确配置。
- 审查失败不能默认为通过；是否阻断交付应有显式策略，建议默认阻断“独立审查通过”状态。

## 3. 架构

```mermaid
flowchart TD
    U[用户开发任务] --> C[Codex 开发阶段]
    C --> S[平台冻结 Git 快照与需求版本]
    S --> V[构建与回归验证]
    S --> G[独立只读审查<br/>可配置 Provider / Runtime / 模型<br/>Codex / Claude / Gemini]
    V --> A[平台合并阶段结果]
    G --> A
    A --> Q{有已确认且可自动处理的问题?}
    Q -->|有| R[Codex 核实并修复]
    R --> S2[生成新快照]
    S2 --> V
    S2 --> G2[独立复审]
    G2 --> A2[平台复核问题状态]
    A -->|无阻断问题| F[最终验证和交付证据]
    A2 -->|问题关闭| F
    A2 -->|仍未解决或有争议| H[暂停并提示人工处理]
```

建议新增主进程 `CrossRuntimeWorkflowService`，作为阶段状态机和 Runtime 任务的协调者。它不直接代替 Runtime Adapter、AgentTaskRunner、SessionGitService 或 VerificationRunService。

服务负责：

- 创建工作流及不可变策略快照。
- 管理开发、快照、审查、修复、复审、验证和终态。
- 在每个阶段绑定真实 Runtime、模型、Provider、任务契约及代码快照。
- 校验任务依赖、取消、超时、预算和状态版本。
- 持久化事件、发现项、证据及失败原因。
- 阻止旧快照的审查结果用于新代码版本。
- 汇总分级证据及用户可读进度。

### 3.1 状态机

建议工作流状态：

`CREATED → DEVELOPING → SNAPSHOTTING → REVIEWING → REPAIRING → REVERIFYING → FINALIZING → COMPLETED`

终止/暂停状态：

- `BLOCKED`：配置、权限、环境或依赖阻止继续。
- `NEEDS_HUMAN`：模型存在争议、高风险变更或超过轮次。
- `FAILED`：阶段技术失败且策略允许终止。
- `CANCELLED`：用户取消。
- `INTERRUPTED`：应用退出，执行结果需恢复核验。

所有状态变更使用工作流 `stateVersion` 做乐观并发校验。模型请求期间不持有数据库事务。已知结果不明的副作用任务不得自动重放。

### 3.2 阶段并发

冻结代码快照后，可并行执行 Gemini 审查与不修改源码的构建/测试。二者必须绑定相同快照。任一阶段发现代码版本变化时，当前审查及验证结果作废，重新确认后再继续。

Codex 修复只能在本轮审查结果完成、问题已去重并经平台检查后启动。避免开发 Agent 和审查 Agent 同时访问可写状态。

## 4. 模型隔离与权限

| 能力 | Codex 开发/修复 | Gemini 审查 |
|---|---|---|
| 读取源码、项目规范和需求 | 允许 | 允许，按审查范围 |
| 查看本轮 Git diff | 允许 | 允许，绑定冻结快照 |
| 写入源码 | 按会话与任务权限 | 禁止 |
| 删除文件 | 按显式任务契约 | 禁止 |
| 执行命令、构建、测试 | 由项目/任务权限控制 | 禁止 |
| 网络和数据库访问 | 由显式授权及环境策略控制 | 禁止 |
| 提交、推送、合并 | 仅交付阶段按现有授权 | 禁止 |
| 调用原生子 Agent | 按协作模式 | 首期关闭 |

- `workspaceMode: read`、无 `write_workspace` 权限的任务契约适用于所有审查 Runtime。
- **审查中转站与 Runtime 解耦校验**：启动审查前，平台必须校验所选 `reviewProviderId` 存在且已配置 API Key、`reviewModel` 在该中转站模型列表中可用、`reviewRuntimeKind`（支持 `auto` 按模型推断或显式指定 `codex` / `claude_agent_sdk` / `antigravity_sdk`）与模型兼容，且对应 Runtime 已启用。若审查配置失效，阶段直接置为 `BLOCKED`，禁止静默回退到开发阶段模型或默认中转站。
- **不同审查 Runtime 的只读收紧要求**：
  - `antigravity_sdk`（Gemini）：在审查模式中从工具清单移除 `execute_command`、写入、删除、浏览器工具；同步调整系统提示词去掉写/命令引导；关闭 `isFullAccess`（改为 `() => false`），并补齐 `shellToolEnabled: false` 支持。
  - `claude_agent_sdk`（Claude）：使用 `controlledMode: true`、`delegationMode: 'off'`，仅暴露受控只读工具，限制 `authorizedDirectories` 为空并经过 `toolGateway` 检查。
  - `codex`：启用 `controlled_analysis` 模式（禁用原生子 Agent 与写入/命令工具），使用独立只读会话与平台 `toolGateway`。
- **公共工具网关缺口**：当前 `createAgentTaskToolGateway`（`apps/desktop/src/main/agent-tasks.ts`）未将 `search_project_files` 列入白名单，审查模式需补齐只读搜索工具放行及路径过滤，避免被当作 `unknown_tool` 拒绝。
- 任何权限缺失或未经支持的工具调用都应拒绝并审计，不得静默放宽。

审查上下文应包含用户原始任务、确认过的验收标准、适用 AGENTS.md/开发规范、快照 diff 和必要源码。首次独立审查不应包含 Codex 的内部推理、完整聊天过程或自我评估，以减少锚定。复审可提供上轮问题 ID 和待核实行为，但审查模型仍须重新读取新快照证据。

## 5. 审查协议与证据

### 5.1 结构化结果

建议新增版本化的 `ReviewResultV2`，独立于通用 AgentTask 分析结果：

```json
{
  "schemaVersion": 2,
  "outcome": "completed",
  "coverage": [
    {
      "path": "由平台核验的项目相对路径",
      "lineStart": 1,
      "lineEnd": 80
    }
  ],
  "findings": [
    {
      "id": "平台生成",
      "title": "审查问题标题",
      "severity": "high",
      "category": "transaction",
      "detail": "问题原因和触发条件",
      "impact": "可能影响",
      "evidence": [
        {
          "path": "由平台核验的项目相对路径",
          "lineStart": 20,
          "lineEnd": 35
        }
      ],
      "suggestion": "修复建议",
      "verification": "建议验证方法"
    }
  ],
  "unresolved": []
}
```

以上为协议结构示意，不是实际审查结果。审查模型不能自报可信 SHA-256、测试通过、运行费用或人工批准。平台在输出校验后绑定真实文件 hash、快照 ID、Runtime/model ID、时间和 usage 字段。

协议至少支持以下结果：

- `completed`：审查范围完整，可有零条或多条发现。
- `partial`：有明确未覆盖范围。
- `blocked`：无法读取所需证据或环境阻塞。
- `failed`：Runtime/协议错误。

零问题通过必须有有效的 coverage 证据。问题证据必须属于同一快照，并匹配平台实际观察到的文件内容和行号。未经读取的文件、截断 diff 或过期快照不能作为完整审查依据。

### 5.2 发现项状态

`OPEN → CONFIRMED → FIXING → FIXED → VERIFIED`

补充状态：

- `DISPUTED`：Codex 提交有依据的异议。
- `REOPENED`：Gemini 复审确认仍存在。
- `MANUAL_REQUIRED`：超出授权或需要业务判断。
- `ACCEPTED_RISK`：由有权限的用户明确接受风险。

Codex 可以建议 `FIXED`，不能自行设为 `VERIFIED`。平台依据复审、验证证据及必要的人工确认更新最终状态。

## 6. 自动修复策略

Codex 收到结构化问题后，对每项依次执行：

1. 重新读取对应源码及调用链。
2. 判断问题是否成立，并提供代码证据。
3. 判断是否在原始任务、文件范围、权限和技术代际范围内。
4. 在范围内修复，并按项目要求补齐回归场景。
5. 输出修改文件、修复原因、未解决事项。
6. 由平台计算新代码快照，运行验证，重新触发 Gemini 复审。

默认规则：

| 问题等级 | 自动化建议 |
|---|---|
| P0 严重：数据丢失、重复扣账、权限绕过 | 阻断；默认需要人工决定修复方式 |
| P1 高：核心业务错误、事务破坏、关键异常 | 问题确认且范围明确时可自动修复 |
| P2 中：边界缺陷、性能或异常处理问题 | 可自动修复并要求回归验证 |
| P3 低：低风险维护建议 | 仅列出，不自动扩展任务 |
| P4 参考建议 | 展示，不作为交付阻断条件 |

severity 的具体阈值、自动修复权限和最大轮次需要作为明确配置保存，不能由模型自行改变。

出现以下任一条件时停止自动修复：

- 同一发现项连续两轮没有关闭。
- 连续修复没有有效代码变化。
- 超出最大修复轮数、预算或超时。
- 涉及数据库写入、数据迁移、生产系统、部署或删除文件。
- 需要扩大用户原始授权范围。
- Codex 与 Gemini 对业务规则存在无法用仓库证据解决的冲突。
- 新版本触发更高等级问题。
- 审查或验证不能取得可信证据。

## 7. Git 快照与代码归属

建议继续复用 SessionGitService，并为工作流每轮建立不可变快照和快照指纹：

- `S0`：本轮开发前基准。
- `S1`：Codex 初次开发完成。
- `S2`：第一轮修复完成。
- `S3`：第二轮修复完成。

第一轮 Gemini 检查 `S0 → S1`；后续轮次检查修复增量和最终整体影响。每条 finding 绑定创建时的快照 ID、文件 Hash 和行范围。

工作流运行期间，如发现用户或外部进程变更了参与审查的文件：

1. 将相关审查状态标记为 stale。
2. 暂停自动修复。
3. 重新采集快照并核实代码归属。
4. 只有确认后才能重新开始审查。

首期不执行自动 merge/cherry-pick。现有任务 Worktree 集成是预检能力，且创建 Worktree 要求父工作区干净，不能假设它能直接接纳已修改的开发工作区。

## 8. 数据与事件模型

优先增量扩展现有 SQLite 存储、AgentTask 和审计体系，避免复制 Runtime 完整原始日志。建议新增以下逻辑实体，实际表名随现有迁移规范确定：

| 实体 | 关键内容 |
|---|---|
| Workflow | 主会话/项目、Runtime 和模型、策略快照、状态、轮数、快照、stateVersion |
| Stage | 阶段类型、任务 ID、Runtime、模型、状态、耗时、终止原因 |
| Finding | 稳定 ID、严重度、证据、代码版本、修复状态、复审状态 |
| FindingHistory | 状态变更、修复摘要、异议、人工决定及证据引用 |

状态流、问题变更和模型用量保留关联 ID。提示词中的凭据、API Key、Token 和连接串不得写入工作流记录、审查结果或普通日志。

## 9. 前端交互

建议在会话设置增加“跨模型协同开发”配置（审查侧支持完全独立的 Provider / Runtime / 模型组合）：

- 独立审查开关。
- 开发 Runtime/model（默认跟随当前主会话）。
- **审查中转站（Provider）**：下拉选择任意已配置 API Key 的中转站，允许与开发阶段不同。
- **审查 Runtime**：支持 `codex`、`claude_agent_sdk`、`antigravity_sdk`（可提供“按模型自动推断”选项，也支持显式锁定 Runtime）。
- **审查模型**：从所选审查中转站的模型目录中选择，不限 Gemini（可选 Codex、Claude、Gemini 等已接入模型）。
- 异构提示：当审查 Runtime 与模型均与开发阶段相同时，在配置区展示非阻断提示“当前为同模型独立上下文审查，未启用跨模型异构”。
- 自动修复开关。
- 最大修复轮次。
- 可自动修复等级。
- 审查未完成时的交付策略。

建议配置数据结构示意：

```ts
export interface CrossRuntimeReviewConfig {
  enabled: boolean;
  /** 审查中转站 ID，允许与开发会话不同 */
  providerId: string;
  /** 显式指定审查 Runtime，不传则按 model 兼容规则推断 */
  runtimeKind?: 'codex' | 'claude_agent_sdk' | 'antigravity_sdk';
  /** 审查模型 ID，必须属于所选 providerId 的模型列表 */
  model: string;
  autoRepair: boolean;
  maxRepairRounds: number;
  autoRepairMaxSeverity: 'low' | 'medium' | 'high';
  onReviewIncomplete: 'block_verified' | 'warn_only';
}
```

聊天界面使用可折叠的阶段进度卡片展示开发、快照、审查、修复、复审、构建测试及最终状态。问题详情展示真实文件位置、证据、Codex 核实结果、修复 diff、复审结论和验证证据路径。

前端复用现有 React 组件、IPC 和任务事件，按工作流 ID/会话 ID 隔离增量更新。不得以高频轮询或整树刷新影响输入框击键响应；Diff 和长审查内容按需加载。所有状态标签必须来自平台状态，不能根据模型文案推断“通过”。

## 10. 变更范围建议

### 建议新增

- `packages/domain/src/cross-runtime-workflow.ts`：工作流、阶段、发现项和策略类型。
- `packages/agent-orchestrator/src/cross-runtime-workflow.ts`：状态机和转换规则。
- `apps/desktop/src/main/cross-runtime-workflow-service.ts`：主编排服务。
- `apps/desktop/src/main/review-result-service.ts`：结果解析、证据绑定和 finding 生命周期。
- `apps/desktop/src/main/ipc/cross-runtime-workflow-ipc.ts`：配置及工作流查询/控制。
- `apps/desktop/src/renderer/components/CrossRuntimeProgress.tsx`：阶段进度。
- `apps/desktop/src/renderer/components/ReviewFindingsPanel.tsx`：审查问题列表与详情。

### 需要核对后修改

- `apps/desktop/src/main/session-turn-service.ts`：区分 Runtime turn 终态和工作流终态，避免开发阶段先结束会话、先发送完成通知、先启动自动构建或提前 `followups.drain` 导致排队消息改写代码破坏快照。
- `apps/desktop/src/main/agent-tasks.ts`：为审查任务创建专用只读契约；在 `createAgentTaskToolGateway` 补齐 `search_project_files` 白名单与路径过滤；关闭审查模式下 Antigravity 的 `isFullAccess`；增加可验证的 V2 coverage 结果。
- `apps/desktop/src/main/agent-orchestration.ts`：允许协调服务显式指定审查 `providerId`、`runtimeKind`、`model` 和任务依赖。
- `packages/agent-runtime/src/antigravity-adapter.ts`：允许审查模式采用最小只读工具清单、消费 `shellToolEnabled: false` 并同步精简系统提示词。
- `packages/agent-runtime/src/claude-agent-sdk-adapter.ts` / `codex` 受控模式适配器：核对并确保作为审查 Runtime 时只暴露只读受控工具。
- `apps/desktop/src/main/session-git.ts`：每轮快照与过期检查。
- `apps/desktop/src/main/verification-service.ts`：验证报告关联工作流和快照。
- `packages/storage/src/migrations.ts`：仅在现有结构无法表达状态时增量迁移。
- Preload、IPC、ComposerBar、会话状态和相关测试。

以上路径是基于本轮源码搜索提出的候选范围，开发前必须复核真实同类实现、调用点和 dirty state。

## 11. 验收清单

### 协作流程

- Codex 开发后，仅在实际存在源码变更时触发审查。
- Gemini 审查独立于开发上下文，绑定实际快照。
- Gemini 零发现时，必须提供有效 coverage 才能记录为完成。
- 审查问题经过 Codex 核实、修改后生成新快照。
- 修复后由 Gemini 重新读取新版本并复审。
- 达到轮数、预算或冲突条件时停止自动流程并保留现状。

### 权限与证据

- Gemini 无法写入、删除、执行命令、访问数据库、提交或推送。
- 未验证路径、过期快照、截断文件不能支持“已完整审查”。
- 每项 finding 可追溯到真实源码路径、快照和 Hash。
- 模型输出不构成构建、接口、数据库或现场验证证据。
- 任何待验证项均明确显示未执行/受阻原因。

### 稳定性与桌面体验

- 取消、超时、Runtime 故障和应用重启不会错误重放副作用任务。
- 同一终态事件重复送达不会重复触发修复或最终通知。
- 后台阶段更新不造成无变化重复刷新。
- 输入框持续可用，不阻塞用户输入。
- 保留现有单 Runtime 工作流及历史任务展示。

## 12. 分期建议

| 阶段 | 建设目标 | 交付条件 |
|---|---|---|
| P0 独立审查 | Codex 开发完成后，使用可配置审查中转站 / Runtime（Codex、Claude、Gemini）绑定快照只读审查，展示问题和完整性 | 零问题与有问题两种结构化结果均可核验；权限和版本绑定测试通过 |
| P1 自动修复 | Codex 核实并修复指定等级问题，自动复审并支持轮次上限 | finding 生命周期、争议、阻断、修复上限和状态恢复测试通过 |
| P2 工程完善 | MES/WMS 规则包、预算统计、更多 Runtime、长期稳定性 | 真实双 Runtime 联调、构建/回归、异常恢复和桌面交付验收通过 |

工作量尚未估算。本方案此前的时间估算属于初步建议，需在拆分工程任务、核对实现依赖之后再确认。

## 13. 风险与未决事项

| 事项 | 当前判断 | 后续确认 |
|---|---|---|
| Gemini Provider/model 是否可用于真实审查 | 源码具备配置入口，当前未实测 | 现场检查各审查中转站（Codex / Claude / Gemini）有效配置，分别执行真实只读联调 |
| Antigravity 最小只读工具模式 | 现有受控工具网关可治理，但需进一步收紧工具暴露（含 `isFullAccess: false`、网关放行 `search_project_files`） | 设计并验证 `antigravity_sdk` / `claude_agent_sdk` / `codex` 三种 Runtime 的最小只读工具集与越权拒绝 |
| 当前会话完成语义 | Runtime 终态会触发现有完成流程及 `followups.drain` | 评估并实现排队消息与终态通知挂起，直到工作流进入终态 |
| 零问题审查协议 | 当前通用结果不支持可靠表达 | 新增覆盖证据协议并保证旧结果兼容 |
| 审查模型费用控制 | Antigravity 费用能力当前未被认证 | 先使用模型请求、时间和修复轮数限制；不承诺精确费用硬门禁 |
| 自动修复到何种严重等级 | 业务策略未确认 | 默认高风险人工决策，低风险可配置自动处理 |
| 审查失败后的交付行为 | 产品策略未确认 | 建议停止并清晰标记未验证，不报告“审查通过” |

## 14. 证据状态和下一步

- 源码现状：已只读检查相关 Runtime、AgentTask、编排、Git 和验证代码。
- 方案设计：已完成初稿。
- 代码修改：未执行。
- 构建和测试：未执行。
- Codex/Gemini 真实模型联调：未执行。
- 数据库落账：不适用，本次未连接数据库。

实施前建议先确认：首期是否包含自动修复、可自动处理的最大严重等级、最大修复轮次、审查失败的交付策略，以及是否需要 Claude 作为争议复核模型。
