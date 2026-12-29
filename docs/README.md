# X-Helper 项目文档导航

本目录集中维护团队共享的产品需求、现行架构规划、技术调研、工程评审报告与历史归档方案。

> [!IMPORTANT]
> **单一事实来源（Single Source of Truth）**：当前项目采用 **Chrome MV3 扩展 + Electron 桌面端 + 共享本地 SQLite Core** 双端并行技术路线。所有现行有效的架构决策、功能规格、数据契约与排期均以 [`docs/planning/`](./planning/README.md) 下的 **13 份 v3.1 规划文档**为准。

---

## 1. 目录结构与职责划分

```text
docs/
├── README.md        # 本文件：项目文档总导航与时效性说明
├── planning/        # 【现行权威】双端架构、数据契约、功能规格、质量门禁与排期（13 份）
├── product/         # 产品规格入口与历史版本说明
├── research/        # 早期桌面读者需求与浏览足迹采样公开技术研究
├── reviews/         # 架构演进评审、桌面技术选型对照与双端阶段实测报告
└── archive/         # 已被现行双端方案替代的历史文档
    └── v0.1/        # 早期纯 Chrome 扩展 0.1 阶段草案（仅作演进背景留存）
```

---

## 2. 新成员推荐阅读顺序

1. **仓库根目录 [`README.md`](../README.md)**：了解项目目标、当前实际交付边界、本地环境准备与启动命令。
2. **[`planning/README.md`](./planning/README.md)**：一页读懂 `EXT_IDB`（纯扩展独立运行）与 `SHARED_SQLITE`（双端共享本地 Core）五种运行状态及 13 份权威文档分工。
3. **[`planning/ARCHITECTURE.md`](./planning/ARCHITECTURE.md) & [`planning/DATA-AND-CONTRACTS.md`](./planning/DATA-AND-CONTRACTS.md)**：掌握进程拓扑、单写主锁、正反向对称冻结迁移与跨端通信契约。
4. **[`planning/FEATURES.md`](./planning/FEATURES.md) & [`planning/DESIGN-SYSTEM.md`](./planning/DESIGN-SYSTEM.md)**：查阅 `F01–F07`、`DT-01/DT-02` 功能验收标准、UI-02 视觉规范与统一快捷键。
5. **根目录 [`CONTRIBUTING.md`](../CONTRIBUTING.md) & [`AGENTS.md`](../AGENTS.md)**：开始编码前必读的双人分支协作流程与 AI 编程工具统一架构约束。

---

## 3. 各分目录清单与状态说明

### 3.1 `planning/` —— 当前有效架构与开发规划（权威基线）

完整索引见 **[`planning/README.md`](./planning/README.md)**，包含：

- [REVIEW.md](./planning/REVIEW.md)：第三轮架构修订摘要、`Q1–Q12` 决策追踪表与重点复审风险
- [DECISIONS.md](./planning/DECISIONS.md)：`ADR-001` 至 `ADR-010` 架构决策记录
- [ARCHITECTURE.md](./planning/ARCHITECTURE.md)：分层拓扑、10 态生命周期矩阵、双 Profile 仲裁与核心时序图
- [DATA-AND-CONTRACTS.md](./planning/DATA-AND-CONTRACTS.md)：双模式数据归属、媒体 `ref_count`、备份恢复与完整 RPC/IPC 契约
- [FEATURES.md](./planning/FEATURES.md)：`F01–F07` 与 `DT-01/DT-02` 功能规格与 `AC-*` 验收用例
- [DESIGN-SYSTEM.md](./planning/DESIGN-SYSTEM.md)：`UI-02` 设计系统、桌面窗口生命周期与全场景状态文案字典
- [CONFIG-AND-GOVERNANCE.md](./planning/CONFIG-AND-GOVERNANCE.md)：五层设置作用域、远程纯数据防投毒与开源治理路线
- [PRIVACY-AND-METRICS.md](./planning/PRIVACY-AND-METRICS.md)：最小权限清单、数据生命周期、体验对照与桌面资源基线
- [QUALITY-AND-RELEASE.md](./planning/QUALITY-AND-RELEASE.md)：实站 `G1` 门禁、桌面三窗焦点必测与迁移五点崩溃测试矩阵
- [MILESTONES.md](./planning/MILESTONES.md)：Phase 1–5 里程碑与解耦依赖图
- [TASKS.md](./planning/TASKS.md)：首周逐日安排与全阶段任务拆解

### 3.2 `product/` —— 产品需求说明

- [product/README.md](./product/README.md)：产品规格维护约定（正式需求统一采用 Markdown 维护在 `planning/FEATURES.md` 与 `planning/DESIGN-SYSTEM.md` 中，便于双人协作与 Git 行级对比）

### 3.3 `research/` —— 产品与技术专题调研（背景参考）

- [x-helper-needs-research-2026-12-22.md](./research/x-helper-needs-research-2026-12-22.md)：桌面网页端重度 X 读者的核心痛点与立项调研
- [x-helper-history-research.md](./research/x-helper-history-research.md)：浏览足迹有效阅读采样时机与保存边界研究（Q27）

### 3.4 `reviews/` —— 架构评审与工程实测报告

- [electron-phase1-shared-core-report-2026-12-26.md](./reviews/electron-phase1-shared-core-report-2026-12-26.md)：Electron Phase 1 三窗安全加固、搜索窗延迟/内存实测与 Phase 2 共享 SQLite Core 闭环验证报告
- [electron-vs-mygo-review-2026-12-26.md](./reviews/electron-vs-mygo-review-2026-12-26.md)：桌面端继续采用 Electron 45.7.0 与候选 MyGo + WKWebView 方案的独立技术评审
- [x-helper-mygo-evaluation-2026-12-26.md](./reviews/x-helper-mygo-evaluation-2026-12-26.md)：MyGo + WKWebView 对照探针评估记录
- [x-helper-reader-architecture-review-2026-12-22.md](./reviews/x-helper-reader-architecture-review-2026-12-22.md)：立项阶段读者版产品收敛与早期架构交叉复审记录

### 3.5 `archive/v0.1/` —— 已替代的历史草案（仅留档备查）

> [!WARNING]
> 以下文档反映早期「仅做纯 Chrome 扩展 0.1 原型」阶段的初始草稿，**不再作为当前开发依据**。

- [archive/v0.1/PRD.md](./archive/v0.1/PRD.md)：v0.1 早期产品规格草案
- [archive/v0.1/ARCHITECTURE.md](./archive/v0.1/ARCHITECTURE.md)：v0.1 纯扩展分层说明
- [archive/v0.1/ROADMAP.md](./archive/v0.1/ROADMAP.md)：v0.1 单线阶段交付表

---

## 4. 团队共享文档与个人本地工作资料的边界约定

为保持仓库整洁并避免个人路径、临时草稿或 AI 会话记录混入公共历史：

- **进入 Git 仓库的共享文档**：仅限团队共同维护的架构规划、产品规范、可复用的技术调研/工程报告，以及根目录 [`AGENTS.md`](../AGENTS.md)、[`CONTRIBUTING.md`](../CONTRIBUTING.md)。
- 产品 v2 交互预览仅在本地保留，供核对历史页面行为。现行需求见[功能规格](./planning/FEATURES.md)，界面约定见[设计规范](./planning/DESIGN-SYSTEM.md)。
- 个人交接、AI 草稿和重复 PDF 仅保留在本机。共享文档不记录个人路径。
