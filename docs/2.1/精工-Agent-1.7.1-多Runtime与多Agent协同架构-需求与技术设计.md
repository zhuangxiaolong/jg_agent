# 精工 Agent 1.7.1：多 Runtime + 多 Agent 协同架构
## 产品需求说明（PRD）与技术设计（TDD）

- **版本**：1.7.1
- **文档类型**：需求说明 + 技术设计 + Codex 实施任务书
- **目标应用**：精工智能开发平台（原精工 Agent）
- **目标分支/目录**：`develop` / `desktop-poc`
- **目标平台**：Windows 桌面端优先，本地运行
- **编写日期**：2026-12-11
- **实施主体**：Codex
- **总体原则**：保留现有可用能力，在现有代码基础上渐进升级；不推倒重写，不以某一个 AI 厂商作为平台核心。

---

# 0. 给 Codex 的执行要求（先读）

本文件既是需求，也是开发约束。开始编码前必须先完成仓库审计，并严格按阶段实施。

## 0.1 仓库信息

目标仓库：

`https://github.com/zhuangxiaolong/jg_agent`

目标分支：`develop`

重点目录：`desktop-poc`

**必须先检查当前仓库真实代码结构、技术栈、Runtime 调用链、会话持久化方式和配置存储方式。** 本文不假设当前目录名、类名、数据库表名或 UI 组件名。实际代码与本文概念命名不一致时，优先沿用现有项目风格，建立映射，不要为了匹配本文而大规模改名。

## 0.2 第一阶段先审计，不要直接改代码

先输出一份《1.7.1 现状审计报告》，至少说明：

1. 桌面端技术栈和启动方式。
2. 前端、主进程/后端服务、持久化层的真实目录结构。
3. 当前 Codex Runtime 从 UI 到进程启动、消息流、工具事件、会话续接的完整链路。
4. 当前中转站配置和模型配置的读取位置。
5. API Key / `auth.json` 的读取逻辑及密钥保护方式。
6. 当前会话、消息、项目、知识记忆、JIRA 数据分别如何存储。
7. 当前是否已经有 Claude Runtime、Agent/角色体系、子任务、并行执行、日志/监控功能。
8. 已有能力与 1.7.1 目标的差距。
9. 建议改动的真实文件清单和数据库迁移方案。

审计报告完成后，在不破坏现有功能的前提下继续实施，不要仅停留在报告。

## 0.3 开发硬性约束

- 现有 Codex Runtime 必须保持可用，作为回归基线。
- 不得删除、重写或绕过现有项目知识、MES5/MES6/WMS 领域词典、开发规范、测试用例、JIRA 任务导入等能力。
- 不得把 API Key 写入前端状态、浏览器 localStorage、普通日志、错误堆栈或明文配置文件。
- 如果现有项目已经有安全凭据服务，必须复用；不得另造一套平行密钥管理。
- 数据库采用增量迁移；不得清库，不得破坏旧会话。
- 新 Runtime 必须通过统一接口接入，不允许在 UI 中散落各 Runtime 的特殊判断。
- 多 Agent 的调度、任务关系和生命周期归精工 Agent 管理；不能完全依赖某一个 Runtime 的原生子 Agent 功能。
- 并行修改代码时，默认使用 Git Worktree 隔离；禁止多个子 Agent 无约束地同时写同一个工作目录。
- 不得自动执行高风险命令、删除文件、覆盖用户配置、推送远端或合并主分支。必须遵守现有权限流程，并在需要时请求用户批准。
- 不允许为了接入 Antigravity 而要求用户开启 Gmail/Google Workspace 智能功能。Gmail Workspace 功能与本地代码 Runtime 接入不是一回事。
- 每个开发阶段都必须有测试和可回滚点。
- 如果官方 SDK/CLI 的实际版本、参数或协议与本文示例不一致，以开发时官方文档和本机 `--help` / 包 API 为准；将差异记录到审计报告，不得猜接口。

---

# 1. 项目背景与建设目标

## 1.1 当前产品定位

精工 Agent 是一个 Windows 本地桌面智能研发平台，面向 MES/WMS 项目研发工作。它不是简单的多模型聊天客户端，而是通过本地项目工作区、研发知识、任务上下文和 Agent 执行能力，提升 MES/WMS 研发效率。

现有产品基础（以仓库当前代码为准）包括：

- Codex CLI Runtime 作为主要代码执行引擎。
- 可配置 AI 中转站地址、模型和推理档位。
- 本地工作区及前后端代码仓库。
- JIRA 任务查询和筛选，包含项目、日期、负责人等条件；现有定制字段 `cf[11116]` 相关逻辑必须保留。
- JIRA 任务附件与摘要进入研发会话。
- MES5、MES6、WMS 生产词典、研发规范、测试用例等领域知识。
- 项目记忆/会话上下文。
- 精工专家中心及研发相关能力（如当前版本已实现则复用）。

## 1.2 1.7.1 要解决的问题

当前平台需要从“一个 Runtime 执行代码”升级为“一个平台调度多个 Runtime 和多个专业 Agent”。

主要问题：

1. Runtime 与业务逻辑耦合，增加新执行引擎容易影响现有 Codex 功能。
2. 不同 Runtime 的会话、流式输出、权限、工具调用和 Token 用量格式不同。
3. 专业 Agent 尚未形成统一定义、分工、调用和结果回收机制。
4. 不同 AI 引擎无法稳定地按任务类型分配；无法让 MES 专家、WMS 专家、前端、后端、测试、代码审查等角色按需协作。
5. 多 Agent 并行修改代码存在工作区冲突、分支冲突和结果难追踪问题。
6. 缺少统一的任务树、执行状态、失败原因、Token/费用、耗时和运行日志视图。
7. Antigravity 等新执行环境值得引入，但其 SDK/CLI 当前能力、协议和中转站兼容性需要可验证、可回退的接入方式。

## 1.3 产品目标

1. 建立稳定的 Runtime Adapter 架构，新增 Runtime 不再侵入聊天、项目、知识和 UI 主流程。
2. 建立由精工 Agent 控制的 Orchestrator，支持任务拆解、分派、并行、依赖、取消、重试、结果汇总和人工审核。
3. 建立统一 Agent Profile / 专家角色体系，角色可指定 Runtime、模型、权限、技能和工作区策略。
4. 支持同一父任务中混合使用不同 Runtime。例如：Codex 负责主开发，Claude 负责代码审查，Antigravity 负责独立调研或实验（前提是相应适配器已通过验证）。
5. 支持原生 Subagents 与平台级跨 Runtime 子任务两种模式。
6. 建立运行监控中心，能追踪主任务、子任务、会话、工具调用、错误、Token 用量和费用数据。
7. 把 MES/WMS 领域知识和项目上下文安全、可控地注入不同 Agent。
8. 保持本地桌面运行、用户数据本地存储和现有 Codex 工作流连续性。

## 1.4 非目标（本版本不做）

- 不重写整个桌面端技术栈。
- 不替换现有 Codex Runtime。
- 不建设云端多租户 Agent SaaS。
- 不强制用户购买或登录 Google Workspace。
- 不依赖 Gmail、Drive、Calendar 智能功能作为代码开发前置条件。
- 不把 Antigravity SDK Alpha 版本作为 1.7.1 的生产必选依赖。
- 不保证任意中转站都兼容 Antigravity SDK/CLI；必须按协议实测。
- 不在本版本建设新的 JIRA 服务端或 MES/WMS 业务系统。
- 不默认允许 Agent 自动部署、推送代码、合并主分支或操作生产数据库。

---

# 2. 总体产品方案

## 2.1 逻辑架构

```text
┌──────────────────────────────────────────────────────────┐
│                  精工 Agent 桌面工作台                     │
│  对话 / 项目 / JIRA / 知识 / Agent 专家中心 / 运行监控中心   │
└───────────────────────────┬──────────────────────────────┘
                            │
┌───────────────────────────▼──────────────────────────────┐
│                    Application Services                  │
│ 会话服务 / 项目上下文 / 知识检索 / JIRA / 权限审批 / 设置    │
└───────────────────────────┬──────────────────────────────┘
                            │
┌───────────────────────────▼──────────────────────────────┐
│                    Orchestrator                           │
│ 任务拆解 / Agent 选择 / 依赖管理 / 并发控制 / 结果汇总       │
│ 取消重试 / Worktree 管理 / 审核门禁 / 任务状态持久化         │
└───────────────────────────┬──────────────────────────────┘
                            │
┌───────────────────────────▼──────────────────────────────┐
│                Runtime Adapter Contract                  │
│ 统一会话 / 消息流 / 工具事件 / 权限事件 / 用量 / 错误       │
└──────────────┬─────────────┬─────────────┬─────────────────┘
               │             │             │
        ┌──────▼─────┐ ┌─────▼──────┐ ┌────▼────────────┐
        │ Codex      │ │ Claude     │ │ Antigravity     │
        │ Adapter    │ │ Adapter    │ │ Adapter(s)      │
        │ 现有主力   │ │ 可选/后续  │ │ CLI/ACP/SDK POC  │
        └────────────┘ └────────────┘ └─────────────────┘

                            │
┌───────────────────────────▼──────────────────────────────┐
│                 Local Persistence & Observability         │
│ 会话 / Agent 配置 / 任务树 / 运行事件 / 审批 / 用量 / 日志   │
└──────────────────────────────────────────────────────────┘
```

## 2.2 核心架构决策

### 决策 A：精工 Agent 自己拥有 Orchestrator

精工 Agent 的 Orchestrator 是跨 Runtime 的唯一任务调度中心。

它负责：

- 分析任务是否需要拆分。
- 选择 Agent Profile。
- 决定子任务使用哪个 Runtime / 模型。
- 建立父子任务关系和依赖关系。
- 限制并发数量。
- 分配工作区或 Git Worktree。
- 管理权限审批、取消、失败和重试。
- 汇总子任务产出并交给主 Agent 或用户审核。
- 统一持久化任务状态和用量数据。

**不能把 Orchestrator 的控制权交给 Codex、Claude 或 Antigravity 中的任何单一引擎。**

### 决策 B：Runtime Adapter 只负责执行，不做业务编排

Runtime Adapter 负责启动底层执行引擎、发送 Prompt、接收流式事件、暂停/取消、续接会话和返回用量。

它不负责 JIRA 业务、不负责 MES/WMS 知识检索、不负责子任务拆解、不负责父子任务状态。

### 决策 C：原生 Subagents 与平台级跨 Runtime 子任务分层

分为两种能力：

1. **Runtime 原生子 Agent**：当一个 Runtime 的原生子 Agent 能力成熟且适合当前任务时，可以调用原生机制。原生子 Agent 的子过程、用量和状态必须尽可能映射到精工 Agent 的统一事件模型。
2. **平台级跨 Runtime 子任务**：由精工 Agent Orchestrator 创建新的独立 Runtime 会话，分派给不同 Runtime Adapter。该方式用于 Codex、Claude、Antigravity 等不同引擎之间的混合协同。

Antigravity SDK 官方文档明确说明，其静态子 Agent 可以配置不同模型名称，但沿用父 Agent 的模型端点和认证凭据。因此不能仅凭 SDK 的 Subagents 功能，就认为它能直接调度使用不同供应商/中转站的子 Agent。跨 Runtime 协同必须由精工 Agent 在应用层创建独立会话。

### 决策 D：新 Runtime 采用能力探测 + 可选启用

Runtime 注册后执行 `healthCheck()` / `getCapabilities()`，只有探测成功的能力才在 UI 中启用。不能因为 Runtime 名称存在，就假设其支持取消、流式事件、原生子 Agent、Token 用量或自定义中转站。

---

# 3. 功能需求（PRD）

优先级定义：

- **P0**：本版本必须完成，否则不能交付。
- **P1**：核心体验，应在本版本完成；受外部 Runtime 条件影响的部分允许降级。
- **P2**：预留能力或后续迭代。

## 3.1 Runtime 管理中心（P0）

### 3.1.1 Runtime 列表

新增 Runtime 管理设置，至少展示：

- Runtime 名称。
- 类型：Codex / Claude Code / Antigravity CLI / Antigravity ACP / Antigravity SDK / 其他。
- 启用状态。
- 当前版本或可检测版本。
- 默认模型。
- API Endpoint / 中转站配置摘要（不得显示密钥）。
- 连接/启动测试状态。
- 支持能力标签：流式输出、会话续接、原生 Subagents、Token 统计、取消、权限审批、Worktree 等。
- 最近一次成功运行时间和最近错误。

### 3.1.2 Runtime 配置

每个 Runtime 的配置项由 Adapter 声明，不得在 UI 写死某一个厂商所有字段。

公共字段：

- Runtime ID。
- Display Name。
- Executable / SDK 路径（如适用）。
- 默认模型。
- 默认推理档位。
- 工作目录策略。
- 启动超时、执行超时。
- 环境变量引用。
- 是否允许被 Agent Profile 选择。
- 是否允许作为主 Runtime。
- 是否允许作为子任务 Runtime。

中转站及密钥：

- 复用当前项目的 API 配置和密钥读取机制。
- 允许配置不同 Runtime 的 Base URL、模型 ID、认证方式和必要 Headers。
- 密钥只保存到现有安全凭据存储；配置文件和数据库仅存 `secretRef` 或安全存储标识。
- 如果现有实现从 `auth.json` 读取 API Key，必须继续通过项目已有的 Credential Resolver 读取；不要在前端复制 `auth.json` 内容，也不要在日志中打印。
- 支持“测试连接”，但测试只做最小请求，不应自动执行代码工具。

### 3.1.3 能力探测

统一探测项：

```ts
interface RuntimeCapabilities {
  streaming: boolean;
  resumeSession: boolean;
  cancel: boolean;
  structuredEvents: boolean;
  toolEvents: boolean;
  permissionEvents: boolean;
  usageReporting: boolean;
  nativeSubagents: boolean;
  nativeSubagentTelemetry: boolean;
  workspaceIsolation: boolean;
  worktreeSupport: boolean;
  customModelEndpoint: boolean;
  customOpenAICompatibleEndpoint: boolean;
  customGeminiCompatibleEndpoint: boolean;
  multimodalInput: boolean;
}
```

所有能力必须来自实际探测结果或明确配置，未知值按 `false` / `unknown` 处理，不得默认 `true`。

## 3.2 统一 Runtime Adapter（P0）

### 3.2.1 统一会话行为

所有 Runtime 必须通过统一契约执行：

- 创建会话。
- 发送用户消息。
- 接收流式事件。
- 取消当前运行。
- 续接会话（Runtime 支持时）。
- 获取会话状态。
- 获取用量（Runtime 支持时）。
- 关闭/释放进程和资源。

现有 Codex Runtime 必须包装为 Adapter；在 Adapter 化之后，其实际调用参数、模型配置、认证读取和事件展示行为必须通过回归测试。

### 3.2.2 统一事件

内部统一事件类型：

| 事件 | 含义 |
|---|---|
| `runtime.session.started` | Runtime 会话启动 |
| `runtime.session.resumed` | 会话续接 |
| `runtime.message.delta` | 文本增量 |
| `runtime.message.completed` | 消息完成 |
| `runtime.reasoning.delta` | 推理摘要/思考流（仅当 Runtime 合法提供且产品策略允许） |
| `runtime.tool.started` | 工具开始 |
| `runtime.tool.output` | 工具输出 |
| `runtime.tool.completed` | 工具完成 |
| `runtime.permission.required` | 需要用户审批 |
| `runtime.usage.updated` | 用量更新 |
| `runtime.subagent.created` | Runtime 原生子 Agent 建立 |
| `runtime.subagent.updated` | 子 Agent 状态变化 |
| `runtime.subagent.completed` | 子 Agent 完成 |
| `runtime.warning` | 警告 |
| `runtime.error` | 运行错误 |
| `runtime.session.completed` | 会话结束 |

要求：

- 每条事件含 `eventId`、`sessionId`、`runtimeId`、`timestamp`、`sequence`。
- 输出事件按同一 session 的 `sequence` 排序。
- UI 只消费统一事件，不能直接依赖某个 Runtime 的原始 JSON 字段。
- 原始事件允许进入诊断日志，但必须做密钥脱敏。
- 对不支持的事件，Adapter 不生成虚假事件；需要在能力层标注不支持。

## 3.3 Orchestrator / 多 Agent 调度中心（P0）

### 3.3.1 用户使用流程

1. 用户在项目会话中输入任务。
2. 主 Agent 或轻量 Planner 判断任务复杂度。
3. 简单任务直接由当前 Runtime 执行，不强制拆任务。
4. 复杂任务生成任务计划，包含子任务、建议角色、Runtime、依赖和产出。
5. 用户可查看计划、修改角色/Runtime/任务描述，再点击执行。
6. Orchestrator 调度子任务，实时展示执行情况。
7. 子任务结束后做输出校验、文件变更检测和测试结果收集。
8. 主 Agent 汇总子任务结果；存在冲突或高风险操作时交给用户审核。
9. 用户确认后完成合并/采纳结果。

**不允许每个用户输入都自动启动多个 Agent。** 对明显简单的问题，默认单 Agent 执行，避免浪费 Token 和中转站费用。

### 3.3.2 任务拆解规则

适合拆分：

- 可并行的独立模块开发。
- 多目录代码调研。
- MES/WMS 专家规则审查。
- 前端和后端接口分离开发。
- 测试用例生成与代码审查。
- 多方案技术调研和独立评估。

不适合拆分：

- 只修改一个小函数。
- 强依赖同一段连续上下文的工作。
- 多个任务必须按严格顺序修改同一文件。
- 无法分配清楚边界的任务。
- 预计子任务协调成本高于并行收益的工作。

### 3.3.3 子任务信息

每个子任务需要包括：

- 任务 ID。
- 父任务 ID。
- 任务名称。
- 任务目标和验收条件。
- Agent Profile。
- Runtime Provider。
- Model。
- 输入上下文包。
- 依赖任务 ID。
- 工作目录/Worktree。
- 权限策略。
- 最大执行时间。
- 最大重试次数。
- 当前状态。
- 开始/结束时间。
- 输出摘要。
- 文件变更清单。
- 测试结果。
- Token 用量和费用（未知时显示“不可用”，不得估算成真实账单）。
- 错误信息和诊断信息。

### 3.3.4 任务状态机

```text
draft
  -> planned
  -> queued
  -> running
  -> waiting_approval
  -> completed
  -> reviewing
  -> merged

异常分支：
queued/running -> failed
queued/running -> cancelled
running -> blocked
failed -> retry_queued
reviewing -> rejected
```

终态包括：`completed`、`failed`、`cancelled`、`merged`、`rejected`。

任务状态必须持久化；桌面端重启后可恢复任务列表和最终状态。对于重启前正在执行的进程，应标记为 `interrupted` 或 `unknown`，不能谎报任务成功；提供恢复/重新执行入口。

### 3.3.5 并发控制

- 提供全局最大并发 Agent 数。
- 提供每个 Runtime 的并发上限。
- 初始建议全局默认并发数为 3，可在设置中调整；默认上限建议 5，具体应根据机器资源和中转站限流配置。
- 当达到并发上限时进入队列。
- 同一 Worktree 内不允许多个写入型子任务同时执行。
- 只读调研任务可共享主工作区，但必须标注只读。
- 任务优先级至少支持普通/高/低。

### 3.3.6 依赖管理

支持 `dependsOn`：

- 依赖全部完成后任务才允许启动。
- 任一依赖失败时，后续任务进入 `blocked`，由 Orchestrator 判断是否可跳过或重试。
- 禁止循环依赖。
- 任务计划校验必须在执行前完成。

### 3.3.7 取消与重试

- 用户取消父任务时，询问是否同时取消所有运行中的子任务；默认取消所有后代任务。
- Adapter 必须尽可能终止子进程/SDK 会话。
- 终止子进程时处理进程树，避免残留 CLI 进程。
- 自动重试只允许用于明确的瞬时错误，例如启动失败、连接中断且尚未确认 Prompt 已被接受。
- 已确认执行的任务不得无条件重复发送 Prompt，以免重复写文件或重复扣费。
- 每次重试生成独立 attempt 记录，并保留前一次输出和错误。

## 3.4 Agent Profile / 专家角色中心（P0）

### 3.4.1 内置角色

至少预置以下角色，角色文案可后续持续完善：

| Agent Key | 名称 | 核心职责 | 默认权限 |
|---|---|---|---|
| `planner` | 任务规划 Agent | 分析目标、拆解子任务、定义验收标准 | 只读 + 创建子任务 |
| `mes_expert` | MES 领域专家 | MES 需求、流程、数据结构、业务规则审查 | 只读优先 |
| `wms_expert` | WMS 领域专家 | WMS 业务流程、库存、作业策略和规则审查 | 只读优先 |
| `backend_dev` | 后端开发 Agent | 服务端逻辑、接口、数据库和性能开发 | 工作区写入 |
| `frontend_dev` | 前端开发 Agent | UI、交互、状态管理和接口接入 | 工作区写入 |
| `test_engineer` | 测试 Agent | 单元/集成测试、回归和边界场景 | 测试目录写入；默认不提交业务代码 |
| `code_reviewer` | 代码审查 Agent | 代码质量、安全、兼容性和风险审查 | 只读 |
| `architect` | 架构师 Agent | 设计审查、模块边界和技术方案 | 只读 |
| `sql_oracle_expert` | Oracle/SQL 专家 | SQL、执行计划、索引和数据访问审查 | 只读；禁止默认连接生产库 |

允许用户创建、编辑、复制和停用自定义 Profile。

### 3.4.2 Profile 可配置字段

- `key`、`name`、`description`。
- `systemPrompt` / `instructions`。
- `runtimePolicy`：继承主 Runtime、固定 Runtime、按可用 Runtime 自动选择。
- `modelOverride`。
- `reasoningEffort`。
- `skills`：可见技能清单。
- `knowledgeScopes`：MES5/MES6/WMS、项目规范、当前项目知识范围。
- `toolAllowList` / `toolDenyList`。
- `permissionProfile`。
- `workspacePolicy`：只读共享、独立 Worktree、主工作区（仅单任务）。
- `maxConcurrency`。
- `timeoutSeconds`。
- `outputSchema`。
- `enabled`。

### 3.4.3 运行时选择策略

优先级：

1. 用户本次任务明确指定的 Runtime。
2. Agent Profile 指定的固定 Runtime。
3. 项目默认 Runtime。
4. 系统默认 Runtime（现有 Codex）。

当目标 Runtime 不可用时：

- 不得静默切到不兼容 Runtime。
- 提示用户目标 Runtime 不可用及原因。
- 只有用户允许自动回退时，才可切换至回退 Runtime。
- 回退后必须在任务记录中展示实际使用的 Runtime 和模型。

### 3.4.4 知识注入

主任务和子任务都允许获得上下文，但按需裁剪：

- 当前项目名称、项目路径、技术栈。
- 当前任务/父任务的目标、验收条件和相关会话摘要。
- JIRA Key、摘要、描述、附件摘要（如果任务来自 JIRA）。
- MES5/MES6/WMS 对应领域知识。
- 开发规范、代码规范、测试规范。
- 与任务相关的已检索项目记忆。

限制：

- 不要把整库知识或完整聊天历史复制给所有子 Agent。
- 子任务上下文需记录 `contextSources`、摘要和版本/时间，便于追溯。
- 子 Agent 不得自行修改共享的知识库源文件；只能建议更新，需人工确认。
- 对客户信息、连接字符串、生产数据、密钥等敏感内容执行脱敏/过滤。

## 3.5 工作区隔离与 Git Worktree（P0）

### 3.5.1 工作区策略

| 任务类型 | 默认工作区 |
|---|---|
| 代码调研、只读审查 | 主工作区只读 |
| 独立代码开发 | 独立 Git Worktree |
| 前后端平行开发 | 分别独立 Worktree |
| 同一模块连续修改 | 串行执行或由同一 Agent 执行 |
| 测试生成 | 测试专用 Worktree 或受限目录 |

### 3.5.2 Worktree 命名

建议分支命名：

`agent/<parentTaskId>/<childTaskId>`

路径命名由项目路径管理器统一生成，例如：

`<project>/.jg-agent/worktrees/<childTaskId>`

不要将 Worktree 目录强制放入仓库受 Git 跟踪目录中；如果现有项目有统一工作目录配置，优先沿用。

### 3.5.3 生命周期

1. 启动前检查主仓库 Git 状态。
2. 检查当前分支和未提交修改。
3. 创建独立 Worktree/分支。
4. 执行子任务。
5. 获取 diff、变更文件和测试结果。
6. 完成审查。
7. 用户批准后合并/拣选变更。
8. 合并完成后方可清理 Worktree。
9. 未合并、失败或被拒绝的 Worktree 保留，提供清理入口。

禁止自动覆盖用户已有未提交文件。发现主工作区有未提交改动时，必须明确显示并采用安全隔离策略。

## 3.6 运行监控中心（P0）

统一展示：

- 当前运行任务数、排队任务数、成功/失败任务数。
- 父任务和子任务树。
- 每个 Agent 的角色、Runtime、模型、状态。
- 实时文本输出。
- 工具执行状态（开始、结束、耗时）。
- 权限审批等待。
- Token 用量（输入、输出、缓存、推理，如 Runtime 提供）。
- 费用（只有在配置了可信价格表并能拿到实际 Token 数时才计算；否则显示未知）。
- 开始时间、耗时、最后更新时间。
- 失败原因、错误详情、重试次数。
- 工作区和分支信息。
- 变更文件列表、测试结果。

运行监控中的文本日志支持搜索、复制和导出。密钥、Authorization、Cookie、完整连接串必须自动脱敏。

## 3.7 JIRA 与项目上下文兼容（P0）

现有 JIRA 相关能力必须回归：

- 原有项目、日期、负责人筛选方式保持。
- `cf[11116]` 相关查询逻辑保持。
- JIRA 任务附件、描述、摘要进入会话的逻辑保持。
- 支持把一个 JIRA 任务变成父任务，并拆解为多个子任务。
- 任务树中保存 JIRA Key、URL、摘要和附件来源。
- 不允许因引入 Orchestrator 而改变原 JIRA 查询结果或筛选条件。

## 3.8 项目记忆与领域知识兼容（P0）

- 保留现有项目记忆机制。
- 保留 MES5、MES6、WMS 词典和开发规范。
- 不同 Agent 可绑定不同知识范围。
- 任务开始时记录本次注入的知识来源。
- 任务结束后，子 Agent 产出的新知识只能进入“待审核记忆”，不自动成为全局事实。
- 允许将经确认的技术决策、踩坑记录和项目约定沉淀到项目记忆。

## 3.9 配置、迁移和回滚（P0）

- 默认不改变用户现有 Runtime 和模型设置。
- 升级后首次启动自动检测旧配置并迁移。
- 配置迁移必须可重入；重复启动不应重复创建配置。
- 提供配置导出/备份。
- 数据库迁移失败时保留旧数据库并回滚。
- 新模块关闭时，现有单 Runtime 模式仍能正常工作。
- 新增 Runtime 的缺失/异常不得影响 Codex Runtime。

---

# 4. Antigravity 接入策略（重要）

## 4.1 官方能力事实（以 2026-12-11 官方文档为准）

Google 官方 Antigravity 文档当前提供：

1. **Antigravity CLI Headless**：可通过命令行执行非交互任务；支持 `text`、`json`、`stream-json` 输出；支持 `--model`、`--effort`、`--agent`、`--conversation` 等参数。
2. **Antigravity ACP**：通过 `agy acp` 启动子进程，以 JSON-RPC over stdio 与宿主应用通信；CLI 自身的 Agent、工具、登录和设置由 CLI 管理。
3. **Antigravity Python SDK**：官方文档当前列出 `google-antigravity` `0.1.24`，状态为 Alpha，要求 Python 3.10+，提供 Windows 运行包。
4. **SDK Subagents**：支持动态自委派和静态专业子 Agent；子 Agent 可配置独立 instructions、工具能力、Skills 和模型名称；模型覆盖仍使用父 Agent 的端点和凭据。
5. **SDK 自定义网关**：`GeminiAPIEndpoint` 支持 Gemini 兼容 Base URL、HTTP Headers 和 API Key；`VertexEndpoint` 也支持自定义网关配置。
6. **SDK 本地 OpenAI 兼容后端**：`LocalOpenAIAgentConfig` 支持 OpenAI-compatible Base URL，官方示例针对 Ollama、LM Studio、vLLM 等本地服务。对远程 AI 中转站的兼容性不能只凭“OpenAI-compatible”字样认定，必须真实验证。

官方参考：

- Antigravity SDK Overview：<https://antigravity.google/docs/sdk/overview/>
- SDK Quickstart：<https://antigravity.google/docs/sdk/quickstart/>
- SDK Authentication / custom gateway：<https://antigravity.google/docs/sdk/authentication/>
- SDK Models：<https://antigravity.google/docs/sdk/models/>
- SDK Subagents：<https://antigravity.google/docs/sdk/subagents/>
- SDK Sessions：<https://antigravity.google/docs/sdk/sessions/>
- SDK Observability：<https://antigravity.google/docs/sdk/observability/>
- CLI Headless：<https://antigravity.google/docs/cli/headless/>
- CLI ACP：<https://antigravity.google/docs/cli/acp/>
- CLI Custom Subagents：<https://antigravity.google/docs/subagents/>

开发时必须重新核对官方文档和实际安装版本。SDK 是 Alpha，版本号可能已经变化。

## 4.2 推荐接入顺序

| 接入方式 | 本版本定位 | 说明 |
|---|---|---|
| Antigravity CLI Headless | P1，优先验证 | 易于进程封装，NDJSON 事件适合标准化；自定义网关需验证 Gemini 兼容性 |
| Antigravity ACP | P1/P2 | 标准 JSON-RPC 交互，适合长期交互会话；必须完整实现官方 ACP 初始化、会话、消息、取消、权限流程 |
| Antigravity Python SDK | POC，不作为核心依赖 | SDK Alpha；可验证原生 Subagents、工具和会话能力；建议通过独立 Python Sidecar 运行 |
| Antigravity Desktop GUI 自动化 | 不做 | 不通过模拟鼠标键盘控制桌面 IDE 来实现 Runtime 接入 |

不要在 1.7.1 一开始同时把 Headless、ACP、SDK 三套都做成完整生产级实现。先交付统一 Runtime 接口和 Codex 回归，再选一个 Antigravity 通道完成端到端 PoC。

## 4.3 中转站兼容性必须实测

当前用户使用第三方 AI 中转站。Antigravity 桌面端可使用某个中转站，不代表其 CLI、ACP 或 SDK 自动继承桌面端的中转站设置。

### CLI Headless

官方 CLI 文档提供 Gemini API Key 模式和 `GOOGLE_GEMINI_BASE_URL` 自定义 Gemini 兼容端点配置。它不是一个通用的 OpenAI-compatible Base URL 参数。

验证项：

- 中转站是否提供 Gemini API 兼容接口。
- Base URL 路径是否符合 CLI 预期。
- API Key 的认证方式。
- 模型 ID 是否被接受。
- SSE / 流式事件能否正常返回。
- Tool Calling / Function Calling 是否可执行。
- 任务完成事件是否可正确判断。
- Token 用量是否提供。
- 错误响应是否是合法 JSON。
- 是否支持多轮会话和会话续接。

### Python SDK

验证项：

- `GeminiAPIEndpoint(base_url=...)` 对接 Gemini 兼容中转站。
- `LocalOpenAIAgentConfig(model=..., base_url=...)` 对接远程 OpenAI-compatible 中转站。
- 是否需要 API Key、额外 Headers、特定路径后缀。
- Tool Calling、流式输出、取消、会话持久化、Subagent 调用。
- 远程网关对 SDK 所需 API 功能是否完整支持。
- Windows 安装和打包是否稳定。
- SDK 版本升级对 Sidecar 的影响。

**不能在没有测试的情况下声明 Antigravity SDK 已支持用户当前的 OpenAI 兼容中转站。**

### ACP

ACP 使用 Antigravity CLI 自己的登录凭据和配置。必须验证 CLI 当前认证模式是否能在用户机器上独立启动，并确认用户使用的中转站配置是否能被 CLI 读取。不能默认认为 ACP 会继承桌面 IDE 的全部配置。

## 4.4 SDK Sidecar 技术方案（仅 PoC）

如果 SDK 验证通过，建议采用独立 Sidecar：

```text
Desktop Main Process
       |
       | JSON-RPC / stdio 或本地受控 IPC
       v
Antigravity SDK Sidecar (Python)
       |
       | google-antigravity SDK
       v
localharness + configured model endpoint
```

约束：

- Sidecar 与桌面主进程分离，SDK 崩溃不影响桌面端。
- 使用项目私有 Python 环境，禁止修改用户系统 Python 环境。
- 固定并记录 SDK 版本。
- 启动前检查 Python/Sidecar/SDK 是否可用。
- 标准输出只输出协议消息，诊断日志写标准错误或专用日志。
- Sidecar 进程有启动超时、心跳、取消、退出和重启逻辑。
- 只开放经过审查的文件、命令、MCP 和 Tool 权限。
- SDK Alpha 版本必须通过独立开关控制，默认不影响现有用户。
- 不把 SDK 的 Session ID 当作精工 Agent 的 Session ID；必须建立映射。

---

# 5. 技术设计（TDD）

## 5.1 模块职责建议

以下为概念模块名，Codex 应映射到当前仓库真实结构，而不是强行新增同名目录。

| 模块 | 职责 |
|---|---|
| `RuntimeRegistry` | 注册、发现和启停 Runtime Provider |
| `RuntimeAdapter` | 定义所有 Runtime 统一契约 |
| `CodexRuntimeAdapter` | 包装现有 Codex 进程与消息流 |
| `ClaudeRuntimeAdapter` | 对接现有 Claude Code（若未实现，则只预留接口） |
| `AntigravityCliAdapter` | 对接 `agy` Headless |
| `AntigravityAcpAdapter` | 对接 ACP 协议 |
| `AntigravitySdkAdapter` | 对接 SDK Sidecar PoC |
| `RuntimeEventNormalizer` | 把 Runtime 原始事件映射成内部事件 |
| `OrchestratorService` | 任务计划、调度和生命周期管理 |
| `AgentProfileService` | 角色配置和能力解析 |
| `ContextPackager` | 给子任务构建最小必要上下文 |
| `WorkspaceManager` | 主工作区检查和 Git Worktree 生命周期 |
| `PermissionService` | 权限校验和用户审批 |
| `UsageService` | Token/费用归集 |
| `ObservabilityService` | 日志、事件和诊断数据 |
| `TaskRepository` | 父子任务、依赖、状态持久化 |

## 5.2 Runtime Adapter 接口

建议 TypeScript 概念接口如下。按当前项目语言调整，但语义必须保留。

```ts
type RuntimeId = string;
type RuntimeSessionId = string;

interface RuntimeAdapter {
  readonly runtimeId: RuntimeId;
  readonly displayName: string;

  detect(): Promise<RuntimeDetectionResult>;
  getCapabilities(): Promise<RuntimeCapabilities>;

  createSession(input: CreateSessionInput): Promise<RuntimeSession>;
  sendMessage(
    sessionId: RuntimeSessionId,
    input: RuntimeMessageInput
  ): Promise<void>;

  streamEvents(
    sessionId: RuntimeSessionId,
    options?: StreamOptions
  ): AsyncIterable<RuntimeEvent>;

  cancel(
    sessionId: RuntimeSessionId,
    reason?: string
  ): Promise<CancelResult>;

  resumeSession?(
    input: ResumeSessionInput
  ): Promise<RuntimeSession>;

  getSessionStatus?(
    sessionId: RuntimeSessionId
  ): Promise<RuntimeSessionStatus>;

  getUsage?(
    sessionId: RuntimeSessionId
  ): Promise<RuntimeUsage | null>;

  disposeSession?(
    sessionId: RuntimeSessionId
  ): Promise<void>;
}
```

关键类型：

```ts
interface RuntimeDetectionResult {
  installed: boolean;
  authenticated: boolean | "unknown";
  version?: string;
  executablePath?: string;
  error?: RuntimeError;
}

interface RuntimeSession {
  id: RuntimeSessionId;           // 精工 Agent 内部 ID
  externalId?: string;            // Runtime 自己的会话 ID
  runtimeId: RuntimeId;
  projectId: string;
  workingDirectory: string;
  status: RuntimeSessionStatus;
  createdAt: string;
}

type RuntimeSessionStatus =
  | "created"
  | "starting"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "unknown";

interface RuntimeMessageInput {
  requestId: string;              // 幂等与追踪
  text: string;
  attachments?: RuntimeAttachment[];
  contextPackId?: string;
  metadata?: Record<string, unknown>;
}

interface RuntimeUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  currency?: string;
  cost?: number;
  source: "runtime_reported" | "price_table_calculated" | "unknown";
}
```

要求：

- 内部 session ID 与外部 Runtime session ID 必须分开。
- Runtime 原生事件不得直接暴露给 UI。
- `usage` 字段允许为空；不得伪造精确用量。
- `cancel()` 的返回结果应区分已取消、无法取消、已完成和状态未知。
- 事件迭代结束必须有终态事件或明确错误。
- 进程 stderr 必须单独采集，不能混到 stdout 的 JSON/NDJSON 解析流里。

## 5.3 统一事件模型

```ts
interface RuntimeEventBase {
  eventId: string;
  sessionId: string;
  runtimeId: string;
  sequence: number;
  timestamp: string;
}

type RuntimeEvent =
  | (RuntimeEventBase & {
      type: "message.delta";
      textDelta: string;
    })
  | (RuntimeEventBase & {
      type: "message.completed";
      messageId?: string;
      text?: string;
    })
  | (RuntimeEventBase & {
      type: "tool.started";
      toolCallId: string;
      toolName: string;
      inputSummary?: string;
    })
  | (RuntimeEventBase & {
      type: "tool.output";
      toolCallId: string;
      outputSummary?: string;
    })
  | (RuntimeEventBase & {
      type: "tool.completed";
      toolCallId: string;
      success: boolean;
    })
  | (RuntimeEventBase & {
      type: "permission.required";
      approvalId: string;
      action: string;
      risk: "low" | "medium" | "high";
      summary: string;
    })
  | (RuntimeEventBase & {
      type: "usage.updated";
      usage: RuntimeUsage;
    })
  | (RuntimeEventBase & {
      type: "subagent.updated";
      externalTrajectoryId?: string;
      name?: string;
      state: string;
      parentTrajectoryId?: string;
    })
  | (RuntimeEventBase & {
      type: "warning";
      code?: string;
      message: string;
    })
  | (RuntimeEventBase & {
      type: "error";
      error: RuntimeError;
    })
  | (RuntimeEventBase & {
      type: "session.completed";
      status: "completed" | "failed" | "cancelled";
    });
```

可根据当前项目的实际 UI 事件总线适配，不要求完全照搬代码命名，但字段含义保持一致。

## 5.4 Orchestrator 接口

```ts
interface OrchestratorService {
  createPlan(input: CreateTaskPlanInput): Promise<TaskPlan>;
  validatePlan(planId: string): Promise<PlanValidationResult>;
  startPlan(planId: string): Promise<void>;
  pauseTask(taskId: string): Promise<void>;
  resumeTask(taskId: string): Promise<void>;
  cancelTask(taskId: string, cascade?: boolean): Promise<void>;
  retryTask(taskId: string): Promise<void>;
  getTaskTree(taskId: string): Promise<TaskTree>;
  approveTaskAction(approvalId: string, decision: "approve" | "reject"): Promise<void>;
}
```

计划数据：

```ts
interface TaskPlan {
  id: string;
  title: string;
  objective: string;
  acceptanceCriteria: string[];
  tasks: PlannedSubtask[];
  executionMode: "single" | "parallel" | "pipeline" | "hybrid";
  requiresUserApproval: boolean;
}

interface PlannedSubtask {
  id: string;
  title: string;
  description: string;
  agentProfileKey: string;
  runtimeId?: string;
  model?: string;
  dependsOn: string[];
  workspacePolicy: "read_only_shared" | "isolated_worktree" | "single_writer";
  acceptanceCriteria: string[];
  permissionProfile: string;
}
```

`validatePlan()` 必须验证：

- 任务 ID 唯一。
- 不存在依赖环。
- Agent Profile 存在且启用。
- Runtime 已安装/可用或可被用户授权安装。
- 角色权限满足操作需要。
- 并发数量不超过上限。
- Worktree 方案可执行。
- 任务输入和验收标准非空。
- 任务边界没有明显重叠写入冲突。

## 5.5 子任务结果契约

每个子任务要求 Runtime 最终输出结构化结果，建议使用 JSON Schema 或等价校验：

```json
{
  "status": "completed",
  "summary": "完成后端接口分析与实现",
  "deliverables": [
    {
      "type": "file_change",
      "path": "src/...",
      "description": "..."
    }
  ],
  "changedFiles": ["src/..."],
  "tests": [
    {
      "name": "unit tests",
      "status": "passed",
      "details": "..."
    }
  ],
  "risks": [],
  "blockers": [],
  "recommendedNextStep": "交由代码审查 Agent 检查"
}
```

结构化输出解析失败时，保留原始文本，标记 `result_format_invalid`，不得丢弃成果。

## 5.6 Runtime 进程管理

对于 CLI / ACP / Sidecar 进程：

- 使用参数数组启动子进程，禁止拼接 shell 字符串执行用户输入。
- 记录 PID、启动时间、工作目录和进程状态。
- stdout、stderr 分流。
- 对 NDJSON 按行解析，兼容单行过长和分段到达。
- 对协议错误记录原始片段（先脱敏）。
- 退出时回收子进程及其子进程树。
- 桌面应用关闭时执行 graceful shutdown；超时后再强制终止。
- 不把 API Key 放入命令行参数；优先环境变量或安全 IPC 注入。
- 避免把完整 Prompt 写入诊断日志；提供日志等级配置。

## 5.7 Antigravity Headless Adapter 方案

如 PoC 通过，使用 `agy` 进程执行。

典型命令形式（实际参数必须先执行 `agy --help` 和 `agy -p --help` 验证）：

```powershell
agy -p "任务提示词" `
  --output-format stream-json `
  --print-timeout 10m
```

多轮流式交互可研究官方 `--input-format stream-json` + `--output-format stream-json` 模式。官方文档说明其通过 stdin 接收 NDJSON Prompt，stdout 返回 NDJSON 事件；需要按 `init`、`step_update`、`result` 等事件处理。

Adapter 需要：

1. `detect()` 检测 `agy` 命令和版本。
2. `createSession()` 创建精工 Agent 会话，并映射 CLI `conversation_id`。
3. `sendMessage()` 发送任务。
4. `streamEvents()` 解析 NDJSON。
5. 映射文本增量、工具状态、最终结果、Token 用量和错误。
6. 支持继续会话（CLI 支持时使用对应 conversation ID）。
7. 处理退出码、超时、取消和进程残留。
8. 不默认添加 `--dangerously-skip-permissions`。
9. `--sandbox`、权限模式和可用工具必须经过实际测试后再开放 UI 设置。

注意：CLI 文档列出的 `GOOGLE_GEMINI_BASE_URL` 是 Gemini-compatible endpoint，不等于任意 OpenAI-compatible 中转站地址。对当前用户的中转站必须先验证。

## 5.8 Antigravity ACP Adapter 方案

ACP 是长期交互的候选方案。官方文档说明由宿主启动 `agy acp` 子进程，以 JSON-RPC over stdio 交换消息。

实现要求：

- 严格跟随 ACP 官方协议版本和方法定义。
- 启动后先完成初始化和能力协商。
- 为每个精工 Agent Session 建立 ACP Session 映射。
- 支持新会话、Prompt、消息/状态通知、取消和权限请求。
- 对 ACP `sessionId` 与内部 Session ID 分开存储。
- JSON-RPC 消息 ID 与内部 Request ID 关联。
- 对 `stdout` 只解析协议消息；诊断信息从 `stderr` 读取。
- 未实现的 ACP 功能应明示不支持，不得静默忽略。
- 退出时关闭 ACP 子进程并回收进程树。

Codex 不得凭经验猜测 ACP 方法名或参数。开发时应读取最新 ACP 协议规范，并以当前 `agy acp --help`、官方 ACP 文档为准。

## 5.9 Antigravity SDK Sidecar Adapter 方案

仅在 POC 验证后实施。独立 Python Sidecar 提供最小 JSON-RPC 接口，例如：

```json
{
  "jsonrpc": "2.0",
  "id": "request-001",
  "method": "session.create",
  "params": {
    "projectId": "project-001",
    "workspace": "D:/workspace/project",
    "profileKey": "mes_expert"
  }
}
```

Sidecar 可暴露：

- `health.check`
- `session.create`
- `session.send`
- `session.cancel`
- `session.resume`
- `session.dispose`
- `agent.list`
- `capabilities.get`

Sidecar 负责 SDK 真实对象和函数调用；桌面端只消费自定义稳定契约，不直接 import Python SDK。

注意：

- SDK Alpha 期间，Sidecar 接口必须独立于 SDK 具体类名。
- SDK 升级不能要求桌面端同步重构。
- SDK 原生 Subagent 的轨迹和用量（如可取）映射成统一事件。
- SDK 原生子 Agent 使用父 Agent 的 endpoint/credentials；若要使用不同供应商 Runtime，必须回到精工 Agent Orchestrator 创建独立 Runtime Session。
- 通过真实测试确认远程 OpenAI-compatible 中转站能否工作。官方文档展示的 `LocalOpenAIAgentConfig` 主要用于本地 OpenAI-compatible server；不可直接推断远程中转站一定兼容。

---

# 6. 数据持久化设计

先审计现有数据存储方式。若已经使用 SQLite、IndexedDB 或其他持久化层，应增量扩展，不得平行创建重复数据库。

建议实体：

## 6.1 `runtime_providers`

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | TEXT | 主键 |
| `kind` | TEXT | codex / claude / antigravity_cli / antigravity_acp / antigravity_sdk |
| `name` | TEXT | 展示名称 |
| `enabled` | INTEGER | 是否启用 |
| `config_json` | TEXT | 非敏感配置 |
| `secret_ref` | TEXT | 安全凭据引用 |
| `capabilities_json` | TEXT | 最近探测能力 |
| `version` | TEXT | 检测版本 |
| `last_health_status` | TEXT | 最近检测状态 |
| `last_health_at` | TEXT | 最近检测时间 |
| `created_at` | TEXT | 创建时间 |
| `updated_at` | TEXT | 更新时间 |

## 6.2 `agent_profiles`

建议字段：

`id`, `key`, `name`, `description`, `instructions`, `runtime_policy_json`, `model_override`, `reasoning_effort`, `skills_json`, `knowledge_scopes_json`, `tool_policy_json`, `workspace_policy`, `timeout_seconds`, `enabled`, `is_builtin`, `created_at`, `updated_at`。

## 6.3 `orchestration_tasks`

建议字段：

`id`, `parent_task_id`, `root_task_id`, `root_session_id`, `project_id`, `jira_issue_key`, `title`, `description`, `acceptance_json`, `agent_profile_key`, `runtime_provider_id`, `model`, `status`, `priority`, `depends_on_json`, `workspace_policy`, `worktree_path`, `branch_name`, `input_context_json`, `output_json`, `error_json`, `attempt`, `created_at`, `started_at`, `finished_at`, `updated_at`。

## 6.4 `runtime_sessions`

建议字段：

`id`, `runtime_provider_id`, `external_session_id`, `task_id`, `parent_session_id`, `project_id`, `working_directory`, `status`, `metadata_json`, `created_at`, `updated_at`。

## 6.5 `runtime_events`

建议字段：

`id`, `event_id`, `session_id`, `task_id`, `sequence`, `event_type`, `payload_json`, `created_at`。

增加索引：`session_id + sequence`、`task_id + created_at`、`event_type + created_at`。

## 6.6 `approval_requests`

建议字段：

`id`, `task_id`, `session_id`, `action_type`, `risk_level`, `summary`, `details_json`, `status`, `requested_at`, `decided_at`, `decided_by`。

## 6.7 `usage_records`

建议字段：

`id`, `task_id`, `session_id`, `runtime_provider_id`, `model`, `input_tokens`, `output_tokens`, `cached_tokens`, `reasoning_tokens`, `total_tokens`, `cost`, `currency`, `cost_source`, `recorded_at`。

字段类型和主键约定必须以项目现有规范为准。索引与外键按实际数据库支持情况添加。

---

# 7. 权限和安全

## 7.1 权限档位

至少支持：

- **只读**：读取文件、搜索代码、查看差异，不允许写入。
- **受限写入**：仅允许在指定 Worktree / 目录中修改文件。
- **标准开发**：允许在独立 Worktree 中修改代码、运行测试和常规构建。
- **审批执行**：运行高风险命令、删除文件、修改配置、访问外网、执行数据库操作前必须审批。
- **管理员**：修改 Runtime、密钥引用、工具权限和全局设置。

默认 Agent 权限：

- MES/WMS 专家、架构师、代码审查：只读。
- 测试 Agent：受限写入。
- 前端/后端开发：标准开发，但仅在独立 Worktree。
- Planner：只负责规划和创建子任务。

## 7.2 高风险操作

以下动作必须审批：

- 删除/覆盖大量文件。
- 修改项目级/系统级配置。
- 执行可能破坏数据的数据库命令。
- 访问生产数据库或生产服务。
- 运行无法识别来源的外部脚本。
- 推送远端、创建 Pull Request、合并主分支。
- 安装全局依赖或修改系统环境。
- 清理尚未合并的 Worktree。

## 7.3 密钥安全

- API Key 不存储在 Agent Profile Prompt 中。
- 不让子 Agent 读取 Credential Store。
- 子进程只获得当前 Runtime 必须的凭据。
- 子进程环境变量应按需白名单注入，不能完整继承所有父进程环境变量。
- 日志过滤 `Authorization`、`api_key`、`token`、`secret`、Cookie、连接串等字段。
- 导出配置时默认排除密钥。
- UI 仅显示已配置/未配置，不显示明文。
- 通过 `auth.json` 读取凭据时必须检查真实路径、权限和现有读取流程；不得将文件内容发送给模型。

---

# 8. UI / UX 需求

视觉风格沿用现有精工 Agent，不做无关的整套视觉重构。

## 8.1 Runtime 管理页

至少包含：

- Runtime 卡片/列表。
- 启用开关。
- 连接测试。
- 版本和能力信息。
- 模型和推理档位。
- Endpoint 与密钥状态。
- 默认 Runtime 设置。

## 8.2 Agent 专家中心

至少包含：

- 内置专家角色卡片。
- 角色简介、Runtime、模型、权限摘要。
- 新建/编辑/复制/停用。
- Skills 和知识范围绑定。
- “试运行”功能：只使用一个小任务验证角色 Prompt，不自动改代码。

## 8.3 主会话与任务拆解交互

对复杂任务展示“任务计划预览”：

- 主任务目标。
- 子任务列表。
- 各子任务角色与 Runtime。
- 依赖关系。
- 工作区隔离方式。
- 预计并发数。
- 验收标准。

用户可以修改计划，然后点击“执行计划”。

简单任务保持原有聊天体验，不增加多余确认步骤。

## 8.4 Subagents / 子任务面板

展示树形结构：

```text
主任务：实现订单波次功能
├── MES/WMS 专家：梳理业务规则       已完成
├── 架构师：评审接口和数据结构       已完成
├── 后端开发 Agent：实现服务接口     运行中
├── 前端开发 Agent：实现页面         排队中
└── 测试 Agent：编写回归用例         等待依赖
```

每个节点显示：

- 角色。
- Runtime / 模型。
- 状态。
- 进度（只有 Runtime 或任务阶段能提供可信进度时展示；没有时用状态，不伪造百分比）。
- 已用时间。
- Token / 费用（未知就显示未知）。
- 查看详情。
- 取消/重试（根据状态控制）。

## 8.5 运行详情

详情页/抽屉包含：

- 实时消息流。
- 子 Agent 时间线。
- 工具调用。
- 审批记录。
- Runtime 原始诊断（脱敏）。
- Token 消耗。
- 变更文件。
- 测试报告。
- 错误和恢复入口。

## 8.6 监控中心

提供筛选：

- 时间范围。
- 项目。
- Runtime。
- Agent 角色。
- 状态。
- 模型。
- 任务类型。

提供汇总：

- 运行次数。
- 成功率。
- 平均耗时。
- Token 用量。
- 可计算费用。
- 失败原因分布。
- Runtime 可用性。

费用统计必须区分“供应商实际返回费用”和“本地价格表估算”，不可混成同一数字。

---

# 9. 非功能要求

| 项目 | 要求 |
|---|---|
| 稳定性 | 新 Runtime 异常不能影响 Codex 会话 |
| 性能 | UI 不因事件流或子进程阻塞；事件处理放在主进程/后台服务 |
| 并发 | 有全局和单 Runtime 限流 |
| 恢复 | 桌面端重启后任务状态可恢复；运行中任务标记为中断/未知 |
| 安全 | 密钥不进入渲染进程、不写日志 |
| 兼容 | 旧配置和旧会话可用 |
| 可观测 | 每任务可追踪 Runtime、模型、事件、错误和用量 |
| 可扩展 | 新 Runtime 仅需新增 Adapter 和配置 schema |
| 可测试 | Adapter、Orchestrator、状态机、Worktree、权限都有自动化测试 |
| 本地化 | UI 中文为主，错误信息保留原始英文供诊断 |
| Windows | 重点验证 Windows 10/11 运行、路径、进程树和 Git Worktree |

---

# 10. 错误码与处理建议

建议统一错误分类：

| 错误码 | 说明 | 处理 |
|---|---|---|
| `RUNTIME_NOT_INSTALLED` | Runtime 未安装 | 显示安装/配置指引 |
| `RUNTIME_NOT_AUTHENTICATED` | 未登录或凭据无效 | 引导用户完成该 Runtime 自己的认证 |
| `RUNTIME_ENDPOINT_INVALID` | Endpoint 配置错误 | 检查 Base URL 和 API 类型 |
| `RUNTIME_MODEL_NOT_FOUND` | 模型 ID 不存在 | 展示模型错误，不自动改模型 |
| `RUNTIME_RATE_LIMITED` | 中转站/供应商限流 | 按 Retry-After 或退避策略处理 |
| `RUNTIME_NETWORK_ERROR` | 网络异常 | 可重试，但先判断 Prompt 是否已提交 |
| `RUNTIME_PROTOCOL_ERROR` | 流式/JSON/ACP 协议解析失败 | 保存脱敏诊断 |
| `RUNTIME_TIMEOUT` | 启动或执行超时 | 提供继续等待/取消 |
| `RUNTIME_PROCESS_EXITED` | CLI/Sidecar 异常退出 | 记录退出码和 stderr |
| `RUNTIME_PERMISSION_REQUIRED` | 操作需审批 | 打开审批界面 |
| `ORCHESTRATOR_DEPENDENCY_FAILED` | 依赖任务失败 | 阻塞后续任务并说明原因 |
| `WORKTREE_CREATE_FAILED` | Worktree 创建失败 | 保留主工作区，不降级为共享写入 |
| `WORKTREE_DIRTY` | Worktree 有未提交变更 | 禁止自动删除 |
| `TASK_RESULT_INVALID` | 子任务结果格式异常 | 保留原始结果，要求主 Agent 解析 |

对于中转站返回 HTML 错误页面但客户端按 JSON 解析的情况，应将其归类为协议/网关错误，日志只保留脱敏后的响应摘要，不把 HTML 全文直接放进 UI。

---

# 11. 测试计划与验收标准

## 11.1 P0 验收

### A. Codex 回归

- 现有 Codex Runtime 能启动。
- 原有模型、推理档位、中转站配置仍生效。
- 原有 API Key 读取路径不变。
- 流式回复正常。
- 工具调用正常。
- 会话续接正常（原有支持范围内）。
- 取消任务能停止对应进程。
- JIRA、知识检索、项目记忆和附件上下文正常。

### B. Runtime Adapter

- 至少有一个完整 Codex Adapter。
- UI 不直接依赖 Codex 的原始事件结构。
- Runtime 不可用时有明确错误。
- 原始 stderr 与 stdout 分开处理。
- 密钥脱敏测试通过。
- 事件顺序正确，终态事件唯一。

### C. Orchestrator

- 可建立一个主任务和至少三个子任务。
- 子任务可并行执行。
- 可设置依赖，依赖未完成时后续任务不启动。
- 父任务取消时能正确取消子任务。
- 单个子任务失败不导致其他子任务数据丢失。
- 支持失败重试，并记录 attempt。
- 任务状态在应用重启后恢复。
- 任务计划不存在循环依赖。

### D. Worktree

- 能为并行写入任务创建独立 Worktree。
- 子任务之间文件变更互不覆盖。
- 可获取 diff 和 changed files。
- 未合并的 Worktree 不会被自动删除。
- 用户主工作区未提交改动不会被覆盖。
- 合并前可查看冲突和变更清单。

### E. Agent Profile

- 至少内置 Planner、MES 专家、WMS 专家、后端、前端、测试和代码审查角色。
- 每个角色可以选择/继承 Runtime。
- 每个角色权限独立。
- 子任务只注入指定知识范围。
- 禁用角色不会被调度。

### F. 监控与用量

- 能查看父任务/子任务状态。
- 能查看 Runtime、模型、耗时和错误。
- 有 Token 数据时显示真实返回值。
- 无 Token 数据时显示“Runtime 未提供”，不能显示 0 伪装为真实用量。
- 成本区分实际成本与本地估算。

## 11.2 Antigravity POC 验收

Antigravity 接入不作为 Codex 基础功能交付的阻塞条件，但必须提供可复现 PoC 结论。

PoC 至少完成：

1. Windows 本机检测 `agy`、版本和登录状态。
2. Headless 单轮任务成功。
3. NDJSON 流式输出可以解析。
4. 读取完成状态、错误和 Token 用量（若 CLI 返回）。
5. 会话续接成功（如果当前 CLI 版本支持）。
6. 验证至少一个实际模型和实际使用的中转站。
7. 验证 Tool Calling。
8. 验证任务取消和进程清理。
9. 对 ACP：完成初始化、创建会话、发送消息、接收事件、取消。
10. 对 SDK：独立虚拟环境中完成单轮、多轮、一个静态子 Agent 和会话恢复；若测试远程 OpenAI 兼容中转站，单独记录结果。

PoC 报告必须给出：

- 运行环境和版本。
- 使用的认证方式。
- Base URL 类型（Gemini-compatible / OpenAI-compatible / 官方账号）。
- 模型 ID。
- 通过/失败项目。
- 失败原始原因（脱敏）。
- 可用性结论。
- 是否建议进入生产 Runtime 列表。

**PoC 没通过的 Antigravity Adapter 必须默认关闭，不能影响 Codex。**

## 11.3 回归测试矩阵

| 场景 | Codex | Antigravity CLI | ACP | SDK Sidecar |
|---|---:|---:|---:|---:|
| Runtime 检测 | 必测 | PoC | PoC | PoC |
| 单轮消息 | 必测 | PoC | PoC | PoC |
| 多轮会话 | 必测 | PoC | PoC | PoC |
| 流式输出 | 必测 | PoC | PoC | PoC |
| Tool Calling | 必测 | PoC | PoC | PoC |
| 取消 | 必测 | PoC | PoC | PoC |
| Token 用量 | 尽量完整 | 按实际返回 | 按实际返回 | 按 SDK 返回 |
| 会话恢复 | 必测 | 按实际支持 | 按实际支持 | PoC |
| 跨 Runtime 子任务 | 平台能力测试 | 平台能力测试 | 平台能力测试 | 平台能力测试 |
| 原生 Subagents | 能力探测 | 能力探测 | 能力探测 | PoC |

---

# 12. 实施阶段与开发任务

## Phase 0：仓库审计与技术验证（先做）

产出：

- 《1.7.1 现状审计报告》。
- 现有 Runtime 调用链图。
- 现有数据库和配置迁移说明。
- Antigravity CLI / ACP / SDK 的本地可用性验证报告。
- 需要新增/修改的真实文件清单。

不允许在未理解 Codex Runtime 当前调用链前替换它。

## Phase 1：统一 Runtime Adapter（P0）

任务：

1. 定义统一 Runtime 类型、能力、错误和事件。
2. 将现有 Codex 执行逻辑封装为 `CodexRuntimeAdapter`。
3. UI 改为消费统一事件。
4. 完成旧会话和旧配置兼容。
5. 建立 Adapter 单元测试和 Codex 回归测试。

完成标准：用户使用 Codex 的体验不退化，后续 Runtime 可以通过 Adapter 注册。

## Phase 2：Agent Profile 与 Orchestrator 基础（P0）

任务：

1. Agent Profile 数据结构和内置角色。
2. Planner 计划数据结构和校验。
3. 父子任务表和持久化。
4. 任务状态机。
5. 任务调度队列和并发控制。
6. 子任务独立 Runtime Session。
7. 子任务最终结果契约。
8. 取消、失败、重试和重启恢复。

完成标准：Codex Runtime 下可创建父任务并执行多个独立子会话。

## Phase 3：Worktree、权限与运行监控（P0）

任务：

1. Worktree 创建、检查、清理和回滚。
2. 高风险操作审批。
3. 子 Agent 权限隔离。
4. 运行事件持久化。
5. 运行监控中心 UI。
6. Token/费用显示。
7. 变更文件及测试结果展示。

完成标准：多个写入型 Agent 可以隔离工作，完整追踪任务执行过程，用户能审核再合并。

## Phase 4：Antigravity Runtime PoC（P1）

按顺序试验：

1. `agy` Headless。
2. `agy acp`。
3. `google-antigravity` Python SDK Sidecar。

先选最稳定、最适配当前中转站且 Windows 运行可靠的一种进入 Runtime Registry。其余只保留接口和验证报告，避免三套同时维护。

完成标准：有真实环境的 PoC 结果；成功则以 Feature Flag 方式进入可选 Runtime，失败则保留诊断，不阻塞平台版本交付。

## Phase 5：MES/WMS 专家协同优化（P1）

任务：

1. 完善 MES/WMS 专家 Profile。
2. 项目知识按任务注入。
3. 需求分析 → 方案审查 → 开发 → 测试 → 代码审查的任务模板。
4. JIRA 任务一键生成任务计划。
5. 经用户确认后沉淀项目记忆。

完成标准：能够完成一个真实 MES/WMS 研发任务的多角色协同演示，并能追踪每个角色的输出和变更。

## 推荐演示场景

以一个典型 WMS 需求为例：

1. 从 JIRA 载入需求、附件和项目上下文。
2. Planner 拆解需求。
3. WMS 专家审查业务规则。
4. 架构师分析接口、数据表和影响范围。
5. 后端 Agent 与前端 Agent 在独立 Worktree 并行开发。
6. 测试 Agent 根据验收标准编写并执行测试。
7. 代码审查 Agent 检查差异、安全性和规范。
8. 主 Agent 汇总结果。
9. 用户审核差异和测试报告后决定合并。

这个场景必须能看到任务树、Agent 名称、Runtime、运行状态、文件变更、测试结论和使用量。

---

# 13. Codex 开发执行顺序（不可跳步）

请 Codex 按以下顺序执行：

1. 先审计，不改代码。
2. 给出真实代码路径、当前实现和目标差距。
3. 明确当前项目实际技术栈，不要自行假设 Electron/Vue/React/SQLite 等。
4. 拟定最小数据库迁移。
5. 先完成 Runtime Contract 和 Codex Adapter 化。
6. 运行原有功能回归，确认没有退化。
7. 再实现 Orchestrator、Agent Profile、任务状态机。
8. 再实现 Worktree、权限和监控。
9. 最后做 Antigravity PoC 和适配。
10. 每完成一个 Phase，提交测试结果、修改文件列表、风险和回滚方式。
11. 未经用户授权，不执行 Git Push、主分支合并、删除用户文件或高风险系统操作。

如果任务量较大，Codex 可以使用自己的 Subagents 分工，但必须遵守：

- 先由主 Agent 明确模块边界和文件所有权。
- 调研类 Agent 只读。
- 各写入类 Agent 分配独立文件或独立 Worktree。
- 由主 Agent 负责合并、测试和最终验收。
- 不允许多个 Agent 同时修改同一份核心 Runtime 接口或数据库迁移文件。

---

# 14. 交付物清单

Codex 最终应交付：

1. 可运行的精工 Agent 桌面端代码。
2. Runtime Adapter 统一接口和 Codex Adapter。
3. Orchestrator 服务和任务状态机。
4. Agent Profile 管理。
5. 多 Agent 任务树和执行监控 UI。
6. Worktree 隔离、差异查看和人工合并流程。
7. 增量数据库迁移脚本及回滚说明。
8. 单元测试、集成测试和回归测试。
9. Antigravity CLI/ACP/SDK PoC 报告。
10. 新配置说明和用户操作手册。
11. 版本变更记录。
12. 已知限制和后续待办。

---

# 15. 最终验收判定

1. **Codex 仍是可靠主 Runtime**：原有功能不退化。
2. **新增 Runtime 不侵入主流程**：通过 Adapter 注册和能力探测接入。
3. **Orchestrator 真正属于精工 Agent**：能跨 Runtime 创建和调度独立子任务。
4. **Subagents 可观察**：父子关系、状态、输出、错误和用量可追踪。
5. **代码修改安全**：并行写入采用 Worktree，合并由用户审核。
6. **MES/WMS 知识保留**：专业知识能按角色和任务范围注入。
7. **中转站兼容透明**：不支持的协议和模型不伪装成可用。
8. **Antigravity 可选**：SDK Alpha 或 Google 配置异常不能影响 Codex。
9. **本地数据安全**：密钥不泄露、旧数据不丢失、升级可回滚。
10. **实际任务验证**：至少通过一个完整 MES/WMS 多 Agent 研发任务演示。

达到以上标准，才可标记 1.7.1 交付完成。

---

# 附录 A：给 Codex 的启动提示词

请完整阅读本文件《精工 Agent 1.7.1：多 Runtime + 多 Agent 协同架构》，并在仓库 `develop` 分支的 `desktop-poc` 目录中实施。

第一步先审计当前代码，不要立即重写。输出真实技术栈、目录结构、Codex Runtime 调用链、配置/密钥存储、数据库结构、JIRA 和知识记忆实现，以及与 1.7.1 的差距。审计后继续按本文 Phase 1 至 Phase 5 实施。

执行时必须遵守：

- 不破坏现有 Codex Runtime、JIRA、项目记忆、MES5/MES6/WMS 词典、开发规范和测试用例。
- 先完成统一 Runtime Adapter，并确保 Codex 回归测试通过，再开发 Orchestrator。
- Orchestrator 必须由精工 Agent 管理，跨 Runtime 子任务通过独立 Runtime Session 执行。
- 使用 Agent Profile 定义角色、模型、Runtime、技能、知识范围和权限。
- 并行写代码必须使用独立 Worktree 或无重叠文件所有权。
- 先实现任务状态机、取消、重试、持久化，再做监控 UI。
- Antigravity SDK 是 Alpha，必须先做 PoC；不要让它成为主流程硬依赖。
- 不要假设 Antigravity 桌面端、中转站、CLI、ACP、SDK 使用同一套配置或认证。
- 不得要求开启 Gmail/Google Workspace 智能功能来运行本地代码 Runtime。
- 不得猜测当前仓库文件路径或技术栈，先检查真实代码。
- 不得泄露 API Key，不得自动执行高风险动作或合并主分支。
- 每个 Phase 完成后运行测试，并报告修改文件、测试命令、结果和剩余风险。

请从 Phase 0 开始，完成审计后继续推进开发，不要只给方案。

---

# 附录 B：官方参考资料

以下是本方案编写时核对的 Google Antigravity 官方资料。开发时请检查最新版本：

1. [Antigravity SDK Overview](https://antigravity.google/docs/sdk/overview/)
2. [Antigravity SDK Quickstart](https://antigravity.google/docs/sdk/quickstart/)
3. [Antigravity SDK Authentication](https://antigravity.google/docs/sdk/authentication/)
4. [Antigravity SDK Models and Configuration](https://antigravity.google/docs/sdk/models/)
5. [Antigravity SDK Subagents](https://antigravity.google/docs/sdk/subagents/)
6. [Antigravity SDK Sessions and Context](https://antigravity.google/docs/sdk/sessions/)
7. [Antigravity SDK Observability](https://antigravity.google/docs/sdk/observability/)
8. [Antigravity CLI Headless Mode](https://antigravity.google/docs/cli/headless/)
9. [Antigravity CLI ACP](https://antigravity.google/docs/cli/acp/)
10. [Antigravity Custom Subagents](https://antigravity.google/docs/subagents/)
