# 精工 Agent 2.0 开发包说明

版本：2.0 规划稿
编制日期：2026-12-05
状态：待开发
适用对象：Codex / 开发人员
基线：`develop/desktop-poc` 分支，开发前以 `git log -1` 的实际 HEAD 为准

## 1. 这个开发包是什么

本开发包把精工 Agent 下一阶段的方向拆成四个可独立验收的阶段，每个阶段一份文档：

| 文档 | 阶段 | 目标 | 建议工期 |
|---|---|---|---|
| `00_总纲与跨阶段契约.md` | 总纲 | 定位、约束、共享契约、质量门禁 | 开发前必读 |
| `01_收口与资产化_需求与技术方案.md` | 第一阶段 | 知识导出导入、证据统一、Runtime 收敛 | 3～4 周 |
| `02_上下文引擎_需求与技术方案.md` | 第二阶段 | 五源合一检索、强制来源引用 | 5～6 周 |
| `03_闭环自动化_需求与技术方案.md` | 第三阶段 | 诊断阶段化、验证门禁、交付包 | 4～5 周 |
| `04_质量与分发_需求与技术方案.md` | 第四阶段 | Eval、签名安装包、成本看板 | 3～4 周 |

## 2. 执行顺序

1. 先读 `00_总纲与跨阶段契约.md`，确认约束和共享契约。
2. 严格按 01 → 02 → 03 → 04 的顺序推进。每个阶段完成后执行该阶段的验收矩阵，通过后才进入下一阶段。
3. 同一阶段内部的子任务可以并行，但涉及公共文件（`apps/desktop/src/main/index.ts`、`apps/desktop/src/renderer/App.tsx`、`packages/storage/src/index.ts`、`packages/domain/src/index.ts`）的任务必须串行。
4. 每完成一个可交付子任务，执行 `npm run build` 和 `npm test`，并记录真实输出。

## 3. 每个阶段的完成定义

一个阶段只有同时满足以下条件才算完成：

- 该阶段文档中列出的需求项全部实现，没有以 Mock 或占位数据代替；
- `npm run build` 通过；
- 相关测试文件通过，且为新增行为补充了测试；
- 涉及界面改动的，实际启动应用验证过交互，不是只看源码；
- 涉及数据迁移的，验证过旧数据可正常读取；
- 文档中标注为"外部依赖"的事项（签名证书、测试环境等）明确记录为未完成，不得写成通过。

## 4. 约束（来自产品决策，不可自行放宽）

- **单机部署，没有服务器。** 不引入账号、权限、实时同步、云端存储。多人协作只能通过导出包在机器之间传递。
- **两种工作模式：`delivery` 和 `development`。** 售后人员使用交付模式，不新增第三种模式。
- **Runtime 收敛到 `codex` 和 `claude_agent_sdk` 两条。** Grok 和精工 Runtime 停止新增接入，存量数据需要平滑迁移。
- **不新增顶层业务模块。** 新能力优先合并进现有包；确需新包时，必须有明确的职责边界和复用关系。

## 5. 当前仓库关键事实（开发前核对）

| 事实 | 位置 |
|---|---|
| 工作模式枚举 | `packages/domain/src/index.ts:26`，`'delivery' \| 'development'` |
| Runtime 枚举 | `packages/domain/src/index.ts:34`，含 `'jinggong'` 和 `'grok_build_acp'` |
| 本地存储 | SQLite（sql.js），`packages/storage/src/index.ts` |
| 分享包 | `apps/desktop/src/main/sharing.ts`，格式 `jinggong-share` v1，上限 32 MiB |
| 知识中心 | `apps/desktop/src/renderer/KnowledgeCenter.tsx` |
| 知识契约 | `packages/domain/src/knowledge.ts` |
| 诊断中心 | `apps/desktop/src/renderer/DiagnosticsPage.tsx`、`apps/desktop/src/main/diagnostics-ipc.ts` |
| 诊断契约 | `packages/domain/src/diagnostics.ts` |
| 验证服务 | `apps/desktop/src/main/verification-service.ts` |
| 上下文检索 | `packages/performance/src/context-retrieval.ts`、`context-optimizer.ts` |
| IPC 注册方式 | `apps/desktop/src/main/index.ts` 内的 `handle(...)` |
| Preload 白名单 | `apps/desktop/src/preload/index.ts` |

开发前必须重新核对上述位置，代码可能已经变化。以实际代码为准，本文档与代码冲突时以代码为准，并回报差异。

## 6. 交付物

- 源码修改；
- 新增或修改的测试；
- 数据库迁移脚本（如涉及）；
- 该阶段的验收记录：命令、退出码、关键输出、实际界面验证方式；
- 已知限制和未验证项。

验收记录不要写进目标项目工作区的一次性文件。开发过程记录按仓库既有约定处理。
