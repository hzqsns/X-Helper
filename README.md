# X-Helper

面向桌面端深度 X 读者的**本地阅读降噪与跨应用知识找回工具**。

第一次参与开发？先看[置顶任务索引 #9](https://github.com/hzqsns/X-Helper/issues/9)，再按[协作上手指南](./docs/COLLABORATION.md)选择基线、运行检查并提交第一个 PR。

> [!WARNING]
> **开发状态**　扩展独立保存、双向迁移、桌面离线检索和断连提示已在隔离 Chrome 与 Electron 中使用合成数据验证。真实 X 页面、人工授权与日常资料库仍待验收。详见[方案 C 实施与验证](./docs/planning/IMPLEMENTATION.md)。

X-Helper **目标架构**采用 **Chrome Manifest V3 扩展 + Electron 桌面端 + 共享本地 SQLite Core** 双端并行路线：设计上既支持**仅安装浏览器扩展独立闭环使用**，也能在完成双端配对迁移后共享同一份本地权威知识库，支持在脱离或退出浏览器的编码场景下检索已存内容。

默认关闭主动采集，不向任何外部服务器上传过滤名单、收藏内容或浏览足迹，不自动代用户执行 X 账号关注、拉黑或静音操作。

---

## 目录

1. [核心使用场景](#1-核心使用场景产品目标与当前进度)
2. [当前开发状态与交付边界](#2-当前开发状态与交付边界)
3. [跨平台支持现状](#3-跨平台支持现状)
4. [技术栈](#4-技术栈)
5. [整体架构](#5-整体架构)
6. [目录结构及职责](#6-目录结构及职责)
7. [开发环境要求](#7-开发环境要求)
8. [安装与快速启动](#8-安装与快速启动)
9. [测试与代码检查](#9-测试与代码检查)
10. [常见开发问题](#10-常见开发问题)
11. [数据存储与隐私说明](#11-数据存储与隐私说明)
12. [开发路线图](#12-开发路线图)
13. [团队协作与贡献指南](#13-团队协作与贡献指南)
14. [项目文档导航](#14-项目文档导航)

---

## 1. 核心使用场景（产品目标与当前进度）

- **首页无干扰本地过滤（Chrome 扩展 · 已有离线原型，待真实 X 页面验收）**：在 `x.com/home` 的「为你推荐」按本地名单收起帖子。本人、白名单、确认已关注和可识别的转发始终优先显示。普通名单遇到关注关系未知时放行。只有从原帖盾牌另行确认「在推荐页自动收起」的作者，在缺少关注按钮时也会收起。用户名易主或已关注但网页未提供证据时可能误收起。可在弹窗临时显示或工作台移除。重启浏览器后需在工作台确认本次会话的账号。
- **跨应用全局快捷找回（Electron 桌面端 · 默认展示真实分区或空态）**：在编辑器或终端编码时，通过全局快捷键（默认 `⌥ + ⇧ + Space` / `Alt + Shift + Space`）唤起快捷搜索窗（`PaletteWindow`），按关键词、作者或 GitHub 仓库路径检索本地记录，`Enter` 复制链接并归还焦点。
- **不抢焦点的桌面临时参考卡（`ReferenceWindow` · 已完成桌面窗口隔离，待接通网页发送入口）**：将需要对照阅读的帖子以非抢焦置顶小窗贴在编辑器旁，运行在独立纯内存会话中，关闭即销毁不落盘；仅在主动保存时写入本地权威库。
- **双端共享单一本地权威库（脱离浏览器可用 · 隔离 Chrome 与 Electron 已联调）**：双端配对迁移后，全机同一账号分区由唯一本地 `core.sqlite` 承载写入权威；彻底退出 Chrome 后仍可在桌面端离线检索收藏并更新「已读 / 未读」状态。

---

## 2. 当前开发状态与交付边界

项目当前处于 **Phase 1 双端离线原型收口与 Phase 2 共享本地 Core 底座贯通阶段**（版本 `0.1.0`）。

> [!IMPORTANT]
> 请严格区分「已完成离线/隔离自动化验证的原型能力」与「尚未完成真实环境联调或尚未开发的功能」。

### 2.1 已实现能力

- **Chrome 扩展首页过滤离线原型（`F01`）**：
  - 已实现分账号保存本地过滤名单与白名单（`chrome.storage.local`）、隔离世界 DOM 身份与关注信号读取、保守放行决策、等高遮罩与单帖展开、切号/路由切换清理及内存态临时诊断统计。
  - **已验证范围**：Vitest 单测与断网一次性 Chrome Profile 合成页面 E2E（`pnpm test:extension`）。
- **Electron 桌面端三窗原型**：
  - 已实现菜单栏常驻主进程、快捷搜索窗（`PaletteWindow`，含 5 分钟空闲销毁渲染进程与首键缓冲）、纯内存非抢焦置顶参考卡（`ReferenceWindow`）与完整工作台窗（`WorkbenchWindow`）。
  - 已实现事务化全局快捷键改绑与占用失败回滚、五重条件获焦延迟核验及 `UI-02` 明暗双主题界面（仅测试配置可加载离线样本）。
  - **已验证范围**：Vitest 单测与 Playwright Electron 隔离沙盒 E2E（`pnpm test:desktop`）。
- **共享本地 SQLite Core 与双模式存储底座（基础能力）**：
  - 已实现统一 `StorageProvider` 接口、不可变 `partitionId` 分区绑定器、纯扩展 `ExtensionIdbProvider`（内存与 IndexedDB 后端）及 `StorageRouter` 双模式路由器。
  - 已实现 Electron 主进程托管 `LocalCoreService`（排他 `core.lock`、`0600` 权限 `core.sock`、专用 `worker_threads` 运行内置 `node:sqlite` `STRICT` 表 / `WAL` / `FTS5 trigram` 全文检索与引用计数媒体存储）、正反向四阶段冻结迁移协调器，以及 Electron 退出后**严禁静默回写已封存 IndexedDB** 的防脑裂保护。
- **薄 Native Messaging 转发器（`xh-native-host`）**：
  - 已实现零 SQLite 依赖的 `stdio <-> core.sock` 长度前缀帧桥接、扩展 Origin 校验与 60 秒空闲主动断连。
  - **已验证范围**：隔离合成环境下的真实 Electron 主进程 Worker + 真实 `xh-native-host` 子进程离线找回与标已读闭环 E2E（`pnpm test:shared-core`）。

### 2.2 尚未完成或待验收事项

- **真实 X 首页实站过滤验收（`G1` 门禁）**：尚未在真实登录的 X 网页环境中完成关注信号覆盖率、虚拟列表滚动与误挡率实测验收。
- **安装与人工配对**　扩展使用 `storage`、`nativeMessaging` 和 `alarms`，`notifications` 为可选权限。Host 注册见[隔离联调](./docs/planning/IMPLEMENTATION.md)。自动化用测试确认回调，尚需手动验收系统弹窗、撤权和安装包。
- **[收藏管理与每日回顾](./docs/INSIGHTS-HISTORY.md)（F06）**　弹窗可保存当前原帖。扩展已核实资料库与桌面共享工作台支持已读、恢复未读、归档、确认删除和重新保存。阅读归档不代表已下载媒体。原生书签稳定确认、媒体快照、历史书签导入和再读提醒仍待完成。
- **[本机使用历史](./docs/INSIGHTS-HISTORY.md)（F08）**　双端可即时查看当前库的近 30 天收藏状态。已核实的本机扩展库可选择记录每日新增收藏和主动已读次数，默认暂停。切至桌面共享会清除该库的本机历史。桌面历史和历史迁移尚未接入。
- **[那年今日](./docs/RECALL.md)（F05）**　双端可手动回顾、按月阅读、隐藏和恢复本人原帖。官方档案导入、网页被动补入与双端接管使用合成资料验证。真实 X 页面覆盖率、真实档案兼容性和系统提醒仍待验收，预览版不发送回顾通知。
- **后续业务模块**：浏览足迹真实网页采样（`F03`）、开放名单远程订阅与防投毒预览（`F02`）、媒体主动保存评估（`F07`）均未交付。

---

## 3. 跨平台支持现状

当前 **macOS（Apple Silicon）** 是主要开发与自动化验证平台，其他平台状态如实说明如下：

| 模块 / 能力 | macOS | Windows | Linux | 当前状态说明 |
| --- | --- | --- | --- | --- |
| Chrome MV3 扩展构建与加载 | 已有离线合成验证 | 待验证 | 待验证 | 扩展代码本身不绑定操作系统，但 `tests/e2e/extension.mjs` 在非 macOS 需通过 `CHROMIUM_PATH` 指定浏览器路径 |
| React `UI-02` 共享界面组件 | 已验证 | 预期兼容，待验证 | 预期兼容，待验证 | 快捷键文案已兼容 `⌘` / `Ctrl` 显示，待跨平台真机核验 |
| Electron 桌面三窗与全局快捷键 | 已有原型自动化验证 | 待验证 | 待验证 | 全屏应用焦点归还、菜单栏/托盘行为与窗口层级尚未在 Windows / Linux 实测 |
| `node:sqlite` 工作线程引擎 | 已验证 | 待验证 | 待验证 | 基于 Node / Electron 内置 `node:sqlite`（零 C++ 本地编译依赖），待跨平台实测 |
| **Native Host <-> Local Core 本地通信** | **已完成隔离闭环验证** | **尚未适配** | **待验证** | `packages/data-service/server/service.ts` 当前监听 Unix Domain Socket（`core.sock` + `0600` 权限），**尚未适配 Windows Named Pipe（`\\.\pipe\...`）** |

---

## 4. 技术栈

| 领域 | 采用方案 |
| --- | --- |
| 语言与类型系统 | TypeScript `5.9`（启用 `strict`、`noUncheckedIndexedAccess`、`noImplicitOverride`） |
| 前端界面 | React `19.3`、自定义 `UI-02` CSS 设计系统（明暗双主题） |
| 浏览器扩展 | WXT `0.21` + Chrome Manifest V3 |
| 桌面客户端 | Electron `45.7.0`（esbuild 独立打包主进程、Preload、SQLite Worker、Native Host 与渲染层） |
| 本地存储引擎 | 扩展独立模式：`chrome.storage.local` + `IndexedDB`；双端共享模式：Node.js `worker_threads` + 内置 `node:sqlite`（`WAL` + `FTS5 trigram`） |
| 跨端本地通信 | Chrome Native Messaging（薄转发进程 `xh-native-host`）+ 本地私有 Socket |
| 包管理与工程质量 | `pnpm@10.2.1`、ESLint `10`（严格校验分层与跨业务模块隔离）、Vitest `5` + `happy-dom` + `playwright-core` |

---

## 5. 整体架构

```mermaid
flowchart TB
  subgraph Chrome["Chrome 浏览器 (Manifest V3 扩展)"]
    CS["Content Scripts (隔离世界 DOM 识别与等高遮罩)"]
    POP["Popup / 扩展界面 (React 19)"]
    BG["Extension Main / Background (apps/extension/src/main)"]
    SR["StorageRouter (单一权威路由与冻结迁移协调)"]
    IDB["ExtensionIdbProvider (IndexedDB · 独立模式权威 / 迁移后只读封存)"]
    RPC["SharedCoreRpcProvider (60s 空闲断连)"]

    CS <--> BG
    POP <--> BG
    BG --> SR
    SR -->|"EXT_IDB 模式"| IDB
    SR -->|"SHARED_SQLITE 模式"| RPC
  end

  subgraph Host["薄桥接进程 (零 SQLite 依赖)"]
    NH["xh-native-host (校验扩展 Origin · stdio <-> core.sock 帧转发)"]
  end

  subgraph Desktop["Electron 桌面端 (菜单栏常驻)"]
    PW["PaletteWindow (全局快捷搜索窗)"]
    RW["ReferenceWindow (纯内存非抢焦参考卡)"]
    WW["WorkbenchWindow (桌面工作台)"]
    PRE["Preload 窄桥接 (contextIsolation + sandbox)"]
    EM["Electron Main + LocalCoreService (排他 core.lock · 六动作令牌鉴权)"]
    WK["worker_threads: sqlite-worker (内置 node:sqlite 唯一写主)"]
    DB[("core.sqlite (WAL + FTS5) & media/<sha256>")]

    PW & RW & WW <-->|"受限 IPC"| PRE
    PRE <--> EM
    EM <--> WK
    WK --> DB
  end

  RPC <-->|"Native Messaging"| NH
  NH <-->|"core.sock (0600)"| EM
```

核心架构约束（详见 [`docs/planning/ARCHITECTURE.md`](./docs/planning/ARCHITECTURE.md) 与 [`AGENTS.md`](./AGENTS.md)）：

1. **单分区单一权威存储**：每个账号分区在任意时刻只有一个写入权威（`EXT_IDB` 或 `SHARED_SQLITE`）。已迁移至共享库的分区在桌面端退出后诚实返回 `CORE_UNAVAILABLE`（网页本地过滤仍照常工作），**严禁静默退回写入已封存的旧 `IndexedDB`**。
2. **严格分层与模块隔离**：`apps/extension/src/main/`、`apps/extension/src/renderer/`、`packages/contracts/` 与 `packages/domain/` 的导入边界由 ESLint 与 `pnpm check:arch` 共同检查；业务模块之间禁止直接互相导入，所有渲染进程禁止直接访问数据库或写入存储。

---

## 6. 目录结构及职责

```text
X-Helper/
├── apps/
│   ├── desktop/             # Electron 主进程、IPC、preload、界面和独立 Host
│   └── extension/           # WXT 入口、MV3 后台、消息和扩展界面
├── packages/
│   ├── contracts/           # 跨端类型、错误与纯校验
│   ├── domain/              # 确定性规则
│   ├── data-service/        # Node 服务、帧协议、SQLite Worker
│   └── ui/styles/           # 共享 CSS 变量
├── scripts/                 # 架构检查、分环境类型检查与 Host 注册
├── tests/                   # contracts、integration、fixtures、e2e
├── docs/                    # planning 为正式规范，product 的 HTML 为交互参考
└── tsconfig.base.json       # 根级别名，生产构建与 Vitest 共用
```

---

## 7. 开发环境要求

为避免内置 SQLite 实验参数差异与工具链兼容问题，团队当前统一对齐以下已验证环境：

| 工具 / 运行时 | 团队统一版本 | 版本约束依据说明 |
| --- | --- | --- |
| **Node.js** | **`22.22.1`**（见 [`.nvmrc`](./.nvmrc)） | `node:sqlite` 虽在 Node `22.5.0` 引入，但自 **`22.13.0`** 起才无需实验启动参数；同时项目依赖 `eslint@10.17.0` 要求 `^20.19.0 \|\| ^22.13.0 \|\| >=24`、`vitest@5.1.2` 要求 `^22.12.0 \|\| ^24.0.0 \|\| >=26.0.0`、`electron@45.7.0` 要求 `>= 22.12.0`。请统一使用已完整验证的 **`22.22.1`** |
| **pnpm** | **`10.2.1`** | 由 [`package.json`](./package.json) 的 `packageManager` 字段锁定（可通过 `corepack enable` 自动对齐） |
| **Electron** | **`45.7.0`** | 由 `devDependencies` 锁定（内置 Node `24.23.0`、Chromium `156`、SQLite `3.54.1`） |
| **桌面 Chrome** | 最新稳定版桌面 Chrome | 用于手动加载 `.output/chrome-mv3` 调试扩展，以及运行 `pnpm test:extension` |

---

## 8. 安装与快速启动

### 8.1 安装依赖

```bash
# 1. 对齐 Node.js 版本（如使用 nvm / fnm）
nvm use

# 2. 启用 Corepack 以自动匹配 pnpm@10.2.1（如本机尚未安装对应版本）
corepack enable

# 3. 严格按锁文件安装依赖（不要省略 --frozen-lockfile，避免意外改写 pnpm-lock.yaml）
pnpm install --frozen-lockfile

# 4. 首次克隆后推荐直接运行一键全量检查（会先生成 WXT 类型与桌面 Worker 编译产物，再跑单测）
pnpm check
```

### 8.2 构建并加载 Chrome 扩展

```bash
# 生产构建 Chrome MV3 扩展，产物输出至 .output/chrome-mv3
pnpm build
```

在 Chrome 中加载本地扩展：

1. 打开浏览器地址栏输入 `chrome://extensions` 并回车。
2. 打开右上角 **「开发者模式」** 开关。
3. 点击左上角 **「加载已解压的扩展程序」**，选择项目下的 `.output/chrome-mv3` 目录。
4. 如需生成用于分发测试的压缩包，可运行 `pnpm exec wxt zip`（输出至 `.output/`）。

### 8.3 构建并启动 Electron 桌面端

需要分发测试包时，参阅[构建与发布手册](./docs/BUILD-AND-RELEASE.md)。手册包含 Chrome ZIP、macOS DMG、Windows 预览安装器、版本规则和 GitHub Actions 验收步骤。

```bash
# 仅编译桌面端（主进程、Preload、SQLite Worker、Native Host 与渲染层输出至 apps/desktop/dist/）
pnpm build:desktop

# 编译并启动 Electron 桌面端
pnpm start:desktop
```

桌面端启动说明（参见 [`apps/desktop/src/main/index.ts`](./apps/desktop/src/main/index.ts)）：

- **默认启动行为**：`pnpm start:desktop` 启动后会在系统顶部菜单栏驻留 `XH` 图标、后台预热隐藏的快捷搜索窗（`PaletteWindow`），并**默认自动弹出桌面工作台窗口（`WorkbenchWindow`）**（`XHELPER_OPEN_WORKBENCH_ON_START` 未设置或设为 `1` 时均打开工作台）。关闭工作台窗口后，应用不会退出，而是继续驻留顶部菜单栏，可随时点击菜单栏图标或按 `⌥ + ⇧ + Space`（非 macOS 为 `Alt + Shift + Space`）唤起。
- **静默驻留启动（不自动弹出工作台）**：如希望启动时仅驻留菜单栏、不自动打开工作台窗口，请将 `XHELPER_OPEN_WORKBENCH_ON_START` 显式设为 `0`：
  ```bash
  XHELPER_OPEN_WORKBENCH_ON_START=0 pnpm start:desktop
  ```
- 如需带 Sourcemap 的开发调试构建，可执行 `node apps/desktop/build.mjs --dev`。

---

## 9. 测试与代码检查

> [!IMPORTANT]
> 首次完整验证建议执行 `pnpm check`。单独执行 `pnpm test` 时，Vitest 会用当前 TypeScript 源码自动构建 SQLite Worker。桌面 E2E 另行构建到 `test-results/desktop`，生产包不接受桌面测试配置。

提交 PR 前请运行 `pnpm check`。下表中的五项 `pnpm test:*` 需要单独运行，请按本次改动选择，具体范围见[隔离联调与验收说明](./docs/planning/IMPLEMENTATION.md#验证范围与回退)。

| 命令 | 用途与覆盖范围 | 构建产物与环境前置要求 |
| --- | --- | --- |
| `pnpm check` | **首次验证推荐**。依次执行 `check:arch` → `typecheck` → `lint` → `build:desktop` → `test` → `build` | Node.js `22.22.1`，自动生成所需类型与构建产物 |
| `pnpm check:arch` | 检查导入方向、公开入口、测试归属和文件镜像 | 无需构建 |
| `pnpm typecheck` | 执行 `wxt prepare` 生成扩展类型，再按运行环境逐一执行 `tsc -p` | Node.js `22.22.1` |
| `pnpm lint` | 运行 ESLint，检查代码质量、架构分层禁导规则与跨业务模块隔离 | Node.js `22.22.1` |
| `pnpm test` | 运行 Vitest 单元与组件测试（含过滤逻辑、UI 键盘交互、`EXT_IDB` 与 `node:sqlite` 正反向冻结迁移故障注入测试） | Node.js `22.22.1`，自动编译 Worker |
| `pnpm build` | 构建 Chrome MV3 扩展至 `.output/chrome-mv3` | Node.js `22.22.1` |
| `pnpm build:desktop` | 使用 esbuild 构建桌面端全部入口至 `apps/desktop/dist/` | Node.js `22.22.1` |
| `pnpm test:extension` | 启动一次性隔离 Chrome Profile，断网拦截请求验证扩展弹窗保存、首页遮罩、展开与切号恢复 | **需先运行 `pnpm build`**（生成 `.output/chrome-mv3`），且本机装有桌面 Chrome（非默认路径可设 `CHROMIUM_PATH`） |
| `pnpm test:desktop` | 启动真实 Electron 沙盒验证三窗安全配置、获焦计时、改键回滚、临时参考卡零落盘与失焦收起 | 脚本自动构建，需本机图形会话环境（macOS 已验证） |
| `pnpm test:idb` | 隔离 Chrome 运行存储契约和升级回滚用例 | 桌面 Chrome，可用 `CHROMIUM_PATH` 指定路径 |
| `pnpm test:recall` | 用同组用例核对三套存储，再走扩展导入、网页补入、迁移、桌面离线回顾及重启流程 | 先运行 `pnpm check`，需桌面 Chrome、图形会话和 Unix Socket。采用合成数据和测试授权 |
| `pnpm test:linked` | 隔离 Chrome 与 Electron 经 Native Messaging 联调，验证配对、双向迁移、媒体续传和断连 | 先运行 `pnpm check`，需桌面 Chrome、图形会话和 Unix Socket。脚本在临时目录注册测试 Host 并自动确认配对 |
| `pnpm test:shared-core` | 启动真实 Electron 主进程 SQLite Worker + 真实 `xh-native-host` 子进程验证配对收藏、退出模拟客户端后桌面离线找回标已读及防回写闭环 | **需先运行 `pnpm build:desktop`**（生成 `apps/desktop/dist/xh-native-host.cjs` 与 Worker），需本机图形会话环境（macOS Unix Socket 已验证） |

---

## 10. 常见开发问题

1. **首次安装后如何准备编辑器类型和 SQLite Worker？**
   - 运行 `pnpm typecheck` 生成 WXT 类型。单独运行 `pnpm test` 时，Vitest 会在测试前构建当前 Worker。完整验证可直接执行 `pnpm check`。
2. **运行 `pnpm test` 报错找不到 `node:sqlite` 或提示实验特性警告？**
   - 请运行 `node -v` 检查当前终端 Node 版本是否为 `v22.22.1`（若版本过低请执行 `nvm use`）。注意：Node `22.22.1` 无需任何实验启动参数即可直接使用 `node:sqlite`，测试输出中出现的 `ExperimentalWarning: SQLite is an experimental feature` 属于 Node 22 内置模块正常提示，不影响功能与测试结果。
3. **希望 `pnpm start:desktop` 启动时不自动弹出工作台窗口（或关闭工作台窗口后如何再次打开）？**
   - 桌面端默认启动会自动打开工作台窗口（`XHELPER_OPEN_WORKBENCH_ON_START !== '0'`）；如需启动时静默驻留菜单栏不弹窗，请运行 `XHELPER_OPEN_WORKBENCH_ON_START=0 pnpm start:desktop`。关闭工作台窗口后进程仍驻留顶部菜单栏，点击 `XH` 图标或按 `⌥ + ⇧ + Space` 即可再次唤起。
4. **运行 `pnpm test:extension` 报错找不到浏览器可执行文件？**
   - 脚本在 macOS 默认查找 `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`。如果 Chrome 安装在其他位置（或在 Linux / Windows 下），请通过 `CHROMIUM_PATH="/path/to/chrome" pnpm test:extension` 指定路径。
5. **首次运行 `pnpm start:desktop` 或桌面 E2E 时提示 `Downloading Electron binary...`？**
   - `electron@45.7.0` 不在 `pnpm install` 阶段执行 `postinstall`，而是在**首次实际调用 Electron 可执行文件时**自动触发二进制包下载。首次启动请保持网络畅通；如遇 GitHub Releases 下载缓慢，可临时配置 `ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/" pnpm start:desktop`。
6. **在 `apps/extension/src/renderer/` 中导入 `apps/extension/src/main/` 或直接调用 `chrome.storage.local.set` 被 ESLint 报错拦截？**
   - 这是项目的核心分层护栏：渲染层禁止直接持久化写数据或跨层导入 `main` / `desktop`；请通过 `packages/contracts/` 中定义的消息契约交由 `apps/extension/src/main/` 或主进程统一处理。

---

## 11. 数据存储与隐私说明

- **零云端上传**：所有过滤名单、收藏记录、配置与运行状态均只保存在用户本机，无后台遥测服务器，不读取浏览器全局历史、Cookie 或 X 私信。
- **两种运行模式的本地存储边界**：
  - **独立扩展模式（`EXT_IDB`）**：过滤名单存于扩展 `chrome.storage.local`，结构化收藏/足迹/时间轴存于扩展 `IndexedDB`（按不可变 `partitionId` 物理隔离多账号）。
  - **双端共享模式（`SHARED_SQLITE`）**：经用户显式配对迁移后，唯一写入权威切换至桌面端应用数据目录下的 `core.sqlite`（配合内容寻址媒体目录 `media/<sha256>`）；扩展原 `IndexedDB` 立即封存为只读备份，不再接受写入。
- **临时参考卡零落盘**：桌面置顶参考卡（`ReferenceWindow`）运行于独立非持久内存分区 `xh-ephemeral-reference`，关闭窗口即销毁渲染进程与内存引用；除非用户主动点击保存，否则不向磁盘写入任何正文残余。
- **演示样本隔离**　正式版无共享资料时显示空状态，Core 故障时明确提示不可用。测试脚本通过显式测试开关注入虚构夹具。

详细规范见 [`docs/planning/PRIVACY-AND-METRICS.md`](./docs/planning/PRIVACY-AND-METRICS.md) 与 [`docs/planning/DATA-AND-CONTRACTS.md`](./docs/planning/DATA-AND-CONTRACTS.md)。

---

## 12. 开发路线图

以下路线图严格对齐正式规划 [`docs/planning/MILESTONES.md`](./docs/planning/MILESTONES.md)（共享找回主线与首页实站 `G1` 过滤支线解耦推进）：

- **Phase 1 · 双线验证**：
  - **扩展线**：首页过滤离线基线固化、关闭观察态切号/迟到加固、统一分母内存诊断；获准后执行真实 X 首页 `G1` 门禁测量与自然打断试跑。
  - **桌面线**：三窗安全沙盒与全屏编辑器焦点共存验证、菜单栏常驻、`⌥ + ⇧ + Space` 快捷搜索、`UI-02` 共享组件抽取、退出 Chrome 后的离线样本检索与延迟/资源基线测量。
- **Phase 2 · 最小共享路径 & 过滤名单支线**：
  - **共享与跨端主线（不依赖 `G1`）**：不可变 `partitionId` 与纯扩展 `ExtensionIdbProvider`（`T-P2-00`）→ 薄 `xh-native-host` 与统一六动作授权（`T-B2-01a`）→ Worker 线程 `node:sqlite` 单写主引擎（`T-B2-01b`）→ 正反向对称冻结迁移、清旧足迹与故障恢复（`T-B2-01c`）→ **网页手动保存 1 条本地收藏、退出 Chrome 后在桌面端找回并标已读（`T-B2-02`）** + 原帖发到桌面置顶参考卡 `DT-01`（`T-D2-01`、`T-B2-03`）。
  - **过滤扩展支线（按 `G1` 结果推进）**：`UI-02` 过滤弹窗、开放名单远程纯数据订阅与防投毒预览/撤销（`F02`，`T-P2-01..03`）、桌面改扩展过滤开关（`T-B2-04`）。
- **Phase 3 · 阅读找回与原生收藏早闭环**：
  - 短期浏览足迹（`F03`，单候选有效阅读采样、双模式 7 天 / 1,000 条五处验过期、关闭与清空分离，`T-P3-01..02`）；
  - **点击 X 原生书签确认后四态自动关联入库 + 删除墓碑防复活 + 默认压缩图/视频封面图文快照 + 最小收藏检索（`F06`，`T-P3-03`）**；
  - 单分区多源合并搜索、`DT-02` `owner/repo` 记忆合并与过期足迹剥离（`T-D3-01`）。
- **Phase 4 · 本人时间轴（含首版被动增量）**：
  - 「那年今日」按本地月日跨年阅读，支持今天收起、按帖隐藏和每年跳过指定日期。
  - 本人官方导出档案无 `eval` 分批导入（单端 `EXT_IDB` 与共享 `core.sqlite` 均支持）、按月定位、上下跨月连续阅读与他人跳 X 原生按月搜索（`F05`，`T-P4-01`）；
  - 首版同步交付网页发帖成功 / 本人主页 / 偶遇本人原创三场景被动增量补入（`T-P4-02`）。
- **Phase 5 · 三种再读机制、完整归档与本机洞察**：
  - 「那年今日」可选本机提醒默认关闭。各平台须通过授权、撤回和点击隐私验收后方可开放。
  - **P0（`T-P5-01`）**：未读/已读/归档状态管理、主动设提醒、稍后提醒（Snooze）与单一调度器防重防漏；
  - **P1（`T-P5-02`）**：每日回顾（默认开、最多 3 条、默认不推系统通知）与同作者重逢提醒（默认关、关闭足迹亦可用）；
  - **媒体与洞察批次（`T-P5-03`）**：按需完整归档原图/视频、单清媒体保文字、`/i/bookmarks` 可见导入边界验证与纯本机使用洞察。
- **独立条件评估课题与跨平台补充项**：
  - 独立条件课题（`T-COND-01..04`，不混入 Phase 1–5 主线承诺）：通用流内媒体下载器（`F07`）、时间轴定时后台同步、跨账号联合搜索与自愿遥测/社区审核 RBAC。
  - **Windows 本地进程通信（Named Pipe）适配**：当前尚未列入 `MILESTONES.md` 正式阶段排期，后续将根据团队协作者平台需求单独建立专项任务。

---

## 13. 团队协作与贡献指南

欢迎加入 X-Helper 双人协作开发！动手创建分支或使用 AI 编程助手前，请先阅读：

- **[`CONTRIBUTING.md`](./CONTRIBUTING.md)**：双人 GitHub Flow 分支策略、分支命名、Conventional Commits 规范、面向新手的完整 Git 协作步骤与模块职责边界。
- **[`AGENTS.md`](./AGENTS.md)**：面向 AGY、Codex、Claude Code、Cursor 等 AI 编程工具的统一项目约束、架构红线与交付报告规范。

---

## 14. 项目文档导航

- **[`docs/README.md`](./docs/README.md)**：文档目录总导航与有效/归档文档对照说明
- **[`docs/planning/README.md`](./docs/planning/README.md)**：现行 v3.1 双端架构规划 13 份权威文档总入口
- **[`docs/planning/ARCHITECTURE.md`](./docs/planning/ARCHITECTURE.md)**：双端分层拓扑、10 种运行态矩阵与核心时序图
- **[`docs/planning/DATA-AND-CONTRACTS.md`](./docs/planning/DATA-AND-CONTRACTS.md)**：双模式数据归属、迁移协议与完整 RPC/IPC 契约表
- **[`docs/planning/FEATURES.md`](./docs/planning/FEATURES.md)**：`F01–F07` 与 `DT-01/DT-02` 功能规格与验收标准
- **[`docs/reviews/electron-phase1-shared-core-report-2026-12-26.md`](./docs/reviews/electron-phase1-shared-core-report-2026-12-26.md)**：Electron 三窗加固与共享 SQLite Core 最新实测报告
