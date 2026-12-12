# 精工 Agent 下一代（v1.0）演进：Codex 执行说明

你现在负责实施「精工 Agent」下一代（v1.0）**P0 架构收口**与**P1 核心引擎及制造域能力升级**改造。请直接基于当前仓库（`d:\jinggong-agent`）检查代码并按阶段实施，不要只输出建议或伪代码。

## 一、文档清单

本目录包含 4 份核心文档，按以下顺序阅读与执行：

1. `P0-架构收口与历史包袱清理-需求文档.md`：P0 阶段业务目标、范围边界与验收标准。
2. `P0-架构收口与历史包袱清理-技术方案.md`：三大巨石拆解、SQLite Repository 分层、IPC 契约化、历史残留清理的具体代码落地方案。
3. `P1-核心引擎与制造域能力升级-需求文档.md`：P1 阶段统一上下文引擎（FTS5 + 增量符号索引）、Runtime 能力契约与路由、MES/WMS 静态防呆与诊断闭环需求。
4. `P1-核心引擎与制造域能力升级-技术方案.md`：P1 阶段 Schema v32、FTS5 检索管线、TS/C# 符号提取、Capability Matrix、红线检查器与分级验证的详细设计。

## 二、强制执行顺序与阶段门禁

必须严格遵守**先 P0、后 P1，逐子阶段验证**的纪律，严禁在一个大提交里混改 P0 与 P1：

1. **Phase P0-1（历史包袱清理）**：移除 `sql.js` 残留、清理已下线交付工作台残余、收敛退役 `jinggong` Runtime 引用、整理仓库根目录临时文件规范。
2. **Phase P0-2（存储层拆解）**：将 `packages/storage/src/index.ts`（2,845 行）拆分为 `db.ts` + 按领域拆分的 Repository，`LocalStore` 保持对外方法签名 100% 向后兼容。
3. **Phase P0-3（主进程 IPC 拆解）**：将 `apps/desktop/src/main/index.ts`（3,556 行，212 个 IPC）按业务域拆分为独立 `ipc/*.ts` 模块注册器，主入口收敛至 600 行以内。
4. **Phase P0-4（渲染层状态与组件收口）**：拆解 `apps/desktop/src/renderer/App.tsx`（1,686 行）为领域 Hook / Store + 布局与视图组件。
5. **Phase P1-1（统一上下文引擎 + FTS5 + 增量索引）**：SQLite Schema 升级至 v32（新增 FTS5 虚拟表），整合 `workspace-index` 与 `knowledge/engine`，升级 TS/C# 符号与 MES 关系提取。
6. **Phase P1-2（Runtime Capability Contract 与任务分级路由）**：落地显式 `RuntimeCapabilityMatrix`，打通 `ModelRoutingPolicy`，统一事件与多智能体编排回退。
7. **Phase P1-3（制造域静态防呆、分级验证与诊断闭环）**：新增 MES5/MES6/WMS 静态红线检查器、打通影响分析到分级验证执行器、打通现场诊断到开发会话的一键闭环。

> **阶段门禁**：每个 Phase 完成后，必须全部通过以下验证才允许进入下一 Phase：
> - `npm run build`（`tsc --noEmit && node scripts/build.mjs`）
> - `npm test`（`tsx --test tests/*.test.ts`）
> - `npm run test:runtime-contract`
> - 涉及桌面端主进程/渲染层/打包配置时，执行 `npm run test:desktop`

## 三、不可违反的红线约束

1. **仓库事实优先**：动手前先核对目标文件当前实现，若文档中行号或局部细节与最新代码有差异，以最新代码为准并在完成报告中说明。
2. **零功能回退**：严禁删除或弱化现有 Jira、Git 变更、代码审查、上下文检查器、产品手册、数据字典、现场问题诊断、专家中心、插件管理、企微通知、多 Runtime 切换及自动更新能力。
3. **安全与隐私底线**：
   - 凭证仅走 Windows DPAPI（`apps/desktop/src/main/credentials.ts`），禁止明文落盘。
   - 审批入参脱敏、凭据扫描拦截、路径越界与符号链接检查（`lstat`/`realpath`）不得弱化。
4. **零破坏性数据迁移**：SQLite 升级到 v32 必须支持从 v31 及以下版本平滑原地迁移，保留全部历史会话、诊断档案和知识数据。
5. **桌面应用交付红线（遵循仓库 `AGENTS.md`）**：
   - 全部开发与回归测试通过后，必须执行 `npm run dist` 生成 Windows x64 NSIS 安装包（`release/JinggongAgent-Setup-<version>-x64.exe`）。
   - 使用 `/S` 静默安装到当前用户环境，并核对安装退出码为 `0` 及安装后的实际版本号。
   - 未完成上述验证前，不得声称改造已交付完成。
6. **中文规范**：代码注释、提交信息与汇报文档均使用中文（保留必要英文技术名词）。

## 四、完成汇报格式

每个 Phase 或最终交付时，按以下结构汇报：

- **完成范围与提交记录**：对应 Phase、修改/新增/删除文件清单。
- **核心架构变化**：拆分前后文件行数对比、新增模块职责与接口契约。
- **兼容性与数据迁移验证**：旧会话/旧数据库升级验证结果。
- **自动化验证结果**：`npm run build`、`npm test`、`npm run test:runtime-contract`、`npm run test:desktop`、`npm run benchmark:context` 的真实输出摘要。
- **Windows 安装包交付结果**：`npm run dist` 产物路径、版本号、`/S` 静默安装退出码与安装目录版本核对。
- **遗留问题或风险说明**：未完成项及阻塞原因（如有）。
