# X-Helper 桌面端技术选型独立评审报告｜是否应在 Phase 2 前用 MyGo 替代 Electron

> **历史评审**　文中路径、行号和测试结果对应 2026-12-26 的代码。查找现行实现时，请参阅[方案 C 新旧目录对照表](../planning/IMPLEMENTATION.md#从旧目录定位实现)。

- **评审视角**：主线工程技术评审（以未来一年独立负责 Chrome 扩展 + 桌面端开发与维护的长期技术负责人视角）
- **评审日期**：2026-12-26（严格按「第一轮独立盲评锁定初判 → 第二轮复核 对照评估报告与实测源码」两阶段执行）
- **核验环境与固定版本基线**：
  - 宿主系统：macOS `27.3`（Build `26C62`，`arm64`），本机预装 Node `v22.22.1`、Go `go1.24.3 darwin/arm64`
  - X-Helper 工作区：`0.1.0` 原型（含未跟踪桌面原型，`electron@45.7.0`、`react@19.3.1`、`wxt@0.21.5`）
  - MyGo 上游源码：[`egoist/mygo@404fed79f51484b245b4f213f147dd1973a9d3ee`](https://github.com/egoist/mygo/commit/404fed79f51484b245b4f213f147dd1973a9d3ee)（2026-12-26）及最新发布标签 [`v1.0.0-beta.16`](https://github.com/egoist/mygo/releases/tag/v1.0.0-beta.16)（`0ead0c07`）
  - Alma 对照源码：[`yetone/alma@4b87b989214b4188ba57dc8e6aab3561c23be915`](https://github.com/yetone/alma/commit/4b87b989214b4188ba57dc8e6aab3561c23be915)（2026-12-26，`desktop-native/`）
  - 第二轮复核材料：[MyGo 对照评估报告](./x-helper-mygo-evaluation-2026-12-26.md) 与隔离实测包 `x-helper-mygo-check.zip`

---

## 0. 一句话拍板与六大核心问题直答

### 核心问题裁决

> **问：如果接下来一年主要由你一个人维护 Chrome 扩展和桌面端，你会在 Phase 2 共享本地 Core 落地前更换 Electron 吗？什么证据会让你改变决定？**

**答：不会更换，也不建议在跑完现有 Electron 真机焦点验收前先分心花 1–2 天做 MyGo 对照原型。** 我选择 **「继续保留 Electron + React + Node 22 `node:sqlite` Worker 单一 TypeScript 技术栈，并在开工首日用 ≤ 0.5 人日完成现有 Electron 的三项低垂优化（生产压缩构建、参考卡关窗销毁渲染进程、参考卡防抢焦加固）」**。

唯独在 **两类硬性证伪证据** 出现时，我会推翻该决定启动 `MyGo + WKWebView + React` 替补实验：
1. **窗口焦点硬阻塞**：现有 Electron 原型在补齐 `ReferenceWindow` 防抢焦配置后，于 macOS 真机执行 [QUALITY-AND-RELEASE.md §3 必测 1](../planning/QUALITY-AND-RELEASE.md#desktop-focus-tests)（普通桌面开工作台 + 置顶参考卡 + 另一全屏 Space 的 VS Code 按 `⌥⇧Space` 搜索并 `Enter` 收起后按 `⌘V` 粘回原光标行）出现 Chromium 渲染层无法修复的跨全屏切桌面或丢光标缺陷，而 MyGo `Panel: true` 在同一真机 20/20 轮通过；
2. **优化后常驻资源仍严重越界**：启用生产构建压缩并销毁空闲渲染进程后，Electron 菜单栏静置 10 分钟的全进程合计物理内存（`phys_footprint`）仍 `> 200 MiB`，或热唤起获焦 P95 持续 `> 150 ms`。

### 六大关注问题速览

| # | 核心问题 | 独立结论与关键依据 |
| --- | --- | --- |
| **1** | **MyGo 能否更好地实现菜单栏常驻、全局快捷键、搜索浮窗和置顶参考卡？** | **不能“更好”，底层机制同源，且双浮窗层级控制反而不如现有 Electron。** 两者在 macOS 均基于 `LSUIElement` / `ActivationPolicyAccessory`、`NSPanel` + `NSWindowStyleMaskNonactivatingPanel`、`CanJoinAllSpaces \| FullScreenAuxiliary` 与 Carbon `RegisterEventHotKey(..., 0)`。但 Electron 支持将 `PaletteWindow` 设为 `'pop-up-menu'`（层级 `101`）、`ReferenceWindow` 设为 `'floating'`（层级 `3`）；而 MyGo `v1.0.0-beta.16` 将所有置顶/Panel 窗口硬编码为同一 `nsFloatingWindowLevel = 3`（[`internal/darwin/child_window.go#L244-L254`](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/internal/darwin/child_window.go#L244-L254)），从搜索窗点“置顶参考卡”调用 `ShowInactive()`（`orderFrontRegardless`）时同层级的参考卡会反过来遮挡搜索框。 |
| **2** | **是否值得引入 Go 来承载共享本地 Core？** | **不值得，对单人维护是负收益。** [ADR-002/003](../planning/DECISIONS.md#adr-003) 铁律规定「只装 Chrome 扩展（`EXT_IDB` 模式）必须 100% 独立完整可用」，这意味着单分区检索、`owner/repo` 归一化、中文相对月份解析、7 天足迹过期剥离、原创六分类器、官方档案解析与迁移对账逻辑**必须长期存在于 TypeScript 中**。若用 Go 写 `SHARED_SQLITE` Core，上述全部领域规则必须在 TS 与 Go 双语双份实现并永久同步防漂移；而 Electron 45 内置 Node `v22.22.1` 原生自带零 C++ 编译依赖的 `node:sqlite`（`DatabaseSync`），放入 `worker_threads` 即可100% 复用同一套 TS 领域代码。（注：仅零业务逻辑的 150 行 `xh-native-host` 管道转发器适合用 Go/C 编译为 ~2 MB 独立小二进制。） |
| **3** | **现有 React 组件能复用多少？是否有必要走 Alma 的 GPU 原生自绘路线？** | • **MyGo + 系统 WebView 路线**：`src/render/ui/*.tsx`（1,304 行）与 `src/shared/search.ts`（842 行）可 100% 保留，但 `ui02.css` 拖拽属性（`--app-region`）、`desktop/main/*`、`preload` 与 E2E 测试需重写。<br/>• **MyGo GPU 原生自绘路线（Alma 路线）**：**绝对不该走**。现有 React/CSS 复用率为 **0%**，且因 Chrome 扩展仍需 React 版工作台与检索组件，自绘意味着单人永久维护「扩展 React + 桌面 Go `mygo/ui`」两套 UI。即便是“工作台留 React、只自绘搜索窗”的折中方案，也会在同一进程同时背负 Metal 渲染栈与 WebKit 多进程，还要重写 645 行 `QuickPaletteView` 的四级回车状态机与中文 IME 防护。 |
| **4** | **性能收益是否值得承担额外的技术栈和维护成本？** | **不值得。** 对照探针实测含 WebKit 辅助进程后，MyGo + WKWebView 相比未做生产压缩的 Electron 仅节省 **`36.64 MiB`（`86.71 MiB` vs `123.35 MiB`）**，且 Electron 主进程物理内存仅 **`40.53 MiB`**（远低于 `< 120 MB` 目标）。本轮隔离实测表明，仅把 `desktop/build.mjs` 加上 `--minify` 与 `NODE_ENV="production"`，`renderer.js` 就从 **`1,337,434 B`（`1.28 MiB`）骤降至 `281,134 B`（`274.5 KiB`，缩小 79%）**，再把关闭参考卡从 `hide()` 改为 `destroy()` 即可进一步收敛内存，无需为 ~30 MiB 差价引入 Go `1.27.3` + 3 个月龄 beta 框架的双栈税。 |
| **5** | **如果要换，现在是不是最佳时机？** | **相对成本最低，但对项目主线目标而言是错误时机。** 虽然现在 `T-B2-01b` SQLite Core 尚未编码、迁移沉没成本小于 Phase 3 之后，但当前桌面端连**已写好的 Electron 原型都尚未跑完首周 macOS 真机必测 1–5**，Phase 2 首个跨端北极星闭环（`T-B2-02`：网页收藏 → 关 Chrome → 全屏 VS Code 找回标已读）也未打通。此时切栈至少推迟主线闭环 **5–9 个工程日**，并把已跑通的 Playwright `_electron` 沙盒回归推倒重来。真要换，也应在 Phase 5 稳定后且通过 `WindowPort` / `XHelperDesktopBridge` 窄接缝按明确体积/内存瓶颈触发。 |
| **6** | **假如未来一年由我独自负责开发和维护，最终选哪套？** | **坚定选择：优化后的 Electron 45 + React 19 + Node 22 `node:sqlite` Worker（单一 TypeScript 全栈），搭配零业务状态的极薄编译型 `xh-native-host` 转发器。** 把有限的单人精力 100% 投入实站过滤门禁 `G1`、单一权威库防脑裂状态机与跨应用找回体验，绝不在早期给自己背上双语言领域逻辑同步与 beta GUI 框架排坑包袱。 |

---

## 1. 第一轮独立调研与技术推演（读取 对照评估报告前完成并锁定）

### 1.1 严格区分三件事：MyGo 自带能力 vs Alma 自研代价 vs X-Helper 真实需求

看到 Alma 的技术分享后，最容易产生的误判是把「Alma 团队投入巨量工程补丁才达成的效果」当成「引入 `egoist/mygo` 开箱即得的免费午餐」。核验双方固定版本源码后，三者的真实边界如下：

| 维度 | MyGo 框架自带能力（`v1.0.0-beta.16` / `404fed79`） | Alma 实际自研与付出的代价（`yetone/alma@4b87b989`） | X-Helper 的真实产品与工程形态 |
| --- | --- | --- | --- |
| **产品定位与窗口负载** | 创建于 **2026-09-26**（至今仅 **3 个月**）的纯 Go（`CGO_ENABLED=0`，基于 `ebitengine/purego`）跨平台桌面框架；要求 **Go `1.27.3`**（[`go.mod`](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/go.mod)）；12 月 4 日刚发布 `1.0.0-beta` 重写 `ui` 引擎，22 天连发 16 个 beta。 | **重型常开多面板 AI Agent IDE**（多会话流式聊天、代码编辑器、Mermaid、终端、语音，覆盖 macOS/Win/Linux/iOS/Android/WASM）。在 Electron 下常驻多窗口重 DOM 压力极大，因此有强动力彻底去 Web 化。 | **Chrome MV3 扩展为主体 + 菜单栏轻量找回伴侣**。桌面端 99% 时间无可见主窗，仅含 `660×470` 瞬时搜索浮窗、`360×320` 临时参考卡与用完即销毁渲染进程的设置/资料工作台。 |
| **UI 渲染路线** | 支持两条互斥或嵌套路线：<br/>① **系统 WebView**（macOS `WKWebView` / Win `WebView2` / Linux `WebKitGTK 6.0`）+ `mygo generate` 类型化 TS RPC；<br/>② **Go GPU 原生自绘**（`package ui`，Metal / D3D11 / Vulkan）。 | 走的是**纯 Go GPU 自绘路线**（且锁定在旧版立即模式 **`mygo v0.7.4`**，已被上游 `1.0.0-beta` 信号引擎破坏性替代！）。为此在仓库内维护了 **2.63 MB（2,625,034 字节）的 `third_party/mygo.patch`**（修 Core Text Unicode 断行、列表布局、像素基线对齐 `text_snap.go`、IME 组合输入回车误提交 `e2_ime.go`，甚至内嵌 `goja` JS 虚拟机跑 Mermaid/ELK），逐项审计了 **1,286 个行为对齐项**（[`ALIGNMENT-BACKLOG.md`](https://github.com/yetone/alma/blob/4b87b989214b4188ba57dc8e6aab3561c23be915/desktop-native/ALIGNMENT-BACKLOG.md)）。 | 已建成跨扩展与桌面共用的 `X-Helper-UI-02` React 19 组件库（`src/render/ui/`，1,840 行）与纯 TS 检索核心（`src/shared/search.ts`，842 行）。**Chrome 扩展端永远不可能去掉 TypeScript 与 React**。 |
| **后端 / 本地 Core 架构** | 框架本身不内置业务存储同步层；提供可选插件 `plugins/sqlite`（底层下载预编译 Zig 动态库 `libSqlitecore.dylib/.so/.dll` 经 `purego` 调用，见 [`mygo-plugin.json`](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/plugins/sqlite/internal/sqlitecore/mygo-plugin.json)）。 | **Alma 至今没有摆脱 Node.js！** 其安装包 `Alma.app/Contents/Resources/alma-server/` 仍在捆绑完整 **Node.js 可执行运行时 + `server.mjs` + `better-sqlite3`** 作为后台 sidecar 子进程运行在 `23001` 端口，同时逐步往 `server-go/` 搬迁（[`PACKAGING.md`](https://github.com/yetone/alma/blob/4b87b989214b4188ba57dc8e6aab3561c23be915/desktop-native/PACKAGING.md)）。 | [ADR-009](../planning/DECISIONS.md#adr-009) 明确**严禁默认带两个常驻后台进程**，要求菜单栏单主进程内嵌唯一 SQLite 写主（`core.lock` + `core.sock`），且彻底退出后立即归零后台进程。 |
| **打包签名与自动更新** | `mygo build` 内置 macOS 由内向外 `codesign`、`helperEntitlements`、`notarytool` 公证与自研签名增量更新器 `mygo.Updater`（[`docs/distribution.md`](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/docs/distribution.md)）。 | 因捆绑 Node 与原生模块、需接管老 Electron 安装目录，Alma 自写了整套打包器 `cmd/almapack` 与更新器 `internal/nupdate`（其 `PARITY.md` 注明真实 Developer ID 签名公证尚未实跑）。 | 标准单应用包 + 1 个无状态 `xh-native-host` 辅助可执行文件；Electron 生态（`electron-builder` / `@electron/notarize`）与 MyGo `mygo build` 均能覆盖，但 Native Host 清单路径与升级幂等注册需自建。 |

### 1.2 当前工作区代码状态核查：已实现 vs 模拟行为 vs 后续规划

核对当前工作区（含 Git 未跟踪原型文件）后，桌面与共享层的真实落点如下：

1. **已真实落地的生产级模块**：
   - **纯逻辑与共享 UI（`2,682` 行，零宿主耦合，ESLint 强约束）**：`src/shared/search.ts`（不可变 `partitionId` 未选区防窥门禁、`owner/repo` 与 GitHub URL 归一化、四级 `Enter` 动作判定、中文自然月份解析、`7` 天过期足迹独有外链即时剥离、Markdown 引用生成）、`src/render/ui/QuickPaletteView.tsx`（含 `isComposing || keyCode === 229` 中文输入法保护、三段式渐进 `Esc`、`Enter` / `⌘Enter` / `⌘O` / `Tab` 键盘契约）、`src/render/ui/ReferenceCardView.tsx`（跨分区防混存告警、字号密度切换、即关即焚提示）、`src/render/ui/DesktopWorkbenchView.tsx` 与 `src/render/ui/ui02.css`。
   - **Electron 宿主与安全边界（`1,090` 行）**：`desktop/main/index.ts`（单实例锁、macOS `app.dock.hide()`、SVG 模板菜单栏图标、`type: 'panel'` + `'pop-up-menu'` / `'floating'` 双层级常驻全屏工作区、预热 `PaletteWindow`、关工作台 `wb.destroy()` 释放渲染进程）、`desktop/main/window-coordinator.ts`（外部焦点识别、有参考卡或工作台可见时禁调 `app.hide()` 防误藏参考卡、冷/热唤起耗时统计）、`desktop/main/security.ts`（`sandbox: true, contextIsolation: true`、`file:` 精确来源帧校验、`https:` 外部协议白名单、拦截导航与 `window.open`）、`desktop/main/preferences.ts`（`0600` 临时文件原子 `rename` 持久化）与 `desktop/preload/index.ts`（15 个窄具名桥接方法）。
   - **自动化验证**：Vitest 单元与组件测试（`tests/desktop-core.test.ts`、`tests/search-ui.test.tsx`）及 Playwright `_electron` L4 沙盒端到端测试（`tests/desktop-e2e.mjs`，实测沙盒隔离、危险协议拦截、三窗共存、工作台渲染进程销毁及 `userData` 零参考卡文本残留）。
2. **当前仍属模拟（Mock / Synthetic）的行为**：
   - 数据源仍是内置的 30 条带水印虚构记录（`PHASE1_SYNTHETIC_RECORDS`），**尚未创建 `core.sqlite`、未起 `worker_threads`、未建 `core.lock` / `core.sock`、也未构建 `xh-native-host`**；
   - 工作台设置中的配对状态（`simulatedPairingState`）仅为 UI 文案预览切换；
   - `tests/desktop-e2e.mjs` 中的快捷键冲突用环境变量 `XHELPER_SIMULATE_OCCUPIED_SHORTCUT` 模拟，且 `XHELPER_TEST_MODE=1` 下跳过了 `blur` 自动收起与 `shell.openExternal`，**尚未在真实 macOS 全屏 Space + 真实 VS Code 光标 + 真实中文输入法候选框下跑人工必测 1–5**。
3. **本轮代码走查新发现的现有 Electron 原型 3 处待优化点（仅需 ≤ 0.5 人日即可修复）**：
   - **构建未开生产压缩**：`desktop/build.mjs#L27-L35` 构建 `renderer.js` 时未设置 `minify: true` 与 `define: { 'process.env.NODE_ENV': '"production"' }`，导致打出了 **`1,337,434 B`（`1.28 MiB`）** 的 React 19 开发版包；在隔离临时目录开启生产压缩实测后仅 **`281,134 B`（`274.5 KiB`，体积直降 `79.0%`）**；
   - **关参考卡未销毁渲染进程**：`desktop/main/window-coordinator.ts#L163-L170` 点 `×` 关闭参考卡时仅清空主进程引用并调用 `refWin.hide()`（保留了 `ReferenceWindow` 渲染进程常驻内存），改为 `refWin.destroy()` + 独立内存 `partition: 'xh-ephemeral'` 既能立省一个渲染进程内存，又能在物理进程级彻底销毁临时帖文 DOM/V8 堆；
   - **参考卡缺少非聚焦锁死保护**：`desktop/main/index.ts#L126-L143` 的 `ReferenceWindow` 虽用 `showInactive()` 弹出，但未设 `focusable: false`（或失焦归还钩子）——当用户在全屏 VS Code 旁用鼠标点击参考卡上的「复制代码片段 / 紧凑」按钮，或同屏收起 `PaletteWindow` 时，`ReferenceWindow` 存在接管 `keyWindow` 导致下一次 `⌘V` 落空的风险。

---

### 1.3 拆开评估：「桌面窗口框架」×「本地 Core 实现语言」

把 **「换掉 Chromium 窗口层」** 与 **「把本地 Core 换成 Go 实现」** 混为一谈会掩盖真实收益来源。下表在完全相同的功能、隐私红线与验收标准下，将两者正交拆解对比：

| 方案组合 | 常驻进程拓扑与退出语义 | 哪些收益来自何处？ | 致命短板与长期维护代价 |
| --- | --- | --- | --- |
| **路线 A1：保留现有 Electron + React + TS Core**（现状直推） | 常态：1 主进程（含 `node:sqlite` Worker）+ 1 GPU + 1 预热搜索渲染进程（若开过参考卡未销毁则 +1）；主动退出：全部进程归 **0**，扩展暂停共享读写。 | 零新增语言与工具链；`src/shared/*` 检索/解析/合并逻辑在扩展 `EXT_IDB` 与桌面 `SHARED_SQLITE` 之间 **100% 单一事实源复用**；双浮窗 `101 vs 3` 层级隔离最稳；Playwright `_electron` 真实窗口 E2E 现成可用。 | 未优化前带 1.28 MiB 开发包与未销毁参考卡进程，闲置总物理内存 ~123–160 MiB；安装包 `.dmg` ~95–115 MB。 |
| **路线 A2：Electron 生命周期与构建优化版（主线推荐）** | 常态（热待命）：主进程 + GPU + 1 个 274 KiB 生产版搜索渲染进程（合计物理内存预计 `~95–110 MiB`，主进程 `~40 MiB`）；深度空闲（如 15 分钟未按键）可自动销毁搜索渲染进程降至 **0 渲染进程**（`~55–65 MiB`），收到 Native 消息或快捷键再毫秒级重建；关参考卡与工作台均即时 `destroy()`。 | **不换框架即可拿走「关窗销毁 + 生产瘦身 + 空闲回收」70% 以上的内存优化收益**，且保留 100% TS 单栈、双层级 `NSPanel` 与现成 E2E。配套 150 行无状态编译型 `xh-native-host`（~2 MB）解决关闭 `RunAsNode` 熔丝后的原生桥接。 | 唯一拿不到的是 Chromium 二进制磁盘体积缩减（`.dmg` 仍在 ~100 MB 量级）。 |
| **路线 B1：MyGo + 系统 WebView + React + Go Core**（候选替代路线） | 常态：1 个 Go 主进程（含 `libSqlitecore.dylib`）+ **3 个 Apple WebKit 辅助进程（`WebContent` + `Networking` + `GPU`，共 4 进程）**；主动退出：进程归 **0**。 | 换掉内置 Chromium 使安装包降至 `~15 MB`；预热单搜索窗总物理内存降至 `~87 MiB`（比未优化 Electron 少 `~37 MiB`）。 | ① **领域逻辑双语撕裂**：`store.*` 检索归一化、足迹 7 天剥离、时间轴解析与迁移合并必须在 **TS（供扩展单端 `EXT_IDB`）** 和 **Go（供 `SHARED_SQLITE`）** 维护两套；<br/>② 双 Panel 同处 `nsFloatingWindowLevel = 3` 产生遮挡风险；<br/>③ 需装 Go `1.27.3`、适配 `--app-region: drag`、重写主进程与 E2E 测试，绑定 3 个月龄 `beta.16` 框架。 |
| **路线 B2：混合双运行时（MyGo 窗口壳 + Node Core sidecar，或 Electron 窗口壳 + Go Core 守护进程）** | **常态多出 1 个跨语言后台进程**（如 Alma 现行 `MyGo + Node alma-server` 共 2 套运行时，或 `Electron + Go Core daemon`）。 | 试图兼得 MyGo 轻量壳与 TS 业务逻辑（或 Electron 窗口与 Go 单二进制退出后按需拉起）。 | **单人维护的最差陷阱**：<br/>• 若 MyGo 捆绑 Node sidecar，安装包照样膨胀几十 MB 且内存叠加，彻底丧失换 MyGo 的初衷；<br/>• 若独立常驻 Go Core 守护进程，直接违反 [ADR-009](../planning/DECISIONS.md#adr-009)「不默认增加第二个常驻后台、用户点彻底退出后不得偷跑后台」红线，还要承担双二进制签名、跨进程生命周期僵尸回收与本地端口/Socket 鉴权双倍排障成本。 |
| **路线 C1：MyGo + Go GPU 全原生自绘 UI（`package ui`）** | 常态：1 个 Go 进程（含 Metal/D3D11/Vulkan 渲染栈），零 WebKit 进程；空闲物理内存 `~35–55 MiB`（60fps 动画峰值因 Metal 驱动池与 3 块 Retina 缓冲达 `~78–129 MiB`，停动画 2s 后回落 `~54 MiB`）。 | 彻底省去 WebKit 辅助进程，二进制 `~10–14 MB`，自绘列表帧耗时极低。 | **工程代价灾难级**：现有 1,840 行 React/CSS 全部作废；因 Chrome 扩展仍需 React 版工作台与检索 UI，**一人永久维护 React + Go 两套 UI**；需直面自绘 CJK 排版断行、IME 候选框、无障碍焦点与 `beta` 信号 API 变动（Alma 的 2.63 MB 补丁就是前车之鉴）。 |
| **路线 C2：工作台保留 React（WebView）、仅用 Go 自绘搜索浮窗** | 常态预热自绘搜索窗（1 Go 进程 + Metal 缓冲 `~45–55 MiB`）；一旦打开工作台或 WebView 参考卡，仍拉起 3 个 WebKit 进程。 | 仅省下平时不开工作台时预热搜索窗的 `~30–40 MiB` WebKit 内存。 | **极其拧巴**：应用同时链接 `mygo/ui` GPU 引擎与 `WKWebView` 两套渲染栈；恰恰最复杂、键盘契约最严苛的 `QuickPaletteView.tsx`（645 行，含四级回车、外链子菜单、多分区数字选区、中文 IME）要在 Go 里重写第二遍，与扩展端检索 UI 永久分叉。 |

> **关键补充：`xh-native-host` 极薄桥接器的语言选择（不等于 Go Core！）**
> 在保留 Electron 路线（A2）时，由于安全规范强制关闭 `FuseV1Options.RunAsNode: false`，且普通 macOS 用户机器不保证装有系统 `node`，随 `X-Helper.app/Contents/Resources/bin/xh-native-host` 分发的 Native Messaging 桥接器**确实不应依赖 Node**。但按 [ADR-009](../planning/DECISIONS.md#adr-009)，`xh-native-host` 是**零业务状态、零 SQLite 依赖、仅校验 `argv[1]` 扩展 ID 并转发 `stdio (<=1MB 帧) ↔ core.sock` 的 ~150 行纯字节管道**——无论用 C/Swift 还是标准库 Go 编译成一个 1.5–2 MB 的静态单文件辅助程序都极其简单且万年不变，**完全不需要把包含复杂业务语义的 `Local Core` 迁到 Go**。

---

### 1.4 真实北极星场景全链路检验

以任务书给定的端到端真实场景逐拍核验三条路线：

> *「我白天在 X 点一次原生书签，晚上彻底退出 Chrome。桌面工作台留在普通桌面，参考卡保持置顶。我在另一全屏空间的 VS Code 按 `⌥⇧Space`，输入 GitHub 仓库地址，回车复制后直接粘回原光标。参考卡还在，没有切换桌面。第二天打开 Chrome，能看到同一条收藏已经读过。」*

| 场景步骤 | 保留并优化 Electron + React + TS Core | MyGo + 系统 WebView + React + Go Core | MyGo + Go GPU 原生自绘 UI |
| --- | --- | --- | --- |
| **① 白天在 X 点一次原生书签** | 内容脚本经稳定窗口确认非乐观失败且未命中 `bm_tombstones` → 扩展 SW 经 `connectNative` → `xh-native-host` → `core.sock` → Electron 主进程 `worker_threads` 内 `node:sqlite` 唯一写主落盘正文与 `media/<sha256>` 压缩快照（60s 空闲主动断连保 SW 休眠）。 | 跨进程链路完全相同；区别仅在于 `core.sock` 另一端是 Go 进程调 `libSqlitecore.dylib` 落盘。 | 同左（跨端采集仍 100% 依赖 TypeScript 编写的 Chrome 扩展）。 |
| **② 晚上 `⌘Q` 彻底退出 Chrome；工作台留普通桌面 Space 1，参考卡置顶** | Chrome 退出时 `xh-native-host` 收到 EOF 干净退出；Electron 驻留菜单栏。`WorkbenchWindow` 留在 Space 1（非激活态）；`ReferenceWindow`（`type: 'panel'`, `'floating'` 层级 `3`, `visibleOnFullScreen: true`）随用户切到全屏 VS Code Space 2 自动浮动置顶且不激活应用。 | `WorkbenchWindow` 留 Space 1；`ReferenceWindow`（`Panel: true`, `nsFloatingWindowLevel = 3`, `CanJoinAllSpaces \| FullScreenAuxiliary`）同样跟随到全屏 Space 2。**需显式配 `NewEphemeralSession()` 防 WebKit 缓存落盘**。 | 同左，但参考卡代码高亮、折行与紧凑字号切换需由 Go `mygo/ui` 手写重绘。 |
| **③ 在全屏 Space 2 的 VS Code 按 `⌥⇧Space` 输入 GitHub 仓库地址** | Carbon `RegisterEventHotKey` 触发 → `PaletteWindow`（`type: 'panel'`, `'pop-up-menu'` 层级 `101` > 参考卡层级 `3`）在不调 `activateIgnoringOtherApps:` 的前提下成为 `keyWindow`，**不会把屏幕拉回 Space 1 的工作台，也绝不会被参考卡遮挡**；`normalizeRepoKey` 实时命中白天收藏。 | Carbon 热键触发 → `MyGoPanel` 调用 `takeKeyWithoutActivating()` 在全屏 VS Code 上取焦且不切回 Space 1；**但因与参考卡同处层级 `3`，若从浮窗触发刷新/置顶参考卡，`ShowInactive()` 的 `orderFrontRegardless` 会把参考卡排到搜索窗上方造成遮挡**。 | 窗口层级隐患同左；且 `normalizeRepoKey` 与过期足迹剥离必须在 Go 侧重写一份与扩展 TS 完全一致的逻辑。 |
| **④ 按 `Enter` 复制并标已读，直接按 `⌘V` 粘回 VS Code 原光标行** | 写入系统剪贴板并在同一 `core.sqlite` 更新 `status='read'`（取消关联未发提醒）；协调器检测到参考卡与工作台可见，**禁调 `app.hide()`**，仅隐藏 `PaletteWindow`。**高危点（待真机必测）**：需确保 `ReferenceWindow` 设为 `focusable: false`，防止 `PaletteWindow` `orderOut:` 时 AppKit 把同进程 `keyWindow` 传给同屏参考卡而非归还 VS Code！ | 剪贴板与改库完成后调 `palette.Hide()`（底层 `orderOut:`，同样不调 `App.Hide()`）。**面临完全相同的 AppKit 同进程双 `NSPanel` 焦点交接风险**（参考卡同样必须加 `DisableFocus: true`，否则也会截留键盘焦点）。 | 窗口焦点归还机制与风险同左；另外必须确保 Go 自绘输入框在中文输入法选词期间按 `Enter` 不误触发复制收起（Alma 曾在此踩坑修 `e2_ime.go`）。 |
| **⑤ 次日重开 Chrome 查看同一条收藏** | 扩展 SW 连接 `core.sock` 读取唯一权威库 `core.sqlite`，直接展示 `已读` 状态与本地快照，零双库同步冲突。 | 同左（只要 Go Core 与 TS 扩展严格遵守同一套 `store.*` 版本与纪元契约）。 | 同左。 |

---

### 1.5 四大重点维度深度核验

#### 专项一：交互（源码依据 vs 真机必测，以及零辅助功能权限下的最易失败点）

| 交互环节 | Electron (`45.7.0`) 源码与机制依据 | MyGo (`v1.0.0-beta.16`) 源码与机制依据 | 证据状态与零辅助功能权限（No Accessibility）风险判定 |
| --- | --- | --- | --- |
| **全屏 Space 覆盖与工作台不抢桌面** | `type: 'panel'` 创建 `NSWindowStyleMaskNonactivatingPanel`，配合 `setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })`（`desktop/main/index.ts#L76-L81`），Electron `NativeWindowMac::Focus` 对 `IsPanel()` 跳过 `activateIgnoringOtherApps:`。 | `Panel: true` 创建 `MyGoPanel` 并置 `styleNonactivatingPanel` + `collectionCanJoinAllSpaces \| collectionFullScreenAuxiliary`，`Show()` 走 `takeKeyWithoutActivating()` 跳过 `activateIgnoringOtherApps:`（[`internal/darwin/window.go#L266-L326`](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/internal/darwin/window.go#L266-L326), [`#L1290-L1322`](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/internal/darwin/window.go#L1290-L1322)）。 | **机制有源码依据，最终表现【必须真机验证】**。只要不激活 `NSApp`，Space 1 上的普通 `WorkbenchWindow` 不会被连带拉到前台导致切桌面；但若用户从状态栏菜单点击不当触发了 `Activate()` 则会切桌面。 |
| **搜索窗取焦 vs 参考卡不抢焦** | 搜索窗 `show() + focus()` + React `wakeupNonce` 触发 `inputRef.current?.focus()`；参考卡 `showInactive()`。**隐患**：当前 `ReferenceWindow` 未设 `focusable: false`。 | 搜索窗 `Show()` 内含下一事件循环二次补调 `makeKeyWindow`（防隐藏 WebView 尚无 first responder 丢键盘，[`internal/darwin/window.go#L1696-L1709`](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/internal/darwin/window.go#L1696-L1709)）；参考卡 `ShowInactive()` + 可配 `DisableFocus: true`。 | **【必须真机验证】**。MyGo 的二次 `makeKeyWindow` 细节设计很扎实；Electron 需在真机核实冷首唤 `<input>` 100% 获焦，且两边参考卡都应设为不可取键盘焦点（`focusable: false` / `DisableFocus: true`）。 |
| **两窗重叠与层级遮挡** | **【源码证实 Electron 胜出】** 搜索窗 `'pop-up-menu'`（`NSPopUpMenuWindowLevel = 101`）严格高于参考卡 `'floating'`（`NSFloatingWindowLevel = 3`），任何时刻参考卡都不会盖住搜索窗。 | **【源码证实 MyGo 存在退化】** `SetAlwaysOnTop(bool)` 仅布尔值，[`internal/darwin/child_window.go#L244-L254`](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/internal/darwin/child_window.go#L244-L254) 将所有置顶窗/Panel 统一设为 `nsFloatingWindowLevel = 3`。在搜索窗内执行置顶参考卡调 `ShowInactive()`（底层 `orderFrontRegardless`）会把参考卡提到搜索窗之上！ | **源码已证实差异**。MyGo 若不改框架底层源码或改用受限 `Flyout`，只能在业务层每次 `ShowInactive` 参考卡后强行再对可见搜索窗补一次 `orderFront`。 |
| **三段式 `Esc` 与外部点击收起** | React `handleKeyDown` 依次按「关子菜单 → 清搜索词/待阅 → `dismissPalette('escape_cancel')`」拦截；`win.on('blur')` 仅调 `pal.hide()` 尊重新点击窗口（`desktop/main/window-coordinator.ts#L126-L150`）。 | MyGo 注入桥接脚本监听未 `preventDefault` 的非组合态 `Escape` 发送 `"escape"` 触发窗口 `OnClose`（[`internal/bridge/bridge.js#L4`](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/internal/bridge/bridge.js#L4)）；由于 `QuickPaletteView` 已调 `e.preventDefault()`，三段式逻辑可保留，但宿主**必须**在 `OnClose` 拦截 `!e.Quitting` 转为 `Hide()` 防误销毁。 | 前端三段分支已有单测，外部窗口点击焦点移交**【必须真机验证】**。 |
| **无边框标题栏鼠标拖拽** | **【源码证实直接可用】** Chromium 原生支持 `ui02.css` 中的 `-webkit-app-region: drag / no-drag`。 | **【源码证实现状直接失效】** macOS `WKWebView` 与 Linux `WebKitGTK` 的 `CSS.supports("-webkit-app-region", "drag")` 为 `false`，MyGo 桥接层只认自定义变量 `--app-region: drag / no-drag`（[`internal/bridge/bridge.js#L4`](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/internal/bridge/bridge.js#L4)）。 | **源码与本机实测均已证实**：切 MyGo 必须改 `ui02.css` 双写 `--app-region`。 |
| **中文输入法（IME）选词** | Chromium 与 Chrome 扩展同引擎，`e.nativeEvent.isComposing \|\| e.keyCode === 229` 行为一致。 | `WKWebView` 走 WebKit `NSTextInputClient`，合成事件测试不能代表真实 macOS 拼音候选框 `Enter` / `Esc` 顺序；Go 自绘 `mygo/ui` 更曾出现 Alma `e2_ime.go` 选词回车误提交问题。 | **【必须真机中文拼音实测】**。 |
| **`⌥⇧Space` 快捷键占用冲突** | Chromium `GlobalShortcutListenerMac` 调 Carbon `RegisterEventHotKey(..., 0, &ref)`（**未传 `kEventHotKeyExclusive`**）。 | MyGo [`internal/darwin/hotkey.go#L93`](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/internal/darwin/hotkey.go#L93) 同样调 `registerEventHotKey(..., 0, &ref)`（**未传 `kEventHotKeyExclusive`**）！MyGo 官方文档 [`docs/launchers.md#L127`](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/docs/launchers.md#L127) 明文指出：**macOS 会把非排他热键同时发给所有注册它的应用，导致两个启动器一起弹出**！ | **【关键源码发现 · 必须真机核验】** 现有规划假设外部程序占用 `⌥⇧Space` 时 `register()` 必返回 `false`，这在 Windows `RegisterHotKey` 成立，但在 macOS Carbon 默认非排他模式下**不一定返回失败**！无论选哪套框架，设置页改键入口都必须随时可点，不能只在 `register === false` 时才允许处理冲突。 |

> **不新增 macOS 辅助功能（Accessibility）权限时，最可能失败的 3 个位置：**
> 1. **收起搜索窗时的同进程焦点截留**：当参考卡与搜索窗同在全屏 VS Code Space 2、且工作台在 Space 1 时，不能调 `app.hide()`（否则参考卡会一起消失）。若 `ReferenceWindow` 允许成为 `keyWindow`（当前 Electron 代码未设 `focusable: false`），`PaletteWindow` 隐藏瞬间 AppKit 可能把键盘焦点顺延给同屏的 `ReferenceWindow` 而不是退还给 VS Code，导致用户按 `⌘V` 粘贴无响应。
> 2. **点击置顶参考卡复制按钮后丢失编辑器光标**：用户在对照参考卡时点了一下卡上的「复制代码片段」，若参考卡未设 `focusable: false` / `DisableFocus: true`，键盘焦点会停留在参考卡上，回编辑器直接打字或粘贴前被迫多点一次鼠标。
> 3. **任何试图“自动替用户敲入 `⌘V` 直接上屏”的设计**：在无 Accessibility（`CGEventPost`）权限下，macOS 严禁后台应用向 VS Code 注入按键。因此必须严格维持现行契约：`Enter` = 写剪贴板 + 退还焦点至原光标，由用户顺手按 `⌘V`。

---

#### 专项二：数据与隐私（并发锁、崩溃重启、网页本机能力边界与零落盘防线）

1. **核心存储拓扑在两条路线下架构同构，但单主锁有重要实现差异**：
   - 无论 Electron 还是 MyGo，都必须坚守：未配对时扩展 `EXT_IDB + OPFS` 100% 独立闭环；配对迁移后 `core.sqlite` 为唯一权威写主，旧 `IndexedDB` 立即物理清空 `fh_entries` 足迹副本并封存只读（**Core 离线或故障时严禁退回偷写旧 `IDB` 防脑裂**）；`xh-native-host` 零 SQLite 纯转发 `stdio ↔ core.sock (0600)`；用户点击「彻底退出」立即暂停共享读写并诚实提示「已存到 X，本机未保存。启动 X-Helper 后可重试」（关页不建隐形正文缓存队列）。
   - **双 Chrome Profile 同时连接推演**：Profile A 与 Profile B 各自唤醒一个 `xh-native-host` 进程，两者均不触碰 `core.sqlite`，仅并发向同一个 `core.sock` 发送带帧长前缀的 RPC 请求。Core 逐帧按 `(pairingId, partitionId, sessionEpoch, authRev)` 核验统一六动作权限位（`send_ref_card` / `read_search` / `write_bookmarks` / `write_footprints` / `manage_settings` / `import_delete`），严禁仅凭相同 `@handle` 自动合并两个 Profile（[ADR-004](../planning/DECISIONS.md#adr-004)），并在单一写队列（Electron 的单个 SQLite `worker_threads` 串行队列；或 Go 侧单写协程 + `SetMaxOpenConns(1)` / 单连接互斥锁，因为 MyGo `Bind` 方法默认每请求并发起新 goroutine！）串行落盘事务与媒体 `ref_count` 增减。空闲满 60 秒扩展主动 `port.disconnect()` 释放 MV3 Service Worker。
   - **`core.lock` 写锁失败推演**：**绝不能依赖 GUI 框架自带的 `SingleInstanceLock` 充当数据库排他锁！** 核查 MyGo [`single_instance.go#L129-L134`](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/single_instance.go#L129-L134) 可见：当锁目录创建/打开失败时，`RequestSingleInstanceLock()` 会直接 `return true`（退化为无锁多实例运行）！因此必须在数据目录对 `core.lock` 显式调用操作系统级 `flock(LOCK_EX | LOCK_NB)`。若旧进程卡死未释放锁导致抢锁失败（有限退避重试后仍失败），新进程必须置 `storageStatus = 'core_unavailable'`，界面明确报「本地数据服务被占用或故障」（绝不伪装成 `0 条匹配结果`，更绝不以第二写主强开 `core.sqlite`）。
   - **退出与崩溃重启推演**：正常退出先清空内存参考卡 `Map`、注销全局快捷键、排空在途写队列执行 WAL checkpoint 关闭 `core.sqlite` 并移除 `core.sock`；异常崩溃重启时，先持 `core.lock` 恢复 WAL，读取持久 `authority_ledger`：若处于 `FWD_COMMITTING` / `REV_COMMITTING` 则维持写冻结按 `migrationId` 幂等对账；若存在断线前 `SAVE_PENDING_VERIFY` 则凭 `mutationId` 只读核实；处于 `delivering` 态的到期提醒归入「今日待读（待确认）」单次补展，不重复轰炸系统通知。

2. **网页（WebView / Renderer）能调用哪些本机能力？**
   - **现有 Electron（更收敛、默认零多余暴露）**：开启 `sandbox: true, contextIsolation: true, nodeIntegration: false`，仅通过 `desktop/preload/index.ts` 暴露 `XHelperDesktopBridge` 的 **15 个具名窄方法**，且主进程每次调用强制执行 `isTrustedLocalSenderFrame` 校验 `file://.../desktop/dist/index.html`、限制剪贴板长度 `<= 64 KB`、拦截一切非 `https:` 链接与页面导航。渲染层**无法调用任何未显式暴露的窗口控制、文件系统或网络能力**。
   - **MyGo WebView（默认受信页自动带内置窗口 RPC，需额外收紧）**：核查 MyGo [`ipc.go#L728-L746`](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/ipc.go#L728-L746) 与 [`untrusted_test.go#L118-L125`](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/untrusted_test.go#L118-L125) 发现：通过 `mygo://localhost` 加载的前端页默认 `trusted = true`，除了能调用所有 `mygo.Bind` 结构体上的**全部导出（首字母大写）Go 方法**外，MyGo 还会自动向页面注入并绑定 `mygo:window.{Minimize, Maximize, Unmaximize, ToggleMaximize, IsMaximized, ToggleFullScreen, Close, SetTitle}`，且默认点击新窗口链接会直接调用系统浏览器打开！因此若采用 MyGo：（a）**严禁挂载 `mygo.Use(sqlite.Plugin)`**（该插件允许前端直接传任意 SQL 字符串执行 `Execute`/`Query`！）；（b）绑定的 Go Service 必须只暴露强类型窄业务方法并用 `mygo.CallerWindow(ctx)` 校验调用窗口身份；（c）必须显式注册 `SetWindowOpenHandler`、`OnWillNavigate` 与 `SetPermissionHandler` 全部拦截，并用与 `desktop/main/security.ts` 等价的 `https://` 校验包裹外部打开。

3. **如何防止 `DT-01` 临时参考卡正文落盘？**
   - **主进程/Go 侧**：仅存于进程内存变量/字典，严禁写入 `preferences.json`、`core.sqlite`、崩溃转储或控制台日志（生产模式禁打含帖文 payload 的 IPC 日志）。
   - **渲染引擎侧（极易被忽视的引擎缓存落盘陷阱！）**：
     - 在 **Electron** 中：应为 `ReferenceWindow` 指定非 `persist:` 前缀的纯内存会话分区（`webPreferences: { partition: 'xh-ephemeral-ref' }`），并在点 `×` 时直接 `refWin.destroy()` 销毁渲染进程，杜绝 Chromium Session Storage / Back-Forward 缓存写入 `userData`；
     - 在 **MyGo** 中：核查 [`internal/darwin/session.go#L35-L53`](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/internal/darwin/session.go#L35-L53) 与 [`window.go#L258`](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/window.go#L258) 可知，macOS 14+ 默认 `Session` 会调用持久化 `WKWebsiteDataStore.dataStoreForIdentifier:` 写磁盘（`~/Library/WebKit/...`），且设置 `StateKey` 会在退出时写 `window-state.json`。因此**必须显式传入 `Page: mygo.PageOptions{ Session: mygo.NewEphemeralSession() }`（底层走 `nonPersistentDataStore`），不设 `StateKey`、不保存 `Page.SessionState`**，且仅向 `ReferenceWindow` 单播卡片数据（`Event.Emit(refWin, ...)`，不向持久化窗口 `Broadcast`）。

---

#### 专项三：工程成本（逐模块保留/适配/重写清单、三阶段增量人日与 Win/Linux 代价）

##### A. 按文件与模块的代码复用及改造核查表

| 现有文件 / 规划模块 | 规模 | 路线 A2：Electron 优化版 | 路线 B1：MyGo + WebView + React (+ Go Core) | 路线 C1：MyGo + Go GPU 自绘 UI |
| --- | --- | --- | --- | --- |
| `entrypoints/*`, `src/main/*`, `src/render/content/*`, `src/render/popup/*` | 扩展端全量 | **100% 保留** | **100% 保留**（Chrome 扩展无法用 Go 替代） | **100% 保留**（且后续扩展工作台仍需继续写 React） |
| `src/shared/search.ts`（检索/外链分级/月份/过期足迹剥离） | 842 行 | **100% 保留**（桌面 Core Worker 直接 import 同一文件） | **双份维护**：扩展单端 `EXT_IDB` 保留 TS 原件；Phase 2 起桌面 `store.searchPartition` **须在 Go 重写并永久同步一套** | **双份维护**：扩展保留 TS，桌面全量用 Go 重写 |
| `src/render/ui/{QuickPaletteView,ReferenceCardView,DesktopWorkbenchView,Icons}.tsx` | 1,304 行 | **100% 保留** | **98% 保留**（视图零改动） | **0% 复用（全量重写）**：须用 Go `mygo/ui` + `style` 重写三套视图，且扩展端还得留着 React 版 |
| `src/render/ui/ui02.css` | 536 行 | **100% 保留** | **轻量适配**（4 处 `-webkit-app-region` 补 `--app-region: drag / no-drag`，核验 Safari/WebKit 细节） | **0% 复用（全量重写为 Go `s.Of(...)` 令牌）** |
| `desktop/renderer/main.tsx` & `desktop/shared-ipc.ts` | 158 行 | **100% 保留** | **适配**（用 `mygo generate` 生成的 TS 客户端与 `events` 封装实现 `XHelperDesktopBridge` 接口） | **废弃重写** |
| `desktop/main/{index,window-coordinator,preferences,security}.ts` & `preload/index.ts` | 876 行 | **保留 + 微调 30 行**（`refWin.destroy()`、`focusable: false`、内存 `partition`、可选空闲回收） | **100% 用 Go 重写**（窗口协调、同层级防遮挡补丁、托盘菜单、Carbon 热键、原子偏好、导航/外链安全守卫） | **100% 用 Go 重写** |
| `desktop/build.mjs` & 工具链 | 56 行 | **保留 + 改 3 行**（加 `minify: true` 与 `NODE_ENV="production"`） | **重写构建链**（引入 Go `1.27.3`、`mygo.config.ts` / `embed.FS`、额外管理 `libSqlitecore.dylib`） | **重写构建链**（Go `1.27.3` + `mygo_nowebview` 构建标签） |
| Phase 2–5 `Local Core`（`core.sqlite`、迁移状态机、档案导入、提醒调度、媒体 `ref_count`） | 待建核心 | **单一 TS 实现**（`node:sqlite` + `worker_threads`，与 `ExtensionIdbProvider` 共用 TS 领域模型与 Vitest 用例） | **Go 重写 Core + 跨语言契约双测**（Go 侧实现 SQLite/迁移/导入/调度，领域纯函数与扩展 TS 双端对齐测试） | 同左（Go 重写 Core + 双端对齐测试） |
| `tests/desktop-core.test.ts`, `tests/search-ui.test.tsx`, `tests/desktop-e2e.mjs` | 593 行 | **100% 保留** | 组件单测保留；宿主单测改 `go test`；**`desktop-e2e.mjs` 驱动层须重写**（Playwright `_electron` 无法连 `WKWebView`，需做测试专用 `automation` 构建桩） | **桌面测试 100% 重写**（改用 `mygo/ui` `apptest` 选择器，失掉与扩展共用的 DOM 测试） |

##### B. 三阶段增量工程人日估算（基准：1 名熟悉 TS/React、具备基础 Go 能力的独立开发者，macOS 优先）

| 阶段里程碑 | 路线 A2：Electron 优化版 | 路线 B1：MyGo + WebView + React (+ Go Core) | 路线 C1：MyGo + Go GPU 自绘 UI | 核心估算假设 |
| --- | --- | --- | --- | --- |
| **1. 验证原型**<br/>（跑通 macOS 真机三窗全屏焦点必测 1–5 + 资源基线） | **0.5–1.0 人日**<br/>（改 30 行优化项 + 跑真机 20 轮计时记表） | **2.0–3.0 人日**<br/>（配 Go 1.27.3、搭三窗协调/遮挡处理/托盘/热键/CSS 拖拽 + 跑真机 20 轮对照） | **5.0–7.0 人日**<br/>（先学会 `mygo 1.0-beta` 新信号 UI，手写搜索窗/参考卡/中文输入与三窗协调再测） | 假定不申请 Accessibility 权限，遇到同层级遮挡在应用层绕过、不深改 MyGo 框架底层。 |
| **2. 恢复现有 Phase 1 全部功能与自动化回归** | **0 人日**（已完成并通过 `pnpm check` + `test:desktop`） | **+3.0–4.5 人日**<br/>（补全 15 项窄桥接、原子偏好、协议/导航安全拦截、重写 `go test` 与 WebView 自动化 E2E） | **+10.0–15.0 人日**<br/>（1:1 重写工作台/浮窗/参考卡双主题 UI-02 视觉、四级回车子菜单、分区门禁与 `apptest`） | 假定不出现必须像 Alma 那样 fork 修补 MyGo Core Text / 布局引擎的底层渲染 Bug。 |
| **3. 正式发版增量（含 Phase 2 共享 Core 双语税、签名公证、更新、Host 安装与升级）** | **基线 0 增量**<br/>（按 [MILESTONES.md](../planning/MILESTONES.md) 原计划执行，另加 ~0.5d 编一个 150 行无状态 `xh-native-host` 转发小二进制） | **+4.5–7.5 人日**<br/>（Phase 2–4 检索/过期剥离/档案解析在 Go 与 TS 双份实现与对齐测试 `+3~5d`；`mygo build` 签 `libSqlitecore.dylib` + `xh-native-host`、更新源与 beta 框架跟进 `+1.5~2.5d`） | **+8.0–13.0 人日**<br/>（在 B1 基础上，后续 Phase 3–5 每新增一个工作台/回顾/洞察界面都要在扩展 React 与桌面 Go 各写一遍） | 假定已有 Apple Developer ID 证书；**注意：MyGo 处于 `v1.0.0-beta.16` 高频变动期，一年内跟进 `1.0` 正式版破坏性变更需预留额外缓冲**。 |
| **macOS 首年累计增量代价（相对现行计划）** | **+0.5–1.5 人日** | **+9.5–15.0 人日**（外加长期双语同步心智负担） | **+23.0–35.0+ 人日**（单人不可承受） | — |

##### C. Windows 与 Linux 后续跨平台扩展代价单列

| 平台 | 路线 A2：Electron 优化版 | 路线 B1：MyGo + 系统 WebView + React | 路线 C1：MyGo + Go GPU 自绘 UI |
| --- | --- | --- | --- |
| **Windows (10/11)** | **低（~2–3d）**：自带固定版本 Chromium，零系统 WebView 版本分裂；NSIS/MSI、Authenticode 签名及注册表 `NativeMessagingHosts` 路径成熟；注意 Windows 无 macOS 式非激活可输入 `NSPanel`，需在隐藏浮窗前记录前台 `HWND` 或依赖系统 Z 序回退。 | **中（~3.5–5d）**：依赖系统 `WebView2` 运行时；核查 MyGo [`window.go#L116-L123`](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/window.go#L116-L123) 注释可见，Windows 下配置 `ConsumeActivationClick` 会禁用非激活 `WebView2` 子控件导致悬停滚轮受限；且 `Panel: true` 只出现在当前虚拟桌面（[`docs/windows.md#L755`](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/docs/windows.md#L755)）；另需一并签名 `Sqlitecore.dll` 与 `xh-native-host.exe`。 | **中高（~4–6d）**：D3D11 渲染免除了 WebView2 差异，但自绘字体回退（雅黑/Emoji）与 IME 候选框位置需在 Windows 实机逐一校准。 |
| **Linux (X11 / Wayland)** | **中（~2.5–4d）**：渲染引擎 100% 一致；Wayland 下全局快捷键与浮动窗口置顶同样受合成器协议限制（GNOME/KDE 行为不一），需引导桌面级快捷键或 XWayland。 | **高（~5–7d）**：**系统依赖门槛陡增**——MyGo `1.0-beta` 强制要求 **GTK `4.14+` 与 `libwebkitgtk-6.0-4`**（老 LTS 发行版仓库可能缺失），且 Wayland 下 `Panel: true` 浮层置顶依赖额外安装 `libgtk-layer-shell.so.0`（**GNOME Wayland 不支持 layer-shell，浮窗退化为普通窗口无法强制置顶全屏应用**，见 [`docs/windows.md#L758-L768`](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/docs/windows.md#L758-L768)），全局快捷键走 XDG Portal 会弹出系统授权框且允许用户改写键位；加上 WebKitGTK 与 macOS WebKit 版本差异，CSS/字体排障成本最高。 | **中高（~4–6d）**：免装 `webkitgtk-6.0`，但强制依赖 GTK `4.14+` 与 Vulkan 驱动（无 GPU 回退 Cairo），Wayland `gtk-layer-shell`（GNOME 不支持）与 XDG Portal 快捷键限制与 B1 完全相同。 |

---

#### 专项四：决策时机、对 Phase 2 闭环的影响、最强反对理由与回退成本

1. **四选一明确裁决**：在「现在切 / 先做小实验 / 以后再切 / 继续 Electron」四个选项中，我选择 **「继续 Electron（立即执行 0.5 人日生命周期与生产压缩优化，直接跑现有 Electron 真机验收并推进 Phase 2）」**；将「做 MyGo 小实验」严格降级为**仅当 Electron 真机焦点或优化后内存验收失败时才触发的应急预案**，并将「为缩减安装包体积而评估轻量 WebView 宿主」留作 **Phase 5 核心价值跑通后的低成本可选项**。
2. **对 Phase 2 首个跨端闭环（`T-B2-02`）的影响**：
   - 按 [MILESTONES.md](../planning/MILESTONES.md)，Phase 2 的头号交付物是不依赖 `G1` 门禁的 **`T-P2-00 → T-B2-01a/b/c → T-B2-02`（首次跑通“网页存一条收藏 → 彻底退 Chrome → 全屏 VS Code 找回并标已读”）**。
   - **继续 Electron**：明天跑完真机必测 1–5 后立刻进入 `T-P2-00` 与 `node:sqlite` Worker 开发，**0 天延期**，`src/shared/search.ts` 与契约校验在扩展和桌面 Core 之间 100% 共享。
   - **若现在切 MyGo（或先花 2 天做双端对照实验再切）**：算上双端 20+20 轮对照、Go 宿主全套安全/协调/偏好重写、双浮窗同层级遮挡绕过、WebView 自动化重搭以及 Go 侧 SQLite Core 开发，`T-B2-02` 首个真实闭环至少推迟 **1.5–2.5 周**。
3. **最强反对理由（Steelman Counter-Argument）及我的回应**：
   - *最强反对理由*：「现在 `desktop/` 只有 ~1,090 行胶水代码，`T-B2-01b` 的 `node:sqlite` Worker 一行都还没写！现在换 MyGo + Go Core 沉没成本几乎为零；一旦等 Phase 2–5 用 TypeScript 写完几千行 `node:sqlite` 迁移状态机、媒体引用计数和提醒调度器，以后嫌 Electron 100 MB 安装包太大想换就再也换不动了。」
   - *正面回应*：
     第一，这个理由**混淆了“重写窗口胶水的成本”和“双语维护领域逻辑的永久税”**。即使今天一行 `node:sqlite` 都没写，你今天换成 Go Core，**也省不掉扩展端 `ExtensionIdbProvider` 的一分钱工作量**——因为纯扩展模式（`EXT_IDB`）依然逼着你用 TypeScript 把检索、归一化、7 天过期剥离、时间轴解析写一遍！今天切 Go Core 不是“少移植一次”，而是**从 Phase 2 第一天起就把单人项目拖进 TS + Go 双份实现同一套业务规则的泥潭**。
     第二，真正决定未来好不好换窗口壳的是**架构接缝（Seam）**，而不是今天抢着绑定一个刚诞生 3 个月、还在 `beta.16` 剧烈演进的新框架。当前代码已经抽出了极干净的两道接缝：主进程窗口抽象 `WindowPort`（`desktop/main/window-coordinator.ts#L4-L15`）与前端窄桥 `XHelperDesktopBridge`（`desktop/shared-ipc.ts#L29-L46`）。哪怕 1 年后真有强烈诉求把安装包从 100 MB 压到 15 MB，届时 MyGo（或 Tauri v2）早已发布稳定正式版，只替换外壳也很从容。
4. **回退成本对比**：
   - 继续 Electron：零迁移风险；若明天真机 `必测 1` 发现 Electron `NSPanel` 焦点硬伤，0.5 天内即可拿隔离目录起一个最小 MyGo `Panel` 验证，零沉没损失。
   - 现在切 MyGo + Go Core：一旦到 Phase 3/4 撞上 `WKWebView` / `WebKitGTK` 兼容性、双 Panel 层级遮挡或 `beta` 框架升级破坏性 Bug 再回退 Electron，届时已写好的数千行 Go Core 逻辑与测试将全部报废重回 TS，回退损失高达 **8–12 人日**。

---

### 1.6 第一轮锁定初判摘要（读 对照评估报告前已固化）

- **第一轮结论**：**保留并微调 Electron + React + Node 22 `node:sqlite` Worker，不在 Phase 2 前切 MyGo，也不前置安排双框架对称竞速实验。**
- **第一轮置信度**：**88%**。

---

## 2. 第二轮交叉复核：审计 MyGo 对照评估报告与 `x-helper-mygo-check.zip`

进入第二轮后，我完整审阅了 [MyGo 对照评估报告](./x-helper-mygo-evaluation-2026-12-26.md)，并在隔离目录解包核查了 `x-helper-mygo-check.zip` 的全部 15 个源码文件（`run.sh`、`main.go`、`db/main.go`、`measure/{main.go,sample.go,electron.cjs,preload.cjs}`、`ui/{index.html,bridge.js}`）及原始数据 `results.csv`。

### 2.1 实验公平性与性能基准方法学审计

对照评估报告中没有只拿 Go 主进程数字忽悠人，而是引入了 `egoist/mygo/internal/idlemem/mem_darwin.go` 把 WebKit 辅助进程一并纳入 `ri_phys_footprint` 统计，这一点非常诚实且专业。**但逐行审计其测试源码后，该基准比较仍存在 6 项关键方法学偏差与外推禁区：**

1. **构建模式严重不对称，且双方均加载了未压缩的开发版 React 巨型包**：
   - 在 `run.sh:31` 中，MyGo 测试程序使用了生产级裁剪编译参数 `go build -trimpath -ldflags='-s -w'`；而 Electron 直接用 `node_modules/electron/dist/Electron.app` 未封装开发态二进制裸跑 `electron.cjs`。
   - 更关键的是，双方加载的 `renderer.js`（SHA-256 `32700f1a...`）是当前 `desktop/build.mjs` 未开压缩与 `NODE_ENV="production"` 打出的 **`1,337,434 B`（`1.28 MiB`）React 19 开发调试包**（含 `<StrictMode>` 开发态双渲染开销），而非隔离实测仅 **`281,134 B`（`274.5 KiB`）** 的生产包。1.28 MiB JS 在 V8（Chromium Renderer）与 JavaScriptCore（`WebKit.WebContent`）中都会放大解析编译堆内存，且 V8 JIT/AST 对大体积开发包的内存放大更明显。
2. **全程 `Hidden: true` / `show: false` 从未显示窗口，漏计了真实显示后的 GPU 纹理与合成器表面开销**：
   - 核查 `measure/main.go:50`（`Hidden: true`）与 `measure/electron.cjs:24`（`show: false`）并在第 15 行断言 `!win.isVisible()` 可知：**两边的搜索浮窗从创建到退出的整个生命周期内一次都没有显示到屏幕上！**
   - 在 macOS 上，从未 `orderFront` 显示过的隐藏 `NSPanel` 不会分配完整的 `@2x` Retina 窗口后备缓冲（WindowServer backing store）、圆角阴影图层与 `IOSurface` 交换链；而用户真实使用中只要按过一次 `⌥⇧Space` 再 `Hide()`，WebKit 的 `WebContent` 与 `GPU` 进程就会驻留已栅格化的图层缓存。因此「从未显示过的隐藏窗内存」绝不能代表「日常唤起过再收起后的常驻内存」。
3. **空壳工作负载（未加载 SQLite 动态库、Socket 服务、菜单栏与多窗口）**：
   - `measure/main.go` 仅把 `state.json` 作为静态字符串 `//go:embed` 进内存，**根本没有导入和打开 `db/main.go` 里的 `mygo/plugins/sqlite`（即未加载 `libSqlitecore.dylib` 动态库与 SQLite 页缓存）**，也没有创建菜单栏 `Tray`、全局快捷键和 `core.sock` 服务端；而 Electron 二进制本身已静态内含 `node:sqlite` 底层 `libsqlite3` 代码段。
4. **辅助进程归属采用环境快照差分启发式（`mem_darwin.go:39-63`）**：
   - MyGo 侧通过记录启动前全系统的 `/com.apple.WebKit.*` PID 集合 `before()`，再筛选启动后新增且 `responsibility_get_pid_responsible_for_pid(p) == responsibleFor(self)` 的 WebKit XPC 进程。当 `./stats` 由终端脚本启动时，`responsibleFor(self)` 实际指向外层宿主终端/守护进程而非独立打包 `.app`——若采样 5 秒窗口内同一宿主下有其他 WebView 活动就会串账。本次 `results.csv` 三轮 `count` 稳定为 `4`（1 主进程 + `WebContent` + `Networking` + `GPU`），说明当次环境干净、归属基本准确，但在方法学上不如打包独立 `.app` 严谨。
5. **采样时点过早（`5 秒` vs 规范要求的 `10 分钟`）且样本量极小（3 轮固定顺序）**：
   - `measure/sample.go:14` 在 `DOMContentLoaded` 模拟回车后仅 `time.Sleep(5 * time.Second)` 即采样退出（共 `3` 轮，固定先 MyGo 后 Electron），此时进程尚处冷启动刚结束的高水位，尚未经历 V8 / WebKit 空闲 GC 紧缩，也不涵盖空闲释放渲染进程策略，无法对照 [PRIVACY-AND-METRICS.md §4.2](../planning/PRIVACY-AND-METRICS.md#42-桌面常驻资源占用与响应延迟测量基线表实测前均为试验参考值) 的「关窗静置 10 分钟」指标。
6. **`ri_phys_footprint`（MiB）与 `RSS`（MB）的物理口径差异**：
   - 对照探针采集的是 `rusage_info_v2.ri_phys_footprint`（以 `1024²` MiB 计，与 macOS 活动监视器“内存”列同源，**只计进程独占脏页、压缩页与 IOSurface，剔除了跨进程共享的只读系统/框架代码页**）；而规划表 §4.2 写的是 `ps` RSS `< 120 MB`（`RSS` 会把每个子进程映射的共享动态库重复计入，多进程相加会严重虚高）。评估真实物理内存压力时 **`phys_footprint` 比累加 `RSS` 更科学**，但不能把两套不同口径的数字直接混比（建议后续在 §4.2 统一增列 `phys_footprint` 为 macOS 权威口径）。

#### 数据效力裁定：哪些数字可用，哪些绝不可外推？
- **可用于支撑选型的有效事实**：① **打破了“换 MyGo WebView 就能省掉浏览器引擎进程”的幻想**——实测证实 MyGo + WKWebView 照样是 **4 个进程**，其中 3 个 WebKit 辅助进程吃掉了 `53.74 MiB`（占总内存 `62%`）；② **量化了单搜索窗常驻的真实差价量级**：即便在 Electron 吃亏（未开 JS 压缩、开发态二进制、未做空闲销毁）的条件下，Electron 全进程总 `phys_footprint` 也只有 **`123.35 MiB`**（主进程仅 **`40.53 MiB`**），MyGo 仅少 **`36.64 MiB`（29.7%）**——属于「锦上添花的几十兆差距」，绝非「几百兆拖垮机器的架构危机」。
- **绝不可外推的禁区**：不能把 `29.7%` 外推为正式版（含 SQLite、多窗显隐后、生产压缩包及空闲销毁渲染进程后）的节省比例；也不能据此推断热唤起延迟或 Windows/Linux 内存表现。

---

### 2.2 三项孤立探针究竟证明了什么、没证明什么？

| 隔离探针 | 实际证明了什么（已证实边界） | **没有直接证据的关键空白（不可越界采信）** |
| --- | --- | --- |
| **`xh-probe` + `bridge.js`**<br/>（3 个隐藏 WKWebView 加载现有 bundle + 模拟输入） | 1. 现有 React 19 UI 组件与 `ui02.css` 在 macOS 27.3 `WKWebView` + 严苛 CSP 下可无报错挂载渲染；<br/>2. `mygo://localhost` 自定义协议与 Go 绑定 JSON 字符串往返通畅；<br/>3. 实锤 `WKWebView` 不支持 `-webkit-app-region: drag`。 | 1. **零真实窗口显示与零焦点切换证据**：全程 `Hidden: true`，未调 `Show()` / `ShowInactive()`，**完全未测从全屏 VS Code 唤起并粘回编辑器原光标行**，也未测同层级 `3` 的两窗遮挡；<br/>2. **零真实中文输入法证据**：`new KeyboardEvent('keydown', { key: 'Enter', isComposing: true })` 只是在 JS 内重测了一遍 Vitest 早已测过的 React `if (isComposing)` 分支，完全未测 macOS 原生拼音候选框与 `WKWebView` / MyGo `bridge.js` 的真实按键时序；<br/>3. **零真实剪贴板证据**：`Probe.Copy` 只是把字符串原样返回给前端，未写 `NSPasteboard`。 |
| **`db-probe`**<br/>（独立 CLI 调 `mygo/plugins/sqlite`） | MyGo 预编译的 Zig SQLite 动态库（`libSqlitecore.dylib`，SQLite `3.53.4`）在 macOS arm64 可正常开启 `WAL`、`STRICT` 表、单连接事务回滚与 `FTS5 trigram` 子串匹配。 | 1. **零共享库排他单写主（`core.lock`）与多 Profile 并发证据**：既未测双 Chrome Profile 经 `xh-native-host` 并发写 `core.sock`，也未测写锁争用、断连未知状态对账与五点崩溃迁移恢复；<br/>2. **反而暴露出额外二进制供应链与签名依赖**：核查 MyGo 源码发现 `plugins/sqlite` 并非纯 Go，而是首次构建时从 GitHub Release 下载预编译 `libSqlitecore.dylib/.so/.dll`（[`mygo-plugin.json`](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/plugins/sqlite/internal/sqlitecore/mygo-plugin.json)）打入 `Contents/Resources/`。相比 Electron 45 单一官方二进制直接内置 `node:sqlite`，MyGo 方案多出一个第三方预编译动态库需纳入校验、签名与公证闭环。 |
| **正式打包、安装、权限与自动升级** | 无对应测试程序（未执行 `mygo build`）。 | **零直接证据**：未验证 `.app` 捆绑 `xh-native-host` + `libSqlitecore.dylib` 后的 Hardened Runtime 签名公证、未验证 `SMAppService` 开机自启、未验证 `mygo.Updater` 替换 `.app` 后 Chrome `NativeMessagingHosts/*.json` 绝对路径与扩展长连接的恢复行为。 |

---

### 2.3 对 对照评估报告的逐项对照与正面反驳（保留第一轮初判，不妥协求共识）

| 议题 | 对照评估观点 | 技术复核裁定 | 具体同意点或直接反驳依据 |
| --- | --- | --- | --- |
| **1. 底层平台坑点识别**（`--app-region`、双 Panel 同层级、`SingleInstanceLock` 无锁回退、`NewEphemeralSession`、默认受信桥接） | 逐一指出了上述 5 个源码级细节，并附了 `v1.0.0-beta.16` 源码行号。 | **完全同意** | 与我第一轮独立盲查 `egoist/mygo` 源码锁定的结论 100% 吻合，证据链扎实可靠。我在此基础上额外补充了两点源码盲区：① **Electron 与 MyGo 在 macOS 均调用非排他 `RegisterEventHotKey(..., 0)`，跨应用快捷键冲突可能同时触发两边而不报错**；② **现有 Electron `ReferenceWindow` 缺 `focusable: false` 同样需在真机加固**。 |
| **2. 是否走 Alma 的 Go GPU 原生自绘路线** | 认为全自绘需重写三套界面、IME 与键盘交互并增加共享搜索逻辑成本，现阶段不采用。 | **完全同意** | Alma 仓库里 **2.63 MB 的 `third_party/mygo.patch`**、1,286 项对齐清单以及至今仍捆绑 Node sidecar 的事实，彻底证伪了“单人轻量扩展伴侣该学 Alma 搞 GPU 自绘”的想法。 |
| **3. 是否在 Phase 2 前花 1–2 个工程日先做 MyGo + WKWebView 对照实验，且达标后倾向切 MyGo** | **建议先花 1–2 天做 MyGo 对照原型；若两边都能回全屏编辑器且常驻有明显收益，倾向切到 MyGo 并用 Go 实现 Core。** | **直接反驳（不同意！）** | **这是 对照评估报告最大的战略误判，收益账与长期维护账算反了：** <br/>① **它自己的实测数据恰恰证伪了切换必要性**：Electron 主进程仅 `40.53 MiB`（全进程含未压缩 1.28 MiB 开发包也才 `123.35 MiB`），早已满足 `< 120 MB` 目标，换 MyGo 撑死只省 `~25–37 MiB` 内存（在 16GB+ Mac 上不到 `0.25%`）；<br/>② **严重低估了 Go Core 带来的双语领域逻辑撕裂税**：Astra 提议“实现 Go Core 取代 `worker_threads + node:sqlite`”，却忽略了扩展单端 `EXT_IDB` 模式仍必须用 TypeScript 执行完全相同的 `store.searchPartition`、`owner/repo` 归一化、中文月份解析、7 天足迹剥离、原创六分类与官方档案解析！为了省 30 兆内存，让单人开发者未来一年在 TS 与 Go 两头双写双测全部核心领域逻辑，还要承受双 Panel 同层级遮挡退化、失去 Playwright `_electron` 真实窗口 E2E、绑定 3 个月龄 `beta.16` 框架，**工程性价比显著为负**；<br/>③ **实验顺序颠倒**：已有现成的 Electron 原型尚未跑真机必测 1–5，正确顺序是**先花半天把现有 Electron 优化并跑完真机验收——只要 Electron 过关就立刻进 Phase 2 交付业务闭环**，绝不该在 Electron 没出问题前先花几天搭第二个框架陪跑。 |
| **4. 最终判定是否改变？** | — | **维持第一轮初判（不改判），置信度从 `88%` 提升至 `93%`** | 对照实测提供的 `ri_phys_footprint` 实测数据（证实 `MyGo + WKWebView` 同样有 4 个进程占 `86.71 MiB`，与 Electron 仅差 `36.64 MiB`）消除了第一轮唯一未实测的“WKWebView 究竟比 Chromium 省多少物理内存”的不确定性，进一步夯实了保留并优化 Electron 的结论。 |

---

## 3. 最少需要补做的实验清单与「明天只有 1 个工程日」行动方案

遵循「不跑无决策价值的冗余实验」原则，在进入 Phase 2 真实数据开发前，**最少只需按序执行以下 2 项必做实验 + 1 项仅在失败时触发的条件替补实验**：

### 实验 1（P0 · 首要必做）：现有 Electron 原型三窗共存 + 全屏 Space 焦点归还真机验收（对应 `必测 1 & 2`）

- **前置微调（实验开始前，约 1.5 小时，仅在正式获批开工后改代码）**：
  1. `desktop/build.mjs`：为 `renderer.js` 开启 `minify: true` 与 `define: { 'process.env.NODE_ENV': '"production"' }`；
  2. `desktop/main/index.ts` & `desktop/main/window-coordinator.ts`：给 `ReferenceWindow` 增加内存会话 `partition: 'xh-ephemeral-ref'` 与不抢焦保护（验证 `focusable: false` 下按钮点击可用且永不夺取 `keyWindow`），并将 `closeReferenceCard` 中的 `refWin.hide()` 改为 `refWin.destroy()`。
- **执行步骤（需真机人工桌面交互，不接管用户真实 X 账号，彻底退出 Chrome）**：
  1. 在普通桌面 Space 1 打开 X-Helper `WorkbenchWindow`，点置顶一张虚构样本参考卡（`ReferenceWindow` 弹出）；同时在 Space 1 打开普通窗口文本编辑器（预置标记 `LINE_NORMAL_A`），在独立全屏 Space 2 打开 VS Code（将光标停在预置标记 `LINE_FULLSCREEN_B:` 末尾）；
  2. 在全屏 Space 2 的 VS Code 中连续做 **10 轮**（分开记录第 1 轮冷首唤与第 2–10 轮热唤）：按 `⌥⇧Space` → 测试中文拼音输入选词回车不误提交 → 输入 `https://github.com/oven-sh/bun/issues/42` → 按 `Enter` 收起浮窗 → **不碰鼠标触控板，直接按 `⌘V`**；随后再测 `Esc` 三段收起后直接敲字符、浮窗展开时鼠标点参考卡「复制代码片段」按钮后回 VS Code 按 `⌘V`、以及鼠标点击外部窗口收起；
  3. 切回普通桌面 Space 1 的编辑器同样做 **10 轮**逐轮记表。
- **通过标准（Pass）**：
  - 全屏与普通各 10 轮中，**`>= 19/20` 轮（其中全屏 Space 必须 `10/10` 轮）**不发生自动切回 Space 1 工作台、`ReferenceWindow` 全程可见未被隐藏且**从未遮挡 `PaletteWindow`**、按 `⌘V` 精确粘贴到 `LINE_FULLSCREEN_B:` 原光标行、中文选词零吞字误提交；关闭参考卡并退出后 `userData` 零帖文残留。
- **停止 / 阻断条件（Stop）**：
  - 出现任一轮切回普通桌面 Space 1、或 `PaletteWindow` 收起后键盘焦点卡在 `ReferenceWindow`/丢失导致 `⌘V` 无法粘入 VS Code（且经调整 `focusable: false` / 焦点退还顺序在 **0.5 人日内仍无法稳定 `10/10`**），立即停止在 Electron 上硬耗（绝不申请 macOS 辅助功能权限强拉焦点）。
- **结果如何改变选择**：
  - **通过** → 直接进入 **实验 2**，**跳过 MyGo 实验**；
  - **未通过** → 立即触发 **条件实验 3（MyGo 最小焦点替补实验）**。

---

### 实验 2（P0 · 必做）：优化后 Electron 菜单栏三态物理内存（`phys_footprint` / `RSS`）与热唤起 P50/P95 基线实测（对应 `必测 5`）

- **执行步骤**：
  1. 使用生产压缩版 `desktop/dist` 启动 Electron（菜单栏常驻），在真机依次测量三个真实生命周期状态点的全进程 `ri_phys_footprint`、主进程 `RSS` 与空闲 CPU：① **刚开过工作台 + 参考卡 + 搜索窗后关闭工作台与参考卡（仅保留预热隐藏搜索窗）静置 10 分钟**；② **连预热搜索窗也在空闲超时后 `destroy()`（0 渲染进程纯主进程驻留）静置 10 分钟**；③ **20 次连续 `⌥⇧Space` 热唤起（及 0 渲染进程下的按需首唤）至 `<input>` `activeElement` 回执的原始耗时序列（计算 P50 与 P95）**。
- **通过标准（Pass）**：
  - 状态 ① 全进程合计 `phys_footprint <= 120 MiB`（或状态 ② 0 渲染进程下 `<= 70 MiB` 且按需重建唤起 P95 `<= 150 ms`），热唤起获焦 P95 **`< 120 ms`**，静置空闲 CPU **`< 0.5%`**。
- **停止条件（Stop）**：
  - 即使销毁全部可见渲染进程（状态 ②），10 分钟静置 `phys_footprint` 仍 `> 200 MiB` 或热唤起 P95 `> 150 ms`。
- **结果如何改变选择**：
  - **通过** → **正式锁定 ADR-005 / ADR-009 现行 Electron + TS `node:sqlite` Worker 路线，次日直接开工 Phase 2 `T-P2-00` 与 `T-B2-01a/b`！**
  - **未通过** → 触发 **条件实验 3** 实测 MyGo 在同等已显示再隐藏状态下的真实差值。

---

### 实验 3（仅当实验 1 或实验 2 失败时触发）：MyGo `v1.0.0-beta.16 + WKWebView` 最小三窗焦点与同层级遮挡验证

- **执行步骤（限时 1.0–1.5 人日硬上限）**：
  1. 在临时目录基于 对照探针 `xh-probe` 补齐真实 `Show()` / `ShowInactive()`（参考卡设 `DisableFocus: true` + `NewEphemeralSession()`，`ui02.css` 临时加 `--app-region: drag`）与 Carbon `Alt+Shift+Space` 注册；
  2. 重点压测两件事：① 与实验 1 完全相同的 **全屏 VS Code + Space 1 工作台 + 置顶参考卡 10 轮 `Enter` 后 `⌘V` 粘回原光标**；② **两窗重叠遮挡测试**——将 `ReferenceWindow` 拖到屏幕偏中与 `PaletteWindow` 区域重叠，在 `PaletteWindow` 内点样本“置顶到参考窗”触发 `ReferenceWindow.ShowInactive()`，检查参考卡是否盖住搜索输入框。
- **通过标准（Pass）**：
  - 全屏 10/10 轮精确粘回原光标、解决了实验 1 中 Electron 未能解决的焦点缺陷、两窗重叠不遮挡搜索输入、且真实显隐后 10 分钟静置 `phys_footprint` 比优化后 Electron 至少低 **`50 MiB` 以上**。
- **停止条件（Stop）**：
  - 若 MyGo 在全屏焦点归还上同样失败、或同层级遮挡/中文拼音输入法选词出现退化、或 1.5 人日内无法在不 patch MyGo 源码的前提下调通，立即终止并放弃切换。
- **结果如何改变选择**：
  - **唯有当 Electron 在实验 1/2 失败且 MyGo 在实验 3 全项通过时**，才值得修订 ADR-005 切换到 `MyGo + WKWebView + React`（即便届时切换窗口壳，仍应优先评估仅把无状态壳放 Go、避免在扩展与桌面双写复杂检索规则的边界）。

---

### 若明天只能投入 1 个工程日，我会先测什么？

**我会把这 1 个工程日 100% 投入「实验 1 + 实验 2」（在现有 Electron 原型上做完 3 处小优化并完成 macOS 真机三窗全屏焦点 20 轮实测与 10 分钟内存/P95 延迟基线），一分钟都不会分给安装 Go 1.27.3 或写 MyGo 对比壳。**

具体单日排期：
- **上午前 2 小时**：为现有 Electron 补齐生产压缩构建（`274.5 KiB` bundle）、`ReferenceWindow` 关卡 `destroy()` + 内存 `partition` + `focusable: false` 防抢焦，并把 `window-coordinator.ts` 的热唤起耗时补上原始数组导出以直算 P95；
- **上午后 2 小时（最核心生死线）**：彻底退出 Chrome，在 macOS 真机布置「Space 1 工作台 + 置顶参考卡 + 全屏 Space 2 VS Code」，亲手跑完 **10 轮全屏 + 10 轮普通窗口** 的 `⌥⇧Space → 拼音/仓库检索 → Enter → ⌘V 粘回原光标行` 及参考卡按钮点击测试，如实产出 20 轮成败明细表；
- **下午 2–3 小时**：跑完真机快捷键冲突核验（`必测 4`）与 10 分钟静置 `phys_footprint` / `RSS` / 热唤起 P95 基线表（`必测 5`），核验 `userData` 零参考卡文本残留（`必测 3`）；
- **当天结束前即可拿到确定性结论**：大概率当天就能一次性完成 Phase 1 桌面端全部真机验收闭环，后天零返工直奔 Phase 2 共享 SQLite Core！

---

## 4. 平台规范与固定版本源码核验索引（核验日期：2026-12-26）

| 事实条目 | 权威来源 / 固定版本源码链接 | 版本 / Commit | 状态 |
| --- | --- | --- | --- |
| MyGo 要求 Go `1.27.3`、创建于 2026-09-26、当前处于 `1.0.0-beta` 信号重写期 | [`egoist/mygo/go.mod`](https://github.com/egoist/mygo/blob/404fed79f51484b245b4f213f147dd1973a9d3ee/go.mod) · [`introducing-mygo-1-0-beta.zh.md`](https://github.com/egoist/mygo/blob/404fed79f51484b245b4f213f147dd1973a9d3ee/website/blog/introducing-mygo-1-0-beta.zh.md) | `v1.0.0-beta.16` (`0ead0c07` / `404fed79`) | 已核实 |
| Alma 基于旧版 `mygo v0.7.4` 自绘，携带 `2.63 MB` `third_party/mygo.patch`、1,286 项对齐清单，且安装包仍捆绑 Node.js `alma-server` sidecar | [`yetone/alma/README.md`](https://github.com/yetone/alma/blob/4b87b989214b4188ba57dc8e6aab3561c23be915/README.md) · [`desktop-native/go.mod`](https://github.com/yetone/alma/blob/4b87b989214b4188ba57dc8e6aab3561c23be915/desktop-native/go.mod) · [`PACKAGING.md`](https://github.com/yetone/alma/blob/4b87b989214b4188ba57dc8e6aab3561c23be915/desktop-native/PACKAGING.md) · [`ALIGNMENT-BACKLOG.md`](https://github.com/yetone/alma/blob/4b87b989214b4188ba57dc8e6aab3561c23be915/desktop-native/ALIGNMENT-BACKLOG.md) | `yetone/alma@4b87b989` | 已核实 |
| MyGo macOS `Panel: true` 使用 `NSWindowStyleMaskNonactivatingPanel` + `CanJoinAllSpaces \| FullScreenAuxiliary` + `takeKeyWithoutActivating`，但所有置顶窗共用 `nsFloatingWindowLevel = 3` | [`internal/darwin/window.go#L266-L341`](https://github.com/egoist/mygo/blob/404fed79f51484b245b4f213f147dd1973a9d3ee/internal/darwin/window.go#L266-L341) · [`internal/darwin/child_window.go#L244-L254`](https://github.com/egoist/mygo/blob/404fed79f51484b245b4f213f147dd1973a9d3ee/internal/darwin/child_window.go#L244-L254) | `egoist/mygo@404fed79` | 已核实（两窗遮挡与全屏粘回待真机测） |
| Electron `BrowserWindow` `type: 'panel'` 同样走非激活 `NSPanel`，且 `setAlwaysOnTop(true, level)` 支持区分 `'pop-up-menu'` 与 `'floating'` 层级 | [Electron `BrowserWindow` 官方文档](https://www.electronjs.org/docs/latest/api/browser-window) · `desktop/main/index.ts#L76-L143` | `electron@45.7.0` | API 已核实（全屏焦点待真机测） |
| macOS `WKWebView` 下 `-webkit-app-region: drag` 不受支持，MyGo 桥接依赖 `--app-region: drag` | [`internal/bridge/bridge.js#L4`](https://github.com/egoist/mygo/blob/404fed79f51484b245b4f213f147dd1973a9d3ee/internal/bridge/bridge.js#L4) · [`window.go#L125-L127`](https://github.com/egoist/mygo/blob/404fed79f51484b245b4f213f147dd1973a9d3ee/window.go#L125-L127) | `egoist/mygo@404fed79` | 源码与本机实测已核实 |
| MyGo 与 Chromium/Electron 在 macOS 均使用 Carbon `RegisterEventHotKey(..., 0)`（非排他），跨应用重复注册同一热键时 macOS 可同时触发两边 | [`internal/darwin/hotkey.go#L93`](https://github.com/egoist/mygo/blob/404fed79f51484b245b4f213f147dd1973a9d3ee/internal/darwin/hotkey.go#L93) · [`docs/launchers.md#L127`](https://github.com/egoist/mygo/blob/404fed79f51484b245b4f213f147dd1973a9d3ee/docs/launchers.md#L127) · [Electron `globalShortcut`](https://www.electronjs.org/docs/latest/api/global-shortcut) | `egoist/mygo@404fed79` / `electron@45.7.0` | 源码已核实（外部冲突表现待真机测） |
| MyGo `RequestSingleInstanceLock` 在锁文件无法打开时返回 `true`（无锁继续运行），不可替代 `core.lock` | [`single_instance.go#L129-L134`](https://github.com/egoist/mygo/blob/404fed79f51484b245b4f213f147dd1973a9d3ee/single_instance.go#L129-L134) | `egoist/mygo@404fed79` | 已核实 |
| MyGo 默认 `Session` 在 macOS 14+ 持久化落盘；临时参考卡须显式使用 `NewEphemeralSession()`（`nonPersistentDataStore`）；受信页默认绑定 `mygo:window.*` | [`internal/darwin/session.go#L35-L53`](https://github.com/egoist/mygo/blob/404fed79f51484b245b4f213f147dd1973a9d3ee/internal/darwin/session.go#L35-L53) · [`ipc.go#L728-L746`](https://github.com/egoist/mygo/blob/404fed79f51484b245b4f213f147dd1973a9d3ee/ipc.go#L728-L746) | `egoist/mygo@404fed79` | 已核实 |
| MyGo `plugins/sqlite` 并非纯 Go，依赖下载预编译 Zig 动态库 `libSqlitecore.dylib/.so/.dll`；Node 22 原生内置 `node:sqlite` (`DatabaseSync`) | [`plugins/sqlite/internal/sqlitecore/mygo-plugin.json`](https://github.com/egoist/mygo/blob/404fed79f51484b245b4f213f147dd1973a9d3ee/plugins/sqlite/internal/sqlitecore/mygo-plugin.json) · [Node.js v22 `node:sqlite` 文档](https://nodejs.org/api/sqlite.html) | `egoist/mygo@404fed79` / Node `v22.22.1` | 已核实 |
| Linux 下 MyGo 1.0 要求 GTK `4.14+` / `WebKitGTK 6.0`，Wayland 置顶 Panel 依赖 `gtk-layer-shell`（GNOME Wayland 不支持），热键走 XDG Portal | [`docs/windows.md#L750-L768`](https://github.com/egoist/mygo/blob/404fed79f51484b245b4f213f147dd1973a9d3ee/docs/windows.md#L750-L768) · [`docs/native.md#L1041-L1058`](https://github.com/egoist/mygo/blob/404fed79f51484b245b4f213f147dd1973a9d3ee/docs/native.md#L1041-L1058) | `egoist/mygo@404fed79` | 文档已核实（Linux/Win 真机待测） |
| Chrome 105+ 活跃 `runtime.connectNative()` 会维持 MV3 Service Worker 不休眠，须由扩展空闲 60s 主动 `disconnect()` | [Chrome Extension SW Lifecycle #chrome-105](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle#chrome-105) | Chrome MV3 (2026-12) | 已核实 |
