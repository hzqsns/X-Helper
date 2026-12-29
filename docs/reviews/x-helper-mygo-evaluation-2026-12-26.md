# X-Helper 的桌面端能否用 MyGo 替换 Electron

> **历史评审**　文中路径、行号和测试结果对应 2026-12-26 的代码。查找现行实现时，请参阅[方案 C 新旧目录对照表](../planning/IMPLEMENTATION.md#从旧目录定位实现)。

2026-12-26 · macOS 27.3 arm64 · [MyGo v1.0.0-beta.16](https://github.com/egoist/mygo/releases/tag/v1.0.0-beta.16) · [Electron 45.7.0](../../package.json)

**能。建议在 Phase 2 实现 SQLite Core 之前，用 1–2 个工程日验证 MyGo + WKWebView + 现有 React。** 保留 Electron 原型作对照。两边都能可靠回到全屏编辑器、且完整程序仍有明显的常驻收益时，我倾向切到 MyGo。全屏焦点退步、需要新增系统权限，或实际节省很小时，继续用 Electron。这个时间预算只覆盖关键交互验证，不含完整迁移。本文不修改 [ADR-005、ADR-009](../planning/DECISIONS.md)。

最值得保留的是用户在 X 上保存一次、退出 Chrome 后仍能在 VS Code 找回同一条资料的体验。当前桌面端（`desktop/main/index.ts`）仍然用虚构样本，协议和单写主方案已经明确，[SQLite 工作线程](../planning/MILESTONES.md)尚未落地。现在更换宿主可避免将来再移植一套已经实现的存储引擎。扩展继续独立运行。

## 在本机验证了什么

用了两个临时测试程序，未调整项目依赖、默认 Go 版本或现有 Electron 实现。三套视图直接加载项目的 `renderer.js` 和 `renderer.css`，二者与按当前配置（`desktop/build.mjs`）从源码重新构建的产物逐字节相同。HTML 只增加一段本地桥接脚本，原有 CSP 保留。测试输入为 30 条虚构记录（`src/shared/search.ts`），没有访问 X、读取浏览器资料或写入系统剪贴板。

| 项目 | 本机结果 | 结论范围 |
| --- | --- | --- |
| 复用 React | 在 MyGo 创建两个隐藏的 Panel 和一个隐藏的普通窗口。工作台有置顶入口，卡片展示来源，搜索窗挂载输入框 | 三个页面均能用原构建产物启动。没有验证实际显示、拖动和系统焦点 |
| 搜索和 Go 通信 | 从 Go 取得样本，输入 `https://github.com/oven-sh/bun/issues/42`，识别出 `oven-sh/bun`。合成的组合输入回车没有提交，普通回车只触发一次模拟复制，Go 回显正确仓库链接 | 验证了 React → MyGo → Go 往返和前端按键判断。真实拼音候选框、剪贴板和粘回编辑器仍待测 |
| 拖动区域 | WKWebView 的 `CSS.supports("-webkit-app-region", "drag")` 返回 `false`，两个标题栏的 `--app-region` 计算值均为空 | 现有 CSS（`src/render/ui/ui02.css#L152-L167`）需同时声明 MyGo 的 `--app-region: drag` 和按钮的 `no-drag`，保留 Electron 属性。依据见[桥接源码](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/packages/bridge/src/bridge.ts#L141-L152) |
| 本地数据库 | 在独立 Go 程序中用 [MyGo SQLite](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/docs/plugins/sqlite.md#from-go-or-native-ui) 打开临时文件。SQLite 3.53.4 启用 WAL，STRICT 拒绝错误类型，回滚后已读位仍为 0，提交再打开为 1。FTS5 trigram 用「找回测」命中「快速找回测试」 | 基础能力可用。没有跑单写主竞争、断电迁移、多 Profile、短词检索或大库性能测试 |

### 隐藏一个搜索窗的内存对照

两套最小程序用相同的 660 × 470 隐藏搜索窗、React、样本、检索和模拟复制脚本。每轮先 MyGo 后 Electron，各启动一次。在模拟复制完成约 5 秒后读取 macOS 物理内存占用（`phys_footprint`），单位为 MiB。两边每轮都计入 4 个进程。MyGo 用[官方采样代码](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/internal/idlemem/mem_darwin.go#L37-L77)识别同时启动的相关 WebKit 进程。Electron 用 [app.getAppMetrics()](https://www.electronjs.org/docs/latest/api/app#appgetappmetrics) 列出进程，再用同一函数读取内存。

| 运行环境 | 第 1 轮合计 | 第 2 轮合计 | 第 3 轮合计 | 合计中位数 | 仅主进程中位数 |
| --- | ---: | ---: | ---: | ---: | ---: |
| MyGo + WKWebView | 87.19 | 86.71 | 85.88 | **86.71** | 32.97 |
| Electron + Chromium | 125.41 | 122.85 | 123.35 | **123.35** | 40.53 |

**在这个场景中，MyGo 合计少 36.64 MiB，约 29.7%。** 只看主进程会看到 7.56 MiB 的差距。两边均未接菜单栏、正式 Core、真实快捷键和媒体。采样次数少，启动顺序固定，WebKit 辅助进程按归属推算。这些数值不能推断正式版节省比例，亦不能和主进程 RSS 目标直接比较。[MyGo 官网基准](https://mygo.run/benchmarks)使用另一组自绘程序，此处所有读数均来自 X-Helper 的本地试验。

当前 Electron 主进程（`desktop/main/index.ts#L483-L485`）会预热搜索窗，窗口协调器（`desktop/main/window-coordinator.ts#L152-L185`）关卡时清状态并隐藏窗口，关工作台才销毁窗口。正式对照需同时测「只预热搜索窗」「开过参考卡再关闭」「释放所有空闲页面」三种状态。若释放空闲页面就能解决资源问题，更换技术栈的收益会变小。

## 哪些能沿用，哪些要重做

| 范围 | 建议 |
| --- | --- |
| Chrome MV3 | 保留 WXT、TypeScript、页面 DOM 操作、独立 IndexedDB / OPFS 模式及过滤权属。[MyGo 的 WASM](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/docs/ui/browsers.md)能在网页画布上运行 Go 自绘视图，不能直接替代内容脚本 |
| 桌面 UI | 先保留工作台、搜索和参考卡（`src/render/ui/`）与检索规则（`src/shared/search.ts`）。用 [Go 绑定和事件](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/docs/bindings.md)适配 XHelperDesktopBridge（`desktop/shared-ipc.ts`） 的 15 个方法，替换 Electron preload。调整构建目标并补测最低支持版本的 WebKit |
| 桌面宿主 | 将窗口协调、菜单栏、快捷键、通知、偏好持久化、权限校验移至 Go。[官方启动器](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/docs/launchers.md)覆盖 accessory 模式、无窗口驻留、托盘与相同快捷键。[开机启动](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/docs/app.md#start-at-login)须在打包应用中验证 |
| 共享库 | 保留 [StorageProvider、分区、动作授权、迁移和故障恢复契约](../planning/DATA-AND-CONTRACTS.md)。由同一桌面进程中的 Go 写入队列取代计划中的 `worker_threads + node:sqlite`。保留 `core.lock`、私有 `core.sock` 和不打开数据库的薄 Host |
| 自动化、分发 | 现有 Playwright Electron 测试（`tests/desktop-e2e.mjs`）需要重写驱动层。可在测试包用 [MyGo 自动化插件](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/docs/plugins/automation.md#eval)验证 WebView DOM，正式包禁用。验证[辅助程序签名、公证](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/docs/distribution.md#helper-executables)、SQLite 动态库、Native Host 的注册及升级后路径。MyGo 有[自己的更新清单](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/docs/updates.md#build-and-publish)，未验证与 Electron 更新源互通 |

[MyGo 支持在同一应用中混用 WebView 和 Go 自绘窗口](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/docs/README.md)。全自绘要重写三套界面、输入法处理和键盘交互，还会增加扩展与桌面之间共享搜索逻辑的成本。若未来确认预热 WebView 是主要开销，可单独评估自绘搜索窗，工作台继续用 React。此次没有测 Go 自绘模式。

## 最影响选型的三个细节

### 1. 全屏编辑器能否收回键盘

[macOS 实现](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/internal/darwin/window.go#L265-L326)在创建窗口时设置非激活 NSPanel，并允许加入全屏 Space。搜索窗走 [Show 和取键盘焦点](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/internal/darwin/window.go#L1298-L1322)，参考卡走 [ShowInactive](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/internal/darwin/window.go#L1588-L1607)。两个窗口独立管理，收起时只隐藏搜索窗。

现有 Electron 代码（`desktop/main/index.ts#L79-L159`）给搜索窗和参考卡分别设置 `pop-up-menu`、`floating` 层级。MyGo 的 [Panel 默认置顶](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/window.go#L882-L885)，[macOS 默认使用同一浮动层级](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/internal/darwin/child_window.go#L244-L262)。要特测两窗重叠时新卡会不会挡住输入框、点击卡片后键盘交给谁，以及收起搜索时工作台会不会抢回原桌面。现有 Electron 测试仅检查应用内部状态，两方都没有通过真实编辑器验收的证据。

### 2. 单实例不等于数据库排他锁

[Chrome Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging#native-messaging-host-protocol)仍按连接启动 Host。两个 Profile 可以各自有 Host，只有持锁的桌面 Core 写库。[MyGo 单实例锁](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/docs/app.md#a-single-instance)找不到安全私有目录时可能返回成功并无锁运行。因此必须单独取得 `core.lock`，失败时禁写。Go 的绑定方法可并发执行，写入、媒体回收及迁移要显式串行。主动退出后仍暂停共享读写，旧 IDB 保持封存。

### 3. 网页权限需重新设计

内嵌资源通过 [mygo://localhost](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/docs/frontend.md#how-pages-load) 加载，不必新增本地 HTTP 端口。[默认受信范围](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/docs/frontend.md#trust)覆盖自定义协议、`file:`、`about:`，受信页面能调用所有已绑定方法。正式版本只绑定业务动作，按调用窗口、分区和参数授权，不能把通用 SQL 或文件读写暴露给页面。保留 HTTPS 校验（`desktop/main/security.ts`），拦截导航、新窗口和非必要权限。帖子只渲染文本，媒体由受控 ID 读取。临时参考卡使用[内存会话](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/session.go#L192-L201)，只向需要展示它的窗口发送正文，关卡后检查缓存和日志。

## 在 Phase 2 前做决定

1. **先验证人能否连续工作。** 按[首周验收](../planning/QUALITY-AND-RELEASE.md#L78-L86)让两套宿主各跑普通、全屏 VS Code 各 10 轮。关闭 Chrome，保留普通桌面工作台和置顶卡。分别核对 Enter 后粘回原行、Esc 后继续输入、点击第三方窗口、真实中文选词、快捷键冲突和改绑。不为修复焦点申请辅助功能权限。
2. **再比较同等功能下的资源。** 按[内部试验目标](../planning/PRIVACY-AND-METRICS.md#L73-L82)记录关窗 10 分钟后的主进程 RSS、全进程合计、CPU，以及首唤和热唤 P50 / P95。参考值为主进程 RSS 小于 120 MB、空闲 CPU 小于 0.5%、热唤到可输入 P95 小于 120 ms。连续热唤应另取足够样本。现有计时（`desktop/main/window-coordinator.ts#L189-L210`）只报告中位数，需补原始时长和 P95。
3. **只维护一套正式宿主。** 焦点与性能达标、真实收益值得承担 Go 和 TypeScript 两套工具链时，更新 ADR-005、ADR-009，再实现 Go Core。若交互回退或收益不明显，保留 Electron 路线。进入真实数据阶段前，仍须完成签名安装、双 Profile 锁竞争、断连回执、迁移恢复和零残留验收。

[该版 go.mod](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/go.mod)要求 Go 1.27.3。本次将工具链放在临时目录，直接用 [SetFrontend](https://github.com/egoist/mygo/blob/v1.0.0-beta.16/frontend.go#L28-L39) 嵌入现有静态文件，没有引入 Bun。试验固定 beta.16，[发布记录](https://github.com/egoist/mygo/releases/tag/v1.0.0-beta.16)列有自绘控件接口变更。Windows 和 Linux 未实测。本文只评估 MyGo 与 X-Helper，不将帖子描述的 Alma 专用实现视为框架保证。
