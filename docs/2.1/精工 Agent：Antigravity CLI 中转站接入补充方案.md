# 精工 Agent：Antigravity CLI 中转站接入补充方案

**文档用途：** 交给 Codex，在现有精工 Agent 1.7 多 Runtime 架构上实现 Antigravity CLI 的中转站认证与调用。
**目标平台：** Windows 桌面端。
**核心要求：** 不要求用户登录 Google 账号，不启动 Google OAuth，不依赖 Google 浏览器授权；由用户在精工 Agent 中配置 Gemini API 兼容中转站的 Base URL、API Key 和模型名称。

---

## 1. 结论与可行边界

Google 官方 Antigravity CLI 已支持使用 Gemini API Key，而非 Google 账号会话。官方配置方式为：

1. 在 `~/.gemini/antigravity-cli/settings.json` 中设置：

   ```json
   {
     "modelProvider": "gemini"
   }
   ```

2. 启动 CLI 的进程环境中设置：

   ```text
   GEMINI_API_KEY=<中转站API Key>
   GOOGLE_GEMINI_BASE_URL=<中转站Gemini兼容Base URL>
   ```

3. 再启动 `agy`。官方文档说明，该模式不会建立 Google 账号会话，也不会出现 Google 登录流程；自定义 Base URL 仅面向 Gemini-compatible endpoint。

**最重要的兼容性限制：**

- 中转站必须提供 Gemini Developer API 兼容协议，Antigravity CLI 才能直接调用。
- 仅提供 OpenAI 兼容协议（例如只支持 `/v1/chat/completions`）的中转站，不能仅靠把它的 URL 填入 `GOOGLE_GEMINI_BASE_URL` 就接入。
- 仅提供 Anthropic Claude `/v1/messages` 协议的中转站也不能直接接入。
- 中转站的模型名称即使叫 `gemini-xxx`，也不代表它一定实现了 Gemini 原生 API 协议。必须验证 API 协议。
- 不得通过伪造 Google OAuth、复用他人会话令牌、逆向或篡改 Google 登录流程来绕开认证。

若用户的中转站只有 OpenAI/Anthropic 协议，应明确提示“不兼容 Antigravity CLI 的官方自定义端点模式”，不要错误地触发 Google 登录，也不要谎报配置成功。该场景下保留 Codex / Claude Runtime，或另行评估独立协议转换服务；协议转换服务不属于本次默认实现范围。

官方依据：

- Antigravity CLI 认证与 Gemini API Key / 自定义 Endpoint：<https://antigravity.google/docs/install/?tab=cli>
- CLI settings 中 `modelProvider` 的说明：<https://antigravity.google/docs/settings/?app=cli>
- Antigravity CLI Headless 模式：<https://antigravity.google/docs/cli/headless/>
- Antigravity CLI ACP：<https://antigravity.google/docs/cli/acp/>

## 2. 本次开发目标

在精工 Agent 的 Runtime 设置中增加/完善 Antigravity CLI Runtime，使它能通过 Gemini 兼容中转站工作。

用户最终只需在精工 Agent 中完成以下配置：

| 配置项 | 说明 | 示例/约束 |
|---|---|---|
| Runtime 类型 | 选择 Antigravity CLI | `antigravity-cli` |
| CLI 路径 | 自动探测 `agy`，也允许手动指定 | Windows 可执行文件路径 |
| 接口协议 | 固定为 Gemini-compatible | 不要误标为 OpenAI-compatible |
| Base URL | 中转站提供的 Gemini API 兼容地址 | 由用户填写，不能猜测或自动拼接路径 |
| API Key | 中转站 API Key | 密钥输入框，写入现有安全凭据存储 |
| Model | 中转站开放的模型 ID | 由用户填写或通过 CLI 能力探测后选择 |
| Reasoning/Effort | 可选 | 仅当当前 CLI 版本和模型确认支持时启用 |
| 启用状态 | 开启/关闭该 Runtime | 可随时切回 Codex Runtime |

界面应明确展示：

> Antigravity CLI 中转站模式不需要 Google 账号登录，但中转站必须兼容 Gemini API。若你的中转站只有 OpenAI 或 Claude API 协议，则无法直接使用此模式。

## 3. 认证与配置实现

### 3.1 CLI settings 文件

官方文档中的配置位置：

```text
~/.gemini/antigravity-cli/settings.json
```

Windows 用户对应的默认用户目录通常为：

```text
%USERPROFILE%\.gemini\antigravity-cli\settings.json
```

Codex 必须先确认目标 CLI 当前版本实际使用的配置目录；不要仅凭操作系统路径假设。若文件不存在则创建；若已存在则只合并/更新 `modelProvider`，不得覆盖用户已有的 `settings.json` 其他设置。

必须写入：

```json
{
  "modelProvider": "gemini"
}
```

如果已有其他配置项，保留原值，只更新 `modelProvider`。

### 3.2 环境变量必须注入 CLI 子进程

每次启动 Antigravity CLI 子进程时，构造独立的 child-process environment：

```text
GEMINI_API_KEY=<从精工 Agent 凭据安全存储读取>
GOOGLE_GEMINI_BASE_URL=<当前 Runtime 配置的 Base URL>
```

实现要求：

- 优先使用项目现有的密钥安全存储、Credential Vault 或 Windows Credential Manager 封装。
- 不得把 API Key 明文写入项目配置 JSON、日志、诊断报告、崩溃报告或命令行参数。
- 不得将 Key 写入 Windows 系统级/用户级永久环境变量。
- 不得依赖 `.env` 文件；官方 CLI 文档明确指出它不会自动读取 `.env`。
- 不得只设置 `GOOGLE_API_KEY`；CLI 官方要求变量名是 `GEMINI_API_KEY`。
- 不得只设置 `GEMINI_API_KEY` 而漏掉 `modelProvider: "gemini"`；仅设置 Key 不会启用该认证模式。
- 不得让 Base URL 或 Key 影响 Codex / Claude Runtime 的子进程环境。
- 日志只记录脱敏后的 Base URL、模型 ID、CLI 版本、退出码和耗时，不记录密钥或完整敏感请求头。

### 3.3 不触发 Google OAuth

在 Antigravity Runtime 的启动前检查中：

1. 检查 `modelProvider` 是否为 `gemini`。
2. 检查子进程环境是否包含非空 `GEMINI_API_KEY` 和 `GOOGLE_GEMINI_BASE_URL`。
3. 检查 CLI 可执行文件是否存在。
4. 缺少任何必要配置时，在精工 Agent 内显示可操作错误，不应直接启动一个会进入 Google OAuth 的交互式 CLI。
5. 对该 Runtime 禁止回退到 Google OAuth。若 API Key 认证失败，返回明确错误并停止，不得自动打开 Google 登录页面。

建议错误码：

- `AGY_CLI_NOT_FOUND`
- `AGY_GEMINI_KEY_MISSING`
- `AGY_BASE_URL_MISSING`
- `AGY_GEMINI_PROTOCOL_UNSUPPORTED`
- `AGY_AUTH_FAILED`
- `AGY_MODEL_NOT_AVAILABLE`
- `AGY_CLI_VERSION_UNSUPPORTED`
- `AGY_REQUEST_TIMEOUT`
- `AGY_PROCESS_EXITED`

## 4. CLI 调用模式

### 4.1 第一阶段优先采用 Headless 模式

Antigravity CLI 官方支持 Headless 模式：

```powershell
agy -p "Return exactly: AGY_PROXY_OK" --output-format json
```

也支持流式 JSON：

```powershell
agy -p "<task prompt>" --output-format stream-json
```

精工 Agent 应优先评估 `stream-json`，将 CLI 作为独立 Agent Runtime 子进程启动：

- `stdout`：解析 NDJSON 事件，提取初始化、步骤更新、文本增量、工具状态和最终结果。
- `stderr`：收集诊断信息，过滤/脱敏后展示；不能把 stderr 混入模型正文。
- 进程退出码：作为本次任务成功/失败的重要依据。
- 支持取消任务时终止进程，并清理子进程树。
- 设置任务超时、无输出超时和异常退出处理。
- 工作目录指向当前任务 Workspace，不允许误在精工 Agent 安装目录执行代码操作。
- 任务完成后将运行结果、耗时、CLI 版本、模型 ID和错误摘要写入现有 Runtime 观测记录。

官方 Headless 文档：<https://antigravity.google/docs/cli/headless/>

### 4.2 模型与推理档位

CLI 支持 `--model` 和 `--effort` 等参数，但具体模型和 effort 能力取决于 CLI 版本及模型本身。

Codex 必须：

1. 用当前已安装 CLI 的 `agy --help`、`agy models` 等实际能力检测确认参数可用。
2. 若支持，再传递 `--model <model-id>` 和 `--effort <level>`。
3. 若不支持，隐藏/禁用对应设置，不得静默忽略用户选择。
4. 不要假设 Google Gemini 公有模型列表与用户中转站模型列表一致。
5. 不要把 Codex 的 `reasoning_effort` 参数映射成 Antigravity 的 `--effort`，除非有显式且经过验证的映射规则。

### 4.3 ACP 模式作为后续可选项

官方提供 `agy acp`，通过 stdin/stdout 上的 JSON-RPC 实现 Agent Client Protocol。

本次先完成 Gemini Key + Base URL + Headless 调用闭环。ACP 作为第二阶段候选，不要为了 ACP 又引入 Google OAuth。只有在当前 CLI 版本实测确认 API Key 模式可以启动 ACP、并能完成一次工具调用后，才允许纳入产品功能。

## 5. 中转站兼容性检测

### 5.1 检测流程

增加“测试连接”按钮，至少执行以下检查：

1. CLI 可执行文件可启动。
2. `modelProvider` 配置有效。
3. Key 和 Base URL 已配置。
4. CLI 实际发起一次最小模型请求。
5. 模型返回预期文本，例如 `AGY_PROXY_OK`。
6. 整个过程没有要求 Google OAuth、没有浏览器登录、没有账号授权弹窗。

只有完成真实请求并收到模型响应，才显示“连接成功”。不能仅凭字段非空就判定连接成功。

### 5.2 协议兼容说明

在帮助文案中明确：

**可直接接入：** 中转站明确支持 Gemini API / Gemini Developer API 兼容协议，并支持 Antigravity CLI 所需模型请求。

**不能直接接入：** 只支持 OpenAI Chat Completions、Responses API 或 Anthropic Messages API 的中转站。

对于中转站 API 文档不明确的情况，提示用户向中转站确认：

- 是否支持 Gemini 原生 API 协议？
- 是否兼容 `generateContent` / `streamGenerateContent` 请求？
- Base URL 应填写到哪一级？是否包含 API 版本路径？
- API Key 应按 Gemini API Key 方式传入还是需要额外自定义 Header？
- 是否支持 Antigravity CLI 所调用的模型 ID和流式返回？

不要自行假设 Base URL 要添加 `/v1`、`/v1beta` 或其他路径。应遵循中转站针对 Gemini API 的官方填写说明，并通过真实请求验证。

### 5.3 兼容失败后的 UX

若接口返回 404、405、协议格式错误或不支持的模型：

- 将错误归类为协议不兼容、路径配置错误、模型未开放、Key 无效或上游服务故障。
- 显示脱敏后的状态码和可理解的排查建议。
- 不允许自动弹出 Google 登录。
- 不允许自动改写为 OpenAI / Anthropic Base URL。
- 不允许显示“连接成功”。

## 6. Runtime 架构约束

Antigravity CLI 应作为一个**可选、可插拔 Runtime Adapter**，不能成为精工 Agent 的核心依赖。

必须遵循 1.7 多 Runtime 架构：

- 使用统一 Runtime Interface，不在业务层写 Antigravity 专属分支。
- Runtime 注册、配置、启动、流式事件、取消、超时、错误归一化，尽量复用现有抽象。
- Codex Runtime、Claude Runtime、通用 API Runtime 的现有配置和调用必须保持不变。
- Antigravity CLI 不可用、未安装或认证失败时，精工 Agent 主程序仍可正常启动。
- Runtime 选择应由用户/任务策略显式决定，不可无提示地从 Codex 自动切换到 Antigravity。
- Runtime 的 API Key、Base URL 和模型配置必须独立保存，互不污染。
- 安装器不得把 Google 登录作为安装完成条件。
- 若安装器提供 Antigravity CLI 安装功能，只能按 Google 官方当前公开的安装方式获取官方组件；不要把未获许可的软件二进制打包进精工 Agent 安装包。

## 7. 安全要求

- API Key 仅用于当前用户选定的中转站，不得上传精工 Agent 自有服务器。
- 不得将 Key 存进 Git、日志、崩溃转储、明文导出配置或诊断包。
- 导入/导出配置时默认排除密钥，导入后提示用户重新填写或从系统凭据库恢复。
- 仅允许 HTTPS Base URL；本地开发环境如需 HTTP，必须显式开启开发模式并警告。
- 禁止自动收集或读取 Google OAuth Token、浏览器 Cookie、系统 Keyring 中的 Google 账号登录信息。
- 不做账号共享、授权转售、额度转售或服务来源误导；用户应使用其有权使用的中转站凭据，并遵守 Google 与中转站适用条款。

## 8. 验收标准

### A. 无 Google 登录闭环

- [ ] 在未登录 Google 账号的 Windows 用户环境中，可配置 Gemini 兼容中转站。
- [ ] 配置 `modelProvider: "gemini"`。
- [ ] 由精工 Agent 启动 CLI 子进程，并注入 `GEMINI_API_KEY`、`GOOGLE_GEMINI_BASE_URL`。
- [ ] 最小模型请求成功返回。
- [ ] 全流程不打开 Google OAuth，不要求 Gmail / Google Workspace 设置。

### B. 兼容性判断

- [ ] Gemini 原生 API 兼容中转站可以测试连接。
- [ ] 仅支持 OpenAI / Anthropic 协议的中转站会被正确识别为不兼容或测试失败。
- [ ] 不会把“模型名称是 Gemini”误认为“协议兼容 Gemini”。
- [ ] 不会把失败自动降级为 Google OAuth。

### C. 安全

- [ ] Key 不出现在命令行参数、日志、配置明文或系统永久环境变量。
- [ ] Key 通过现有安全凭据存储读取，并只注入对应 CLI 子进程。
- [ ] 修改 Antigravity 配置不会影响 Codex / Claude Runtime。

### D. 任务执行

- [ ] Headless JSON 或 stream-json 输出可正确解析。
- [ ] stdout 正文与 stderr 诊断信息分离。
- [ ] 支持超时、取消、异常退出和错误归一化。
- [ ] 当前任务 Workspace 与工作目录正确。
- [ ] 观测中心可记录 Runtime、模型、耗时、状态和错误摘要。

### E. 回归

- [ ] Codex Runtime 原有任务执行无回归。
- [ ] Claude Runtime 原有任务执行无回归。
- [ ] 精工 Agent 在未安装 Antigravity CLI 时仍可正常启动和运行其他 Runtime。

## 9. Codex 执行步骤

按以下次序执行，不要跳步：

1. **先读项目**：检查当前分支、1.7 多 Runtime 方案、Runtime Interface、配置存储、凭据安全存储、子进程管理、事件流解析、安装流程和测试体系。
2. **先出差异分析**：列出已有能力、缺失能力、需要修改的文件和潜在回归点；不要重复实现已有的通用模块。
3. **确认 CLI 实测**：在 Windows 环境检查 Antigravity CLI 版本、`agy --help`、`agy models`，验证 `modelProvider=gemini` + `GEMINI_API_KEY` + `GOOGLE_GEMINI_BASE_URL` 组合能否在无 Google OAuth 环境下工作。若没有可用 Gemini 兼容中转站测试 Key，先完成代码和自动化测试，并明确标注真实链路尚未实测，不得编造成功结果。
4. **实现最小闭环**：先完成配置、安全凭据注入、无 OAuth 启动、Headless 调用和流式/结果解析。
5. **补齐错误处理与 UI**：协议不兼容、Key 错误、Base URL 错误、模型不可用时给出准确提示。
6. **运行回归测试**：确认 Codex / Claude Runtime 和原有配置不受影响。
7. **交付报告**：列出修改文件、核心实现、测试结果、未完成项、真实中转站测试状态和已知限制。

## 10. 给 Codex 的明确任务指令

请基于本文件完成精工 Agent 的 Antigravity CLI 中转站接入。不要先重构整个 Runtime 系统，也不要另起一套平行配置体系。先检查当前代码，复用 1.7 已有架构。

本次目标不是让精工 Agent 通过 Google 账号登录 Antigravity，而是让精工 Agent 启动官方 Antigravity CLI，并通过 Google 官方文档支持的 Gemini API Key + 自定义 Gemini-compatible Base URL 模式，调用用户自己的 Gemini 兼容中转站。

**硬性要求：**

1. 不要调用 Google OAuth，不要打开浏览器登录，不要要求用户登录 Google 账号。
2. 必须使用 `settings.json` 中的 `modelProvider: "gemini"`。
3. 必须通过 Antigravity CLI 子进程环境注入 `GEMINI_API_KEY` 和 `GOOGLE_GEMINI_BASE_URL`。
4. 必须确认中转站是 Gemini API 原生兼容协议；OpenAI / Anthropic 兼容地址不能直接冒充 Gemini-compatible endpoint。
5. 不得把 API Key 写入命令行参数、明文配置或日志。
6. 优先用 `agy -p ... --output-format stream-json` 实现第一阶段任务调用；ACP 作为后续实测通过后再考虑。
7. 如果发现当前版本不支持或真实请求链路失败，停止并报告准确原因，不得通过伪造登录、模拟成功或降级认证来掩盖问题。
8. 兼容性实现必须可选，不得影响 Codex / Claude Runtime。
9. 先给出代码现状和实施差异，再按步骤修改并测试。

完成后请提供：实际变更文件清单、架构说明、UI 配置截图（如项目支持）、测试命令和输出摘要、无 Google 登录实测结果、Gemini 中转站协议兼容测试结果、Codex/Claude Runtime 回归结果。
