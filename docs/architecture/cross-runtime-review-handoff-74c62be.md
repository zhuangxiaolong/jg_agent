# 精工 Agent 跨 Runtime 独立审查整改交接单

**评审结论**　当前版本可以配置独立审查，也有单次审查服务。桌面开发流程尚未调用该服务，开启开关后不能据此认定代码已由 Gemini 审查。建议先完成 P0 的触发、取证和交付判断，再接入 P1 自动修复与复审。

| 项目 | 核对范围 |
|---|---|
| 接收方 | Antigravity 实施人员 |
| 评审基线 | 2027-01-02 · `develop/desktop-poc` · `74c62be5981488810199b8dfe41ed04d4d66e6a1` |
| 桌面版本 | `0.9.9-20270102.110807`，Electron / React / TypeScript |
| 变更范围 | `0934f73..74c62be`，含 `073e3e6`、`ccb9791`、`74c62be`，18 个文件，新增 1854 行，删除 75 行，含文档 |
| 需求依据 | [原技术方案](cross-runtime-collaborative-development.md) 第 4～7 节及[验收清单](cross-runtime-collaborative-development.md#L327)、[分期建议](cross-runtime-collaborative-development.md#L354) |
| 证据范围 | 源码与既有测试已核对。仅 CR-02 的启动错误经过本地复现，其余为静态发现或未实施能力。下文复验步骤均待修复后执行。 |

## 一、整改顺序

P0、P1 表示原方案的实施阶段。严重程度使用“阻断”和“高风险”标识。

| 编号 | 阶段 | 判定 | 需要交付的结果 |
|---|---|---|---|
| CR-01 | P0 | 阻断 | 开发后自动触发，支持会话内查看结果、取消和重试 |
| CR-02 | P0 | 阻断 Codex 审查 | 受控 Codex 同时通过工具权限和模型请求预算校验 |
| CR-03 | P0 | 阻断 | Git 失败、确实无变更、已审查三种结果可区分 |
| CR-04 | P0 | 高风险 | 本轮变更与用户既有改动分离，审查固定版本 |
| CR-05 | P0 | 高风险 | 审查范围完整且证据可验证，才能给出完整结论 |
| CR-06 | P0 / P1 | 阶段缺口 | P0 落实未完成策略，P1 实施修复、复审和停止条件 |

建议先修 CR-02～05，再接通 CR-01 与 CR-06 的 P0 部分。这样自动触发上线时，模型启动与结果可信度均有保障。P0 验收时可以关闭自动修复，P1 单独验收。

**保留现有成果。** 复用[通用设置入口](../../apps/desktop/src/renderer/SettingsPanel.tsx#L120)、[配置与历史存储](../../packages/storage/src/repositories/settings-repo.ts#L147)、[预加载接口](../../apps/desktop/src/preload/index.ts#L263)、[结构化结果解析](../../apps/desktop/src/main/review-result-service.ts#L94)和 [Antigravity 只读工具筛选](../../packages/agent-runtime/src/antigravity-adapter.ts#L447)。保留可分别配置审查中转站、模型和 Runtime 的能力。下列源码链接的行号以评审基线为准。

## 二、逐项整改与复验

### CR-01　开关能保存，开发完成后未触发审查

**影响与原因**　设置页只读取和保存配置。主进程在 IPC 注册处创建审查服务，唯一检出的业务调用来自 `cross-review:start` 处理器。未找到渲染层调用 `startReview` 或消费运行结果的入口。开发回合保存终态后走 Git 核验、构建和后续消息出队，未等待独立审查。该处的 `contextEngine.review` 处理引用，不能代替代码审查。

**源码证据**

- [设置读写 L32–58](../../apps/desktop/src/renderer/CrossRuntimeReviewSettings.tsx#L32) · [未接入的状态组件 L174](../../apps/desktop/src/renderer/CrossRuntimeReviewSettings.tsx#L174)
- [服务实例 L68–78](../../apps/desktop/src/main/ipc/index.ts#L68) · [启动与取消 IPC L37–45](../../apps/desktop/src/main/ipc/cross-runtime-review-ipc.ts#L37)
- [会话完成链路 L1015–1053](../../apps/desktop/src/main/session-turn-service.ts#L1015) · [审查运行登记 L186–191](../../apps/desktop/src/main/cross-runtime-review-service.ts#L186)及[登记时点 L294–296](../../apps/desktop/src/main/cross-runtime-review-service.ts#L294)

**修复建议**　把同一审查服务实例注入会话编排和 IPC。开发成功且取得本轮有效变更后，按开关触发审查，传入已确认需求及验收条件。将单个 Runtime 结束与整项工作结束分开。关联工作流、会话、开发轮次和快照，在首次异步取快照前占用运行名额，防止自动触发、手动点击和重复终态事件同时启动。结束时只释放本次运行。界面复用 `listRuns`、`onUpdated` 和 `cancelReview`，按会话过滤，详情按需加载。

**验收**

- [ ] A1　开启独立审查，Codex 修改一个已跟踪文件。只启动一次所选 Gemini 模型，界面可查看模型 ID、运行状态、覆盖范围、问题与源码位置。重复终态事件不再启动第二次。
- [ ] A2　关闭开关、纯分析或确实无变更时，不自动调用审查模型。手动审查有明确入口和范围说明。
- [ ] A3　审查未结束前不发送最终完成通知，不让排队消息改写待审版本。取消后不触发修复，重进会话可查最后状态。后台进度不会引起输入框整树刷新。

### CR-02　Codex 作为审查方时缺少模型请求预算网关

**影响与原因**　审查服务配置了 `controlled_analysis` 和 `toolGateway`，缺少 `modelRequestGateway`。Codex 工厂会选择受控分析实现，调用 `start()` 时先执行双网关校验。此问题发生在模型请求之前，仅针对 Codex 作为审查方的路径。

**源码证据**　[审查选项 L279–294](../../apps/desktop/src/main/cross-runtime-review-service.ts#L279) → [Codex 适配器 L419](../../apps/desktop/src/main/cross-runtime-review-service.ts#L419) → [工厂分支 L51](../../packages/agent-runtime/src/manager.ts#L51) → [校验与启动 L42–51](../../packages/agent-runtime/src/controlled-analysis.ts#L42)。可对照[既有受控任务的预算预留 L542–550](../../apps/desktop/src/main/agent-tasks.ts#L542)。

**本地复现**　使用 `node --require tsx/cjs -` 从标准输入加载服务，走真实 Codex 适配器工厂，按审查服务的网关组合执行本地 `start()`。不传真实凭据，不发送请求。退出码 1，原始错误如下。

```text
受控分析必须绑定工具权限网关与模型请求预算网关
```

**修复建议**　复用任务预算和审计逻辑，为审查运行分配预算，每次请求前检查活动状态、取消标记、剩余额度并记录调用。不要用空回调绕开校验。启动前检查模型、Runtime、凭据及开关是否匹配，失效时明确阻塞。

**验收**

- [ ] B1　从实际审查服务入口启动 Codex，验证两个网关均生效。使用有效配置至少完成一次真实只读审查。
- [ ] B2　预算耗尽或取消后不得再发请求。缺少网关时明确失败，不得回退到普通开发权限或其他模型。
- [ ] B3　Gemini 和 Claude 分别验证配置路由和只读能力，不用 Codex 的测试结果代替。

### CR-03　Git 读取失败被折算成无变更

**影响与原因**　[采集快照 L145–160](../../apps/desktop/src/main/cross-runtime-review-service.ts#L145) 使用 `.catch(() => [])` 吞掉 Git 异常，单文件读取异常也被归为 `missing`。[空列表分支 L229–245](../../apps/desktop/src/main/cross-runtime-review-service.ts#L229) 直接持久化 `completed` 和空覆盖，绕过结果解析器。配置有效时，无法获取变更也可能被记录成“无变更，已完成”。

**修复建议**　采集结果区分成功、失败和范围不完整。以 Git 文件状态识别真实删除，其他读取异常保留脱敏原因。确实无变更时单独记录 `skipped` 或等价状态，同步更新[状态类型](../../packages/domain/src/cross-runtime-workflow.ts#L14)、历史和界面。完成后的二次采集失败也不能采信旧结果。

**验收**

- [ ] C1　Git 执行失败、文件不可读、审查后复核失败分别得到明确失败或阻塞状态，不显示完整审查。
- [ ] C2　干净工作区显示“已跳过，无变更”，模型调用次数为零。删除文件可读取删除前证据，无法取证时标记未覆盖。

### CR-04　工作区指纹不能确定本轮变更归属和审查版本

**影响与原因**　审查使用整个工作区相对 HEAD 的差异和未跟踪文件，可能包含用户原有改动。读取工具仍指向实时目录，给审查模型的是变更文件列表。审查前后指纹比较只能识别两次采样的差异。文件在期间变化后恢复、只读到部分变更、开发过程已提交导致工作区变干净，都可能造成误判。

**源码证据**　[Git 差异来源 L265–278](../../packages/git-connector/src/index.ts#L265)、[超过 500 文件的展示占位项 L311](../../packages/git-connector/src/index.ts#L311)、[实时读取和记录 L251–276](../../apps/desktop/src/main/cross-runtime-review-service.ts#L251)、[提交审查输入与复核 L307–333](../../apps/desktop/src/main/cross-runtime-review-service.ts#L307)。可复用[会话开始快照 L129](../../apps/desktop/src/main/session-git.ts#L129)和[结束快照 L155](../../apps/desktop/src/main/session-git.ts#L155)。

**修复建议**　为开发前 S0、开发后 S1 及每轮修复后 Sn 保存独立的 Git 树引用、需求版本和变更清单。保留本轮边界，避免被会话累计差异合并。审查读取、搜索和差异均从同一只读版本取数，提供增删前后内容。过滤无关文件和敏感资料，禁止把展示占位项当作源码。交付或修复前再次核对实际代码、分支、任务归属及版本。外部改动造成归属不明确时暂停，保留用户文件。

**验收**

- [ ] D1　开发前已有修改 A，本轮只改 B。审查范围为 B 的本轮差异，A 不计入成果、不被回滚。相同文件混有原有改动时按本轮增量核对。
- [ ] D2　审查过程中外部改写源文件，模型仍读取固定版本。当前版本与待审版本不匹配时结果标记 `stale`，禁止沿用到修复和交付。
- [ ] D3　覆盖新增、删除、大文件和超过 500 个文件的变更。能分批取证或明确报告未覆盖项，不能因界面截断丢失后续文件。

### CR-05　有一条合法读取证据不代表覆盖所有变更

**影响与原因**　[行号核验 L62–75](../../apps/desktop/src/main/review-result-service.ts#L62) 在提供行号时核对已读片段。[解析器参数 L94–97](../../apps/desktop/src/main/review-result-service.ts#L94) 只有输出、已读证据和快照 ID，未接收应审范围。[完整结果检查 L184–186](../../apps/desktop/src/main/review-result-service.ts#L184) 仅要求覆盖数组非空。[服务 L336–357](../../apps/desktop/src/main/cross-runtime-review-service.ts#L336) 直接采用模型的 outcome。因此只读一处就可能被记录为完整审查。此处属于逻辑推断，未进行真实模型漏审复现。

**修复建议**　平台从 CR-04 的完整清单计算应审文件、差异行和删除前行范围。对实际读取片段按版本、路径和内容摘要合并，再与模型声明的覆盖范围求交，计算缺口。只提供文件名时，须有整文件读取证据。关联上下文不得冲抵变更覆盖。范围缺失、截断或存在影响结论的未决项时，返回 `partial` 或 `blocked` 并列明原因。审查完成与无阻断问题分别表示。

**验收**

- [ ] E1　修改 20 个文件只读取 1 个，显示覆盖 1/20 和其余 19 个文件，不能认定完整。只读无关文件或只读一行却声明整文件同样不能通过。
- [ ] E2　覆盖全部必审范围且零发现，允许正常完成。伪造路径、越界行号、自报 Hash、摘要与快照不符均拒绝采信。
- [ ] E3　完整审查发现高风险问题时，界面同时呈现“审查完成”和“问题待处理”，禁止以完成状态直接推断可交付。

### CR-06　未完成策略没有执行入口，自动修复和复审仍待实现

**影响与原因**　[配置定义 L25–32](../../packages/domain/src/cross-runtime-workflow.ts#L25) 已注明自动修复为 P1 预留。[设置页 L145–156](../../apps/desktop/src/renderer/CrossRuntimeReviewSettings.tsx#L145) 提供阻断与告警选项，[IPC L5–14](../../apps/desktop/src/main/ipc/cross-runtime-review-ipc.ts#L5) 接收配置。仓库搜索未找到在会话交付判断中执行该策略的分支。审查服务保存结果后返回，未调度修复。当前[问题编号生成 L169–170](../../apps/desktop/src/main/review-result-service.ts#L169) 包含快照 ID，同一问题跨轮可能获得不同编号。

**P0 修复建议**　汇总审查状态、覆盖度、阻断问题、代码版本和验证证据后统一决定交付状态。严格模式禁止把失败、部分覆盖、取消或过期标成已验证通过。仅告警模式保留真实审查结果和醒目提示，不放宽构建、回归等独立要求。同步会话、通知和按项目授权执行的交付动作，避免先报完成再补审查。

**P1 实施建议**　独立审查发现问题后，原 Codex 会话逐项复核。只允许修复已确认、在原范围且等级符合策略的问题。把审查文本视作待核实数据，禁止据此扩大权限。保留跨轮问题标识及每次出现记录。写入后冻结新版本，运行回归并由独立模型复审。Codex 只能报告已修改，平台依据复审和适用验证关闭问题。争议、高风险、无进展或耗尽轮次时转人工，不重放执行结果未知的写入。

**验收**

- [ ] F1　同一失败场景分别验证 `block_verified` 与 `warn_only`。前者阻断已验证状态，后者显示告警，均不能显示审查成功。主会话和最终通知口径一致。
- [ ] F2　关闭自动修复或轮数为 0 时无自动写入。开启后，确认问题、修改、重新构建测试、复审和关闭记录指向同一问题及各自代码版本。
- [ ] F3　配置最多修复 2 轮时，最多执行 1 次初审和 2 次修复后复审。第二次复审仍有阻断问题则保留代码并转人工。取消或重启后不得重复改代码、提交或发送完成通知。

## 三、已有验证与复验要求

下表来自 2027-01-02 同一会话在 `74c62be` 上的审阅记录。耗时为命令墙钟时间，包含进程启动。文档整理时未重复运行。原有用例通过只说明下列具体检查成立。

| 检查或命令 | 耗时 | 退出码 | 实际结果及边界 |
|---|---:|---:|---|
| `node node_modules/typescript/bin/tsc --noEmit --incremental false --pretty false` | 17.57 秒 | 0 | 类型检查无报错，未执行完整打包 |
| `node node_modules/tsx/dist/cli.mjs --test tests/cross-runtime-review.test.ts` | 1.55 秒 | 0 | [专项单测](../../tests/cross-runtime-review.test.ts#L21) 3/3 通过，覆盖配置、零发现与问题证据解析，未运行完整服务 |
| `node node_modules/tsx/dist/cli.mjs --test tests/ipc-contract.test.ts` | 3.22 秒 | 0 | [IPC 契约](../../tests/ipc-contract.test.ts#L16) 1/1 通过，仅核对通道注册覆盖和重复注册 |
| `node --require tsx/cjs -`，CR-02 所述本地启动检查 | 2.97 秒 | 1 | 启动失败，缺少模型请求预算网关，未请求真实中转站 |

**证据边界。** 静态类型检查及上述 4 个用例通过，受控 Codex 启动检查失败。完整构建、桌面交互、真实 Codex / Gemini / Claude 调用、自动修复复审均未验证。未连接业务数据库，未实测 SQLite 历史恢复。按照开发规范分别记录各层结果。[ref:project_knowledge:8d70a886-4ce1-4132-8bd3-842af64d5f45]

### 修复后应回传的证据

1. **代码与回归**　按 CR 编号列出改动路径、提交版本、验证命令和退出码。补齐服务级、会话终态和并发取消测试，再运行 `npm run build`、相关专项测试与 `npm test`。区分原有失败和新增失败。
2. **真实桌面联调**　从通用设置保存审查模型，在已授权测试项目执行一次真实 Codex 开发 → Gemini 只读审查。验证零发现、有发现、失败、用户取消和变更过期。记录实际模型 ID、运行 ID、快照、覆盖情况、耗时及脱敏结果。P1 另附同一问题的修复前后证据和复审记录。
3. **只读与隔离**　核实审查工具清单不含写入、删除、命令、数据库或 Git 提交工具。验证拒绝越权调用及审查前后工作区一致性。保留原有单 Runtime 流程和后台输入流畅度。
4. **桌面交付**　代码变更通过验证后按仓库要求执行 `npm run dist`、静默安装、版本与退出码核对、任务栏检查和安装版启动确认。区分本地提交、远端推送和实际功能验收。未执行的项目写清原因，不记录密钥、Token 或客户数据。

**回退建议**　若新编排异常，先停用自动触发并取消未完成的关联运行，回到原有单 Runtime 流程。保留用户工作区、历史审查和诊断证据。已发生且结果未知的写入先核对再决定如何恢复。
