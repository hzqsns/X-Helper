# X-Helper 系统架构设计（共享本地 Core 与双端并行 v3）

> **文档状态**：规划草案 v3.1（已完成第三轮复审定向补丁 · 锁定退出暂停取舍、不可变 `partitionId`、对称冻结回迁与 SQLite Worker 线程）  
> **适用阶段**：Phase 1–5（支持仅装扩展独立运行，以及配对迁移后经本地 Core 共享唯一 SQLite）  
> **官方规范核验日期**：2026-12-25  
> **评审总入口**：[docs/planning/README.md](./README.md)

---

## 1. 架构总览与四个核心概念的严格界定

### 1.1 区分两个 `main`、可复用库、运行中进程与安装组件

| 名称 | 形态与运行位置 | 信任边界与核心职责 |
| --- | --- | --- |
| **扩展 `apps/extension/src/main/`** | Chrome MV3 **Service Worker**（扩展后台进程） | 掌管扩展权限、页面账号校验、网页过滤规则编译落盘，并通过 **`StorageProvider` 接口**将找回域读写路由至本机 `IndexedDB`（单端模式）或 Native Messaging 端口（共享模式）。**注意：绝非 `https://x.com` 网页 `MAIN` 执行世界（0.1 默认禁止注入网页 `MAIN`）**。 |
| **扩展 `apps/extension/src/renderer/`** | `x.com` **ISOLATED 隔离世界内容脚本** + 扩展特权页（`popup` / `workbench`） | 隔离世界只读观察 DOM、用 `storage.local` 编译快照做 $O(1)$ 本地逐帖过滤（**绝不逐帖跨进程查 SQLite**）、挂载等高遮罩与原帖盾牌轻入口、采集有效阅读事件与确认成功的 X 原生书签；所有写入一律经受检 IPC 交后台。 |
| **桌面 `apps/desktop/src/{main,preload,renderer}`** | **Electron 主进程** + `contextBridge` 窄桥 + **全沙盒渲染进程**（`sandbox: true, contextIsolation: true`） | 主进程管理菜单栏常驻（macOS 默认隐藏 Dock）、`globalShortcut`、聚焦型 `PaletteWindow`、非抢焦点内存 `ReferenceWindow`、系统通知与本地文件；`preload` 仅暴露具名业务方法，**渲染层无直接文件、SQLite 或任意 IPC 通道权限**。 |
| **可复用核心业务库（`core-domain` Library）** | 跨端共享纯 TypeScript 代码模块（非独立进程） | 定义分区模型、`StorageProvider` 契约、搜索与命令语义、本人原创分类纯函数、外链分级纯函数、可复用 React UI 组件与指标聚合结构；业务模块彼此零直接导入。 |
| **本机安装桥接组件（`xh-native-host`）** | 随桌面包分发并在配对时注册到当前用户 `NativeMessagingHosts/` 的轻量可执行桥接器 + JSON 清单 | 由 Chrome 在扩展调用 `connectNative` / `sendNativeMessage` 时拉起；校验 `argv[1]` 扩展来源 ID，**自身不直接打开 SQLite**，仅做 `stdio (<=1MB 帧) ↔ 本机私有 Socket (core.sock, 0600 权限)` 转发。 |
| **唯一本地 Core 数据服务（Active Core Writer）** | 持有排他锁 `core.lock` 并监听 `core.sock` 的**全机唯一有效 SQLite 写入进程（数据库与大档案/媒体哈希置于同进程专用 `worker_threads` 工作线程，绝不阻塞窗口主线程事件循环）** | **唯一持有 `core.sqlite` 写入连接与 `media/` 引用计数串行队列**。首版正式由菜单栏常驻的 Electron 进程承载（用户主动点菜单栏「彻底退出」后暂停共享库读写，后续按需评估独立后台进程，见 [ADR-009](./DECISIONS.md#adr-009)）。 |

---

## 2. 现状到目标的架构图与渐进拆层路线

### 2.1 方案 C 的定位和依赖矩阵（ADR-010）

| 目录 | 负责 | 可依赖 |
| --- | --- | --- |
| packages/contracts | 跨端形状、错误、校验 | 纯 TypeScript |
| packages/domain | 账号、权限、过滤、收藏、检索和迁移规则，显式传入时间 | contracts |
| packages/data-service | server 管锁、授权与连接，engine 在 Worker 内操作 SQLite，protocol 管帧 | Node、contracts、domain |
| packages/ui | 主题变量、回顾与统计共享视图。宿主通过组件参数注入数据与操作。可读取用户主动选择的浏览器 File，不直接访问存储、Node 或宿主 API | CSS、React、React DOM、contracts、domain |
| apps/desktop/src/main | index 启动，composition 装配，core 管系统能力，business 编排用例 | 业务通过接口使用宿主，装配层接入 data-service |
| apps/desktop/src/ipc、preload、renderer | Main 按真实发送者和角色验证，桥仅暴露具名方法，页面经 runtime 调用 | 页面可用纯规则、契约、共享视图和样式 |
| apps/desktop/src/native-host | 独立 stdio 与 Socket 桥 | Node、protocol |
| apps/extension/src | entrypoints 只启动，main 负责 MV3 唤醒、存储和业务，messaging 负责入参，renderer 通过 runtime 使用平台 | contracts、domain、共享视图和样式 |

禁止跨应用、跨业务直接依赖。跨包限显式公开入口。测试根以 main、renderer、native-host 或包目录下的 __tests__ 镜像相对源码路径，ipc、preload、messaging 归 main。跨实现契约、联调、端到端和夹具分别位于 tests/{contracts,integration,e2e,fixtures}。移动时同步调整测试。pnpm check:arch 检验导入、运行区与测试发现，pnpm check 另含双端构建和单元测试。

[文件迁移表、生命周期入口、Host 安装与回退步骤](./IMPLEMENTATION.md)给出当前实现边界。下文功能时序仍包含后续产品目标。

### 2.2 目标运行拓扑图（同时展示纯扩展单端路径与配对后共享 Core 路径）

```mermaid
flowchart TB
  subgraph BROWSER["Chrome 浏览器 (支持多 Profile 实例)"]
    CS["x.com 隔离世界 (render/content) / 本地快照逐帖过滤 · 原帖盾牌 · 足迹采样 · 原生书签确认观察"]
    EUI["扩展弹窗与工作台 (render/popup & workbench)"]
    EMAIN["扩展后台 SW (apps/extension/src/main) / 权限与账号校验 · 过滤规则写主 · StorageProvider 路由器"]
    CS <-->|"受检 IPC / storage.local 只读编译快照"| EMAIN
    EUI <-->|"受检 IPC"| EMAIN
    IDB[("扩展 IndexedDB + OPFS / 仅未配对单端模式权威库 / 迁移后冻结为只读备份")]
    EMAIN -->|"模式 A: EXT_IDB"| IDB
  end

  subgraph HOST_BRIDGE["Native Messaging 本机接入层"]
    NHOST["xh-native-host (Chrome 按 Profile 拉起可多实例) / 校验扩展 ID · stdio <-> core.sock 纯转发"]
  end

  subgraph CORE_DESKTOP["Electron 菜单栏常驻应用 & 唯一本地 Core 服务"]
    LOCK["排他单写主锁 core.lock + 私有 core.sock (0600)"]
    CORE["Local Core 服务 (唯一 SQLite 写主 · 迁移状态机 · 提醒调度 · 媒体引用计数事务)"]
    SQLITE[("core.sqlite (WAL + STRICT) / 模式 B: SHARED_SQLITE 唯一权威库")]
    MEDIA[("本地内容寻址媒体仓 media/sha256 / 压缩图文快照 & 按需完整归档")]
    TEMP_MEM["桌面纯内存临时参考池 (DT-01 即关即焚)"]
    DWIN["Electron 主进程窗口与菜单栏控制器 / globalShortcut (Alt+Shift+Space)"]
    DPRE["Preload 窄具名桥 (contextBridge)"]
    DUI["沙盒渲染层 / PaletteWindow (抢焦点) · ReferenceWindow (showInactive) · 桌面工作台"]

    LOCK --- CORE
    CORE --> SQLITE & MEDIA
    DWIN <--> CORE
    DWIN --> TEMP_MEM
    DWIN <--> DPRE <--> DUI
  end

  EMAIN ==>|"模式 B: SHARED_SQLITE (connectNative)"| NHOST
  NHOST ==>|"多 Host 实例汇聚至唯一 Socket"| CORE
```

---

## 3. 全生命周期与故障模式矩阵（10 种运行态全覆盖）

> **核心区分**：「**Core 数据服务可用**（能读写 `core.sqlite`）」与「**桌面 GUI 窗口可接收展示**（能弹出置顶参考卡）」在契约上分成两个独立能力位 `coreReady` 与 `guiReady`。

| 运行状态 | 当前权威库与谁能写 | 能查哪些资料 | 能否「发到桌面参考卡」(DT-01) | 全局快捷键与定时提醒 | 用户看到的明确状态与恢复路径 |
| --- | --- | --- | --- | --- | --- |
| **1. 仅装扩展（未装桌面）** | 扩展 `IndexedDB + OPFS`（仅扩展 `main` 写） | 扩展内收藏、有效足迹、扩展导入的本人档案 | 否（原帖菜单不展示或提示需安装桌面助手） | 浏览器内扩展快捷键与 `chrome.alarms` 正常 | 100% 独立完整可用，无任何“未连接”报错骚扰 |
| **2. 已装桌面但尚未配对** | 扩展仍写 `IndexedDB`；桌面仅可读演示样本或空引导态 | 两端尚未互通，各自独立 | 否（点击提示“请先完成本机一键配对”） | 桌面快捷键可唤起并引导配对；扩展提醒归扩展发 | 桌面工作台与扩展设置页均展示「发现本机桌面端 · 点击配对并迁移」 |
| **3. 配对后数据迁移进行中** | **分区写冻结窗口**（源 `IDB` 置只读，目标 `SQLite` 写入 `staging` 批次；过滤开关仍可用） | 旧已存列表只读可看；新主动收藏提示“正在迁移本机资料（约数秒），请稍候重试” | 临时内存参考卡可发，但卡上“保存收藏”按钮暂置等待迁移完成 | 迁移切换瞬间挂起闹钟触发，切完去重恢复 | 进度条显示分批复制与校验进度；中途崩溃自动按权威指针无损恢复（见 §4） |
| **4. 已配对双端正常运行** | **唯一 `core.sqlite`**（由持有 `core.lock` 的 Core 进程串行写；旧 `IDB` 封存禁写） | **双端完全一致**：收藏、提醒、已读、本人档案及已授权有效足迹（无需另存桌面） | **完全可用**（`showInactive` 置顶，不抢焦点） | 桌面快捷键可用；**该分区提醒统一由桌面 Core 调度（扩展停发同分区闹钟防重）** | 网页点原生书签即落共享库，关 Chrome 前后两端状态实时一致 |
| **5. Chrome 完全退出，桌面仍在菜单栏** | **唯一 `core.sqlite`**（桌面主进程直接调内嵌 Core 读写） | **已选分区全部已迁移/已存收藏、本人档案与尚未过期的已入库足迹**；仅网页实时过滤开关呈只读 | 不适用（浏览器未开）；已打开的内存参考卡继续可用 | **100% 可用**（从全屏 VS Code 秒查今天在网页点的收藏并改已读） | **不再提示“未查询扩展收藏”**！仅在设置页扩展实时开关旁标“浏览器未运行” |
| **6. 桌面关闭全部窗口（仍驻留菜单栏）** | **唯一 `core.sqlite`**（菜单栏主进程继续持有 Core） | 扩展端读写共享库 **100% 正常**；按快捷键即时重开轻量浮窗检索 | **可用**（收到发送请求时按需创建/复用 `ReferenceWindow.showInactive()`） | **100% 可用**（空闲销毁工作台 Renderer 省内存） | macOS 默认无 Dock 图标，右上角菜单栏图标常驻 |
| **7. 用户主动彻底退出桌面（`Quit`）但扩展仍在跑**<br/>（首版已拍板取舍） | `core.sqlite` 暂停服务（**严禁悄悄退回写旧 `IDB`**！） | 网页过滤 **100% 照常**；共享收藏与足迹**暂停读写并停止被动采样** | **不可用**（`guiReady=false`，不重开窗口、不静默排队） | 桌面快捷键已注销；错过的提醒在下次启动时补查展示 | 退出菜单旁明确告知将暂停共享收藏/足迹与浮窗；网页确认 X 原生收藏成功后提示 **「已存到 X，本机未保存。启动 X-Helper 后可重试」**（**仅原帖仍在页内且同号同帖一致时允许重试，关页/换帖后不建隐形正文缓存队列**） |
| **8. Core 服务崩溃或数据库锁故障** | 无人可写（旧 `IDB` 保持封存只读） | 首页过滤（走 `storage.local`）**不受影响照常运行**；找回查询报明确错误状态「本地数据服务故障」 | 失败并立即回执，不积压 | 自动尝试有限次（如最多 2 次指数退避）重启内嵌服务 | 严格区分「确定未保存」与「超时保存状态待核对（重连自动对账）」 |
| **9. 用户主动撤销配对（Unpair）** | 用户选择：① **导回扩展 `IndexedDB` 后解绑**（切回 `EXT_IDB` 写主）；或 ② **仅断开连接**（扩展切回干净/备份后新开 `EXT_IDB` 纪元，桌面保留当时 SQLite 数据） | 解绑后两端彻底恢复物理独立，互不可见后续增量 | 拒绝（返回 `UNPAIRED`） | 两端各自接管自身端内提醒 | 明确区分「仅断开配对」与「断开并清空某一端数据」两个独立动作 |
| **10. 卸载一端或协议主版本不兼容** | • 卸载扩展：桌面 `core.sqlite` 与媒体毫发无损，继续离线可用；<br/>• 意外直接拖废纸篓卸载桌面：扩展可在设置页点「从本机封存备份恢复或切回纯扩展模式（显式新纪元确认）」；<br/>• 版本不兼容：握手拒绝，过滤照常，提示升级较旧一端 | 见左 | 拒绝并提示版本不兼容或未找到 Host | 桌面在线则桌面侧可用 | 任何情况下不静默覆盖用户已存数据 |

---

## 4. 多实例并发、迁移状态机与五点崩溃恢复推演

### 4.1 两个 Chrome Profile + Electron 同时启动与 Host 多实例仲裁

1. **为什么不会产生多写主且不卡死浮窗**：Chrome 为 Profile A 和 Profile B 分别拉起 `xh-native-host` 实例 #1 和 #2；两个 Host 均**不打开 `core.sqlite`**，仅连接 `core.sock`。持有 `core.lock` 的 Electron 进程在**专用 `worker_threads` SQLite 工作线程**内单连接串行执行事务与媒体 GC，主线程仅管窗口与快捷键，保证大档案导入期间连续唤起搜索浮窗依然流畅。
2. **Chrome 105+ `connectNative` 60s 主动释放策略与反向不可唤醒约束**：
   - 官方规范（[Service Worker Lifecycle #chrome-105](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle#chrome-105)）确认活跃 `connectNative` 端口会维持扩展 SW 运行；`60 秒空闲主动释放` 是本项目为省电设计的自有策略（会话期内普通连续搜索复用同一已打开端口，**绝不每次按键用 `sendNativeMessage` 反复创建新 Host 进程**）。
   - **61 秒断开后的桌面设置行为**：端口主动释放后，即便 Chrome 仍在运行，桌面也无反向通道直接唤醒休眠的扩展 SW；因此桌面端属于扩展写主的「首页过滤」开关**严格按当前是否存在活跃配对端口决定可操作性**（无活跃连接时置灰提示“扩展连接已休眠，打开 X 或扩展面板后可同步修改”，重连时第一时间先读当前最新 `rev`）。
3. **不可变 `partitionId` 与同账号双 Profile 统一六动作授权**：
   - 分区主键为不可变 `partitionId`（`@handle` 仅作显示线索，**严禁仅凭同名自动合并两个 Profile**；接入已有分区须核实稳定账号 ID 或经用户显式确认绑定）。
   - 统一采用 [DATA-AND-CONTRACTS.md §3](./DATA-AND-CONTRACTS.md#3-权限核验与连接管理规则) 的六项动作授权位 `{ send_ref_card, read_search, write_bookmarks, write_footprints, manage_settings, import_delete }`，每次请求同时校验 `(pairingId, partitionId, sessionEpoch, authRev)`；仅获 `send_ref_card` 的 Profile 发出参考卡后，不能绕过收藏写授权静默入库；撤销 Profile B 的配对不影响已连接 Profile A 的既有写入归属。

### 4.2 正反向对称冻结迁移状态图与确定性冲突合并推演

```mermaid
stateDiagram-v2
  [*] --> EXT_IDB_ACTIVE: "仅装扩展 / 未配对 (authority=EXT_IDB, epoch=1)"
  EXT_IDB_ACTIVE --> FWD_FREEZING: "确认绑定 partitionId & 范围 -> 持久化 migrationId, 冻结源 IDB 新写并排空在途操作"
  FWD_FREEZING --> FWD_COPY_VERIFY: "分批复制收藏/有效足迹/档案/媒体 -> 校验行数与 SHA-256"
  FWD_COPY_VERIFY --> EXT_IDB_ACTIVE: "取消 / 空间不足 / 校验不匹配 -> 清理 SQLite staging, 解除 IDB 冻结"
  FWD_COPY_VERIFY --> FWD_COMMITTING: "扩展先持久标记 COMMITTING (未知结果期间保持写冻结!), 请求 Core 提交"
  FWD_COMMITTING --> SHARED_ACTIVE: "Core 原子提交 authority=SHARED_SQLITE, epoch=2 -> 扩展立即物理清空旧 IDB 足迹副本与同区闹钟"
  SHARED_ACTIVE --> REV_FREEZING: "用户选迁回扩展解绑 -> Core 持久记录 migrationId, 冻结 SQLite 该分区新写并排空在途操作!"
  REV_FREEZING --> REV_COPY_VERIFY: "分批导出至扩展 IDB staging 并校验 (期间桌面尝试第19笔写入被冻结拦截提示)"
  REV_COPY_VERIFY --> SHARED_ACTIVE: "回迁中断或校验失败 -> 清理扩展 staging, 恢复 SQLite epoch=2 读写"
  REV_COPY_VERIFY --> REV_COMMITTING: "持久标记待核对 -> 扩展落盘确认后 Core 原子切换 authority=EXT_IDB, epoch=3"
  REV_COMMITTING --> EXT_IDB_EPOCH3: "回迁完成并吊销配对 (若丢回执重连按同一 migrationId 对账裁决)"
```

#### 虚构数据集确定性合并推演（消除二选一歧义）
设想 `partitionId = "part_01mori"`（显示名 `@mori`）准备从扩展迁入共享 SQLite：扩展 `IDB` 存有 **15 条收藏**（含 3 张 OPFS 压缩图）、**120 条足迹**（其中 18 条按 Core 时钟已满 7 天过期）、**2 个未来提醒**；桌面 `core.sqlite` 同一确认绑定的 `part_01mori` 原本已有 **4 条收藏**（其中仅 `postId = "9001"` 两边重叠：扩展侧 `status='unread', statusUpdatedAt=1000` 设了周六提醒且有 1 张压缩图；桌面侧昨天已标 `status='read', statusUpdatedAt=2000` 无图）：
1. **预检与冻结**：弹窗告知有效足迹桌面可见范围（18 条过期足迹丢弃），持久写入 `migrationId` 冻结两边该分区新写并排空在途队列。
2. **唯一确定性合并顺序**：同帖重叠时，阅读状态**固定取 `statusUpdatedAt` 时间戳最新者**（时间戳相同时按 `archived > read > unread` 裁决，不再保留二选一模糊口径）→ `postId = "9001"` 定为 `read` 并自动将关联周六提醒置为 `cancelled`；正文取非节选且更完整者；媒体集合求并集保留该压缩图（`ref_count = 1`）。**合并后标准结果必为：`15 + 4 - 1 = 18` 条不同收藏、`102` 条有效足迹、`1` 条待触发未来提醒**。
3. **切换后即刻清足迹与正反向九类异常闭环**：
   - 正向 **① 复制中断 / ② 校验失败**：账本仍在 `epoch=1`，清 staging 解冻恢复；**③ Core 已提交 `epoch=2` 但丢回执**：扩展因持久处于 `COMMITTING` 保持写冻结绝不写旧 `IDB`，重连携带同一 `migrationId` 向 Core 对账推进至 `SHARED_ACTIVE`，并**立即物理清空旧 `IDB` 中的全部足迹副本**（防止旧备份绕过 7 天期限！）；**④ 切完首写后崩溃**：账本稳居 `epoch=2`，新收藏不丢。
   - 反向回迁 **⑤ 回迁复制中途崩溃 / ⑥ 回迁期间桌面尝试写入第 19 条收藏**（因 `REV_FREEZING` 被明确拦截提示迁移中，绝不产生扩展只拿到 18 条而漏掉第 19 条的静默丢数据！）/ **⑦ 回迁提交后丢回执**（保持双端写冻结直至按 `migrationId` 向 Core 核实 `epoch=3`）/ **⑧ 迁移窗口内旧闹钟到期**（触发前核验冻结态延后至新权威端单次补查）/ **⑨ 另一 Profile 仍在线连接**（收到 `authorityEpoch` 变更广播后强制重新握手对齐）。

---

## 5. 四条关键业务时序图（均含超时/断连/结果未知失败分支）

### 5.1 时序一：网页点击 X 原生书签 → 自动落入共享 SQLite → 关掉 Chrome → VS Code 离线找回并标已读

```mermaid
sequenceDiagram
  autonumber
  participant U as "用户"
  participant XDOM as "X 网页隔离世界 (content)"
  participant EMAIN as "扩展后台 SW (StorageProvider)"
  participant CORE as "本地 Core (唯一 core.sqlite + media/)"
  participant DPAL as "Electron 快捷浮窗 (全屏 VS Code 上)"

  U->>XDOM: 在帖子 (@linmo, 含 github.com/demo/perf 与 1 张图) 点击 X 原生书签按钮
  XDOM->>XDOM: 记录点击意图，经稳定确认窗口核验按钮维持 removeBookmark 且节点未发生虚拟列表换帖（乐观变色后延迟失败或撤回时绝不承诺 X 已成功！）
  alt X 线上失败弹回、用户即刻撤回、节点已换帖 或 命中本地 bm_tombstones 抑制表
    XDOM->>XDOM: 取消自动采集，不写入本地库（防误存与防已删收藏复活！）
  else 确认 X 原生收藏成功
    XDOM->>EMAIN: bookmark.autoCapture({ partitionId: "part_01mori", mutationId: "m1", postSnapshot, imageUrls })
    EMAIN->>CORE: Native Messaging 单次事务 upsertBookmark(epoch: 2, mutationId: "m1", textSnapshot)
    alt 分支 A1：明确无法连接 Core（例如用户已主动彻底退出 Electron）
      CORE--xEMAIN: 明确返回 CORE_UNAVAILABLE
      EMAIN-->>XDOM: 返回 { state: "DEFINITE_NOT_SAVED" }
      XDOM->>XDOM: 轻提示「已存到 X，本机未保存。启动 X-Helper 后可重试」(仅原帖仍在页内且同号同帖时可原地重试；绝不偷写旧 IDB!)
    else 分支 A2：请求已发出但中途闪断/2s 超时丢回执
      CORE--xEMAIN: 结果未知 TIMEOUT_UNCONFIRMED
      EMAIN-->>XDOM: 返回 { state: "SAVE_PENDING_VERIFY" }
      XDOM->>XDOM: 轻提示「已存到 X，本机保存状态待核对」(恢复连接后凭原 mutationId="m1" 先对账，不一律逼用户重存!)
    else 分支 B：Core 权威文本落盘成功，异步拉取压缩快照图
      CORE-->>EMAIN: { ok: true, status: "TEXT_SAVED_MEDIA_PENDING" }
      EMAIN-->>XDOM: 轻提示「正文已保存，图片处理中」（若图片写完前关浏览器，下次打开仍保正文并标图片未完可补试）
      EMAIN->>CORE: 流式分块 (<=512KB) 写入压缩图片至 media/sha256 并更新 media_status="thumb_saved"
    end
  end

  Note over U,EMAIN: 晚上：用户彻底退出 Chrome 浏览器；随后在全屏 VS Code 按 Alt+Shift+Space
  U->>DPAL: 粘贴 "https://github.com/demo/perf"
  DPAL->>CORE: queryPartition({ viewer: "mori", repoKey: "github.com/demo/perf" })
  CORE-->>DPAL: 直接从同一 core.sqlite 命中白天的收藏（含本地压缩图快照，零需“另存到桌面”）
  U->>DPAL: 按 Enter 复制链接回原光标，并顺手执行「标为已读」
  DPAL->>CORE: updateReadStatus({ viewer: "mori", postId, status: "read" }) -> 取消关联未发提醒
  Note over U,XDOM: 次日打开 Chrome 扩展工作台查同帖 -> 直接读同一 core.sqlite 显示「已读」；后在 X 取消原生书签 -> 本地快照依然保留！
```

### 5.2 时序二：发到桌面临时参考卡（`DT-01`，独立于足迹与收藏，远端窗口不在时不静默排队）

```mermaid
sequenceDiagram
  autonumber
  participant U as "用户"
  participant CS as "X 原帖盾牌菜单"
  participant EMAIN as "扩展后台 SW"
  participant DMAIN as "Electron 主进程 (内存池 + ReferenceWindow)"
  participant CORE as "本地 Core (core.sqlite)"

  U->>CS: 点「发到桌面参考」(生成唯一 reqId="r9")
  CS->>EMAIN: ref.send({ viewer: "mori", reqId: "r9", displayedSnapshot })
  EMAIN->>DMAIN: 经 Native Host 投递 ref.open (核验 guiReady 窗口接收能力)
  alt Electron 已彻底退出 (guiReady === false)
    DMAIN--xEMAIN: 无 GUI 接收端 (不擅自重开 Electron 窗口，不静默落盘排队!)
    EMAIN-->>CS: { ok: false, code: "DESKTOP_GUI_OFFLINE" }
    CS->>CS: 提示「桌面参考窗未运行，未发送」
  else 发送后超时丢回执，用户再次重试 (沿用同一 reqId="r9")
    DMAIN->>DMAIN: 首次已建内存卡并调 showInactive()；重试命中 reqId="r9" 幂等复用同卡并补发就绪回执
    DMAIN-->>EMAIN: { ok: true, reqId: "r9", uiReady: true }
    EMAIN-->>CS: 发送端同一时钟记录「发起->收到就绪回执」耗时，提示「已置于桌面参考窗」
    opt 用户在参考卡点「保存收藏」 vs 直接点「关闭 ×」
      U->>DMAIN: 若点「保存收藏」-> 核对卡片原始归属仍为 @mori（切到 @work 后禁止混存进 @work！）-> 写入当前分区唯一权威库 CORE
      U->>DMAIN: 若点「关闭 ×」-> 清除主进程与渲染层全部内存引用，磁盘 0 写入
    end
  end
```

### 5.3 时序三：项目来源检索（`DT-02`，同帖合并三类记忆、过期足迹字段即时剥离）

```mermaid
sequenceDiagram
  autonumber
  participant U as "用户"
  participant UI as "桌面快捷浮窗 / 扩展工作台"
  participant CORE as "分区权威存储 (core.sqlite 或单端 IDB)"

  U->>UI: 在明确选定 @mori 分区后输入 "owner/repo" (querySeq=12)
  UI->>CORE: searchUnified({ viewer: "mori", query: "owner/repo", querySeq: 12, expectedClearEpoch })
  CORE->>CORE: 以权威存储自身当前时钟 nowTs 过滤：剔除 expiresAt <= nowTs 或已关闭的足迹！
  Note over CORE: 假设 postId="77" 旧收藏仅存文字摘要，3 天前足迹曾记下展开的 github.com/owner/repo，但今天足迹刚满 7 天过期（或刚被清空）
  CORE->>CORE: 剥离过期足迹独有外链索引 -> postId="77" 不再因旧足迹外链被搜出！
  CORE-->>UI: 返回有效合并行（同帖合并为 1 行，分列：看过日期 / 收藏日期 / 本人发布年月 + 来源版本）
  alt 返回途中用户刚执行了「清空足迹」或「切换分区」
    UI->>UI: 校验响应携带的 clearEpoch / viewer 与当前不一致 -> 立即丢弃旧结果，严禁回填！
  else 校验有效（若无匹配，严格区分“已查范围无匹配 / 来源模块已关闭 / 迁移未完成 / 服务故障”）
    UI->>UI: 渲染结果；普通 Enter 复制唯一明确外链，Cmd/Ctrl+Enter 复制原帖地址，Cmd/Ctrl+O 打开原帖
  end
```

### 5.4 时序四：在桌面端修改扩展首页过滤开关（版本 7→8 提交后丢回执的防重放对账）

```mermaid
sequenceDiagram
  autonumber
  participant U as "用户"
  participant DSET as "桌面设置页"
  participant EMAIN as "扩展后台 (过滤开关唯一写主)"

  U->>DSET: 点击首页过滤开关 (@mori, 当前已知 rev=7, off -> on)
  DSET->>EMAIN: filter.setEnabled({ viewer: "mori", enabled: true, expectedRev: 7, mutationId: "t1" })
  EMAIN->>EMAIN: 校验通过，已将本地存储从 rev=7 提交更新为 rev=8 (enabled: true)
  EMAIN--xDSET: 回执途中连接突然闪断丢失！
  DSET->>DSET: 超时未收到回执 -> 禁止谎报“更改未生效”，也禁止谎报“已保存”！显示「状态待核对」并锁定防重发
  Note over EMAIN: 断线期间，用户在浏览器弹窗里又手动关掉了过滤 -> 扩展实际状态推进到了 rev=9 (enabled: false)
  DSET->>EMAIN: 重连恢复后只读发起 filter.getState({ viewer: "mori" })（严禁自动重放刚才 expectedRev=7 的旧开启请求！）
  EMAIN-->>DSET: 返回最新权威值 { viewer: "mori", enabled: false, rev: 9 }
  DSET->>DSET: 解除待核对态，如实对齐渲染为最新 rev=9 (关闭态)
```

---

## 6. 关掉任一模块时的系统解耦行为

| 用户关闭或未安装项 | 其余模块与另一端的精确运行表现 |
| --- | --- |
| **关闭首页过滤（F01）** | 立即移除全部遮罩并释放主栏重型观察（仅留轻量身份槽监听）；原帖原生书签自动收藏、发到桌面参考卡、足迹采样、时间轴被动增量与桌面检索 **100% 正常运作**。 |
| **关闭浏览足迹（F03）** | 立即停止页面停留与交互采样，两端统一搜索立即隐藏全部足迹来源；独立收藏、原生书签快照、同作者重逢提醒（读收藏未读作者集）、个人时间轴与发到桌面参考卡 **100% 正常运作**。 |
| **关闭收藏模块（F06）** | 停止监听 X 原生书签自动抓取、停止每日回顾与重逢提醒、搜索隐藏收藏源；首页过滤、浏览足迹、个人时间轴与纯内存“发到桌面临时参考卡”（隐藏卡上保存收藏按钮）照常运作。 |
| **未安装或彻底退出 Electron 桌面** | 只装扩展用户在扩展工作台与工具栏内拥有完整的过滤、足迹、收藏图文快照（OPFS）与本人档案导入能力；已配对用户退出桌面期间网页过滤照常，共享库写入按 §3 第 7 行执行诚实提示与重试，绝不脑裂回写旧库。 |
