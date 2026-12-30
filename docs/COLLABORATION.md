# 第一次参与 X-Helper 开发

[任务索引 #9](https://github.com/hzqsns/X-Helper/issues/9) · [里程碑](https://github.com/hzqsns/X-Helper/milestones) · [产品路线](./planning/MILESTONES.md) · [代码与测试位置](./planning/IMPLEMENTATION.md)

## 1. 先认领一个任务

在 [未分配的入门任务](https://github.com/hzqsns/X-Helper/issues?q=is%3Aopen%20is%3Aissue%20no%3Aassignee%20label%3A%22good%20first%20issue%22) 中选一个，确认验收条件，在 Assignees 里选自己。没有分配权限时，请维护者协助认领。有看板权限的成员再把卡片移到 In Progress。只用 Issues 也能完成协作。

| 首批任务 | 需要验证的行为 | 适合的环境 |
| --- | --- | --- |
| [#2 扩展解析](https://github.com/hzqsns/X-Helper/issues/2) | 引用帖里的作者和关注按钮不会误导外层判断 | 合成 DOM，无需登录 X |
| [#3 桌面快捷键](https://github.com/hzqsns/X-Helper/issues/3) | 新快捷键被占用时，原来的快捷键仍可用 | 模拟 Electron，无需占用系统快捷键 |

两项任务分别改扩展和桌面的测试文件，可以并行。先读 [AGENTS.md](../AGENTS.md)、[协作规范](../CONTRIBUTING.md) 和 Issue 引用的[验收条款](./planning/FEATURES.md)。跨端契约、存储结构、IPC 或迁移需要两人先对齐影响范围。

## 2. 选对代码基线

先看[基线 PR #1](https://github.com/hzqsns/X-Helper/pull/1)。它合入前，双端任务从 `origin/refactor/architecture-c` 开始，PR 也指向 `refactor/architecture-c`。合入后，新任务从最新的 `origin/main` 开始，PR 指向 `main`。已有任务保留原分支，提交 PR 前再核对目标。

下面以 #2 和全新目录为例。**#1 已合并时**，将两处 `refactor/architecture-c` 换成 `main`。做 #3 时将任务分支改为 `feature/shortcut-binding-tests`。

```sh
git clone --branch refactor/architecture-c https://github.com/hzqsns/X-Helper.git
cd X-Helper
git status --short --branch
git fetch --no-tags origin
git switch --no-track -c feature/feed-post-tests origin/refactor/architecture-c
git status --short --branch
```

已有本地仓库时，先检查未提交改动和现有任务分支。同一任务复用原分支，无关改动用独立 worktree 隔离。新任务按[任务索引](https://github.com/hzqsns/X-Helper/issues/9)统一使用 `feature/`、`fix/` 或 `hotfix/`。仅已发布版本的紧急修复使用 `hotfix/`，先核对受影响版本。

## 3. 在仓库根目录验证

用 [Node.js 22.22.1](../.nvmrc) 和 [pnpm 10.2.1](../package.json) 运行以下命令。首次安装需要可用的依赖源或完整缓存。

```sh
node --version
pnpm --version
pnpm install --frozen-lockfile
pnpm check
```

开始修改前记下基线结果。改完先运行 Issue 指定的测试，再运行 `pnpm check`。若基线失败，记录提交号、运行环境、失败命令和脱敏后的首条错误，先与同伴核对。

- `pnpm check` 覆盖架构、类型、Lint、桌面构建、Vitest 和扩展构建。Chrome 开发者模式可加载生成的 `.output/chrome-mv3`。
- 扩展端按需另跑 `pnpm test:extension` 和 `pnpm test:idb`。桌面和双端联调见[验证范围与前置条件](./planning/IMPLEMENTATION.md)。完整联调需要图形会话、Chrome 和 Unix Socket，Windows 共享通信仍待适配。
- 实站和人工授权另行验收。公开 Issue、PR 和日志只放合成样本与脱敏结果。个人浏览器配置、凭据和真实资料库只留在本地。

## 4. 交给同伴评审

按 [PR 模板](../.github/PULL_REQUEST_TEMPLATE.md) 写清关联 Issue、修改范围、验证结果、未测项和回退方式。目标为依赖分支时用 `Refs #2` 这样的引用，合并后人工确认任务状态。CI 通过、同伴评审通过并合入后，按验收条件核对结果，再关闭 Issue。

给编程助手的开场白可直接复制，记得补上已认领的 Issue 链接。

> 只处理这个 Issue（粘贴链接）。先读 AGENTS.md、CONTRIBUTING.md 和对应验收条款，检查工作区、任务归属与 PR #1 的合并状态。说明分支、允许修改的文件和验证方法，再做最小变更。遇到共享契约变动先说明双端影响。运行指定测试与 pnpm check，分别报告自动化、合成环境和真机验证结果。未经授权不要新增依赖、提交、推送、合并或对外发送消息。
