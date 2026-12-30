# X-Helper 协作与贡献指南（CONTRIBUTING）

欢迎加入 X-Helper 开发！本指南专为当前**双人协作小团队**设计，采用轻量、清晰的 **GitHub Flow**。第一次参与项目时，只需按本文步骤即可独立配置环境、拉取分支、开发自测并提交 Pull Request（PR）。

如果你在开发过程中使用 AI 编程工具（如 AGY、Codex、Claude Code、Cursor 等），请在启动任务前让工具先读取仓库根目录的 **[`AGENTS.md`](./AGENTS.md)**。

---

## 1. 分支策略（轻量 GitHub Flow）

- **`main` 是唯一长期稳定主分支。** 保持可构建、检查通过。禁止直接在主干开发、提交或推送。现阶段不设 `develop` 或 `release/*` 分支。
- **一事一分支。** 独立任务按 §4.2 选择基线并创建短期分支。同一任务的后续修改和 PR 反馈继续使用原分支。
- **通过 PR 合并。** 三类分支均须通过 CI 和同伴评审。`hotfix/*` 优先处理，限于必要修复和回归测试，PR 须写明受影响版本、影响范围、验证结果和回退方式。

---

## 2. 分支命名规范

新任务分支只使用以下三种前缀。描述使用小写英文和数字，单词以连字符分隔。已有分支可保留原名直至任务结束。

| 前缀 | 适用场景 | 项目实际命名示例 |
| --- | --- | --- |
| `feature/` | 新功能、计划内重构、文档、测试和工程维护 | `feature/manual-bookmark`、`feature/branch-policy` |
| `fix/` | 普通缺陷修复，包括发布前发现的严重问题和已发布版本的非紧急修复 | `fix/window-focus`、`fix/migration-confirmation` |
| `hotfix/` | 仅用于已发布版本中需要立即修复的问题 | `hotfix/partition-isolation` |

例如，迁移确认问题在发布前发现，即使会阻断上线，也用 `fix/migration-confirmation`。若已发布版本出现跨账号写入，需要立即修复，才用 `hotfix/partition-isolation`。分支前缀和提交类型分开选择，两个分支上的修复都可按 §3 使用 `fix(storage)`。

---

## 3. Commit 提交信息规范

采用 **Conventional Commits** 常用格式：

```text
<type>(<可选模块作用域>): <简明描述本次改动做了什么>
```

常用 `<type>` 类型及符合 X-Helper 实际的提交示例：

- `feat:` 新功能
  - `feat(bookmark): support saving post snapshot from extension context`
  - `feat(desktop): add unread filter shortcut in quick palette`
- `fix:` 缺陷修复
  - `fix(desktop): restore active app focus when dismissing palette on macOS`
  - `fix(content): clear stale mask observer after viewer account switch`
- `refactor:` 代码重构
  - `refactor(storage): extract partition ledger validation helper`
- `docs:` 文档变更
  - `docs(readme): clarify Windows named pipe limitation for local core`
- `test:` 测试用例新增或调整
  - `test(storage): add crash injection case for reverse freeze migration`
- `chore:` 构建辅助、忽略规则或协作配置维护
  - `chore(repo): add GitHub issue and PR templates`
- `perf:` 性能与资源占用优化
  - `perf(desktop): release hidden palette renderer after 5m idle`
- `build:` 构建脚本或打包配置修改
  - `build(desktop): bundle thin native host without sqlite dependency`
- `ci:` 持续集成流水线配置修改
  - `ci: add frozen-lockfile typecheck and test workflow`

**提交粒度建议**：一个 Commit 只做一件逻辑完整的事；不要把「业务功能代码」「大段格式化」与「无关配置改动」混在同一个提交里。

---

## 4. 面向新手的完整协作流程教程

### 4.1 首次 Clone 仓库与安装依赖

1. 克隆仓库到本地并进入项目目录：
   ```bash
   git clone https://github.com/hzqsns/X-Helper.git
   cd X-Helper
   ```
   若 `main` 仍只有初始化文件，开发方案 C 相关任务时先按 §4.2 从 `origin/refactor/architecture-c` 建立任务分支，再安装依赖。
2. 对齐团队统一的 Node.js（`22.22.1`）与 `pnpm`（`10.2.1`）版本：
   ```bash
   # 如安装了 nvm 或 fnm，直接读取仓库 .nvmrc
   nvm use

   # 启用 Corepack 自动匹配 package.json 中的 pnpm@10.2.1
   corepack enable

   # 核对版本（应显示 v22.22.1 与 10.2.1）
   node -v
   pnpm -v
   ```
3. 按锁文件安装依赖并跑通一次基线检查：
   ```bash
   pnpm install --frozen-lockfile
   pnpm check
   ```

> **提示**：如果你在 Windows 上开发，请先阅读 [`README.md` §3 跨平台支持现状](./README.md#3-跨平台支持现状)——目前 `LocalCoreService` 仅实现了 Unix Domain Socket（`core.sock`），尚未适配 Windows Named Pipe，开发共享 Core 联调前需先对齐分工或完成管道适配。

### 4.2 开始新任务前选择基线并创建分支

先运行 `git status --short --branch`。工作区有其他任务的未提交改动时，优先使用独立 worktree，避免将改动带入新任务。同步远程引用后，用 `git branch -a` 核对分支名是否已被占用。

**日常开发和普通修复。** `feature/*` 和 `fix/*` 默认从最新 `origin/main` 创建，PR 指向 `main`。下文以调整过滤名单为例。

```bash
git fetch --no-tags origin
git branch -a
# 按任务类型选一条创建命令
git switch --no-track -c feature/filter-handles origin/main
# git switch --no-track -c fix/window-focus origin/main
git status --short --branch
```

若任务依赖尚未合入主干的代码，创建分支时用相应的远程依赖分支替换 `origin/main`，在 PR 中说明原因并以该依赖分支为目标。例如方案 C 合入前，依赖它的任务从 `origin/refactor/architecture-c` 创建，PR 指向 `refactor/architecture-c`。依赖合入主干后，新的独立任务恢复从 `origin/main` 开始。

**已发布版本的紧急修复。** 先核对实际发布记录和修复时效。仅有版本标签或发布草稿不足以证明版本已经发布。从受影响版本对应的提交创建 `hotfix/*`，通过 PR 将修复合回 `main`。以下命令中的版本号仅作示例，请替换为已核实的发布标签。

```bash
git fetch origin tag v1.0.0
git switch --no-track -c hotfix/partition-isolation refs/tags/v1.0.0
git status --short --branch
```

如果 `main` 已包含尚未发布的变更，保持紧急补丁只含必要修复，单独验证补丁和合入主干后的兼容性。发布步骤见[构建与发布手册](./docs/BUILD-AND-RELEASE.md)。

### 4.3 本地开发与个人资料存放

- **查阅设计规范**：修改功能前先阅读 [`docs/planning/README.md`](./docs/planning/README.md) 中对应的功能规格与契约定义。
- **调试运行**：
  - 构建 Chrome 扩展：`pnpm build`（在 `chrome://extensions` 加载 `.output/chrome-mv3`）
  - 启动桌面端：`pnpm start:desktop`（默认自动弹出工作台窗口；如需静默驻留菜单栏不自动弹窗，可运行 `XHELPER_OPEN_WORKBENCH_ON_START=0 pnpm start:desktop`）
- **存放个人 AI 草稿**：个人的 AI Prompt、草稿笔记请放入本地私有目录（已被 `.gitignore` 忽略），不要放入 `docs/`，避免污染团队共享文档。

### 4.4 提交前自检代码修改

准备提交前，依次核对改动范围与工程质量门禁：

```bash
# 1. 查看修改、新增或误生成的未跟踪文件
git status

# 2. 逐行检查具体代码变更（确认没有残留调试 console、本机绝对路径或测试临时改动）
git diff

# 3. 检查依赖与镜像测试，再运行一键门禁（类型检查 + ESLint 分层检查 + 桌面端构建 + Vitest 单测 + 扩展构建）
pnpm check:arch
pnpm check
```

如果改动涉及扩展 DOM 交互、桌面窗口焦点或双端共享 Core，建议按需加跑：
- `pnpm test:extension`
- `pnpm test:desktop`
- `pnpm test:shared-core`
- `pnpm test:idb`（浏览器原生事务和升级恢复）
- `pnpm test:linked`（隔离 Chrome 和 Electron 正反向迁移）

### 4.5 暂存、提交并推送自己的分支

确认文件无误后，按需暂存文件并提交（推荐明确指定具体文件路径，避免用 `git add .` 无意把临时文件塞进暂存区）。

> **注意**：以下命令中的文件路径（如 `packages/domain/filtering/index.ts`、`packages/domain/__tests__/filtering/index.test.ts`）均为仓库真实文件**示例**，实际操作时请替换为你本次任务真正修改或新增的文件路径。

```bash
# 1. 将本次任务实际修改的文件加入暂存区（此处以过滤模块代码与对应单测为例）
git add packages/domain/filtering/index.ts packages/domain/__tests__/filtering/index.test.ts

# 2. 再次确认暂存区内容无误
git diff --cached --stat

# 3. 按规范编写 Commit 信息
git commit -m "feat(filter): refine handle normalization edge cases"

# 4. 确认当前是本次 feature/*、fix/* 或 hotfix/* 分支后，首次推送并建立同名远程跟踪
git branch --show-current
git push -u origin HEAD
```

### 4.6 创建 Pull Request 与请求 Review

1. 推送成功后，点击 GitHub 的 **Compare & pull request**。按 §4.2 核对目标分支。默认合入 `main`，依赖未合入代码的日常任务先合入对应依赖分支。
2. 按照自动加载的 PR 模板如实填写：
   - 关联的 Issue 编号
   - 修改内容与原因
   - 实际跑过的测试命令与尚未在真机验证的部分
   - **是否改动了共享契约、数据库迁移或隐私边界**（如有，务必高亮说明）
3. 在右侧 **Reviewers** 栏指定另一位同伴请求 Review。

### 4.7 根据 Review 反馈继续修改

收到 Review 意见需要补充修改时，**直接在原任务分支上继续提交并推送**，PR 会自动更新。

```bash
# 确保当前仍在原任务分支
git branch --show-current

# 修改代码并通过检查后，暂存实际改动的文件并追加新的 Commit（以下路径为示例，请按实际修改文件调整）
pnpm check
git add packages/domain/filtering/index.ts packages/domain/__tests__/filtering/index.test.ts
git commit -m "fix(filter): reject whitespace-only blocklist lines"
git push
```

### 4.8 合并 PR、同步最新代码与清理旧分支

PR 通过 CI 和 Review 并在 GitHub 合入 `main` 后，可按需同步和清理。若合入的是依赖分支，请改为同步对应分支。

```bash
# 1. 切回本地 main 分支
git switch main

# 2. 拉取刚合并进远端 main 的最新代码
git pull --ff-only origin main

# 3. 删除本地已合并的任务分支
git branch -d feature/filter-handles

# 4. 同步清理本地记录的已删除远端分支引用
git fetch --prune
```

*(提示：可在 GitHub 仓库合并后顺手点击 **Delete branch** 删除远端已合并的功能分支。)*

### 4.9 安全处理代码冲突（Conflict Resolution）

当 `feature/*` 或 `fix/*` 的 PR 出现冲突时，按以下步骤同步。下例以 `main` 为目标，依赖其他分支时替换对应的远程引用。若紧急修复与主干发生冲突，保留原补丁分支，从最新 `origin/main` 新建 `fix/*` 分支单独适配修复并提交 PR，避免把未发布改动引入补丁。

```bash
# 1. 确保当前工作区干净（没有未提交的一半改动）
git status

# 2. 拉取远端最新引用（不直接改动当前分支）
git fetch origin

# 3. 在自己的任务分支上合并最新 origin/main
git switch feature/filter-handles
git merge origin/main
```

此时如果终端提示 `CONFLICT (content)`：

1. 运行 `git status` 查看所有处于 `both modified` 状态的冲突文件。
2. 在编辑器中打开冲突文件，仔细对比 `<<<<<<< HEAD`（你的修改）与 `>>>>>>> origin/main`（主分支新合入的修改）；如不确定同伴的修改意图，**先和同伴沟通确认，不要盲目删掉对方的逻辑**。
3. 解决并删除所有冲突标记后，必须重新跑通全量检查：
   ```bash
   pnpm install --frozen-lockfile
   pnpm check
   ```
4. 确认全绿后，将解决完冲突的文件加入暂存区并完成合并提交（以下 `packages/contracts/storage.ts` 为真实文件示例，请按 `git status` 显示的实际冲突文件路径替换）：
   ```bash
   git add packages/contracts/storage.ts
   git commit -m "chore: merge main and resolve storage contract conflict"
   git push
   ```

> **安全红线**：未经双方明确沟通，严禁对他人可能正在检出的分支执行 `git push --force`，严禁对 `main` 执行任何强制推送。

---

## 5. 模块协作边界与职责分工建议

为减少两个人在同一批文件上频繁撞车，初期建议按**「桌面与存储内核线」**和**「浏览器扩展与网页交互线」**分工推进（以下为模块边界建议，不绑定固定个人身份，可随阶段任务灵活互换）：

[新旧路径与验证说明](./docs/planning/IMPLEMENTATION.md)列出了端内镜像测试、跨端契约和独立 E2E。新别名维护在 `tsconfig.base.json`，同步运行 `pnpm check:arch` 和 `pnpm check`。

### 5.1 开发者 A 建议主责范围（桌面端 · 本地 Core · 系统集成）

- **Electron 桌面客户端**：`apps/desktop/src/main/`、`apps/desktop/src/preload/`、`apps/desktop/src/renderer/`、`apps/desktop/build.mjs`
- **本地权威存储内核（Local Core & SQLite）**：`packages/data-service/server/service.ts`、`packages/data-service/engine/worker-entry.ts`
- **薄 Native Messaging 宿主与系统集成**：`apps/desktop/src/native-host/bridge.ts`、宿主注册与跨平台 IPC（如后续 Windows Named Pipe 适配）
- **对应自动化测试**：`apps/desktop/src/main/__tests__/core/windows/coordinator.test.ts`、`tests/e2e/desktop-e2e.mjs`、`tests/e2e/shared-core-e2e.mjs`

### 5.2 开发者 B 建议主责范围（Chrome 扩展 · 网页脚本 · 浏览器业务）

- **WXT 扩展入口与配置**：`apps/extension/src/entrypoints/`、`wxt.config.ts`
- **X 网页内容脚本与 DOM 交互**：`apps/extension/src/renderer/content/`（帖子识别、保守放行、等高遮罩、后续原生书签与足迹网页采样）
- **浏览器扩展弹窗与扩展侧界面**：`apps/extension/src/renderer/popup/`、`apps/extension/src/renderer/runtime/settings.ts`
- **扩展后台与独立业务模块**：`apps/extension/src/main/index.ts`、`apps/extension/src/main/business/`、`apps/extension/src/main/core/storage/repositories.ts`
- **对应自动化测试**：`packages/domain/__tests__/filtering/index.test.ts`、`apps/extension/src/renderer/__tests__/content/feed/home.test.ts`、`apps/extension/src/renderer/__tests__/content/diagnostics.test.ts`、`tests/e2e/extension.mjs`

### 5.3 双方共同评审区（修改前先对齐，PR 必须经过对方 Review）

以下文件连接双端边界或决定全局工程基线，任何一方修改都可能影响另一方工作，**必须在 PR 中单独说明变更原因与兼容性影响，并经双方共同评审后合并**：

- **共享契约与双端公共 UI**：
  - `packages/contracts/`（特别是 [`packages/contracts/storage.ts`](./packages/contracts/storage.ts)、[`packages/domain/search/index.ts`](./packages/domain/search/index.ts)、[`packages/domain/filtering/index.ts`](./packages/domain/filtering/index.ts)）
  - `packages/ui/styles/tokens.css` 负责样式变量。桌面 React 页面在 `apps/desktop/src/renderer/pages` 内。
- **跨端路由、通信协议与数据库迁移**：
  - [`apps/extension/src/main/composition/router.ts`](./apps/extension/src/main/composition/router.ts) 与 [`apps/extension/src/main/core/native-messaging/core-rpc-client.ts`](./apps/extension/src/main/core/native-messaging/core-rpc-client.ts)
  - [`apps/desktop/src/ipc/registry.ts`](./apps/desktop/src/ipc/registry.ts)
  - [SQLite Schema](./packages/data-service/engine/schema/index.ts)、[提交与回迁](./packages/data-service/engine/repositories/migration.ts)、[RPC 权限与时钟](./packages/data-service/server/dispatcher.ts) 及双端幂等回执、账本设置与媒体恢复契约。
- **全局工程配置与依赖锁**：
  - [`package.json`](./package.json)、[`pnpm-lock.yaml`](./pnpm-lock.yaml)、[`eslint.config.mjs`](./eslint.config.mjs)、[`tsconfig.json`](./tsconfig.json)
  - [`docs/planning/`](./docs/planning/README.md) 下的架构决策（ADR）与契约表变更
