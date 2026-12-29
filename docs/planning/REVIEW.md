# X-Helper 第三轮架构修订摘要、旧结论替代关系、全景追踪与剩余风险（v3）

> **文档状态**：规划草案 v3.1（已吸收 Astra 第三轮独立复审全部修订单 · 产品负责人已拍板首版退出暂停取舍并批准启动 Phase 1 离线原型）  
> **官方规范核验日期**：2026-12-25  
> **评审总入口**：[docs/planning/README.md](./README.md)

---

## 1. 第三轮核心变更摘要与历史结论替代关系

本轮以产品负责人与 Astra 逐项确认的 **12 项产品决定（Q1–Q12）** 为准，重构了双端存储归属、跨端契约与功能依赖图。早期轮次已被取代的旧结论仅在此处与 ADR 历史栏留档备查，现行规划正文已全面对齐新方案：

| 演进维度 | 已被取代的旧结论（历史记录） | 第三轮现行正式方案（Q1–Q12 定稿） | 权威定义章节 |
| --- | --- | --- | --- |
| **双端存储归属与共享体验** | • 第一轮：暂缓 Electron；<br/>• 第二轮旧 `ADR-009`：扩展与桌面各自维护独立收藏库，在线才联查，想离线读需手动点“另存到桌面”，足迹必须 Chrome 在线才能查 | **同一台电脑、同一账号分区，同一时刻只允许一份权威业务数据**：<br/>• 仅装扩展 / 未配对（`EXT_IDB`）：扩展 `IndexedDB + OPFS` 唯一权威；<br/>• 配对并经用户确认迁移后（`SHARED_SQLITE`）：两端经唯一本地 Core（排他锁 `core.lock`）访问同一份 `core.sqlite + media/<sha256>`。网页点 X 原生书签确认后即落共享库，彻底退出 Chrome 后在全屏 VS Code 直接离线找回并改已读，无需“另存到桌面”。 | [DECISIONS.md §ADR-003 & §ADR-009](./DECISIONS.md#adr-003)<br/>[ARCHITECTURE.md §2–§5](./ARCHITECTURE.md#2-现状到目标的架构图与渐进拆层路线)<br/>[DATA-AND-CONTRACTS.md §1–§2](./DATA-AND-CONTRACTS.md#1-四类数据分层与两种运行模式下的唯一归属表) |
| **浏览足迹采样与共享边界** | • 旧 `F03` 五态表第 3 行与旧 `AC-F03-03`：名单命中但关注未知（`unknown`）的正常显示帖不记入足迹；<br/>• 旧规：足迹永不落桌面磁盘 | **足迹跟着实际阅读走（Q2）**：<br/>• **名单命中但关注关系未知（`unknown`）而正常展示的原创帖，同样按有效阅读条件采样**；实际被遮罩及仅因点击遮罩「展开这条」可见的帖子不自动记入（严格区分正常长帖「显示更多」与遮罩「展开这条」、区分作者身份残缺与关注未知）；<br/>• 迁移前明确告知桌面可见范围，迁移后已开启足迹同样由 `core.sqlite` 统一管理（7天/1000条五处验过期），无需额外“足迹同步”开关。 | [FEATURES.md §F03](./FEATURES.md#f03)<br/>[DATA-AND-CONTRACTS.md §1 & §4.2](./DATA-AND-CONTRACTS.md#42-统一知识存储契约表store--经-storageprovider-自动路由至单端-idb-或共享-coresqlite) |
| **原生书签联动与媒体图文快照** | • 旧版未区分原生点击四态与手动删后防复活；<br/>• 旧版未将收藏离线图文快照与 F07 通用下载器分开排期 | **原生收藏四态分离 + 墓碑防复活（Q6） + 默认图文快照/按需归档（Q7）**：<br/>• 严格分开点击、X 确认成功、本地文本落库、媒体归档四态；本地删除写 `bm_tombstones` 防再刷到时静默复活；X 取关保留本地；<br/>• 默认保存正文、外链、压缩图（`<=150KB`）与视频封面，支持按需完整归档与“单清媒体保留文字”；通用流内下载器 `F07` 继续后置。 | [FEATURES.md §F06 & §F07](./FEATURES.md#f06)<br/>[DECISIONS.md §ADR-008](./DECISIONS.md#adr-008)<br/>[DATA-AND-CONTRACTS.md §2.1](./DATA-AND-CONTRACTS.md#21-媒体存储限额引用计数与失败清理q7-落地细则) |
| **快捷键冲突、常驻形态与时间轴被动增量** | • 旧版曾建议 `⌘⇧X`（与 VS Code 扩展视图冲突）；<br/>• 旧版 F04 与讨论示意图对 `⌘/Ctrl+Enter` 行为不一致；<br/>• 旧版将时间轴网页被动增量列为可砍可选项 | • 桌面采用**菜单栏常驻**（macOS 默认隐藏 Dock，关窗口释放渲染进程）；<br/>• 全局唤起默认 **`⌥ + ⇧ + Space`**；浮窗结果统一 **`Enter` 复制唯一外链 / `⌘(Ctrl)+Enter` 复制原帖地址 / `⌘(Ctrl)+O` 打开原帖**；<br/>• **时间轴首版正式包含网页三场景被动增量（`T-P4-02`）**，重导旧包绝不倒删本地记录，定时后台主动同步后置。 | [DECISIONS.md §ADR-005](./DECISIONS.md#adr-005)<br/>[DESIGN-SYSTEM.md §2–§3](./DESIGN-SYSTEM.md#3-全端统一键盘快捷键规范表消除历史键位冲突--落实-q9)<br/>[FEATURES.md §F04 & §F05](./FEATURES.md#f05) |
| **连接生命周期、丢回执语义与任务图解耦** | • 旧版误以为活跃 `connectNative` 仍会在 30s 空闲断开；<br/>• 改开关超时误报“更改未生效”；<br/>• 旧任务图让 `G1` 阻塞找回与 `DT-01`，含空号 `T-B5-01`/`T-P2-03`/`T-P5-02`，首周漏算 `UI-02` 抽组件工时 | • 对齐 Chrome 105+ 规范（活跃原生端口阻止 SW 休眠，改为 `60s` 空闲主动断连）；<br/>• 写开关丢回执改为**「状态待核对」**，重连只读拉最新 `rev` 严禁重放旧值；<br/>• **抽离 `T-P2-00` 彻底解耦 `G1` 与共享找回主线**，首周桌面第一项先做三窗全屏焦点实验，核实必做 `6.0–7.0` 人日并消除全部空号。 | [ARCHITECTURE.md §4.1 & §5.4](./ARCHITECTURE.md#41-两个-chrome-profile--electron-同时启动与-host-多实例仲裁)<br/>[MILESTONES.md §1–§2](./MILESTONES.md#2-功能依赖图消除空号直观验证g1-仅-10-覆盖率时的无阻塞主线)<br/>[TASKS.md §1–§4](./TASKS.md#1-第二轮--第三轮任务编号迁移对照表消除全部空号与耦合缺陷) |

---

## 2. Q1–Q12 全景追踪矩阵（产品决定 → ADR → 功能规格 → 任务 ID → 验收用例 → 证据状态）

| 产品决定 | 核心规则落地摘要 | 关联 ADR | 权威功能与契约章节 | 负责交付任务 ID | 对应验收用例 ID | 当前证据状态 |
| --- | --- | --- | --- | --- | --- | --- |
| **Q1 · 首页过滤先看实效** | 隔离世界原貌先测；5 类保护 + `unknown` 零标签放行；技术覆盖 `G1` 与自然 2×2 打断分测；低覆盖仅停过滤扩展支线 | `ADR-001`<br/>`ADR-006` | [FEATURES.md §F01 & §F02](./FEATURES.md#f01)<br/>[QUALITY-AND-RELEASE.md §2](./QUALITY-AND-RELEASE.md#g1-gate) | `T-P1-01..04`（条件 `T-P1-05`）<br/>`T-P2-00..03`, `T-B2-04` | `AC-F01-01..08`<br/>`AC-F02-01..07` | 已有 0.1 离线原型（未运行）；实站 G1 与自然收益待获准环境测量 |
| **Q2 · 足迹跟着实际阅读走** | 修正五态表第 3 行（名单命中但 `unknown` 正常展示原创帖按阅读采样）；遮罩及「展开这条」不记；单候选 1.5s；7天/1000条五处验过期 | `ADR-003` | [FEATURES.md §F03](./FEATURES.md#f03)<br/>[DATA-AND-CONTRACTS.md §4.2](./DATA-AND-CONTRACTS.md#42-统一知识存储契约表store--经-storageprovider-自动路由至单端-idb-或共享-coresqlite) | `T-P3-01`<br/>`T-P3-02` | `AC-F03-01..06` | 已定规则，待 Phase 3 实现与沙盒验证 |
| **Q3–Q4 · 双端无感共享与单一权威库** | `StorageProvider` 隔离 `EXT_IDB` 与 `SHARED_SQLITE`；Worker 线程 `node:sqlite` + `core.lock` 单写主；正反向对称写冻结迁移与切换即清旧足迹；Core 暂停绝不退回写旧 IDB | `ADR-002`<br/>`ADR-003`<br/>`ADR-009` | [ARCHITECTURE.md §2–§4](./ARCHITECTURE.md#3-全生命周期与故障模式矩阵10-种运行态全覆盖)<br/>[DATA-AND-CONTRACTS.md §1–§4](./DATA-AND-CONTRACTS.md#1-四类数据分层与两种运行模式下的唯一归属表) | `T-P2-00`<br/>`T-B2-01a..01c`<br/>`T-B2-02` | `AC-DT02-01`<br/>`AC-F03-04..05`<br/>`AC-F06-02` | 已补齐正反向对称冻结与九项故障矩阵，待 Phase 2 L4 沙盒验证 |
| **Q5 · 桌面菜单栏常驻** | macOS 菜单栏常驻隐藏 Dock、关窗释放渲染器；**首版已拍板：主动点「彻底退出」后暂停共享库读写（网页过滤照常，原帖未离开时可重试）** | `ADR-005`<br/>`ADR-009` | [DESIGN-SYSTEM.md §2.2](./DESIGN-SYSTEM.md#22-桌面端五种窗口与生命周期动作严格区分落实-q5)<br/>[ARCHITECTURE.md §3](./ARCHITECTURE.md#3-全生命周期与故障模式矩阵10-种运行态全覆盖) | `T-D1-01..03`<br/>（可选 `T-P2-CORE-SPIKE`） | `AC-DT-WIN-01`<br/>`AC-DT-WIN-02` | 产品负责人已确认首版取舍，进入 Phase 1 真机验证 |
| **Q6 · 原生收藏自动关联，本地独立管理** | X 网页原生书签确认成功后四态分离自动入库；`bm_tombstones` 防删后复活；X 取关保本地；历史书签主动可见导入单列边界验证 | `ADR-003` | [FEATURES.md §F06](./FEATURES.md#f06)<br/>[ARCHITECTURE.md §5.1](./ARCHITECTURE.md#51-时序一网页点击-x-原生书签--自动落入共享-sqlite--关掉-chrome--vs-code-离线找回并标已读) | `T-B2-02`<br/>`T-P3-03`<br/>`T-P5-03` | `AC-F06-01`<br/>`AC-F06-02`<br/>`AC-F06-06` | 待 Phase 2/3/5 分批交付验证 |
| **Q7 · 默认图文快照，按需完整归档** | 默认存正文 + 压缩图（`<=150KB`）+ 视频封面（OPFS / `media/<sha256>` + `ref_count`）；按需原图/视频完整归档；单清媒体保文字；与 F07 分离 | `ADR-003`<br/>`ADR-008` | [DATA-AND-CONTRACTS.md §2.1](./DATA-AND-CONTRACTS.md#21-媒体存储限额引用计数与失败清理q7-落地细则)<br/>[FEATURES.md §F06 & §F07](./FEATURES.md#f07) | `T-P3-03`<br/>`T-P5-03`<br/>（冻结 `T-COND-01`） | `AC-F06-03` | 待 Phase 3（默认快照）与 Phase 5（完整归档与清理）验证 |
| **Q8 · 按账号隔离，首版不做跨号联搜** | **使用不可变内部 `partitionId`（禁止仅凭 `@handle` 自动合并 Profile）**；统一六动作细粒度授权表；单次检索强制单选区；切号前参考卡防混存 | `ADR-004` | [DATA-AND-CONTRACTS.md §3](./DATA-AND-CONTRACTS.md#3-权限核验与连接管理规则)<br/>[CONFIG-AND-GOVERNANCE.md §1](./CONFIG-AND-GOVERNANCE.md#1-五层设置作用域与覆盖优先级落实-q8q12) | `T-P2-00`<br/>`T-B2-01a`<br/>`T-D2-01`<br/>`T-D3-01` | `AC-F04-01`<br/>`AC-DT01-03` | 待 Phase 2/3 改名与跨 Profile 沙盒测试（跨号联搜冻结于 `T-COND-03`） |
| **Q9 · 快捷搜索加操作与 DT-01/02** | `⌥⇧Space` 全局唤起；`Enter` 外链 / `⌘Enter` 复制原帖 / `⌘O` 打开原帖统一契约；确定性命令；`DT-01` 内存置顶卡；`DT-02` 三源合并与四态空提示 | `ADR-005` | [FEATURES.md §DT-01 & §F04](./FEATURES.md#dt-01)<br/>[DESIGN-SYSTEM.md §3–§4](./DESIGN-SYSTEM.md#3-全端统一键盘快捷键规范表消除历史键位冲突--落实-q9) | `T-D1-01..03`<br/>`T-D2-01`, `T-B2-03`<br/>`T-D3-01` | `AC-DT01-01..04`<br/>`AC-F04-02`<br/>`AC-DT02-01..03` | 待 Phase 1（离线样本）与 Phase 2/3（真实跨端）验证 |
| **Q10 · 三种再读机制都保留** | P0 未读/已读/归档 + 主动提醒/Snooze + 单一调度器原子 CAS 防重；P1 每日回顾（默认开 `<=3` 条无通知）+ 同作者重逢（默认关，关足迹可用） | `ADR-003` | [FEATURES.md §F06](./FEATURES.md#f06)<br/>[DESIGN-SYSTEM.md §4](./DESIGN-SYSTEM.md#4-双端全场景统一状态文案字典切号迁移服务故障不完整保存与空状态) | `T-P5-01`<br/>`T-P5-02` | `AC-F06-04`<br/>`AC-F06-05` | 待 Phase 5 跨重启/休眠/时区/迁移测试 |
| **Q11 · 本人时间轴含首版被动增量** | 官方档案无 `eval` 分批导入、跨月连续滚动锚点保持、**首版含网页三场景被动增量**、短节选不覆盖长文、重导不倒删；他人跳原生搜索 | `ADR-003` | [FEATURES.md §F05](./FEATURES.md#f05)<br/>[DATA-AND-CONTRACTS.md §4.2](./DATA-AND-CONTRACTS.md#42-统一知识存储契约表store--经-storageprovider-自动路由至单端-idb-或共享-coresqlite) | `T-P4-01`<br/>`T-P4-02` | `AC-F05-01..06` | 待 Phase 4 验证（定时主动同步冻结于 `T-COND-02`） |
| **Q12 · 本地优先指标、配置与治理** | 区分业务数据/可关可清本机纯整数洞察/短期内存诊断（9 事件统一分母）；单人先用独立个人公开纯数据仓；私密上报未就绪前隐藏入口 | `ADR-006`<br/>`ADR-007`<br/>`ADR-008` | [PRIVACY-AND-METRICS.md §2–§5](./PRIVACY-AND-METRICS.md#2-严格区分三类本机数据与未来联网遥测落实-q12)<br/>[CONFIG-AND-GOVERNANCE.md §1–§3](./CONFIG-AND-GOVERNANCE.md#3-开源仓库分仓审核流程与-rbac-触发条件落实-q12) | `T-P1-03`<br/>`T-P2-02..03`<br/>`T-P5-03` | `AC-F02-01..04`<br/>`AC-F02-07`<br/>`AC-F06-03` | 待各对应阶段测试（联网遥测与 RBAC 冻结于 `T-COND-04`） |

---

## 3. 第三轮复审拍板结论与 v3.1 定向补丁闭环清单

1. **已拍板的首版退出取舍（[ADR-009](./DECISIONS.md#adr-009)）**：日常关闭窗口保留菜单栏常驻服务；用户主动点击菜单栏**「彻底退出 X-Helper」**（旁附暂停范围提示）后，**首版正式暂停共享库读写**——网页过滤照常，若确认 X 原生书签已成功但本机未保存，仅在原帖未离开且同号同帖时允许重启后原地重试（关页/换帖不缓存隐形正文队列，绝不回写旧 `IndexedDB`）。同时已校准技术表述（`+60~80 MB` 标为未做同配置打包前的估算，保留 `T-P2-CORE-SPIKE` 待试用统计退出中断频次后再评估）。
2. **已全部合入 v3.1 的 Astra 第三轮修订单**：
   - **P0-1 不可变 `partitionId` 与统一六动作授权**：防 X 改名后旧 `@handle` 被他人占用引发串区，禁止同名 Profile 自动合并，统一 `write_bookmarks` 与 `write_footprints` 分离授权（[ADR-004](./DECISIONS.md#adr-004)、[DATA-AND-CONTRACTS.md §3](./DATA-AND-CONTRACTS.md#3-权限核验与连接管理规则)）。
   - **P0-2 旧备份即刻清足迹与灾后新分区恢复**：切换确认后立即物理清空旧 `IDB` 足迹表防超 7 天残留；灾后从短期备份恢复须预览时间戳风险并分配新独立 `partitionId`；分开足迹“关闭”与“清空”语义（[DATA-AND-CONTRACTS.md §2.2 & §4.2](./DATA-AND-CONTRACTS.md#22-权威切换指针旧备份清理期限与灾后恢复规则消除足迹超期与已删复活漏洞)）。
   - **P0-3 正反向对称冻结迁移与确定性合并**：补齐回迁 `REV_FREEZING` 源端写冻结（防漏掉第 19 笔新写）与丢回执冻结对账，固定按 `statusUpdatedAt` 确定性合并（[ARCHITECTURE.md §4.2](./ARCHITECTURE.md#42-正反向对称冻结迁移状态图与确定性冲突合并推演)）。
   - **P1 工程与排期拆瓶颈**：补齐无循环依赖的 **`G1` 0.1 页内八项专项清单**（[QUALITY-AND-RELEASE.md §2.4](./QUALITY-AND-RELEASE.md#sub-crash-test)）；将同步 `node:sqlite` 移入 `worker_threads` 防卡浮窗；`T-P2-00` 提前独立验收纯扩展 `ExtensionIdbProvider` 解锁 Phase 3–5 并行；拆细 `T-B2-01a/b/c`；补齐提醒四态投递与「阅读完成率 vs 已处理比例」双指标拆分（[TASKS.md](./TASKS.md)、[PRIVACY-AND-METRICS.md §3](./PRIVACY-AND-METRICS.md#local-insights)）。

---

## 4. 建议 Astra 本轮重点复查的三项高价值技术风险

1. **风险一：macOS 全屏 Space 下「工作台 + 置顶参考窗 + 快捷浮窗」三窗共存与焦点归还边界**
   - **对应章节**：[DESIGN-SYSTEM.md §2.2 & §3](./DESIGN-SYSTEM.md#22-桌面端五种窗口与生命周期动作严格区分落实-q5)、[QUALITY-AND-RELEASE.md §3 必测 1](./QUALITY-AND-RELEASE.md#desktop-focus-tests)
   - **关联任务 ID**：`T-D1-01`、`T-D1-03`
   - **关键失败用例**：桌面工作台与置顶 `ReferenceWindow` 同时可见，VS Code 处于另一独立全屏 Space；按 `⌥⇧Space` 唤起浮窗后按 `Enter` 复制或 `Esc` 取消，若系统将屏幕切回工作台所在普通桌面、隐藏了 `ReferenceWindow` 或丢失了全屏编辑器原行光标（对应 `AC-DT-WIN-02` 失败分支）。
2. **风险二：迁移提交切换瞬间（断点 ③）、对称回迁冻结与删除墓碑防复活闭环**
   - **对应章节**：[ARCHITECTURE.md §4.2 & §5.1](./ARCHITECTURE.md#42-正反向对称冻结迁移状态图与确定性冲突合并推演)、[DATA-AND-CONTRACTS.md §2.2 & §4.2](./DATA-AND-CONTRACTS.md#22-权威切换指针旧备份清理期限与灾后恢复规则消除足迹超期与已删复活漏洞)、[QUALITY-AND-RELEASE.md §4](./QUALITY-AND-RELEASE.md#shared-core-fault-tests)
   - **关联任务 ID**：`T-B2-01c`、`T-B2-02`、`T-P3-03`
   - **关键失败用例**：Core 已将 `core.sqlite` 原子推进至 `authority = SHARED_SQLITE (epoch=2)`，但在确认回执送达前扩展崩溃；或切换后 Core 离线期间用户在网页点击 X 原生书签 / 本地删除了一条仍带 X 蓝色书签的收藏后重刷网页——核查是否存在任何分支误写封存的旧 `IndexedDB`、漏清扩展旧闹钟或让已删收藏跨墓碑复活（对应 `AC-F06-01`, `AC-F06-02`, `AC-F06-04`）。
3. **风险三：撤订/改名单跨存储中断时的已开滚动页、休眠唤醒页与并发二次修改竞态**
   - **对应章节**：[FEATURES.md §F02](./FEATURES.md#f02)、[DATA-AND-CONTRACTS.md §4.1](./DATA-AND-CONTRACTS.md#41-扩展端内与网页过滤契约表filter--viewer)、[QUALITY-AND-RELEASE.md §2.4 第 5 项](./QUALITY-AND-RELEASE.md#sub-crash-test)
   - **关联任务 ID**：`T-P2-02`、`T-B2-04`
   - **关键失败用例**：撤订订阅源提交扩展 IDB `rebuildPending: true (rev 5)` 后、`storage.local` 发布前 Service Worker 被终止，此时已开 X 页继续滚动、休眠 X 页切回前台，同时用户又新增一条白名单推进至 `rev 6`——核查旧遮罩是否在 `<1s` 内保守放行清除，以及 `rev 5` 的迟到完成回调是否会错误抹掉 `rev 6` 的 `rebuildPending`（对应 `AC-F02-02`）；另附桌面改开关 `rev 7->8` 丢回执后升至 `rev 9` 的防重放对账（`T-B2-04`）。
