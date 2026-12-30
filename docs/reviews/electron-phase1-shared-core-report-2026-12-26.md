# X-Helper Electron 主线工程加固、验收实测与 Phase 2 共享 Core 推进报告

> **历史评审**　文中路径、行号和测试结果对应 2026-12-26 的代码。查找现行实现时，请参阅[方案 C 新旧目录对照表](../planning/IMPLEMENTATION.md#从旧目录定位实现)。

- **执行日期**：2026-12-26
- **技术主线**：`Electron 45.7.0 + React 19.3 + TypeScript`（主进程承载 `LocalCoreService`，专用 `worker_threads` 线程运行内置 `node:sqlite`，WXT Chrome MV3 扩展保留 `EXT_IDB` 独立运行能力，薄 `xh-native-host` 仅做 `stdio <-> core.sock` 协议转发）
- **实测运行时版本（Electron 主进程与 Worker 内直接核验）**：
  - Electron：`45.7.0`
  - Electron 内置 Node.js：**`24.23.0`**（注：工作区宿主机命令行 `node -v` 为 `v22.22.1`，已在构建与测试中双重对齐，**零 `ELECTRON_RUN_AS_NODE` 依赖**）
  - Electron 内置 Chromium：`156.0.8078.129`
  - Electron 内置 `node:sqlite`（SQLite 引擎）：**`3.54.1`**（支持 `STRICT` 表、`WAL`、`PRAGMA locking_mode = EXCLUSIVE`、`SAVEPOINT` 与 `FTS5 trigram`）

---

## 1. 当前可端到端演示的闭环与搜索窗回收默认策略

### 1.1 当前已跑通的端到端能力
1. **Electron Phase 1 三窗加固与安全基线（`T-D1-01` / `T-D1-02` 自动化全绿）**：
   - 修复隐藏窗口 `activeElement === INPUT` 获焦计时假阳性：从快捷键/菜单入口单调时钟起计（早于 `ensurePaletteWindow`），渲染层同时校验 `document.visibilityState === 'visible'`、`document.hasFocus() === true` 及可编辑搜索 `<input>`，主进程同时核验 `sender`、`paletteInstanceId`、`wakeupNonce`、`win.isVisible()` 与 `win.isFocused()`；按触发源（`global_shortcut` / `tray_menu` / `workbench_ui` / `ipc_test`）与唤起形态（`cold_first` / `warm_hidden` / `rebuilt_after_destroy`）分桶记录样本、`P50`、`P95` 与失败分母（`timeout` / `cancelled` / `superseded`）。
   - `ReferenceWindow` 临时参考卡隔离：使用非持久内存分区 `xh-ephemeral-reference`、`focusable: false` + `showInactive()`、`close` 时立即清除内存引用并 `destroy()` 渲染进程；`buildScopedBootstrapState` 严格限制 **`activeReferenceCard` 仅发往 `ReferenceWindow` 自身**（`PaletteWindow` 与 `WorkbenchWindow` 恒收到 `null`），运行时随机 Canary 扫描 `userData` 全部 60 个磁盘文件均为 **0 字节残留**。
   - 事务化全局快捷键改绑：先尝试 `globalShortcut.register(next)`，成功后再 `unregister(prev)` 并原子落盘 `preferences.json`；新键冲突或格式非法时 **100% 保留原可用快捷键**，且顶部菜单栏入口与设置改键面板始终可用。
2. **Phase 2 纯扩展存储底座 + 单写主 SQLite Core + 对称冻结迁移 + 手动收藏离线找回闭环（`T-P2-00`、`T-B2-01a/b/c`、`T-B2-02` 隔离合成环境全绿）**：
   - 独立扩展模式（`EXT_IDB`）与共享本地库模式（`SHARED_SQLITE`）统一实现 `StorageProvider`，以不可变 `partitionId` 隔离多账号。
   - 薄桥接器 `desktop/dist/xh-native-host.cjs`（生产构建仅 `3,818 B`）零 SQLite 依赖，校验 `chrome-extension://<32位ID>/` 与 `<= 1 MiB` 帧长，桥接 `stdio <-> core.sock (0600)`；扩展侧复用单会话端口并在 **空闲满 60 秒主动 `port.disconnect()`**。
   - 完整跑通 **北极星闭环（`T-B2-02`）**：扩展侧配对 `@mori` 并手动保存收藏（`https://github.com/demo/offline-recall/issues/42`）写入磁盘 `core.sqlite` → 退出 Native Host（模拟 `⌘Q` 彻底退出 Chrome）→ Electron `PaletteWindow` 搜 `demo/offline-recall`、`Enter` 复制唯一外链且 `ReferenceWindow` 保持可见 → 在桌面按 `⌘M`（或操作菜单）标为**已读** → 重新拉起 Native Host（模拟重开浏览器）立即读到 `status === 'read'` → 彻底退出 Electron 后扩展手动保存诚实返回 `CORE_UNAVAILABLE`（`「已存到 X，本机未保存。启动 X-Helper 后可重试」`），**已封存旧 `IDB` 写入数为 `0`**。

### 1.2 搜索窗（`PaletteWindow`）空闲回收策略选型结论
- **推荐并已设为默认的策略**：**短期隐藏预热（活跃期 0 重建）+ 隐藏空闲满 5 分钟（`300,000 ms`，可通过 `XHELPER_PALETTE_IDLE_DESTROY_MS` 配置）自动销毁回收 + `before-input-event` 首键缓冲防吞字**。
- **实测依据（真实显示过三窗后采样）**：
  - **活跃期热唤延迟**：保留隐藏预热窗时，连续 20 轮 `warm_hidden` 端到端可输入获焦 **`P50 = 21.78 ms`、`P95 = 53.01 ms`**（远优于 `< 120 ms` 目标）；若每次收起立即销毁，10 轮 `rebuilt_after_destroy` 重建获焦为 **`P50 = 136.30 ms`、`P95 = 173.99 ms`**，会突破 `< 120 ms` 热唤体验线。
  - **长空闲物理内存收益**：真实渲染显示过三窗后，从“仅保留隐藏预热搜索窗”到“空闲销毁全部渲染窗口（0 Renderer，仅留菜单栏主进程 + SQLite Worker + GPU/Utility）”，全进程 `phys_footprint` 从 **`158.41 MiB` 降至 `96.42 MiB`（净省 `61.99 MiB`：其中搜索窗 Renderer 释放 `46.00 MiB`，GPU 进程释放约 `15.00 MiB` 纹理缓存）**。
  - **5 分钟延迟回收**兼顾了高频编码查资料时的 `~22 ms` 瞬时响应与长时间后台静置时的 `< 100 MiB` 物理内存占用。

---

## 2. 改动前基线与本次代码改动清单

### 2.1 改动前 SHA-256 基线核验（`T-P1-01`）
本次动工前已对工作区原有 40 个文件计算并封存 SHA-256 清单（未改动 `src/render/content/home.ts`、`src/render/content/mask.ts`、`src/shared/filter.ts` 等扩展过滤核心规则，严格遵守实站 `G1` 前不改识别规则约束）。关键基线摘要如下：
- `desktop/build.mjs`: `57c51f88e680943fea3ada3c95c1160b8ec4178e4d7f93ffdf381bcc951635f1`
- `desktop/main/index.ts`: `8531c58e51021f57dbea4be0a657a9ff807d817b5d16a35bad38d8d44a20c2cd`
- `desktop/main/window-coordinator.ts`: `703db77520334bbb4ba061f6d8e1065450f9b24bc7e684ab3950ff752f1c6916`
- `desktop/renderer/main.tsx`: `5443edbfddd4f2110a4f12c7ca145be9059adae273bd4bb2c8e7d2f33d56557c`
- `desktop/shared-ipc.ts`: `94c0bb6e3eb8a3196f2680ac585acf3caad155443cde62e9eda164749c7b25c5`
- `src/render/content/home.ts`: `4ad0aa64d433a3a3048fc706c0f501ed78617a64c8af2f4144a4bc21944e1006`（保持未变）
- `src/shared/filter.ts`: `b4b0ac747c32f58a3ed691aabd7767e514072a5dcb9fc5a409f3f2381ad664b8`（保持未变）

### 2.2 修改与新增文件清单

| 文件路径 | 类型 | 对应任务 / 改动说明 |
| --- | --- | --- |
| `desktop/build.mjs` | 修改 | 默认生产构建（`NODE_ENV="production"`、`minify: true`、清理遗留 `.map`），保留 `--dev` 链接式 sourcemap 调试构建；新增 `core-sqlite-worker.cjs` 与 `xh-native-host.cjs` 构建入口 |
| `desktop/shared-ipc.ts` | 修改 | 定义触发源/唤起形态分桶诊断契约、窗口级作用域 `DesktopBootstrapState`（`activeReferenceCard` 隔离、`storageStatus`）、改键回滚返回值与 `updateBookmarkStatus` 窄桥接接口 |
| `desktop/main/window-coordinator.ts` | 修改 | 实现早于建窗的单调时钟起计、`(wakeupNonce, paletteInstanceId, sender, isVisible, isFocused)` 五重获焦回执核验、超时代数守卫、在途操作保护的空闲回收、旧 `cardId` 防误关新参考卡及退出/切分区诊断清空 |
| `desktop/main/index.ts` | 修改 | 参考卡独立内存分区 `xh-ephemeral-reference` + `focusable: false` + 关闭即 `destroy()`；按 `event.sender` 裁剪临时参考卡正文；事务化快捷键改绑与失败回滚；重建窗口 `before-input-event` 首键缓冲；主进程内托管 `LocalCoreService`（`core-sqlite-worker.cjs`）并在 `before-quit`/菜单退出时安全停机释锁 |
| `desktop/preload/index.ts` | 修改 | 暴露窄契约 `reportPaletteInputFocused`、`updateBookmarkStatus`、诊断开关与清空接口 |
| `desktop/renderer/main.tsx` | 修改 | 实现 `isSearchInputTrulyPlayable()`（校验 `visibilityState === 'visible'`、`document.hasFocus()` 与目标 `<input>`），覆盖焦点与挂载先后乱序且每次唤起仅上报一次有效回执 |
| `src/render/ui/QuickPaletteView.tsx` | 修改 | 接入重建早期按键缓冲回填；新增收藏「标为已读 / 标为未读」操作菜单项与 `⌘/Ctrl+M` 快捷键；区分共享 SQLite 就绪态与离线样本水印 |
| `src/render/ui/DesktopWorkbenchView.tsx` | 修改 | 支持快捷键占用/回滚告警横幅、macOS 非排他热键说明、内存态临时验收诊断开关与分桶 `P50`/`P95` 面板 |
| [eslint.config.mjs](../../eslint.config.mjs) | 修改 | `T-P2-00` 四大业务模块（`open-blocklist`、`bookmark-reminder`、`browsing-history`、`time-machine`）跨模块禁导，禁止 `desktop/renderer` 直接导入 `core` / `native-host` |
| `src/shared/storage-contracts.ts` | 新增 | 不可变 `partitionId`、防 `@handle` 自动合并绑定器、统一六动作配对鉴权、原帖窄上下文校验（`STALE_CONTEXT`）、确定性收藏合并器、五处实时剥离过期足迹的单分区检索器与 WebCrypto `SHA-256` 迁移批次摘要 |
| `src/main/storage/extension-idb-provider.ts` | 新增 | 纯扩展 `EXT_IDB` 存储实现（支持内存事务后端与浏览器 IndexedDB 后端）、墓碑防复活、正反向对称写冻结、正向提交后立即物理清空旧足迹及灾后新 `partitionId` 恢复 |
| `src/main/storage/shared-core-rpc-provider.ts` | 新增 | 扩展侧共享 Core RPC 客户端，单会话端口复用、60 秒空闲主动 `disconnect()`、严格区分 `CORE_UNAVAILABLE` 与 `TIMEOUT_UNCONFIRMED` |
| `src/main/storage/storage-router.ts` | 新增 | 双模式 `StorageProvider` 路由器（桌面退出后绝不回写封存 `IDB`）及四阶段崩溃安全正/反向冻结迁移协调器、丢回执重连对账器 |
| `desktop/core/sqlite-worker.ts` | 新增 | `worker_threads` + `node:sqlite`（`DatabaseSync`）单写主引擎（`EXCLUSIVE` 锁、`WAL`、`STRICT` 表、`SAVEPOINT` 可重入事务、`FTS5 trigram`、串行媒体 `ref_count` + `.trash` 回收、`committed_migrations` 幂等迁移表） |
| `desktop/core/local-core-service.ts` | 新增 | 主进程本地 Core 服务：排他 `core.lock`、`0600` 私有 `core.sock`（超长路径自动映射短路径并写 `0600` `core-endpoint.json`）、六动作令牌校验与纪元变更广播 |
| `desktop/native-host/xh-native-host.ts` | 新增 | 零 SQLite 薄 Native Messaging 转发器（校验扩展来源 ID 与 `1 MiB` 帧上限，Core 离线立即返回 `CORE_UNAVAILABLE`） |
| `tests/desktop-core.test.ts` | 修改 | 覆盖隐藏窗已有 `activeElement` 拒收、迟到/重复回执、连续抢占 `superseded`、超时分母保留、空闲回收代数守卫、旧 `cardId` 防误关与 7 天足迹精确毫秒过期边界 |
| `tests/search-ui.test.tsx` | 修改 | 覆盖快捷键改绑失败回滚 UI 反馈、中文 IME `isComposing` 保护与三段式 `Esc` |
| `tests/desktop-e2e.mjs` | 修改 | 真实 Electron 45.7.0 L4 沙盒验收：核验内置 Node `24.23.0` / SQLite `3.54.1`、隐藏窗假获焦拦截、改键回滚、临时正文窗口隔离、真实 `blur` 收起、空闲回收与重建首键不丢、60 个文件 Canary 零残留 |
| `tests/storage-provider.test.ts` | 新增 | `T-P2-00` 纯扩展 `ExtensionIdbProvider` 分区隔离、改名不丢区、关闭/清空分离与原帖 `STALE_CONTEXT` 单测 |
| `tests/shared-core-migration.test.ts` | 新增 | `T-B2-01a/b/c` 薄 Host 校验、双写主抢锁拦截、双 Profile 六动作鉴权与单撤权、60s 空闲断连、媒体串行 GC、2000 条导入并发及 **9 项正反向对称迁移故障注入测试** |
| `tests/shared-core-e2e.mjs` | 新增 | `T-B2-02` 真实 Electron 主进程 Worker（无 `RunAsNode`）+ 真实子进程 `xh-native-host.cjs` + 退出 Chrome 桌面检索复制与标已读 + 重开同步 + 退出桌面零回写封存 `IDB` 闭环 E2E |
| [package.json](../../package.json) | 修改 | 更新 `check` 顺序支持全新克隆一键构建测试，新增 `test:shared-core` 脚本 |

---

## 3. 构建体积、自动化验证命令与常驻资源/延迟实测数据

### 3.1 开发构建 vs 生产构建产物体积对比

复现命令：
```bash
node desktop/build.mjs --dev   # 开发调试构建（含 linked sourcemap）
node desktop/build.mjs         # 默认生产构建（NODE_ENV=production + minify）
```

| 构建产物 | 开发构建 (`--dev`) | 生产构建 (默认) | 变化比例 |
| --- | ---: | ---: | ---: |
| `desktop/dist/renderer.js` | `1,347,626 B` (原基线 `1,337,434 B`) | **`286,867 B`** | **`-78.7%`** |
| `desktop/dist/main.cjs` | `84,992 B` | **`50,597 B`** | `-40.5%` |
| `desktop/dist/core-sqlite-worker.cjs` | `92,160 B` | **`64,299 B`** | `-30.2%` |
| `desktop/dist/xh-native-host.cjs` | `7,475 B` | **`3,818 B`** | `-48.9%` |
| `desktop/dist/preload.cjs` | `2,150 B` | **`1,362 B`** | `-36.7%` |
| `.map` 调试映射文件 | 生成 linked `.map` | **自动清理 `0` 残留** | — |

### 3.2 自动化全量回归结果

一键复现命令：
```bash
pnpm check && pnpm test:desktop && pnpm test:shared-core && pnpm test:extension
```

- `pnpm check`（`wxt prepare && tsc --noEmit && eslint . && pnpm build:desktop && vitest run && wxt build`）：**7 个测试文件、46/46 项单元与集成测试全部通过**（`0` TS 错误，`0` ESLint 警告）。
- `pnpm test:desktop`：**通过**（说明：测试模式下 `XHELPER_TEST_MODE=1` 仅跳过单实例抢锁退出与 `shell.openExternal` 调起宿主机默认浏览器；**真实 `BrowserWindow` `blur` 失焦收起未跳过**并由测试显式触发验证；`oven-sh/bun` 样本通过可控时钟 `XHELPER_TEST_NOW_MS` 固定在 7 天窗口内，真实 7 天毫秒过期边界在 `tests/desktop-core.test.ts` 独立单测）。
- `pnpm test:shared-core`：**通过**（真实 Electron 45.7.0 主进程内启动 `core-sqlite-worker.cjs` 磁盘库 + 真实 `xh-native-host.cjs` 子进程完成 `T-B2-02` 全链路闭环）。
- `pnpm test:extension`：**通过**（隔离断网环境下 Chrome MV3 离线过滤、等高遮罩、账号切换与路由清理全绿）。

### 3.3 真实显示过三窗后的内存占用实测（严格分列 `phys_footprint` 与 `RSS`）

> **测量条件**：macOS 27.3 arm64，生产构建（含主进程内已启动的 `LocalCoreService` + `core-sqlite-worker.cjs` 线程）。**先真实创建并显示 `WorkbenchWindow` + `ReferenceWindow` + `PaletteWindow` 三窗并完成 20 轮检索**，随后分别关闭工作台/参考卡（静置 5 秒取样）与销毁全部空闲渲染窗口（静置 5 秒取样）。`phys_footprint` 取自 `/usr/bin/footprint -p <pid>`，`RSS` 取自 `/bin/ps -o rss=`（同时列出二进制 `MiB` 与十进制 `MB` 避免换算歧义）。

| 运行状态 | 存活窗口数 | 进程构成 | 全进程 `phys_footprint` (MiB) | 主进程 `phys_footprint` (MiB) | 主进程 `RSS` (MiB / MB) | 全进程合计 `RSS` (MiB / MB) |
| --- | ---: | --- | ---: | ---: | ---: | ---: |
| **三窗同时可见工作态**<br/>（工作台 + 置顶参考卡 + 搜索浮窗） | 3 | `Browser + GPU + Utility + 3×Tab` (6 进程) | `378.44` | `62.00` | `162.16` / `170.03` | `583.58` / `611.93` |
| **常规待命态（保留预热搜索窗）**<br/>（真实显示过三窗后，关工作台与参考卡、隐藏搜索窗） | 1 | `Browser + GPU + Utility + 1×Tab` (4 进程) | **`158.41`** | **`64.00`** | **`107.48` / `112.71`** | `273.30` / `286.58` |
| **长空闲回收态（0 渲染进程）**<br/>（真实显示过三窗后，销毁全部渲染窗，保留菜单栏 + SQLite Core） | 0 | `Browser + GPU + Utility` (3 进程) | **`96.42`** | **`63.00`** | **`103.94` / `108.99`** | `174.94` / `183.44` |

**与独立补测数据的交叉印证及独立工程判断**：
1. **为什么必须真实显示过三窗后再测**：早期未显窗补测时“搜索窗从未显示”，因此 GPU 进程尚未分配 Metal 合成表面（全进程 `phys_footprint` 为 `117.86 -> 71.53 MiB`，差值 `46.33 MiB` 仅为单个未显示 Renderer）。真实显示过三窗后，关掉工作台与参考卡立即释放了 `220.03 MiB` `phys_footprint`（`378.44 -> 158.41 MiB`）；进一步销毁空闲搜索窗不仅释放了 `46.00 MiB` Renderer，还让 GPU 进程进一步释放 `15.00 MiB` 表面缓存（`158.41 -> 96.42 MiB`，**实省 `61.99 MiB`**）。
2. **关于 `RSS` 与 `phys_footprint` 口径建议（供团队复核）**：macOS 下 `ps RSS` 会把 `Electron Framework.framework` 与系统 `dyld` 共享库只读干净页重复计入每个进程，且受操作系统内存压力页回收时机影响显著（刚启动未经历窗口销毁整理时主进程 `RSS` 常在 `138 MB` 左右，三窗关闭整理后回落至 `112.71 MB`；而主进程真实脏内存 `phys_footprint` 始终稳定在 `40–64 MiB`）。建议后续正式验收将 **macOS `phys_footprint`（反映真实物理内存压力）与 `RSS` 并列记录**，不混用两个口径。

### 3.4 搜索浮窗端到端可输入获焦延迟实测

> **计时口径**：主进程触发入口 `process.hrtime.bigint()` 起计 → 窗口显示 → 渲染层确认 `visibilityState === 'visible'`、`document.hasFocus() === true` 且焦点位于可编辑搜索 `<input>` → 主进程校验 `sender`、`paletteInstanceId`、`wakeupNonce`、`win.isVisible()` 与 `win.isFocused()` 通过后停表。

| 唤起类型 (`WakeupLatencyKind`) | 样本数 (`succeeded / attempts`) | 失败分母 (`timeout / cancelled / superseded`) | `P50` (ms) | `P95` (ms) | 原始样本时长 (ms) |
| --- | ---: | --- | ---: | ---: | --- |
| `cold_first`（启动预热后首唤） | `1 / 1` | `0 / 0 / 0` | **`42.48`** | **`42.48`** | `[42.48]` |
| `warm_hidden`（隐藏后连续热唤） | **`20 / 20`** | `0 / 0 / 0` | **`21.78`** | **`53.01`** | `[33.8, 17.61, 16.49, 24.06, 22.13, 25.9, 14.41, 11.46, 17.05, 21.43, 18.93, 17.58, 30.91, 25.35, 60.48, 16.74, 16.25, 34.47, 28.39, 53.01]` |
| `rebuilt_after_destroy`（空闲销毁后重建） | **`10 / 10`** | `0 / 0 / 0` | **`136.30`** | **`173.99`** | `[173.99, 139.59, 134.82, 133.01, 148.51, 124.93, 129.42, 150.43, 120.69, 137.77]` |

---

## 4. `ReferenceWindow` 焦点策略实测取舍说明

在 Electron 45.7.0 (macOS) 中对 `ReferenceWindow` 实测了 `focusable: false` + `showInactive()` + `type: 'panel'`（置顶层级 `floating`，低于 `PaletteWindow` 的 `pop-up-menu`）：
- **实测可用行为**：鼠标单次点击参考卡内的「复制代码片段」、「紧凑/标准切换」、「关闭 `×`」按钮以及顶部 `-webkit-app-region: drag` 拖拽移动均**一次响应生效**，且点击过程中 `ReferenceWindow.isFocused()` 恒为 `false`，**完全不抢夺外部编辑器焦点**；当全屏空间内的 `PaletteWindow` 按 `Enter` 或 `Esc` 收起调用 `app.hide()` / 隐藏浮窗时，`ReferenceWindow` 不会意外截获 `keyWindow` 焦点，也不会被强切空间。
- **已知取舍**：因 `focusable: false`，参考卡窗口不接收键盘 `Tab` 遍历或划词后按 `⌘C`（已通过卡内显式「复制代码片段」等一键复制按钮覆盖核心操作）。

---

## 5. 任务编号完成度总表与下一阶段推进顺序

| 任务 ID | 任务名称 | 当前状态 | 验证证据 / 备注 |
| --- | --- | --- | --- |
| `T-P1-01` | 0.1 原型 SHA-256 只读基线与断网回归 | **已完成** | 40 文件 SHA-256 基线已封存；`pnpm test:extension` 全绿 |
| `T-P1-02` | F01 关闭态轻量切号/迟到自愈与遮罩焦点保护 | **已完成** | `tests/feed.test.ts` 10/10 通过 |
| `T-P1-03` | 扩展中央带唯一外层帖临时内存诊断器 | **已完成** | `tests/diagnostics.test.ts` 4/4 通过 |
| `T-P1-04` | F01 实站未悬停原貌 `G1` 抽样 | **待真机获准环境补测** | 仅门控过滤支线 `T-P2-01..03`，不阻塞共享 Core 与桌面主线 |
| `T-D1-01` | 桌面三窗安全沙盒、焦点隔离与获焦计时修复 | **代码与自动化完成 · 待真机全屏核验** | `tests/desktop-core.test.ts`、`tests/desktop-e2e.mjs` 全绿；全屏 Space 焦点归还见第 6 节待测表 |
| `T-D1-02` | 菜单栏常驻、生产构建、参考卡零残留与快捷键回滚 | **已完成** | 60 文件 Canary 扫描 `0` 残留；改键回滚与失焦收起 E2E 全绿 |
| `T-D1-03` | Chrome 退出离线 10+10 轮粘贴与 10 分钟静置基线 | **自动化采样完成 · 待真机人工操作** | 隔离基准数据已出（见 3.3/3.4）；人工 10+10 轮与 10 分钟静置见第 6 节预填表 |
| `T-P2-00` | 不可变 `partitionId`、ESLint 禁导与纯扩展 `ExtensionIdbProvider` | **已完成** | [eslint.config.mjs](../../eslint.config.mjs)、`tests/storage-provider.test.ts` 全绿 |
| `T-B2-01a` | 薄 `xh-native-host`、60s 空闲断连与统一六动作配对鉴权 | **已完成** | `tests/shared-core-migration.test.ts` 覆盖双 Profile、防同名自动合并、单撤权与 61s 断连 |
| `T-B2-01b` | Electron 主进程 `worker_threads` + `node:sqlite` 单写主引擎 | **已完成** | 真实 Electron 45.7.0 主进程（Node `24.23.0` / SQLite `3.54.1`）磁盘库实测通过，无 `RunAsNode` 依赖 |
| `T-B2-01c` | 持久 `authority_ledger`、正反向对称冻结迁移与 9 项故障注入 | **已完成** | 精确验证 `15+4-1=18` 收藏 / `102` 足迹 / `1` 提醒合并、旧库即刻清零足迹与 9 项崩溃/丢回执恢复 |
| `T-B2-02` | **首个真实共享手动收藏与退出 Chrome 离线找回标已读闭环** | **已完成（隔离合成环境 E2E）** | `tests/shared-core-e2e.mjs` 全链路通过 |

**下一阶段推荐推进顺序**：
1. 用户配合完成第 6 节 **真机全屏 Space 10+10 轮粘贴与中文输入法选词验收**（固化 `T-D1-01` / `T-D1-03` 人工签收项）；
2. 并行推进不依赖 `G1` 的 **`T-D2-01` + `T-B2-03`（原帖盾牌「发到桌面参考」跨端直达与参考卡直存共享收藏）**；
3. 推进 Phase 3 **`T-P3-01` / `T-P3-02`（浏览足迹单候选 `1.5s` 采样）** 与 **`T-P3-03`（原生蓝色书签稳定四态确认与默认压缩图文快照）**；
4. 待获准环境完成 `T-P1-04` 实站 `G1` 抽样后，解锁过滤扩展支线 `T-P2-01..02`。

---

## 6. 需要你配合的真机人工验收步骤与预填记录表（状态：`待测`）

> 为遵守不关闭你的应用、不接管键鼠、不申请辅助功能权限、不污染日常 Chrome Profile 的约束，以下真机交互项请使用独立临时目录启动验收。

### 6.1 最短启动命令（独立临时目录，零个人环境污染）
```bash
XHELPER_USER_DATA_DIR=/tmp/xhelper-manual-verify pnpm start:desktop
```

### 6.2 待测项 A：普通桌面 vs 全屏 VS Code 各 10 轮无鼠标找回粘贴（`T-D1-01` / `T-D1-03`）
1. 完全退出 Chrome（`⌘Q`）。在启动的 X-Helper 工作台点任一条样本的「置顶参考窗」，让 `ReferenceWindow` 悬浮在普通桌面右上角。
2. 准备两个 VS Code 窗口：窗口 A 放在普通桌面（光标停在标记行 `// PASTE_NORMAL_HERE: `），窗口 B 切入 macOS 独立全屏 Space（光标停在标记行 `// PASTE_FULLSCREEN_HERE: `）。
3. 在每个窗口各做 10 轮：按 `⌥⇧Space` → 输入关键词（如 `fuses`、`sqlite`、`tokio`、`wxt`）→ 按 `Enter` 复制外链 → **不碰鼠标**直接按 `⌘V` 粘贴。
4. 顺带核验 4 个专项动作：① 真实中文输入法打拼音按回车/数字选词不误提交；② 有词时连按 `Esc`（先清词、再收窗归还光标）；③ 浮窗打开时鼠标直接点编辑器某行不抢回焦点；④ 菜单栏点「彻底退出」后按 `⌥⇧Space` 已完全释放。

#### 预填记录表 1：普通桌面 + 全屏 Space VS Code 10+10 轮逐轮记录（状态：`待测`）

| 场景 | 轮次 | 输入检索词 | 无鼠标 `⌘V` 是否粘回原标记行 (`Pass/Fail`) | `ReferenceWindow` 是否保持可见且未强切空间 | 体感/诊断耗时 (ms) | 失败原因（若失败必填，计入分母） |
| --- | ---: | --- | :---: | :---: | ---: | --- |
| 普通桌面 VS Code | 1–10 | `fuses` / `sqlite` / `tokio` … | `待测 ( / 10)` | `待测` | `待测` | `待测` |
| 全屏 Space VS Code | 1–10 | `fuses` / `sqlite` / `tokio` … | `待测 ( / 10)` | `待测` | `待测` | `待测` |

#### 预填记录表 2：专项交互核验（状态：`待测`）

| 专项检查项 | 预期通过标准 | 真机结果 (`Pass/Fail`) | 备注 |
| --- | --- | :---: | --- |
| 真实中文输入法选词 | 候选框打开时按 `Enter` / 数字选词仅上屏汉字，不触发外链复制收窗；`Esc` 仅取消组词 | `待测` | |
| 三段式 `Esc` 与原光标打字 | 子菜单 → 清搜索词 → 收起浮窗后直接按字母键落在原编辑器光标处 | `待测` | |
| 外部点击尊重焦点 | 浮窗打开时用鼠标点另一窗口，`PaletteWindow` 收起且焦点留在新点击窗口 | `待测` | |
| 参考卡一键复制与 `×` 销毁 | 点参考卡「复制代码片段」成功且不抢编辑器焦点；点 `×` 后活动监视器少 1 个 Helper (Renderer) | `待测` | |
| 快捷键占用改绑与退出释放 | 改绑快捷键立即生效；点菜单栏「彻底退出」后原快捷键不再拦截系统按键 | `待测` | |

### 6.3 待测项 B：真实显示三窗后两种常驻策略各静置 10 分钟基线（`T-D1-03`）

- **状态 1（保留预热搜索窗静置 10 分钟）**：用 `XHELPER_USER_DATA_DIR=/tmp/xhelper-idle-warm pnpm start:desktop` 启动，打开参考卡并按 `⌥⇧Space` 搜一次后，关闭参考卡与工作台窗口，静置 10 分钟后在「活动监视器」记录。
- **状态 2（销毁全部空闲渲染窗静置 10 分钟）**：用 `XHELPER_USER_DATA_DIR=/tmp/xhelper-idle-evict XHELPER_PALETTE_IDLE_DESTROY_MS=15000 pnpm start:desktop` 启动，同样显示三窗后关工作台与参考卡、收起搜索窗（15 秒后自动回收搜索窗 Renderer），静置 10 分钟后记录。

#### 预填记录表 3：10 分钟真机静置常驻资源表（状态：`待测`，附自动化 5 秒隔离基线供对照）

| 常驻策略状态 | 自动化 5s 实测全进程 `phys_footprint` | 自动化 5s 实测主进程 `RSS` | 10min 真机进程构成 | 10min 全进程 `phys_footprint` (MiB) | 10min 主进程 / 合计 `RSS` (MB) | 10min 平均 `%CPU` (`< 0.5%` 参考) |
| --- | ---: | ---: | --- | ---: | ---: | ---: |
| 保留预热搜索窗（1 Renderer） | `158.41 MiB` | `107.48 MiB` (`112.71 MB`) | `待测` | `待测` | `待测` | `待测` |
| 销毁全部空闲渲染窗（0 Renderer） | `96.42 MiB` | `103.94 MiB` (`108.99 MB`) | `待测` | `待测` | `待测` | `待测` |
