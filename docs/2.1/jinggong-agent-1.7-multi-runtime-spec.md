# 精工 Agent 1.7：多 Runtime 架构升级需求与技术方案

> 文档类型：产品需求 + 技术设计 + Codex 实施说明  
> 版本：V1.0  
> 目标版本：精工 Agent 1.7  
> 编写日期：2026-12-11  
> 实施原则：在现有精工 Agent 上渐进升级，保留已验证的 Codex Runtime、模型中转站配置、MES/WMS 专业知识和现有业务功能，不推倒重做。

---

## 0. 给 Codex 的实施要求（先读）

本文件是目标需求和架构方案，不代表已经核实当前仓库中的全部类名、目录、数据库表或 IPC 协议。开始编码前，必须先以当前 `develop` 分支实际代码为准完成一次架构盘点，并将方案映射到现有实现。

### 0.1 必须先做的代码盘点

1. 确认桌面端技术栈、主进程/渲染进程边界、进程间通信方式、打包和 Windows 本地运行方式。
2. 确认当前默认 Codex Runtime 的实际实现：启动入口、参数、标准输入输出或 app-server 通信、事件解析、会话恢复、取消、审批、工具调用及错误处理。
3. 确认当前是否还存在直接调用模型中转站 API 的执行路径；区分模型 API、Runtime Harness 和 Agent Orchestrator，不得把三者混为一层。
4. 确认现有任务/会话/消息/项目/工作区/模型配置/用量统计/记忆存储结构，避免重复造表和破坏历史数据。
5. 确认现有 JIRA 任务导入、项目筛选、负责人筛选、附件摘要、MES5/MES6/WMS 生产字典、专家知识、开发规范、测试用例等能力的调用路径。
6. 确认当前 UI 页面结构和现有交付工作台、现场问题诊断中心、观测中心等页面，不另建重复入口。
7. 输出《1.7 现状架构盘点与改造映射.md》：列出“现有模块 → 目标职责 → 复用/扩展/替换 → 文件路径 → 风险”，经盘点后再进入开发。

### 0.2 不允许的实施方式

- 不允许直接删除或替换现有 Codex Runtime。
- 不允许把 Antigravity CLI 的终端 TUI 文本解析作为核心协议。
- 不允许为了 Subagents 把整套应用迁移为 Python 或重写桌面端。
- 不允许让每个 Runtime 分别持有一套项目、任务、记忆和用量数据。
- 不允许多个 Agent 无隔离地并发修改同一工作区、同一文件。
- 不允许把整个父 Agent 对话历史无差别复制给所有子 Agent。
- 不允许默认向子 Agent 开放终端、任意文件写入、生产环境数据库、发布或 Git Push 权限。
- 不允许把 Antigravity SDK 当前 Alpha 状态的接口作为 1.7 核心业务的唯一依赖。

### 0.3 开发交付物

Codex 最终必须提交：

- 现状架构盘点与改造映射文档。
- 多 Runtime Adapter 接口及至少 Codex Adapter 的兼容实现。
- Subagent 注册、派发、执行、事件、取消、恢复和结果汇总的完整闭环。
- Agent Manager（Agent 树与运行状态）界面。
- 并行工作区隔离与合并/冲突检查机制。
- Runtime/模型路由、权限、预算、事件追踪和审计记录。
- 自动化测试、迁移脚本、配置示例、升级说明和回滚方案。

---

# 第一部分：产品需求

## 1. 项目背景

精工 Agent 已经具备桌面端开发平台基础，当前以 Codex Runtime 为主要代码执行引擎，并围绕 MES/WMS 研发工作沉淀了项目上下文、专业知识、JIRA 任务处理、代码规范和模型中转站配置等能力。

当前 1.7 的重点不是简单增加一个模型或增加一个聊天窗口，而是升级底层 Agent 执行和任务协作体系：

1. 让一个主 Agent 能够根据任务自动拆解工作，创建多个具有独立角色和上下文的 Subagents。
2. 多个 Subagents 能够并发执行、互相隔离、汇报状态，主 Agent 能统一协调和验收。
3. 同一个任务可以按需要选择 Codex、Claude Code、Antigravity 或直接模型/API Runtime，不再绑定单一执行引擎。
4. 把 Antigravity 的 Subagents、Swarm、Boost、Teamwork、Planner/Executor、Browser 验证等优点转化为精工自己的平台能力。
5. 任务、会话、知识、权限、审计、用量和成本由精工 Agent 统一管理，不依赖某一个 Runtime 的私有界面。

## 2. 1.7 产品目标

### 2.1 核心目标

**将精工 Agent 从“单 Agent + 单 Runtime 的 AI 编程工具”升级为“统一 Orchestrator + 多 Runtime + 多 Agent 协作的本地智能研发平台”。**

### 2.2 用户可感知的结果

用户提交一个开发任务后，精工 Agent 可以：

1. 理解需求并形成可审核的执行计划。
2. 判断是否需要拆分子任务；简单问题直接由主 Agent 处理，复杂任务自动启动 Subagents。
3. 根据职责选择专家 Agent，例如需求分析、后端开发、前端开发、测试、代码审查、安全审查、浏览器验收。
4. 为每个 Agent 选择合适 Runtime 和模型，可让强模型负责规划/审查、性价比模型负责具体执行。
5. 按任务选择共享目录、独立 Git Worktree 或只读工作区，避免并发写入冲突。
6. 实时展示 Agent 运行、等待、审批、完成和失败状态，可人工介入、追加指令、取消或重试。
7. 汇总子任务结果，执行代码合并、自动化测试和独立验收，形成可追溯交付结果。
8. 记录各 Agent 的 Runtime、模型、Token、耗时、工具调用、费用估算和产物。

### 2.3 非目标

- 1.7 不要求重做整个产品 UI。
- 1.7 不要求立即实现分布式云端 Agent 集群；首阶段定位为 Windows 本地桌面运行。
- 1.7 不要求在第一阶段实现 Agent 自主修改生产环境、自动发布或自动推送 Git。
- 1.7 不要求把 Antigravity 的全部产品功能复制过来；只吸收通用且有价值的工程能力。
- 1.7 不要求每一个任务都启用多 Agent；必须支持单 Agent 低成本执行。

## 3. 核心设计原则

1. **平台拥有控制权**：任务生命周期、Agent 注册、调度、审批、权限、预算和审计属于精工 Agent，不属于某个 Runtime。
2. **Runtime 可插拔**：Runtime 是执行适配器，允许替换或增加，不应侵入业务层。
3. **Subagent 是一等对象**：每个 Subagent 有自己的 ID、角色、任务、上下文、工作区、权限、Runtime、模型、预算和状态。
4. **上下文隔离，知识共享**：默认不继承完整聊天记录；按需注入任务摘要、项目知识、MES/WMS 专业知识和必要文件引用。
5. **并行必须有隔离**：只读任务可以共享工作区；并行写任务默认使用独立 Git Worktree 或受控 Patch。
6. **主 Agent 负责结果，不转移责任**：子 Agent 只对自己的子任务负责；主 Agent 必须检查结果和验收标准。
7. **权限最小化**：按 Agent 角色授予工具权限，默认只读；危险动作必须审批。
8. **预算可控**：并行 Agent 有总预算、单 Agent 预算、最大并发数和超时限制。
9. **先兼容再演进**：优先适配现有 Codex Runtime，其他 Runtime 按相同接口逐步接入。
10. **可观测、可恢复**：任何运行都能查看事件、失败原因、Token/成本、文件变更和产物；应用重启后能恢复未完成任务状态。

## 4. 产品功能范围

### 4.1 多 Runtime 运行时中心

新增/升级“Runtime 管理”配置能力：

- Runtime 列表：Codex、Claude Code、Antigravity CLI、Antigravity SDK、Direct Model/API（后续扩展）。
- 运行状态：已配置、可用、未安装、鉴权失败、版本不兼容、连接异常。
- 路径配置：可执行文件路径、Python 环境、工作目录、环境变量引用。
- 认证配置：API Key/Token 使用现有安全配置机制保存，界面只显示掩码；禁止写入日志。
- 默认 Runtime：项目级默认、任务级覆盖、Agent 角色级偏好。
- Runtime 能力声明：流式输出、会话恢复、取消、工具调用事件、审批事件、Subagents、Worktree、Browser、用量上报等。
- 自检：版本检测、最小测试任务、能力探测、鉴权检查。
- 兼容性：Runtime 适配器版本、CLI 版本、SDK 版本及最低要求。

注意：用户不能只配置一个 Runtime 字符串。必须有明确的 Adapter 实例、能力声明和健康检查结果。

### 4.2 Subagents（本次升级核心）

Subagents 必须成为平台基础能力，而不是某一个模型或 Runtime 的专属功能。

主 Agent 可以通过 `spawn_subagent` 工具或界面操作创建子 Agent。子 Agent 在独立上下文中执行明确的子任务，并向父 Agent 返回结构化结果。

必须具备：

- 自动派发：主 Agent 根据任务复杂度自行判断何时派发。
- 手动派发：用户可以选定角色和任务创建子 Agent。
- 预设角色：可维护 Agent 专家库。
- 自定义角色：允许用户创建、编辑、复制、停用角色模板。
- 独立上下文：不自动复制父 Agent 完整对话历史。
- 独立模型：允许覆盖父 Agent 的模型和推理档位。
- 独立 Runtime：允许角色指定偏好 Runtime，也允许由统一 Router 自动选择。
- 独立工具：每个角色配置工具白名单、黑名单、MCP 与 Skill 范围。
- 独立工作区：inherit / read-only / worktree / patch 四种模式。
- 并发执行：可同时运行多个子 Agent，支持最大并发数和排队。
- 生命周期管理：启动、运行、等待审批、等待父任务、完成、失败、取消、超时。
- 父子消息：子 Agent 可报告进度、请求补充信息、提交结果或请求审批。
- 结果汇总：父 Agent 接收结构化摘要、文件变更、测试结果、证据和产物引用。
- 失败恢复：可重试、换 Runtime/模型重跑、拆分任务或回退为主 Agent 执行。
- 层级限制：支持受控二级/三级 Agent 树，默认最大深度 2（主 Agent + 子 Agent），后续可配置。
- 用量追踪：按父任务、子任务、Agent、Runtime、模型统计 Token、费用和耗时。

### 4.3 内置 Agent 专家库

初始内置角色建议如下。所有角色的具体提示词、权限和工具列表通过配置维护，不硬编码在业务逻辑中。

| Agent 角色 | 主要职责 | 默认权限 | 推荐执行方式 |
|---|---|---|---|
| MES/WMS 需求分析师 | 需求澄清、业务流程、范围与验收标准 | 项目知识只读、文件只读 | 独立上下文，只读 |
| 项目代码侦察员 | 代码结构、依赖关系、入口和影响范围分析 | 文件读取、搜索、Git 只读 | 独立上下文，只读 |
| MES 专家 | MES5/MES6 业务规则、生产流程、数据字典匹配 | MES 知识只读 | 独立上下文，只读 |
| WMS 专家 | 仓储流程、库存、波次、容器、条码等分析 | WMS 知识只读 | 独立上下文，只读 |
| 后端开发 Agent | API、服务、数据库访问层及业务逻辑开发 | 指定目录读写、受控命令 | 独立 Worktree |
| 前端开发 Agent | 页面、组件、状态和交互开发 | 指定目录读写、受控命令 | 独立 Worktree |
| 测试 Agent | 测试用例、自动化测试、回归测试 | 测试目录写入、测试命令 | 独立 Worktree 或测试沙箱 |
| 代码审查 Agent | 代码质量、异常处理、兼容性和可维护性审查 | 文件/Git 只读 | 独立上下文，只读 |
| 安全审查 Agent | 权限、注入、密钥、数据越权和危险命令审查 | 安全扫描只读 | 独立上下文，只读 |
| 浏览器验收 Agent | 浏览器操作、页面流程、Console/Network 检查 | 指定测试站点、测试账号 | 独立浏览器上下文 |
| 文档 Agent | 技术文档、接口文档、发布说明 | 指定文档目录读写 | Patch 或 Worktree |
| 交付验收 Agent | 按需求和验收标准独立核对交付结果 | 项目资料和测试结果只读 | 独立上下文，只读 |

初始必须完成至少 6 个角色：代码侦察员、需求分析师、后端开发、前端开发、测试、代码审查。MES/WMS 专家要接入现有知识库，不新建重复知识体系。

### 4.4 Agent 协作模式

把 Antigravity 提供的多 Agent 工作形态转化为精工自己的平台模式。模式之间应共享 Orchestrator、Agent Registry、事件总线、权限、预算和存储。

#### A. Subagents：专职子任务委派

适用：代码检索、技术调研、测试、单模块开发、文档生成等边界清楚的小任务。

特点：
- 主 Agent 创建一个或多个子 Agent。
- 子 Agent 各自独立执行。
- 子 Agent 只向父 Agent 返回必要摘要和产物。
- 父 Agent 负责整合、决策和最终验收。

#### B. Swarm：并行任务小组

适用：跨模块开发、系统性代码审查、多个独立调查方向。

特点：
- 主 Agent 先拆分任务并定义共享任务板。
- 创建多个命名 Worker 和一个 Verifier。
- Worker 可以查看任务板、更新进度、发布阻塞和引用产物。
- Worker 不应直接争抢同一文件；任务板必须记录文件/模块所有权。
- Verifier 独立检查成果和测试结果。
- 主 Agent 汇总结论并决定是否合并。

#### C. Boost：对困难问题进行挑战和多轮验证

适用：疑难 Bug、性能问题、并发问题、复杂算法、紧耦合重构。

执行循环：

1. Implementer：提出并实现初版修复。
2. Challenger：尝试证伪方案、寻找边界条件和反例。
3. Fixer：根据挑战结果修复。
4. Verifier：独立运行测试和验收。
5. Orchestrator：判断是否达到停止条件，最多执行配置轮数。

必须设置总轮数、总预算、超时和停止条件，防止 Agent 无限自我循环。

#### D. Teamwork：多阶段项目协作

适用：跨几十个文件的重构、模块迁移、较长期项目任务。

执行流程：

1. Scope：需求范围访谈/确认，生成目标、约束、风险和验收标准。
2. Plan：生成里程碑计划和依赖关系。
3. Assign：指定各阶段负责人和文件/模块所有权。
4. Execute：各专业 Agent 按里程碑推进。
5. Critic：挑战计划和实施结果。
6. Auditor：检查阶段交付物、测试和规范。
7. Gate：主 Agent 或用户审批后进入下一里程碑。
8. Final Verify：最终验收和交付总结。

1.7 可先实现轻量版：项目计划 + 里程碑 + Worker + 独立 Verifier + 人工 Gate；复杂的长期项目记忆和自动项目目录管理放到后续版本。

### 4.5 Planner + Executor 模型路由

目标：合理拆分“规划”和“执行”成本。

- Planner：需求理解、任务拆分、风险分析、依赖判断、结果整合；优先高能力模型。
- Executor：代码检索、明确范围内编码、测试执行、文档生成；优先高性价比模型。
- Reviewer/Verifier：独立审查和验收；可选与 Executor 不同模型或不同 Runtime。

Router 不能只根据模型名称硬编码，需要综合以下配置：

- Runtime 可用性和能力声明。
- 模型能力等级、上下文上限、工具调用能力。
- 当前用户配置的中转站 Endpoint 和模型 ID。
- 成本倍率/实际价格（未知时标记未知，不得编造）。
- 用户指定的模型和 Runtime 优先级。
- 任务类型、风险等级、代码库规模和预算。
- 历史成功率、耗时、失败率（积累足够数据后才参与评分）。

路由原则：用户明确指定 > 项目配置 > Agent 角色偏好 > 任务路由策略 > 默认 Runtime。

模型路由必须保留现有中转站的自定义 Base URL、模型别名、API Key 读取方式和推理档位；对不支持自定义 Endpoint 的 Runtime 要明确显示限制，不得假装已接入用户的中转站。

### 4.6 Browser Agent 与自动验收

将 Antigravity 的浏览器验证思路纳入精工，但不强制依赖 Antigravity Browser。

能力目标：

- 启动或连接本地测试站点。
- 创建隔离浏览器会话/测试上下文。
- 打开页面、点击、输入、提交、截图。
- 检查 Console 错误和关键 Network 请求。
- 执行业务路径验收，例如登录、创建单据、提交、查询、状态流转。
- 将截图、错误、请求摘要和测试步骤作为 Artifact 绑定到任务。

实施策略：优先评估 Playwright 或现有浏览器自动化工具；如 Antigravity Browser 可通过标准化方式接入，再以工具 Provider 形式接入。浏览器凭证、Cookie 和测试账号必须隔离保存，严禁输出到 Agent 日志。

### 4.7 Agent Manager（Agent 管理面板）

新增一个集中管理入口，展示当前任务和所有 Agent 的关系及状态。

必须展示：

- 父任务和 Agent 树形结构。
- Agent 名称、角色、当前子任务、Runtime、模型。
- 状态：排队、启动中、运行中、等待审批、等待输入、完成、失败、取消、超时。
- 进度摘要、开始时间、运行时长、最近事件。
- Token、费用估算、预算剩余、重试次数。
- 当前工作区/Worktree 和文件变更数量。
- 产物、日志、测试结果和错误信息。

用户操作：

- 查看 Agent 详情和完整事件时间线。
- 对 Agent 发送追加指令。
- 暂停/恢复（Runtime 支持时）或协作层软暂停。
- 取消 Agent 或取消整个任务树。
- 批准/拒绝高风险工具操作。
- 重试失败 Agent，可选择原 Runtime、其他 Runtime 或其他模型。
- 查看并处理 Worktree 差异、冲突和合并建议。

UI 风格遵循现有精工 Agent 的设计规范，避免再做一个独立的“交付工作台”。Agent Manager 是开发任务运行的控制面板。

---

# 第二部分：技术方案

## 5. 总体架构

### 5.1 架构原则

采用“平台控制面 + Runtime 执行面 + 工具/知识面”的分层架构。

```mermaid
flowchart TB
    UI[精工 Agent 桌面端 UI\nChat / Agent Manager / Runtime 设置 / 任务详情]
    CORE[平台核心服务\nTask Service / Session Service / Project Service]
    ORCH[Agent Orchestrator\nPlanner / Scheduler / Agent Registry / DAG / Workflow]
    CTX[Context Broker\n任务摘要 / 项目知识 / MES-WMS 专家知识 / Skills]
    POLICY[Policy & Budget\n权限 / 审批 / 沙箱 / 并发 / Token预算]
    OBS[Event Bus & Observability\n事件流 / Trace / Token / Cost / Audit]
    ADAPTER[Runtime Adapter Layer]
    CODEX[Codex Runtime Adapter]
    CLAUDE[Claude Code Adapter]
    ANT[Antigravity CLI/SDK Adapter]
    DIRECT[Direct Model/API Adapter]
    TOOLS[Tool Providers\nFile / Shell / Git / MCP / JIRA / Browser / Test]
    STORE[(Local Storage\nSQLite / Files / Artifacts / Worktrees)]

    UI --> CORE
    CORE --> ORCH
    ORCH <--> CTX
    ORCH <--> POLICY
    ORCH --> ADAPTER
    ADAPTER --> CODEX
    ADAPTER --> CLAUDE
    ADAPTER --> ANT
    ADAPTER --> DIRECT
    CODEX --> TOOLS
    CLAUDE --> TOOLS
    ANT --> TOOLS
    DIRECT --> TOOLS
    CORE <--> STORE
    ORCH <--> STORE
    OBS <--> ORCH
    OBS <--> ADAPTER
    OBS <--> STORE
    UI <--> OBS
```

### 5.2 各层职责

| 层 | 职责 | 不应承担的职责 |
|---|---|---|
| Desktop UI | 展示任务、Agent 树、事件、审批、Runtime 配置 | 直接调 Runtime 或直接写 Agent 状态 |
| Platform Core | 项目、会话、任务和用户配置 | 解析各厂商私有输出协议 |
| Orchestrator | 拆任务、派发、调度、汇总、生命周期控制 | 直接绑定某一模型/CLI |
| Context Broker | 组装最小充分上下文、知识和技能 | 无限制复制完整历史 |
| Policy & Budget | 工具权限、审批、预算、并发和风险控制 | 依赖 Agent 自觉遵守权限 |
| Runtime Adapter | 把统一请求转换为 Runtime 调用并统一事件 | 作为唯一任务数据库 |
| Tool Providers | 文件、Shell、Git、Browser、MCP、业务工具 | 绕开权限中心执行危险动作 |
| Event Bus/Observability | 事件流、Trace、统计、审计和恢复 | 只保存最终文本而丢弃过程证据 |
| Local Storage | 结构化元数据和产物持久化 | 将密钥明文写入普通表或日志 |

## 6. 核心领域模型

必须清楚区分以下对象：

- **Project**：代码项目和项目知识边界。
- **Task**：用户希望完成的工作目标；Task 可包含 DAG 和多个 Agent。
- **Run**：Task 的一次具体执行，可重试和恢复。
- **Agent Definition**：可复用的角色模板，如后端开发、代码审查。
- **Agent Instance**：一次执行中的具体 Agent，有唯一 ID 和生命周期。
- **Turn/Step**：Agent 与 Runtime 的交互轮次或内部执行步骤。
- **Tool Call**：Agent 发起的工具调用，需经过 Policy。
- **Artifact**：代码 Patch、文件、报告、截图、测试日志等成果。
- **Workspace**：Agent 实际工作的目录、分支或 Worktree。
- **Runtime Session**：底层 Runtime 的会话标识；不得与平台 Task/Run ID 混用。

建议的数据关系：

```mermaid
erDiagram
    PROJECT ||--o{ TASK : contains
    TASK ||--o{ RUN : executes
    RUN ||--o{ AGENT_INSTANCE : spawns
    AGENT_INSTANCE ||--o{ AGENT_INSTANCE : parent_child
    AGENT_INSTANCE }o--|| AGENT_DEFINITION : uses
    AGENT_INSTANCE }o--|| RUNTIME_CONFIG : runs_on
    AGENT_INSTANCE ||--o{ AGENT_EVENT : emits
    AGENT_INSTANCE ||--o{ TOOL_CALL : invokes
    AGENT_INSTANCE ||--o{ ARTIFACT : produces
    AGENT_INSTANCE }o--|| WORKSPACE : uses
    RUN ||--o{ APPROVAL : requires
    RUN ||--o{ TRACE : records
```

## 7. Agent Definition（角色模板）设计

Agent Definition 采用版本化配置，优先存 SQLite 或项目配置文件；具体落点由现状盘点决定。

建议字段：

| 字段 | 类型 | 说明 |
|---|---|---|
| id | string | 稳定 ID，如 `backend_developer` |
| name | string | UI 显示名称 |
| description | string | 何时应该派发该 Agent，供 Planner 判断 |
| systemPrompt | string | 角色专属系统指令 |
| skills | string[] | 可见 Skill 名称/路径 |
| toolsAllowlist | string[] | 允许的工具 |
| toolsDenylist | string[] | 明确禁止的工具 |
| runtimePreference | string[] | Runtime 优先级，可为空 |
| modelPreference | object | 模型 ID、推理档位或能力等级偏好 |
| workspaceMode | enum | read_only / inherit / worktree / patch |
| maxChildren | number | 最大子 Agent 数 |
| maxDepth | number | 最大子 Agent 深度 |
| timeoutSeconds | number | 超时 |
| budget | object | Token/费用/工具调用预算 |
| enabled | boolean | 是否启用 |
| version | number | 配置版本 |

示例 YAML（仅为目标格式，可按现有项目配置机制落地）：

```yaml
id: code_reviewer
name: 代码审查 Agent
description: >-
  对已经完成的代码变更进行独立审查，重点检查正确性、异常处理、数据一致性、
  安全性、性能和现有 MES/WMS 开发规范，不负责直接修改代码。
system_prompt: |
  你是精工 Agent 的代码审查专家。
  必须基于实际代码和 diff 给出问题证据、文件位置、风险等级和修复建议。
  不允许只给泛泛建议；没有证据的问题应标记为待确认。
skills:
  - jg-mes-wms-dev-standard
  - jg-code-review-standard
tools_allowlist:
  - file.read
  - git.diff
  - git.status
  - test.read_results
tools_denylist:
  - file.write
  - shell.run_unrestricted
  - git.push
  - deploy.production
runtime_preference:
  - codex
  - claude_code
model_preference:
  tier: high
workspace_mode: read_only
max_children: 0
max_depth: 0
timeout_seconds: 900
budget:
  max_input_tokens: 60000
  max_output_tokens: 12000
  max_cost: null
enabled: true
version: 1
```

注意：`max_cost: null` 表示未配置成本上限，不代表无限预算；运行时仍须受父任务总预算约束。

## 8. Subagent 调度与执行机制

### 8.1 创建流程

```mermaid
sequenceDiagram
    participant U as User
    participant P as Parent Agent
    participant O as Orchestrator
    participant C as Context Broker
    participant W as Workspace Manager
    participant R as Runtime Router
    participant S as Subagent
    participant V as Verifier

    U->>P: 提交开发任务
    P->>O: 提交拆解计划 / spawn_subagent
    O->>O: 校验任务边界、依赖、预算、并发和层级
    O->>C: 构建子任务最小上下文
    O->>W: 分配只读目录或独立 Worktree
    O->>R: 选择 Runtime + Model
    R-->>O: 返回 Adapter
    O->>S: 创建并启动 Agent Instance
    S-->>O: 实时进度/工具/审批/产物事件
    S-->>O: 子任务结构化结果
    O->>V: 必要时进行独立验证
    V-->>O: 验证报告
    O-->>P: 汇总子任务结果和证据
    P->>U: 最终结果/待审批操作
```

### 8.2 子 Agent 创建请求

提供平台统一工具 `spawn_subagent`，参数建议如下：

```json
{
  "name": "backend-api-investigator",
  "role_id": "backend_developer",
  "task": "分析并实现订单查询接口的分页性能优化，只修改服务层和数据访问层相关文件",
  "expected_output": {
    "type": "object",
    "required": ["summary", "changed_files", "tests", "risks"]
  },
  "context_refs": ["project:abc", "artifact:task-plan-001", "knowledge:wms-order-query"],
  "runtime_preference": ["codex"],
  "model_override": null,
  "workspace": {
    "mode": "worktree",
    "base_ref": "HEAD",
    "owned_paths": ["src/services/orders", "src/repositories/orders"]
  },
  "tool_overrides": null,
  "budget": {
    "max_input_tokens": 50000,
    "max_output_tokens": 12000,
    "max_tool_calls": 80,
    "max_cost": null
  },
  "timeout_seconds": 1800,
  "parent_agent_id": "agent-parent-001"
}
```

必须对输入做 Schema 校验。`role_id` 只能引用已注册角色；用户自定义临时 Agent 也要经过 Policy 校验。

### 8.3 上下文隔离与继承

默认上下文构成为：

1. 平台通用系统约束与安全规则。
2. Agent Definition 的角色指令。
3. 当前子任务描述、完成标准和边界。
4. 父任务的压缩摘要（只包含必要目标、约束和已确认决策）。
5. 项目元数据、必要目录结构和文件引用。
6. 与该任务相关的 MES/WMS 专业知识、开发规范和 Skill。
7. 父 Agent 指定的 Artifact 引用。

禁止默认继承：

- 父 Agent 的完整对话历史。
- 与子任务无关的用户数据和其他项目内容。
- 其他子 Agent 的内部推理/完整消息记录。
- API Key、Cookie、私密环境变量。

提供 `ContextPolicy`：

- `minimal`：角色 + 子任务 + 项目基本信息。
- `task`：minimal + 父任务摘要 + 相关知识。
- `selected_history`：task + 指定历史消息/Artifact。
- `full`：仅在明确配置和有充分理由时允许，默认关闭。

父 Agent 和子 Agent 之间交换任务信息使用消息和 Artifact 引用，不依赖共享上下文窗口。

### 8.4 生命周期状态机

Agent Instance 至少支持以下状态：

```text
queued
  -> preparing
  -> starting
  -> running
      -> waiting_approval -> running
      -> waiting_input -> running
      -> completed
      -> failed
      -> cancelled
      -> timed_out
```

可选的合并/验收状态由 Task Run 管理：

```text
awaiting_merge -> merging -> verifying -> accepted / rejected
```

要求：

- 状态迁移由 Orchestrator 负责，UI 不允许直接改数据库状态。
- 每次迁移写入事件，带时间戳、原因和触发者。
- 完成、失败、取消和超时必须释放进程、锁和资源。
- 父任务取消时，默认向下取消所有子 Agent；用户可在高级配置里选择允许子任务完成。
- 子 Agent 退出但未上报最终结果时，标记为 `failed`，保留 Runtime 原始错误和最后事件。

### 8.5 进度与消息协议

统一事件类型建议：

- `agent.created`
- `agent.queued`
- `agent.started`
- `agent.progress`
- `agent.message`
- `agent.tool_call.started`
- `agent.tool_call.completed`
- `agent.approval.required`
- `agent.input.required`
- `agent.artifact.created`
- `agent.usage.updated`
- `agent.completed`
- `agent.failed`
- `agent.cancelled`
- `agent.timeout`
- `agent.workspace.conflict`
- `agent.merge.ready`
- `agent.verification.completed`

事件统一结构：

```json
{
  "event_id": "evt-uuid",
  "run_id": "run-uuid",
  "task_id": "task-uuid",
  "agent_id": "agent-uuid",
  "parent_agent_id": "parent-uuid",
  "sequence": 18,
  "type": "agent.progress",
  "timestamp": "2026-12-11T10:20:30.000Z",
  "payload": {
    "message": "已定位订单查询慢 SQL，正在检查索引和分页方式",
    "percent": null
  }
}
```

要求事件持久化后再向 UI 推送；UI 重连后可按 `run_id + sequence` 补拉，不依赖 WebSocket/IPC 的瞬时消息。

### 8.6 子 Agent 返回格式

子 Agent 的最终输出必须采用结构化结果，至少包含：

```json
{
  "status": "completed",
  "summary": "完成了订单查询接口分页优化",
  "findings": [],
  "changed_files": [
    {"path": "src/services/orders/query.ts", "change_type": "modified"}
  ],
  "artifacts": ["artifact:patch-123", "artifact:test-log-456"],
  "tests": {
    "executed": ["unit test orders query"],
    "passed": 12,
    "failed": 0,
    "skipped": 0
  },
  "risks": [],
  "blockers": [],
  "usage": {
    "input_tokens": 0,
    "output_tokens": 0,
    "estimated_cost": null,
    "cost_currency": null
  },
  "recommended_next_action": "由主 Agent 检查 Diff 后合并"
}
```

数字 `0` 仅为 schema 示例；实际值必须由 Runtime 或平台统计产生。无法取得的用量字段应为 `null` / `unknown`，不得伪造。

## 9. Workspace Manager：并行隔离与合并

### 9.1 工作区模式

| 模式 | 读写权限 | 使用场景 | 并行安全性 |
|---|---|---|---|
| `read_only` | 只读 | 代码侦察、审查、需求分析 | 高 |
| `inherit` | 当前工作区 | 顺序执行或只修改明确不重叠的文件 | 低到中，必须做路径锁 |
| `worktree` | 独立 Git Worktree | 多 Agent 并行编码，默认推荐 | 高 |
| `patch` | 独立 Patch/变更集，不直接写主目录 | Runtime 不支持 Worktree 或需要统一应用变更 | 高，应用时需冲突检查 |

### 9.2 默认策略

- 只读任务：`read_only`。
- 单 Agent 开发：可 `inherit`，遵循现有项目流程。
- 多 Agent 并行写入：默认 `worktree`。
- 非 Git 项目：优先复制工作目录或 Patch 模式，必须提示磁盘开销。
- 任务边界明确且文件无重叠时，才允许多 Agent 使用 `inherit`，并启用文件路径锁。

### 9.3 文件所有权与冲突处理

- 任务计划应记录每个 Worker 的 `owned_paths`。
- Orchestrator 检查两个写 Agent 是否声明相交路径。
- 重叠时必须选择：串行执行、调整任务边界或独立 Worktree。
- 所有 Agent 修改结束后生成 Diff 摘要。
- 合并时先执行 Git 状态检查、基线检查、冲突检查和测试；冲突未解决不允许自动合并。
- 主分支/用户工作区不得被子 Agent 直接重置、清理或覆盖。
- 默认不自动执行 Git Push、创建 Release 或部署。

### 9.4 Worktree 生命周期

必须记录 Worktree 路径、基准 Commit、分支名、创建时间、所属 Agent 和清理状态。

Agent 完成后：

- 已合并：保留审计信息，按用户配置清理 Worktree。
- 未合并：保留工作区，供用户审查。
- 失败/取消：保留变更，不得静默删除；提供查看、重试、清理入口。
- 应用崩溃：下次启动扫描未关闭的 Worktree 并恢复关联状态。

## 10. Runtime Adapter 设计

### 10.1 统一接口

Adapter 屏蔽不同 Runtime 的启动、协议、输出和会话差异。

建议定义以下能力（语言无关，TypeScript 风格仅用于说明）：

```ts
interface RuntimeCapabilities {
  streaming: boolean;
  resumeSession: boolean;
  cancel: boolean;
  pause?: boolean;
  structuredEvents: boolean;
  toolCallEvents: boolean;
  approvalEvents: boolean;
  usageReporting: boolean;
  nativeSubagents?: boolean;
  worktreeSupport?: boolean;
  browserSupport?: boolean;
  customBaseUrl?: boolean;
  supportedPlatforms: string[];
}

interface RuntimeRunRequest {
  runId: string;
  taskId: string;
  agentId: string;
  prompt: string;
  systemInstructions: string;
  workspacePath: string;
  runtimeSessionId?: string;
  model?: string;
  reasoningEffort?: string;
  environmentRef?: string;
  approvalPolicy: string;
  timeoutSeconds: number;
}

interface RuntimeEvent {
  type: string;
  timestamp: string;
  text?: string;
  toolCall?: object;
  usage?: object;
  approval?: object;
  artifact?: object;
  raw?: unknown;
}

interface RuntimeAdapter {
  id: string;
  displayName: string;
  capabilities(): Promise<RuntimeCapabilities>;
  healthCheck(): Promise<HealthCheckResult>;
  start(request: RuntimeRunRequest): Promise<RuntimeSessionHandle>;
  stream(handle: RuntimeSessionHandle): AsyncIterable<RuntimeEvent>;
  sendMessage?(handle: RuntimeSessionHandle, message: string): Promise<void>;
  cancel(handle: RuntimeSessionHandle): Promise<void>;
  resume?(request: RuntimeRunRequest): Promise<RuntimeSessionHandle>;
  dispose(handle: RuntimeSessionHandle): Promise<void>;
}
```

要求：

- `raw` 仅用于诊断，必须脱敏；业务层只消费标准化字段。
- Adapter 必须将 Runtime 自己的 Session ID 映射到平台 `agent_id/run_id`。
- 每个 Adapter 明确哪些能力不支持，不允许接口空实现伪装支持。
- 一个 Runtime 的崩溃不能影响其他 Runtime 的运行。
- Adapter 进程必须有超时、退出码、stdout/stderr 限制、取消和孤儿进程清理。

### 10.2 Codex Runtime Adapter（第一优先）

Codex 是当前精工 Agent 的既有核心执行引擎，1.7 必须先完成兼容适配。

实施要求：

1. 保留现有 Codex Runtime 的工作方式、配置和用户体验。
2. 先确认当前实际接入的是 Codex CLI、Codex app-server、Responses API/Harness，还是混合路径；不可按文档猜测。
3. 若已使用 app-server/结构化协议，优先复用；若使用 CLI，优先使用其稳定的 JSON/事件接口，不得解析 TUI 展示文本。
4. 保持原会话恢复、审批、模型配置、推理档位和中转站兼容能力。
5. 先让现有单 Agent 对话经由 Codex Adapter 正常运行，再启用 Subagents。
6. 对原有会话数据做兼容迁移；不能让旧会话无法打开。

### 10.3 Claude Code Adapter

支持 Claude Code CLI / Agent SDK 的适配路线：

- 第一阶段优先评估 CLI 的结构化输出和会话控制能力。
- 第二阶段可接 Agent SDK，提供会话、工具、Hooks、Subagents 能力。
- Claude Code 原生 Subagents 可作为 Runtime 内部实现，但平台仍要创建对应的 Agent Instance 和父子关系。
- 不应把 Claude Code 原生 Agent 状态当成精工平台的唯一事实来源。
- 支持用户现有 Claude 中转站配置的前提是对应 Runtime 版本确实支持自定义 Base URL/认证方式；必须通过实际测试验证。

### 10.4 Antigravity Adapter

定位：实验性 Runtime/Provider，不作为 1.7 核心依赖。

支持探索的入口：

1. Antigravity CLI：作为独立子进程启动，前提是能通过稳定的非 TUI 协议或结构化输出控制任务、获取事件并取消。
2. Antigravity Python SDK：可建立本地 Python Worker 服务，再由精工桌面端通过本地 IPC/HTTP 与其通信。

要求：

- Antigravity SDK 当前官方文档标记为 Alpha（0.1.x）；先建立独立 POC，不将其放入核心业务依赖。
- SDK 运行在独立 Worker 进程，隔离 Python 版本、包依赖和崩溃影响。
- 验证 Windows 安装、离线启动、模型配置、外部中转站接入、权限策略、流式事件、会话恢复、取消、文件访问和工作区行为。
- 若不能使用用户当前的自定义中转站，界面必须说明模型来源和预计费用体系，不能自动切换并造成额外消费。
- 如无法可靠提供结构化事件/取消/权限边界，则只允许在开发者实验开关下使用，不进入默认 Runtime 列表。
- Antigravity 原生 Subagents/Swarm/Boost/Teamwork 可作为能力参考；精工平台的 Agent Registry、任务树、权限和事件仍由精工管理。

### 10.5 Direct Model/API Adapter

保留现有通过模型中转站直接调用模型 API 的路线（若现有代码仍在使用），用于规划、分类、总结、简单问答或轻量 Agent。

限制：Direct Model/API 本身不等于完整编程 Runtime。只有在平台提供受控工具、文件系统、命令执行、事件和权限机制时，才允许其承担代码执行任务。

### 10.6 Runtime 能力矩阵

运行时启动时进行探测，矩阵值由实际健康检查生成，不允许只靠静态图标推断。

| 能力 | Codex | Claude Code | Antigravity CLI | Antigravity SDK | Direct API |
|---|---|---|---|---|---|
| 单 Agent 执行 | 必须 | 适配后 | POC | POC | 视工具层而定 |
| 流式事件 | 探测/适配 | 探测/适配 | 验证 | 验证 | 可实现 |
| 取消 | 探测/适配 | 探测/适配 | 验证 | 验证 | 平台实现 |
| 会话恢复 | 探测/适配 | 探测/适配 | 验证 | 验证 | 平台实现 |
| 原生 Subagents | 非必要 | 可选 | 验证 | 支持方向 | 平台自建 |
| Worktree | 平台统一实现 | 平台统一实现 | 验证 | SDK/平台统一实现 | 平台统一实现 |
| 自定义中转站 | 按实际协议支持 | 按实际协议支持 | 待验证 | 待验证 | 现有能力 |
| Browser | 工具层接入 | 工具层接入 | 验证 | 工具层接入 | 工具层接入 |

## 11. Orchestrator 核心组件

### 11.1 Planner

输入：用户任务、项目上下文、可用 Agent、预算和项目规则。  
输出：可执行 Task Plan/DAG。

每个子任务必须包含：

- 标题、描述、目的。
- 输入依赖和前置条件。
- 输出类型和验收标准。
- Agent 角色建议。
- Runtime/模型偏好。
- 文件/模块所有权。
- 风险等级和权限。
- 预算、并发和超时。

Planner 不得直接启动任意 shell 命令；先输出计划并由 Orchestrator 校验。

### 11.2 Scheduler

负责：

- 最大并发 Agent 数。
- 项目级和全局资源限制。
- DAG 依赖就绪判断。
- Agent 排队和公平调度。
- 优先级：用户交互任务优先于后台低优先级审查任务。
- 失败重试和退避。
- 总预算超限时停止新派发并通知主 Agent。

建议默认值（全部可配置）：

| 配置 | 默认值 |
|---|---:|
| 最大并发 Agent | 3 |
| 最大 Agent 树深度 | 2（主 Agent + 子 Agent） |
| 每个父 Agent 最大直接子 Agent | 5 |
| 单 Agent 默认超时 | 30 分钟 |
| 单任务 Agent 总数上限 | 10 |
| 失败自动重试 | 1 次，仅针对可恢复错误 |
| Boost 最大轮数 | 2 |
| Teamwork 初始最大并行 Worker | 3 |

以上为首版保守默认值，需要根据实际设备、模型额度和稳定性调优。

### 11.3 Runtime Router

以统一决策函数选择 Adapter + Model：

```text
selectRuntime(task, agentDefinition, projectConfig, userOverride, runtimeHealth, budget)
  -> { adapterId, modelId, reasoningEffort, reason, estimatedCost }
```

决策需要输出可解释原因，例如：

- “角色配置优先使用 Codex；当前 Codex 健康检查通过。”
- “该任务为只读代码审查，使用低成本模型，权限仅包含文件读取和 Git Diff。”
- “指定 Antigravity SDK 当前处于实验状态，且不支持所需的中转站配置，因此未自动选择。”

### 11.4 Context Broker

职责：聚合和裁剪上下文，注入：

- 项目基本信息和仓库状态。
- 任务计划和父任务摘要。
- 相关目录结构、文件引用、Git Diff。
- MES5/MES6/WMS 知识字典、现有专家资料。
- 开发规范、测试规范和 Skill。
- 用户选定的历史决策。

检索时优先按任务意图和文件相关性取数，不得把所有知识库内容一次性塞给 Agent。

### 11.5 Agent Registry

负责管理系统内可用的 Agent Definition：

- 内置角色与自定义角色。
- 配置版本和启停状态。
- Prompt/Skill/Tools/Runtime/模型默认值。
- 角色权限审计。
- Agent 角色测试（用固定评估任务检查行为）。

### 11.6 Verifier / Reviewer

独立验收机制：

- 需求类：逐条核对需求和验收标准。
- 代码类：检查 Diff、静态检查、编译/测试结果。
- MES/WMS 类：核对业务规则、数据字典、异常路径和权限约束。
- UI 类：浏览器实际操作、截图、Console 和 Network。
- 交付类：输出变更摘要、未完成项、风险和回滚方式。

Verifier 与执行 Agent 应尽可能上下文独立；不能简单把执行 Agent 的“我已完成”当作通过验收。

## 12. 工具、Skills、MCP 和权限

### 12.1 统一工具注册中心

所有 Runtime 通过统一 Tool Provider 或 Adapter 调用工具。工具至少带有：

- `tool_id`、描述、输入 Schema、输出 Schema。
- 风险等级：read / write / execute / external / destructive。
- 项目范围和路径范围。
- 是否需要用户审批。
- 可授予的 Agent 角色。
- 超时和重试策略。
- 结果脱敏策略。

### 12.2 权限分级

| 等级 | 示例 | 默认策略 |
|---|---|---|
| L0 只读 | 读文件、搜索代码、读 Git Diff、查知识库 | 可自动执行 |
| L1 受限写入 | 写指定目录、生成测试、修改文档 | 角色授权后可执行 |
| L2 命令执行 | 安装依赖、执行脚本、运行测试 | 沙箱/命令白名单，必要时审批 |
| L3 外部影响 | 网络访问、创建 PR、发消息、修改远端 Issue | 默认审批 |
| L4 高危 | Git Push、发布、部署、删除数据、生产 SQL、操作生产系统 | 每次显式审批，默认禁用 |

### 12.3 统一权限检查

工具调用必须经过：

```text
Runtime Event -> Tool Call Normalizer -> Policy Engine -> Approval (if required)
              -> Tool Provider -> Result Sanitizer -> Event Bus
```

不能因为某个 Runtime 自带工具执行功能就绕过精工 Policy。若 Runtime 无法拦截危险工具操作，则必须关闭对应能力或在沙箱内运行。

### 12.4 Skills 继承

支持三种模式：

- inherit：继承父 Agent 全部或指定 Skills。
- override：只加载 Agent 自己指定的 Skills。
- none：不加载任何业务 Skills。

建议：MES/WMS 专家继承对应领域知识；代码审查继承开发规范；安全审查继承安全规则；通用调研 Agent 不需要加载所有业务知识。

## 13. 数据存储设计

具体表结构应复用现有数据库和迁移机制。下面是建议新增/扩展的逻辑实体，不要求照搬表名。

| 实体 | 关键字段 | 说明 |
|---|---|---|
| runtime_configs | id, type, config_json, enabled, last_health | Runtime 配置和健康状态 |
| agent_definitions | id, version, name, prompt, tools, skills, policy | 角色定义 |
| agent_runs | id, task_id, status, started_at, ended_at, budget | 一次任务执行 |
| agent_instances | id, run_id, parent_id, definition_id, runtime_id, model_id, status | Agent 树节点 |
| agent_events | id, run_id, agent_id, seq, type, payload, created_at | 事件记录 |
| agent_messages | id, from_agent, to_agent, message_type, payload | 父子消息/任务板消息 |
| workspaces | id, agent_id, mode, path, branch, base_commit, state | 工作区元数据 |
| artifacts | id, run_id, agent_id, type, path_or_uri, metadata | 产物索引 |
| tool_calls | id, agent_id, tool_id, args_redacted, status, approval_id | 工具调用审计 |
| approvals | id, run_id, agent_id, action, risk, status, decided_by | 审批请求 |
| usage_records | id, agent_id, runtime_id, model_id, input_tokens, output_tokens, cost | 用量记录 |
| traces | id, run_id, parent_span_id, span_type, metadata | 调用链和性能追踪 |

### 13.1 数据库约束

- Agent ID、Run ID、Event ID 使用稳定唯一 ID。
- `agent_events` 使用 Agent/Run 内递增序号，支持断点续拉。
- 对任务、Agent、事件建立必要索引。
- 日志和事件存储设定保留策略；大体积输出放 Artifact 文件，不全部塞进 SQLite。
- Agent 删除不应级联删除审计记录；采用归档/软删除。
- 迁移必须向后兼容现有项目、会话和历史用量数据。

### 13.2 密钥管理

- 复用现有安全存储方式。
- 密钥只在 Runtime 启动时注入进程环境/安全通道，不写事件、Prompt、数据库普通字段或崩溃日志。
- Agent 不得读取其他 Provider 的密钥。
- 用户导出任务日志时自动脱敏。

## 14. 本地 IPC 与服务接口

如桌面端已有 IPC 模式，优先沿用，不要为本方案引入不必要的本地 HTTP Server。若现有模块边界需要 HTTP，可仅绑定 loopback，并使用随机会话令牌、端口校验和来源限制。

建议逻辑 API：

```text
POST   /tasks/{taskId}/runs
GET    /runs/{runId}
POST   /runs/{runId}/plan/approve
POST   /runs/{runId}/cancel
POST   /runs/{runId}/resume
GET    /runs/{runId}/events?after={sequence}
POST   /agents/{agentId}/message
POST   /agents/{agentId}/cancel
POST   /agents/{agentId}/retry
GET    /agents/{agentId}/artifacts
GET    /runtimes
POST   /runtimes/{runtimeId}/health-check
GET    /agent-definitions
POST   /agent-definitions
PATCH  /agent-definitions/{definitionId}
POST   /approvals/{approvalId}/decision
GET    /usage?runId={runId}
```

接口采用强类型 Schema 校验。`POST /agents` 不能由普通渲染端绕开 Orchestrator 创建进程；必须调用平台服务。

## 15. 观测中心升级

将现有观测能力扩展为 Agent 运行可观测性，而不是只显示模型调用结果。

### 15.1 任务级指标

- Task 成功率/失败率。
- 任务总耗时、排队耗时、Runtime 启动耗时。
- Agent 数量、并发峰值、平均子任务耗时。
- 任务 Token 与成本估算。
- 代码任务通过测试比例。
- 人工审批次数、审批等待时间。

### 15.2 Agent 级指标

- Runtime/Model。
- 输入/输出 Token。
- 实际成本或未知状态。
- 工具调用数和失败数。
- 重试次数。
- 修改文件数、Diff 行数。
- 测试执行情况。
- 超时和失败分类。

### 15.3 Trace

以 `task -> run -> agent -> turn -> tool_call` 建立链路。跨 Runtime 时保留父 Span 关系，便于分析究竟是模型响应、工具执行、工作区冲突还是系统调度造成耗时。

## 16. Planner/Executor 与成本治理

### 16.1 成本控制策略

- 简单任务默认不开 Subagent。
- 默认最多 3 个并发 Agent，用户可按设备性能和模型额度调整。
- Planner 先估算任务复杂度和并发必要性，再创建 Agent。
- 给每个 Agent 设置输入/输出 Token、工具调用、运行时间和费用上限。
- 子 Agent 总预算不得超过父 Run 预算。
- 预算达到 80% 时向主 Agent 发送预警；达到 100% 时停止新增调用并执行安全收尾。
- 未能取得模型真实价格时，费用字段显示“未知”，不能按错误价格估算。
- 支持按 Runtime/模型设置模型单价或中转站倍率，配置变更要保留生效时间和历史快照。

### 16.2 质量优先级

对复杂 MES/WMS 业务任务，不能单纯用最低价模型。建议按风险分级：

- 低风险：代码搜索、格式转换、文档整理，可使用低成本模型。
- 中风险：明确范围内的常规业务开发，可用 Executor 模型，完成后独立审查。
- 高风险：库存一致性、生产数据、权限、财务/成本、核心流程、数据库迁移，使用高能力 Planner + Executor + 独立 Reviewer/Verifier，并设置人工审批。

## 17. 可靠性、安全与恢复

### 17.1 进程管理

- 每个 Runtime Worker 使用独立进程或隔离执行上下文。
- 记录 PID、启动参数摘要、退出码和运行目录（密钥脱敏）。
- 取消时先发送协作层取消信号，再按 Runtime 支持情况发送终止请求；超时后清理孤儿进程。
- 进程树管理必须兼容 Windows。
- 应用关闭时提供继续运行/安全停止选项；不得直接杀掉导致数据丢失。

### 17.2 错误分类

建议至少区分：

- `runtime_not_found`
- `runtime_version_incompatible`
- `auth_failed`
- `provider_unavailable`
- `rate_limited`
- `model_unavailable`
- `tool_denied`
- `approval_rejected`
- `workspace_conflict`
- `context_overflow`
- `budget_exceeded`
- `timeout`
- `cancelled`
- `runtime_crash`
- `invalid_output`
- `verification_failed`

只对明确可恢复错误自动重试，并采用退避。鉴权失败、权限拒绝、业务校验失败不得盲目重试。

### 17.3 崩溃恢复

应用重启时：

1. 查询状态为 queued/preparing/starting/running/waiting 的 Agent。
2. 检测 Runtime 进程和会话是否仍存活。
3. 可恢复的 Runtime 调用恢复会话；不支持恢复的标记为 `interrupted` 并提供从最近 Checkpoint 重试。
4. 恢复事件序号、工作区和 Artifact 关联。
5. 不自动重复执行可能产生外部副作用的工具调用。

### 17.4 提示注入与外部内容

- 仓库文件、网页、JIRA 内容、日志和用户上传文件都视为不可信数据，不得当作平台系统指令。
- 子 Agent 仅接收完成任务所需的数据，避免跨项目数据泄漏。
- 访问外部 URL、下载依赖和调用 MCP 工具均要经过权限控制。
- 工具返回值进入上下文前应标注来源，并按需过滤敏感信息。

---

# 第三部分：UI/UX 设计要求

## 18. Agent Manager 交互结构

建议沿用现有桌面主界面，新增“Agent 管理”视图或在现有任务详情中增加 Agent 面板。

### 18.1 页面布局

```text
┌──────────────────────────────────────────────────────────────────────┐
│ 任务：订单查询性能优化     Run #12      Codex + Claude      预算 72% │
├───────────────────────┬──────────────────────────────────────────────┤
│ Agent 树              │ Agent 详情                                   │
│                       │                                              │
│ ● 主 Agent / Planner  │ 当前目标：分析并优化订单查询分页              │
│  ├─ ● 代码侦察员      │ Runtime：Codex   Model：...                    │
│  ├─ ● 后端开发        │ 状态：运行中       用时：02:31                 │
│  ├─ ○ 测试 Agent      │ 最近事件：发现慢 SQL / 检查索引               │
│  ├─ ◌ 代码审查        │                                              │
│  └─ ✓ Verifier       │ [事件] [文件变更] [产物] [用量] [权限]         │
│                       │                                              │
├───────────────────────┴──────────────────────────────────────────────┤
│ [发送指令] [暂停/恢复] [取消] [重试] [查看 Diff] [审批]               │
└──────────────────────────────────────────────────────────────────────┘
```

状态图标必须同时配文字，不能只使用颜色区分。不同层级可折叠。

### 18.2 Agent 详情 Tab

- 概览：目标、状态、Runtime、模型、用量、预算。
- 事件：按时间顺序显示进度、工具调用、审批和错误。
- 工作区：路径、分支、文件列表和 Diff。
- 产物：报告、Patch、测试结果、截图和附件。
- 权限：角色授权、工具调用和待审批动作。
- 用量：Token、成本、模型倍率和耗时。

### 18.3 交互规则

- 任务计划先展示摘要；简单任务不应强制用户走繁琐审批。
- 自动并行启动前，若任务涉及高风险写入或大量费用，先展示计划和预算并请求确认。
- 用户可以只对某一个子 Agent 追加指令，不影响其他 Agent。
- 取消父任务必须提示会连带取消哪些子 Agent。
- 合并前提供文件差异和测试结果；不自动覆盖用户未提交修改。

---

# 第四部分：实施计划

## 19. 分阶段开发

建议把 1.7 拆成四个可验收阶段，先完成 Subagents 核心闭环，再增加运行时和高级编排，不要一次性并行开发所有功能。

### Phase 0：代码盘点与接口设计

工作：

- 盘点现有代码和架构。
- 绘制当前 Runtime 调用链。
- 梳理会话、任务、模型配置和数据库结构。
- 确认现有 Codex Runtime 协议和可复用能力。
- 输出现有模块改造映射、数据迁移和技术风险。

验收：

- 文档中的目标模块全部能映射到实际代码。
- 给出增量改动文件清单。
- 不存在未经确认就要重写核心模块的方案。

### Phase 1：Orchestrator + Subagents MVP（最高优先级）

实现：

- Agent Definition 注册表。
- Agent Instance、Task Run、事件持久化。
- spawn_subagent 工具。
- Context Broker 最小版。
- Scheduler 和最大并发数。
- Codex Adapter 兼容包装。
- Agent Manager 基础树形 UI。
- 只读子 Agent + 受控写入子 Agent。
- 取消、超时、失败重试和结构化结果回传。

验收：

- 用户提出“分析代码、测试、审查”任务后，主 Agent 可启动至少 3 个并发子 Agent。
- 子 Agent 有独立上下文和明确角色。
- Agent Manager 能实时查看状态和进度。
- 父 Agent 收到结构化结果并汇总。
- 应用重启后能恢复任务记录；不可恢复的明确标记中断。
- 旧 Codex 单 Agent 会话无回归。

### Phase 2：Worktree + 协作模式 + 质量验证

实现：

- Worktree Manager。
- 文件路径所有权和冲突检测。
- Patch 产物与受控合并。
- Swarm 共享任务板。
- Boost 多轮挑战/修复/验证。
- 独立 Verifier、测试 Agent、代码审查 Agent。
- Planner/Executor 模型路由。
- 预算和成本治理。

验收：

- 至少两个 Agent 能在隔离 Worktree 中并行修改不同模块。
- 有文件重叠时能阻止不安全并发或提示改为串行。
- 合并前可查看 Diff 并执行自动化测试。
- Swarm Worker 能通过任务板更新进度和阻塞。
- Boost 按最大轮数停止且结果可审查。

### Phase 3：多 Runtime + Browser + Teamwork

实现：

- Claude Code Adapter。
- Antigravity CLI/SDK 实验 Adapter（Feature Flag）。
- Runtime 能力探测与健康检查。
- Browser Agent Provider（优先 Playwright/标准化浏览器工具）。
- Teamwork 轻量多里程碑模式。
- 跨 Runtime 任务重试。
- 完整 Trace 和观测中心升级。

验收：

- 同一任务可通过用户选择使用不同 Runtime。
- Runtime 之间任务、事件和 Artifact 统一显示。
- 某个 Runtime 不可用时，不影响其他 Runtime 和现有 Codex 功能。
- Browser Agent 能完成至少一个本地 Web 系统端到端流程并保存截图与错误日志。
- Antigravity 功能在未安装/不可用时不会影响应用启动。

## 20. 测试计划

### 20.1 单元测试

- Agent Definition Schema 和版本升级。
- Planner 输出 Schema 校验。
- Agent 生命周期合法状态迁移。
- Scheduler 并发上限、预算和超时。
- Context Policy 不泄漏完整父会话。
- Runtime Router 优先级和健康状态决策。
- Policy Engine 工具许可/拒绝/审批逻辑。
- 事件序号、重连和重复事件去重。
- Token/费用缺失数据处理。

### 20.2 集成测试

- Codex Adapter 单 Agent 执行、流式输出、取消、恢复。
- 主 Agent 创建多个子 Agent 并等待结果。
- 子 Agent 失败后重试，不重复执行外部副作用。
- Worktree 创建、Diff、合并冲突和清理。
- 子 Agent 请求越权工具时被拦截。
- 预算超限时停止新派发。
- 应用重启后的状态恢复。
- Runtime Worker 崩溃后其他 Worker 正常运行。

### 20.3 端到端验收用例

**用例 A：并行代码分析**

用户输入：“分析 WMS 波次分配模块，检查当前实现、潜在 Bug 和测试覆盖率，不修改代码。”

预期：Planner 启动代码侦察、测试覆盖分析和业务规则核对三个只读 Agent，最后汇总模块图、问题清单和测试缺口。

**用例 B：前后端并行开发**

用户输入：“增加一个订单查询条件和分页接口。”

预期：主 Agent 拆解任务，前端和后端 Agent 在不同 Worktree/不同文件所有权下并行工作；测试 Agent 在依赖完成后生成并运行测试；Verifier 检查接口和页面结果；主 Agent 汇总 Diff。

**用例 C：独立代码审查**

用户输入：“审查本次改动，不要修改代码。”

预期：代码审查 Agent 使用只读权限，能指出具体文件和证据，不能写文件或执行危险命令。

**用例 D：困难问题 Boost**

用户输入：“定位一个偶发库存数量不一致问题。”

预期：Implementer/Investigator 提出诊断方案，Challenger 寻找反例，Verifier 校验测试证据；达到轮数或预算上限后停止。

**用例 E：Runtime 故障隔离**

预期：停止 Antigravity Worker 不影响 Codex 会话；用户可将未完成任务切换到 Codex 或 Claude Code 重新执行，原始失败事件保留。

**用例 F：权限防护**

预期：子 Agent 尝试 Git Push、生产 SQL 或部署时被 Policy 拦截并请求审批；拒绝后不得通过改用 Shell 绕过策略。

## 21. 验收标准（Definition of Done）

1. 现有精工 Agent 核心功能和旧会话兼容。
2. Runtime Adapter 接口稳定，Codex 作为默认 Runtime 正常工作。
3. Subagents 可通过模型工具调用自动创建，也可通过 UI 手动创建。
4. 至少 3 个 Subagents 能并发执行，并在 Agent Manager 中实时展示。
5. 每个 Agent 具有独立角色、上下文、工具权限、Runtime/模型配置和预算。
6. 只读 Agent 默认无写入/命令权限；危险工具由统一 Policy 拦截。
7. 并行写 Agent 默认隔离工作区，合并前可查看 Diff 和测试结果。
8. 主 Agent 能接收结构化子任务结果并独立验收。
9. Swarm、Boost 至少完成基础可用版本；Teamwork 完成里程碑协作基础版或明确排入后续版本。
10. Token、成本、耗时、Runtime、模型和工具事件可追踪；未知值明确标记未知。
11. 应用重启、Runtime 崩溃、取消和超时均有明确状态及恢复路径。
12. Antigravity SDK 不可用时不影响主产品；所有实验 Runtime 均可独立禁用。
13. 完成单元、集成和 E2E 测试，并提供 Windows 安装包验证结果。

---

# 第五部分：开发决策与风险

## 22. 关键技术决策

### 22.1 自研 Orchestrator，不把核心交给 Antigravity

精工 Agent 应拥有自己的任务 DAG、Agent Registry、Agent Instance、消息/事件、权限、预算和审计。Antigravity 可以作为一个 Runtime Adapter 或能力 Provider，但不能作为精工平台的主数据库和控制面。

原因：

- 避免被单一供应商锁定。
- Codex、Claude Code、Antigravity 可以混合使用。
- MES/WMS 专家知识和业务规则由精工自己控制。
- 可以在未来替换 Runtime，不影响任务和会话数据。

### 22.2 平台级 Subagents 与 Runtime 原生 Subagents 的关系

采用“双层机制”：

- 平台级 Subagents：精工 Orchestrator 创建和管理，作为唯一可见的一等 Agent。
- Runtime 原生 Subagents：若 Runtime 自身提供，可以在平台 Agent 内部用于优化执行，但必须映射到平台 Trace/用量，且不能越过平台权限。

首期建议平台级 Subagents 负责跨 Runtime 并行；不要同时启用平台多层派发和 Runtime 内部无限 Subagent，避免重复拆分、成本失控和状态混乱。

### 22.3 不把每个 Agent 强制绑定一个模型

角色偏好、任务复杂度和预算共同决定模型。一个 Subagent 可在重试时切换 Runtime/模型，但重试必须保留原始任务、上下文版本和失败记录。

### 22.4 不把所有任务都做成 Swarm

Agent 数量不是质量。仅在任务可以拆分、子任务结果能独立验收、文件冲突可控时才并行。简单问答、单文件小改动和高度串行任务应使用主 Agent。

## 23. 主要风险及对策

| 风险 | 影响 | 对策 |
|---|---|---|
| 多 Agent Token 成本快速增加 | 用户费用上升 | 最大并发、预算、任务复杂度判断、Planner/Executor 分工 |
| 并发修改冲突 | 代码损坏、工作丢失 | Worktree、路径所有权、Patch、合并前验证 |
| 子 Agent 上下文不完整 | 结果错误或重复调查 | Context Broker、摘要和引用、输入完整性检查 |
| Runtime 协议差异 | 适配复杂、状态不一致 | Adapter 层、统一事件 Schema、能力探测 |
| CLI/TUI 输出变化 | Adapter 脆弱 | 使用结构化接口；TUI 解析只允许实验性方案 |
| Runtime 原生权限绕过平台 | 安全风险 | 关闭不受控工具、沙箱、命令白名单、审批 |
| Antigravity SDK Alpha 变更 | 集成维护成本 | 独立 Worker、Feature Flag、版本锁定、可拔插 |
| Windows 进程管理差异 | 孤儿进程、无法取消 | 独立 Worker、Job Object/进程组方案、重启恢复测试 |
| 事件过多导致数据库膨胀 | UI 和存储性能下降 | 事件分级、摘要、保留策略、大产物文件化 |
| 旧会话迁移失败 | 用户历史数据不可用 | 增量迁移、备份、兼容测试和回滚 |

## 24. 关键配置项建议

```json
{
  "orchestrator": {
    "enabled": true,
    "maxConcurrentAgents": 3,
    "maxAgentsPerRun": 10,
    "maxAgentDepth": 2,
    "maxChildrenPerAgent": 5,
    "defaultAgentTimeoutSeconds": 1800,
    "autoRetryCount": 1,
    "autoSpawnSubagents": true,
    "requirePlanForComplexTasks": true
  },
  "workspace": {
    "defaultParallelWriteMode": "worktree",
    "preserveFailedWorkspaces": true,
    "requireDiffReviewBeforeMerge": true,
    "allowAutomaticGitPush": false
  },
  "policy": {
    "defaultSubagentPermission": "read_only",
    "requireApprovalForExternalActions": true,
    "requireApprovalForDestructiveActions": true,
    "productionAccessEnabled": false
  },
  "budget": {
    "warnAtPercent": 80,
    "stopAtPercent": 100,
    "unknownCostBlocksAutoScale": true
  },
  "runtimes": {
    "codex": {"enabled": true, "default": true},
    "claude_code": {"enabled": false},
    "antigravity_cli": {"enabled": false, "experimental": true},
    "antigravity_sdk": {"enabled": false, "experimental": true},
    "direct_api": {"enabled": true}
  }
}
```

默认配置可因现有项目实际设置而调整，升级时不得覆盖用户自定义的 Runtime、模型中转站和权限配置。

## 25. Codex 开发执行顺序

建议 Codex 按以下顺序执行，不要先画 UI 再补底层：

1. **Audit**：现状架构盘点、接口与数据模型映射。
2. **Design**：确定事件协议、Agent 生命周期、Runtime Adapter、数据迁移方案。
3. **Compatibility**：把现有 Codex 调用封装进 Adapter，确保现有单 Agent 跑通。
4. **Core**：实现 Agent Registry、Orchestrator、事件存储、Scheduler、Context Broker。
5. **Subagents**：实现 `spawn_subagent`、并发、父子消息、结构化结果、取消/重试。
6. **UI**：实现 Agent Manager 和审批操作。
7. **Isolation**：实现 Worktree、路径所有权、Diff 和合并检查。
8. **Quality**：加入 Verifier、Swarm、Boost、Planner/Executor 和预算治理。
9. **Runtime Expansion**：接入 Claude Code；Antigravity CLI/SDK 做独立 POC，通过验收后再开放。
10. **Hardening**：测试、性能、Windows 打包、崩溃恢复、数据迁移、升级和回滚。

每个阶段必须先构建并通过测试，再推进下一个阶段。不要一次性修改大量模块后才开始验证。

---

# 附录 A：参考资料

以下官方文档用于能力设计参考。厂商接口和套餐可能变化，实际开发必须以实施当日最新文档和本机运行验证为准。

1. Google Antigravity：Teamwork agent teams  
   https://antigravity.google/docs/teamwork/
2. Google Antigravity：How AI agents work（Subagents、Swarm、Boost、Teamwork、Dynamic workflows）  
   https://antigravity.google/docs/learn/how-agents-work/
3. Google Antigravity：Custom subagents  
   https://antigravity.google/docs/subagents/
4. Google Antigravity SDK：Subagents（角色配置、工具权限、Skill 继承、层级、Token usage）  
   https://antigravity.google/docs/sdk/subagents/
5. Google Antigravity SDK：Workflows（parallel/pipeline、workspace 模式）  
   https://antigravity.google/docs/sdk/workflows/
6. Google Antigravity SDK Overview（本地 Agent Harness、Python SDK、当前 Alpha 状态）  
   https://antigravity.google/docs/sdk/overview/
7. OpenAI Agents API：Multi-agent  
   https://developers.openai.com/api/docs/guides/agents-api/multi-agent
8. OpenAI：Codex as a platform（Harness、SDK、app-server 集成边界）  
   https://developers.openai.com/blog/codex-as-a-platform
9. Anthropic Claude Code：How Claude Code works（独立上下文和 Subagents）  
   https://code.claude.com/docs/en/how-claude-code-works
10. Anthropic Claude Code：Overview（并行 Agent 与 Agent SDK）  
   https://code.claude.com/docs/en/overview

## 附录 B：本方案对 Antigravity 的能力吸收清单

| Antigravity 能力 | 精工 Agent 1.7 对应实现 | 是否依赖 Antigravity 本身 |
|---|---|---|
| Subagents 独立上下文 | 平台级 Agent Instance + Context Broker | 否 |
| Subagent 角色、模型、工具、Skills 配置 | Agent Definition Registry | 否 |
| inherit / branch / share 工作区 | Workspace Manager：inherit / worktree / patch / read_only | 否 |
| `/swarm` | Swarm 任务板 + Worker + Verifier | 否 |
| `/boost` | Implementer-Challenger-Fixer-Verifier 循环 | 否 |
| `/teamwork` | 里程碑计划 + 多 Agent + 审核 Gate | 否 |
| 动态工作流 | Orchestrator DAG + parallel/pipeline | 否 |
| Planner + Executor | 模型路由与角色模型偏好 | 否 |
| Browser Agent | 标准 Browser Tool Provider | 否，Antigravity 可选 Provider |
| Antigravity Runtime | Antigravity CLI/SDK Adapter | 是，仅可选实验接入 |
| Agent Manager | 精工平台自有 Agent 树和事件面板 | 否 |

---

**最终产品定位：精工 Agent 1.7 不是把 Codex、Claude Code 和 Antigravity 简单并排放在一个界面，而是由精工 Agent 自己掌握任务、Subagents、知识、权限、成本和验收，再通过统一 Runtime Adapter 调用不同底层执行引擎。**
