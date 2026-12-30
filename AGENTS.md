# AGENTS.md —— X-Helper AI 编程工具共享开发规范

本文件为 X-Helper 团队共享的 AI 编程代理约束（适用于 AGY、Codex、Claude Code、Cursor 等所有 AI 工具）。当多位开发者使用不同 AI 协同推进项目时，所有 Agent 必须共同遵守以下架构边界与操作准则，避免跨模块破坏或工作区冲突。

---

## 1. 项目背景与技术栈基线

X-Helper 是面向桌面 X 读者的本地阅读降噪与跨应用知识找回工具，采用**双端并行、单分区单一权威本地存储**路线。

- **固定技术栈（禁止擅自替换或重新选型）**：
  - 语言与视图：TypeScript `5.9`（`strict` 模式）、React `19.3`
  - 浏览器扩展：WXT `0.21` + Chrome Manifest V3（独立模式使用 `chrome.storage.local` + `IndexedDB`）
  - 桌面端与本地 Core：Electron `45.7.0`、Node.js `worker_threads` + 内置 `node:sqlite`（`DatabaseSync`，零 C++ 本地编译依赖）
  - 跨端本地通信：Chrome Native Messaging（零 SQLite 薄桥接进程 `xh-native-host`）+ 本地私有 Socket
  - 包管理与验证：Node.js `22.22.1`（见 [`.nvmrc`](./.nvmrc)）、`pnpm@10.2.1`、ESLint `10`、Vitest `5` + Playwright Core
- **现行有效架构与需求文档（单一事实来源）**：
  - 规划总入口：[`docs/planning/README.md`](./docs/planning/README.md)
  - 架构决策记录（`ADR-001` 至 `ADR-010`）：[`docs/planning/DECISIONS.md`](./docs/planning/DECISIONS.md)
  - 系统拓扑、10 态生命周期与时序：[`docs/planning/ARCHITECTURE.md`](./docs/planning/ARCHITECTURE.md)
  - 数据归属、冻结迁移与 RPC/IPC 契约：[`docs/planning/DATA-AND-CONTRACTS.md`](./docs/planning/DATA-AND-CONTRACTS.md)
  - 功能规格与验收用例（`F01–F07`、`DT-01/DT-02`）：[`docs/planning/FEATURES.md`](./docs/planning/FEATURES.md)
  - 界面规范、窗口行为与标准状态文案：[`docs/planning/DESIGN-SYSTEM.md`](./docs/planning/DESIGN-SYSTEM.md)
  - 质量门禁与故障恢复测试矩阵：[`docs/planning/QUALITY-AND-RELEASE.md`](./docs/planning/QUALITY-AND-RELEASE.md)
  - *注意*：[`docs/archive/v0.1/`](./docs/archive/v0.1/PRD.md) 为已被替代的早期纯扩展草稿，**不得作为当前开发依据**。

---

## 2. AI 开始任务前必检清单

每次开始编写或修改代码前，Agent 必须先执行以下只读核对：

1. **阅读对应规划与契约**：在 [`docs/planning/`](./docs/planning/README.md) 中核对当前任务对应的 `ADR`、契约字段、状态文案与 `AC-*` 验收标准。
2. **检查当前 Git 分支与工作区状态**：运行只读 `git status --short --branch`，确认当前所在分支以及是否存在未提交的修改。
3. **尊重已有未提交工作与本地私有目录**：
   - 不得覆盖、回滚或清理工作区中不属于本次任务范围的未提交改动。
   - 本机私有目录存放开发者个人记录，不得删除，不得在共享文档中引用其路径。
4. **锁定本次任务边界**：确认本次 Issue / 任务允许修改的模块范围（参见 [`CONTRIBUTING.md` §5](./CONTRIBUTING.md#5-模块协作边界与职责分工建议)）；如果任务需要触碰跨端共享契约，先梳理对另一端的影响。

完成只读核对后，**首次修改文件前**按 [§5](#5-git-操作安全规范) 确认任务分支和基线。只读咨询、审查和状态查询无需切分支。

---

## 3. 代码与工程开发规范

- **统一使用 `pnpm`**：禁止使用 `npm` 或 `yarn`，禁止生成 `package-lock.json` / `yarn.lock`；常规安装使用 `pnpm install --frozen-lockfile`。
- **保持 TypeScript 严格模式**：遵守 [`tsconfig.json`](./tsconfig.json) 中的 `strict`、`noUncheckedIndexedAccess`、`noImplicitOverride`，不得通过滥用 `any`、`as unknown as` 或 `@ts-ignore` 掩盖类型不匹配。
- **遵守方案 C**。先查 [架构 §2.1](docs/planning/ARCHITECTURE.md) 的运行区矩阵。应用不互引，同级业务不互引。跨包走 @xh/ 公开入口。共享契约在 packages/contracts，确定性规则在 packages/domain，宿主 I/O 由应用或数据服务注入。只允许 Worker 访问 SQLite。
- **测试跟随源码**。参阅[文件定位和验证清单](./docs/planning/IMPLEMENTATION.md)。在 main、renderer、native-host 或包的 __tests__ 镜像文件，ipc、preload、messaging 镜像到 main。根 tests 只放 contracts、integration、e2e、fixtures。移动源码同步移动测试，运行 pnpm check:arch 和 pnpm check。只有开发和测试显式启用演示数据。
- **优先复用、克制变更**。
  - 未经明确要求，**不擅自新增第三方 npm 依赖**、不升级现有依赖版本、不修改 `pnpm-lock.yaml`。
  - **不顺手做与本次任务无关的大规模重构、文件拆分或目录重命名**，保持 PR Diff 聚焦可审阅。
- **隐私与脱敏卫生**：代码、测试夹具与共享文档中一律使用虚构账号（如 `@mori`、`@alice`、`@example`）和仓库相对路径；严禁写入开发者本机 `/Users/`、`/Volumes/` 绝对路径、真实账号信息或凭据。

---

## 4. 核心架构红线（严禁违反）

1. **保持 Chrome 扩展 100% 独立运行能力（`EXT_IDB` 模式）**：未安装或未配对 Electron 桌面端时，扩展在浏览器内必须独立完整可用，不得弹出“未安装桌面端”之类的错误骚扰，也不得破坏首页过滤在保守证据不足时原样放行的安全原则。
2. **保持 Electron 桌面端路线与沙盒隔离**：所有 `BrowserWindow` 必须保持外链拦截、`contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`；临时参考卡（`ReferenceWindow`）必须使用独立非持久内存分区（`xh-ephemeral-reference`）与非抢焦展示（`showInactive`），关闭即销毁，严禁把未主动保存的临时参考正文写入磁盘。
3. **单分区单一权威存储与不可变 `partitionId`**：
   - 多账号分区必须以不可变 `partitionId` 隔离，禁止仅凭可变 `@handle` 自动合并不同分区的数据。
   - 任意分区在同一时刻只能有一个权威写入源（`EXT_IDB` 或 `SHARED_SQLITE`）。
4. **SQLite 唯一写主归 Core Worker**：所有 `core.sqlite` 读写与迁移必须由持有排他 `core.lock` 的 `LocalCoreService` 交由专用 `worker_threads`（[`packages/data-service/engine/worker-entry.ts`](./packages/data-service/engine/worker-entry.ts)）串行执行。
5. **Native Host 保持零状态轻量转发**：[`apps/desktop/src/native-host/bridge.ts`](./apps/desktop/src/native-host/bridge.ts) 不得引入 SQLite 依赖或缓存业务数据，仅负责校验扩展 Origin、帧长度上限并在 `stdio` 与 `core.sock` 间转发。
6. **Renderer 禁止直接触碰持久化层**：无论在扩展（`apps/extension/src/renderer/`）还是桌面端（`apps/desktop/src/renderer/`），渲染层禁止直接访问数据库、文件系统或直接调用 `chrome.storage.*.set/remove/clear`。
7. **配对后严禁静默回写已封存的 `IndexedDB`**：当分区已切换至 `SHARED_SQLITE` 后，若 Electron 桌面端退出或本地 Core 不可达，写入请求必须诚实返回 `CORE_UNAVAILABLE`（超时尚未确认结果则返回 `TIMEOUT_UNCONFIRMED` 供重连只读对账），**绝对禁止退回偷写已封存的扩展旧 `IndexedDB`**。
8. **共享契约变更必须显式声明影响**：修改 `packages/contracts/storage.ts`、`apps/extension/src/main/composition/router.ts`、`apps/desktop/src/ipc/registry.ts` 或 SQLite Schema 时，必须同步检查扩展端、桌面端与正反向迁移兼容性，并在报告中单列说明。

---

## 5. Git 操作安全规范

### 5.1 轻量 GitHub Flow

`main` 是唯一长期稳定主分支。禁止在 `main` 上直接开发、提交或推送。现阶段不设 `develop` 或 `release/*` 分支。每项独立任务只选以下三种前缀之一，描述使用小写英文和数字，单词以连字符分隔。

| 分支 | 适用范围 | 示例 |
| --- | --- | --- |
| `feature/<描述>` | 新功能、计划内重构、文档、测试和工程维护 | `feature/manual-bookmark`、`feature/branch-policy` |
| `fix/<描述>` | 普通缺陷修复，包括发布前发现的严重问题和已发布版本的非紧急修复 | `fix/window-focus`、`fix/migration-confirmation` |
| `hotfix/<描述>` | 仅用于已发布版本中需要立即修复的问题 | `hotfix/partition-isolation` |

### 5.2 Agent 执行顺序

1. **确认任务归属。** 同一任务的后续修改和 PR 反馈沿用原任务分支。独立新任务由 Agent 主动新建并切换分支。遇到同名分支先核实归属，不覆盖或混入他人工作。存在不相关的未提交改动时，优先用独立 worktree 隔离。
2. **选择基线。** 执行 `git fetch --no-tags origin`。`feature/*` 和 `fix/*` 默认从最新 `origin/main` 创建，PR 指向 `main`。若依赖尚未合入主干的代码，从对应的远程依赖分支新建，说明原因并将 PR 指向该依赖分支。例如方案 C 合入前，依赖它的任务以 `origin/refactor/architecture-c` 为基线。已有分支保留原名。
   - **紧急修复先核实版本。** 只有确认受影响版本已发布且需要立即修复，才使用 `hotfix/*`。从该发布版本对应的提交创建分支，修复通过 PR 合回 `main`。避免将主干上尚未发布的改动带入紧急补丁。
3. **开分支再改文件。** 使用 `git switch --no-track -c feature/manual-bookmark origin/main` 这样的命令，按实际任务替换分支名和基线。用 `git status --short --branch` 核对当前分支。交付时说明分支、基线和验证结果。
4. **验证与合并。** 只推送获授权的当前任务分支。三类分支均须通过 PR、CI 和同伴评审才能合入目标分支。`hotfix/*` 优先处理，限于必要修复和回归测试，在 PR 中写清受影响版本、影响范围、验证结果与回退方式。

### 5.3 操作权限

- **默认不主动提交或推送**。创建本地任务分支不代表获得提交、推送或合并授权。仅按用户明确授权的操作和范围执行。未授权时保留改动供人工 Review。
- **严禁破坏性 Git 命令**：未经明确授权，禁止执行 `git reset --hard`、`git clean`、`git checkout -- <file>`、`git restore`、`git stash`、`git branch -D`、`git push --force` 或修改 `git remote` / `git config`。
- 分支命名与 Conventional Commits 分开管理。提交类型继续使用 `feat`、`fix`、`docs` 等，见 [协作指南](./CONTRIBUTING.md)。

---

## 6. 任务完成后的交付报告格式

每次完成开发或修复任务后，Agent 必须向开发者提供结构清晰的交付报告，至少包含以下 8 项：

1. **完成了什么**：对照任务目标简述已交付的功能或修复点。
2. **修改了哪些文件**：列出新增、修改、移动或删除的文件路径及各自职责。
3. **为什么这样修改**：说明关键设计取舍及遵循的架构约束（如关联的 `ADR` 或契约条款）。
4. **如何验证**：列出实际执行过的验证命令（如 `pnpm check`、`pnpm test:desktop` 等）。
5. **测试结果**：如实报告通过情况，**严格区分「自动化实测通过」「离线合成环境验证通过」「仅静态类型/Lint 检查通过」与「尚未在真实浏览器/真机验证」**，禁止把模拟测试包装成真实用户环境已验收。
6. **尚未完成的内容**：明确本次范围外或留待后续阶段处理的事项。
7. **已知风险**：诚实指出潜在边界条件、跨平台差异（如 Windows Named Pipe、真机全屏焦点等）或性能折中。
8. **对其他模块的影响**：特别是对 `packages/contracts/`、存储契约、IPC 协议或另一位协作者负责模块的联动影响。
