# X-Helper 最小权限、隐私寿命、本机洞察与体验验收度量规范（v3）

> **文档状态**：规划草案 v3.1（已完成第三轮复审定向补丁 · 拆开「阅读完成率」与「已处理比例」，区分冷启动首唤与隐藏热唤）  
> **适用阶段**：Phase 1–5 双端权限最小化、三类数据边界、体验对照验收与本机诊断/洞察  
> **官方规范核验日期**：2026-12-25  
> **评审总入口**：[docs/planning/README.md](./README.md)

---

## 1. 平台官方规范核验与双端最小权限清单（核验于 2026-12-25）

### 1.1 一手平台机制与商店合规事实表

| 规范领域 | 经官方一手资料核实的准确事实 | 官方权威参考 |
| --- | --- | --- |
| **MV3 后台生命周期与 `connectNative` 保活纠偏** | **重要修正**：自 **Chrome 105** 起，活跃的 `runtime.connectNative()` 端口**会维持扩展 Service Worker 持续运行，不会在 30 秒空闲时自动断开**；只有当 Native Host 进程退出或任一端主动断开端口后，SW 才恢复常规 30 秒空闲休眠生命周期。因此扩展在无在途请求、无打开工作台且空闲满 `60s` 时必须**主动 `port.disconnect()`**，避免阻止浏览器后台休眠。 | - [Extension service worker lifecycle (Chrome 105+)](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle#chrome-105)<br/>- [Native messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) |
| **Chrome 存储配额、OPFS 与权限警告** | 1. `chrome.storage.local` 默认上限 `10 MB`；扩展源 `IndexedDB` 与 **OPFS（Origin Private File System）** 共享浏览器按磁盘动态分配的源配额，配合无安装警告的 `"unlimitedStorage"` 可安全承载单端模式下的个人档案与收藏压缩图文快照。<br/>2. 仅新增会触发**新权限警告**的权限或扩大高敏主机范围时，升级才会自动停用扩展等待用户重授；`optional_host_permissions` 按需请求公开名单静态源域名。<br/>3. 隔离世界内容脚本默认可访问 `storage.local`，“仅 `src/main` 写入、敏感业务库不裸放全局 `storage.local`”由本项目架构边界与 ESLint 强制执行。 | - [Storage and cookies](https://developer.chrome.com/docs/extensions/develop/concepts/storage-and-cookies)<br/>- [Permission warnings](https://developer.chrome.com/docs/extensions/develop/concepts/permission-warnings)<br/>- [chrome.permissions](https://developer.chrome.com/docs/extensions/reference/api/permissions) |
| **CWS 单一用途、用户数据政策与商店指标口径** | 1. **单一用途区分（对应 Q7 vs F07）**：仅为已收藏帖子在私有存储保存防失效图文快照直接服务于“本地阅读与资料找回”单一用途（不申请 `downloads` 往系统下载目录批量导视频）；而流内任意视频通用嗅探下载器易触碰单一用途红线，继续后置。<br/>2. **Limited Use**：只采集直接服务于用户所开启功能的最小本地数据，严禁外传、出售或远程下发可执行逻辑。<br/>3. **商店后台指标限制**：CWS 控制台 `Users` 统计的是近 7 天**加载过该扩展的浏览器数**（含从未点开功能的用户），**绝不能充当真实活跃度或功能留存率**。 | - [Single purpose / Quality guidelines](https://developer.chrome.com/docs/webstore/program-policies/quality-guidelines)<br/>- [Limited Use policy](https://developer.chrome.com/docs/webstore/program-policies/limited-use)<br/>- [Analyze store listing metrics](https://developer.chrome.com/docs/webstore/metrics) |
| **Electron 窗口、全局快捷键与 IPC 安全** | 1. 渲染进程强制开启 `contextIsolation: true, sandbox: true, nodeIntegration: false`，`preload` 仅暴露具名参数化动作，主进程校验所有 IPC `event.senderFrame`（严禁透传任意 SQL 或任意文件路径）。<br/>2. 打包阶段关闭 `FuseV1Options.RunAsNode: false` 防止签名二进制被本地脚本借壳提权。<br/>3. `app.hide()` 与 `win.showInactive()` 的官方 API 文档**并未承诺“跨全屏空间 100% 恢复原应用具体光标行”**，全屏焦点恢复必须以真机逐场景实测为准。<br/>4. `globalShortcut.register` 遇冲突返回 `false`，且注册成功后仍需在编辑器内核对是否拦截宿主快捷键。 | - [Electron Security Checklist](https://www.electronjs.org/docs/latest/tutorial/security)<br/>- [Electron Fuses (RunAsNode)](https://www.electronjs.org/docs/latest/tutorial/fuses#runasnode)<br/>- [Electron BrowserWindow](https://www.electronjs.org/docs/latest/api/browser-window)<br/>- [Electron app](https://www.electronjs.org/docs/latest/api/app)<br/>- [Electron globalShortcut](https://www.electronjs.org/docs/latest/api/global-shortcut) |

### 1.2 双端最小权限红线

- **Chrome 扩展端分期权限**：
  - Phase 1：仅 `permissions: ["storage"]`，内容脚本仅 `https://x.com/*`，零 `host_permissions`（可选本地桥接试验仅在开发试验包测 `optional_permissions: ["nativeMessaging"]`）。
  - Phase 2–5：基础 `["storage", "alarms", "unlimitedStorage"]`（均无安装警告弹窗）；按需 `optional_permissions: ["nativeMessaging", "notifications"]`；按需 `optional_host_permissions`（仅限公开名单纯数据静态源）。
  - **全程严禁申请**：`cookies`、`history`、`webRequest`、`clipboardRead`、`https://github.com/*` 页面读取权限，且 Phase 1–5 主包不申请 `downloads`。
- **Electron 桌面端零窥探红线**：
  - 渲染层 CSP 锁定 `connect-src 'none'`；主进程默认纯离线（不请求 X、不请求 GitHub、不后台解 `t.co` 短链）；
  - **严禁后台监听系统剪贴板、严禁挂载全局键盘钩子（Keylogger）、严禁轮询记录用户前台活动窗口历史、严禁直接读取 Chrome Profile 内部磁盘目录**；首周窗口试验**不申请 macOS 系统级“辅助功能（Accessibility）”权限**。

---

## 2. 严格区分三类本机数据与未来联网遥测（落实 Q12）

为防止统计功能变相演变成第二套浏览历史，本架构将以下四类数据在物理表、开关控制和生命周期上彻底分开：

| 数据类别 | 目的与包含内容 | 默认状态与存储位置 | 隐私铁律与清除语义 |
| --- | --- | --- | --- |
| **1. 本地必要业务数据** | 用户主动使用的过滤名单、收藏及图文快照、已读与提醒、本人时间轴、以及用户主动开启后的 7天/1000条浏览足迹 | 仅在用户使用对应功能时写入分区唯一权威库（`EXT_IDB` 或 `core.sqlite` + 本地媒体仓）；足迹默认关闭 | 100% 留在本机；按账号分区物理隔离；足迹到期在读写迁全链路强制剥离；绝不外传 |
| **2. 本机持久使用洞察**<br/>（Local Usage Insights） | 面向用户自身知情与空间管理的**极简纯整数粗聚合计数**（见 §3） | 仅已核实身份的扩展本机库可用。默认暂停，逐库主动开启，仅本机可见。可暂停或确认清空 | **绝对禁止包含任何账号名、原帖 `postId`、作者 `@handle`、正文、URL、搜索词、名单内容或单条时间戳明细！** 绝不能反推出看过哪条帖子 |
| **3. 短期内存验收诊断**<br/>（Ephemeral Diagnostics） | 仅用于研发阶段与用户自查排障的 9 项运行期质量计数与延迟分位桶（见 §5） | **默认关闭**；仅在设置中手动打开「临时验收诊断」时驻留当前进程内存 | 跨进程仅用内存一次性序号配对耗时；中断轮次标为 `incomplete`；**关闭诊断、切号或退出进程立即从内存彻底销毁，零磁盘写入** |
| **4. 未来联网遥测**<br/>（Opt-in Telemetry） | **首版零建设**（无自建统计后台、无任何联网行为打点、无 GA/Sentry/PostHog 等第三方 SDK、无持久设备 ID） | **不存在 / 冻结** | 未来若评估引入，必须走独立评审与显式单独 Opt-in 授权，严禁默认搭载 |

---

<a id="local-insights"></a>
## 3. 本机使用洞察（Local Usage Insights）最小字段规范（对应 Q12）

当前交付范围以[使用历史指南](../INSIGHTS-HISTORY.md)为准。即时卡从当前权威库只读计算，历史卡只在用户主动开启后按分区和自然日累计「新增收藏」及「主动转为已读」两项成功次数，不回填。开关和日桶不随双向迁移复制。首次开启保存分区时区，两张卡以同一日界计算。历史最多保留含当天在内的 90 个自然日，打开看板、相关收藏写入和正向迁移首次冻结时清理过期日桶，暂停期间也执行。未运行时不承诺定点后台清理。

下表是后续指标的设计口径，未交付的字段不构成采集授权。本机洞察仅回答“工具在本地帮我挡了多少干扰、存了多少资料、读完了多少收藏、占了多少磁盘”，**严禁展示按公式拍脑袋推算的“累计为你节省了 X 分钟”等虚假数字，也严禁把“复制链接次数”包装成“真实找回成功率”**。

| 聚合字段名 | 统计粒度与精确口径 | 分子 / 分母与观察周期说明 | 关闭与清空行为 |
| --- | --- | --- | --- |
| `masked_posts_count` | 按本地自然日桶（`YYYY-MM-DD`）累加的纯整数：首页实际完成等高遮罩挂载的唯一外层帖次数 | 仅计最终生效的遮罩（因晚到转发标记被程序自动撤销的不计入） | 关闭洞察开关后立即停止累加；点击「清空统计」物理删除全部历史日桶行 |
| `bookmarks_added_count` | 按自然日桶累加的新增本机收藏条数（分列 `native_linked` 原生联动与 `manual_only` 仅存本地两个纯整数） | 幂等更新已有同帖不重复累加 | 同上（清空统计不影响已保存的收藏业务数据本身） |
| `rereads_completed_count`、**收藏阅读完成率** 与 **已处理比例**（严格拆分） | • **阅读完成率分子**：观察周期内新增且未删的那同一批收藏中，由用户**主动确认标记为 `read`** 的条数（**不含归档！** 因为归档也可能代表放弃阅读直接归档）；<br/>• **已处理比例分子**：同一批收藏中主动标为 **`read` + `archived`** 的合计条数；<br/>• 收到通知、点开通知或打开回顾列表均不计入！ | **同一群组（Cohort）对齐分母：近 30 天新增且当前未删除的那批本机收藏总数**：<br/>$$\text{阅读完成率} = \frac{\text{该批收藏中已标 read 数}}{\text{该批新增且未删收藏总数}}, \quad \text{已处理比例} = \frac{\text{该批收藏中 (read + archived) 数}}{\text{该批新增且未删收藏总数}}$$<br/>（分母为 `0` 显 `暂无样本 (0/0)`；界面**严格区分「清空历史日桶趋势统计」与「当前现存收藏存量实时值」**） | 关闭洞察后停止记录历史日桶，清空统计仅归零历史日桶而不篡改收藏存量状态 |
| `verified_recall_actions_count` | 在快捷浮窗或工作台检索结果上实际触发的可验证操作次数（纯整数：复制外链 + 复制原帖/正文 + 打开原帖） | **界面明确标注为「检索结果操作次数」**（因为工具不窥探外部编辑器，无法单凭复制断言用户一定找对了资料；真实找回成功率统一由 §4.1 试用任务核验） | 关闭停计，清空归零 |
| `local_storage_usage_bytes` | 实时只读核算：`数据库文件字节数` + `默认压缩快照媒体字节数` + `按需完整归档媒体字节数` + `封存旧备份字节数` | 实时按本地文件/配额状态计算，直接联动「仅清理媒体保留文字」与「清理旧备份」按钮 | 属于存储空间管理基础读数，随物理文件清理即时下降 |

---

<a id="ux-experiments"></a>
## 4. 阶段验收的四大体验与性能基线规程（吸收第二轮复审 §4）

### 4.1 四项必交体验证据与测量纪律

| 用户核心收益目标 | 对照实验与分阶段执行方案 | 必报指标、严格分母与防失真纪律 | 验收归属阶段 |
| --- | --- | --- | --- |
| **1. 首页更安静**<br/>（自然阅读收益，与受控技术门禁 `G1` 分表报告） | 使用**试用前预先选定**的日常自然名单（严禁边测边加高频号凑数；若尚无自然名单则仅测受控 `G1`，自然收益如实填“待测”）。同一人、同一账号与首页栏目做 **2×2 交替**（关 50 外层帖 → 开 50 → 开 50 → 关 50，回滚重看不重算），另按顺序抽查最多 10 条遮罩展开核对。 | • **每百帖净少几次打断**：<br/>$$\Delta I_{100} = \frac{100 \sum C_{\text{off}}}{\sum N_{\text{off}}} - \frac{100 \sum (C_{\text{on}} + H_{\text{on}})}{\sum N_{\text{on}}}$$<br/>其中 $H_{\text{on}}$ **必须计入遮罩自身吸睛、好奇点开查看和纠错带来的打断成本**！<br/>• 附：**规则误遮数（出现 1 例即阻断修 Bug）**、1–5 顺畅度与 7 日回访留用意愿。 | Phase 1 / Phase 2 |
| **2. 参考窗确实有帮助**<br/>（`DT-01` 对照实操） | 对照帖子配置/命令修改 VS Code 代码的同类任务，交替用**惯常做法**（截图 / 反复 `⌘Tab` 切浏览器）与 **发到桌面置顶参考窗** 完成。 | • **送达率分母 = 已接受的独立发送请求总数**（含接受后连接失败的请求；被防抖合并的连点单列；自动重试沿用原 `reqId`；两个独立请求复用同一张卡也须各自收到回执）；<br/>• **耗时由发送端同一单调时钟记录「发起请求 → 收到桌面界面就绪回执」**（单列超时未确认与确定失败；`requestAnimationFrame` 回调仅代表首帧排入绘制，**卡片完整、肉眼可读且未抢焦点必须由试用者人工核验**）；<br/>• 报告任务完成率、耗时、窗口切换次数及关卡后零磁盘残留检查。 | Phase 2 |
| **3. 找到并用对资料**<br/>（分 Phase 1 离线样本与 Phase 3 同范围三方对照两次执行） | • **第一次（Phase 1 桌面基线）**：**完全退出 Chrome**，用带水印的桌面虚构样本库，在 **普通窗口 VS Code** 与 **另一全屏空间 VS Code（同时保持桌面工作台与置顶参考窗可见！）** 各做 **10 轮**。<br/>• **第二次（Phase 3 真实检索）**：在同等可查资料范围内交替对比 **惯常方法 vs 扩展工作台 vs 桌面快捷浮窗**；另专测**无匹配、未配对未迁移、足迹已过期、来源未授权/已关闭**四类边界（Chrome 已退出离线时，浏览器方法记为 `不适用 N/A`，若评估重开 Chrome 成本则单独计时）。 | • **成功唯一判据**：把**正确的目标链接准确粘贴回编辑器原光标所在行**（在两个编辑器窗口预置不同文本标记人工核对，**严禁监听外部键盘、剪贴板或窗口历史**；丢焦点需手点鼠标、粘错窗口、选错短链或超时放弃一律计失败并归类原因）；<br/>• 报告：**正确粘回原光标成功率**、失败原因分布、**仅成功轮次的耗时中位数**。 | Phase 1 & Phase 3 |
| **4. 读完收藏与稳定常驻**<br/>（`F06` 再读漏斗与 `Q5` 资源基线） | 区分记录：① 提醒到期到达 → ② 用户打开回顾/详情 → ③ 主动标为 `read` → ④ 归档；并在 macOS 真机测量 Electron 菜单栏常驻四个关键时点的资源与延迟。 | • 报告阅读完成率（明确分母与观察周期）；<br/>• 必交性能基线表（見 §4.2）。 | Phase 1（窗口基线）& Phase 5（再读与完整负载） |

### 4.2 桌面常驻资源占用与响应延迟测量基线表（实测前均为试验参考值）

> **诚实标注**：在真机首次跑出实测数据前，下列门槛均为**内部试验目标值（Trial Targets）**，不作为未经证实的对外宣传承诺：

| 测量状态点 | 必测指标 | 内部试验参考目标（待真机首次实测校准） | 采集方式 |
| --- | --- | --- | --- |
| **1. 应用冷启动至菜单栏就绪** | 主进程 + `core.sqlite` WAL 初始化完成耗时、峰值 RSS 内存 | 冷启动就绪 `< 800 ms` | 主进程 `process.hrtime.bigint()` 与系统活动监视器 |
| **2. 关闭全部可见窗口后的菜单栏空闲常驻**（驻留 10 分钟后） | 总进程数、合计常驻内存（RSS）、平均 CPU 占用率 | 空闲渲染进程已销毁，主进程 RSS `< 120 MB`，空闲 CPU `< 0.5%` | macOS `ps` / Activity Monitor 抽样记录 |
| **3. 按下 `⌥⇧Space` 唤起快捷浮窗至输入框获焦** | **严格分开记录：① 冷启动后首次唤起延迟** vs **② 隐藏收起后再次热唤起延迟**（各自记录 P50 / P95） | 热唤起输入框获焦 P95 `< 120 ms`（首唤单独报实测值） | 主进程记录快捷键回调至渲染层 `<input>` `focus` 回执 |
| **4. 单分区 1,000 条足迹 + 2,000 条收藏 + 10,000 条时间轴本地检索（含大档案导入并发压测）** | 常态 `store.searchPartition` 查询耗时 + **后台 Worker 导入大档案期间连续唤起浮窗并搜索的响应延迟** | 常态查询 P95 `< 50 ms`，导入期间浮窗唤起不卡死主线程 | Core SQLite Worker 单调时钟与主线程事件循环延迟采样 |

---

<a id="diagnostic-events"></a>
## 5. 九项短期内存诊断事件字典（统一分母与断轮防污染版）

全部吸收第二轮复审 §4 的五项口径修正：
- **默认关闭**；开启后仅驻留内存；
- **中途退出、电脑休眠、切号或进程崩溃中断时**：当前诊断轮次立即标记为 **`status: "incomplete"`**，**严禁把丢失的计数补成 `0`，也严禁把上一轮的分子与下一轮的分母跨轮拼接**；关闭诊断开关时立即销毁所有内存临时样本序号映射，仅允许复制纯数字汇总表。

| # | 事件名 | 所属端 | 精确触发与去重规则（已统一分母） | 核心细分枚举与错误隔离 | 内存保留与销毁时机 |
| --- | --- | --- | --- | --- | --- |
| 1 | `ext.feed_post_seen` | 扩展 | **统一分母**：仅限本轮**实际进入视口中央阅读带的不同外层 `<article>` 帖**（屏幕外预解析先暂存，实际滚入中央带才计入分母！）。仅在当前诊断会话内分配内存临时样本序号 `sampleSeq = 1..N` 对齐初判、终态遮罩与人工真值；解析不出 `postId` 的真实帖子由人工按序补记去重（不伪造持久 ID，无法区分重看的样本单列 `ambiguous_revisit`）。 | `entered_parsed_ok` / `entered_no_id_manual` / `ambiguous_revisit`（嵌套内层引用卡直接排除不进分母） | 当前标签页诊断会话内存；刷新、切号、中断或关诊断立即销毁 `sampleSeq` 映射 |
| 2 | `ext.filter_evaluated` | 扩展 | 对已进入中央带的同 `sampleSeq` 帖子记录**首次裁决**与**最终稳定裁决**（供与人工真值表求交集计算精确覆盖率 $M / T$，绝不只靠两个孤立总数相除）。 | 放行：`self` / `whitelist` / `following` / `repost_protected` / `relation_unknown_no_btn` / `relation_unknown_label` / `not_matched`；命中：`should_mask` | 同上 |
| 3 | `ext.mask_applied` | 扩展 | `<x-helper-cover>` 在进入中央带帖子上实际生效与撤销记录（同 `sampleSeq` 对齐）。**严格分开统计“屏幕外/首帧前程序自动撤销”与“肉眼看见的一闪撤销”**（注：任何确认错挂在保护帖上的遮罩哪怕撤得再快，仍按 G1 误遮阻断处理！）。 | `masked_equal_height` / `err_height_drift_gt_1px` / `reverted_programmatic_unseen` / `reverted_human_visible_flash` | 同上 |
| 4 | `ext.mask_revealed` | 扩展 | 用户在中央带已生效遮罩上主动点「展开这条」或从盾牌点加白名单纠错（计入阅读打断成本 $H_{\text{on}}$ 参考）。 | `temp_reveal` / `whitelist_correction` | 同上 |
| 5 | `ext.send_desktop_req` | 扩展 | 用户点「发到桌面参考」：**按已接受的独立发送请求计分母**（含接受后断连失败的请求；防抖合并的快速连点单列 `dedup_merged_click` 不混入分母；自动重试沿用原 `ephemeralReqSeq`）。由**发送端同一单调时钟**记录发起时刻 $t_0$ 至收到桌面就绪回执时刻 $t_1$。 | `ack_ui_ready`（记 $t_1 - t_0$ ms） / `timeout_unconfirmed`（超时未确认单列） / `definite_failed_gui_offline` / `definite_failed_auth_or_partition` / `dedup_merged_click`（单列） | 扩展当前诊断会话内存；休眠或关诊断清空 |
| 6 | `desk.ref_card_ui_ack` | 桌面 | 桌面接收请求并将卡片挂载渲染排入 `requestAnimationFrame` 后立即回发就绪回执（**即使两个独立请求复用了同一张同帖卡片，也分别对各自 `ephemeralReqSeq` 发送回执**；卡片真正可见、完整且未抢焦点由试用者人工核对）。 | `replied_new_card` / `replied_reused_card` / `render_failed` | 桌面主进程诊断内存；关诊断或退出清空 |
| 7 | `desk.palette_ready` | 桌面 | 按下 `⌥⇧Space`（或菜单栏点击）至 `PaletteWindow` 显示且搜索 `<input>` 确认成为 `activeElement` 耗时。 | `focused_ok` / `shortcut_register_failed` / `shown_without_input_focus` | 同上 |
| 8 | `desk.search_completed` | 桌面 | 单分区 `store.searchPartition` 提交至列表渲染完成（按最新 `querySeq` 计，中间输入被覆盖记 `superseded`）。 | `hit_results` / `empty_checked_scope` / `empty_sources_disabled` / `empty_unmigrated` / `err_core_unavailable` | 同上 |
| 9 | `desk.action_executed` | 桌面 | 用户在浮窗结果或参考卡执行复制链接/原帖/正文或打开原帖完成剪贴板/系统调用。 | `copied_ext_link` / `copied_post_url` / `copied_markdown` / `opened_browser` / `clipboard_failed`（注：是否粘回原光标行由测试者人工核验双窗口标记） | 同上 |
