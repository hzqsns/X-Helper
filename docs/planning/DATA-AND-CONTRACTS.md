# X-Helper 数据归属、迁移协议、媒体管理与完整契约表（v3）

> **文档状态**：规划草案 v3.1（已完成第三轮复审定向补丁 · 锁定不可变 `partitionId`、旧备份清足迹与灾后新分区恢复、统一六动作授权表）  
> **适用阶段**：Phase 1–5（覆盖单端 `EXT_IDB` 与迁移提交后单一权威 `SHARED_SQLITE` 双模式，及完整端内/跨端契约）  
> **官方规范核验日期**：2026-12-25  
> **评审总入口**：[docs/planning/README.md](./README.md)

---

## F01 扩展本地逐作者偏好

保留 `filter.v1.<viewer>` 的普通名单和开关。扩展后台串行写入新版本号 `revision` 和引用 `mutePartitionId`。由扩展随机生成的本地标识仅用于过滤偏好，与资料库分区独立。作者数组只保存在 `filter.mutes.<id>`，附所属设置键，两份记录同批更新。白名单优先。旧表单的版本冲突、损坏数据和失效撤销不得覆盖新设置。原帖确认须核对顶层标签页、当前账号、推荐栏目、外层作者及帖子 ID。

浏览器会话内以 `storage.session` 记录明确确认的本机绑定。会话丢失时返回锁定状态，工作台核对用户名后再激活，不依据同名跨会话自动关联。仅保存用户名偏好，不能识别同一会话内用户名易主。关注保护仅驻留当前页面内存。没有桌面端、Core、IPC 或迁移协议联动。

## 方案 C 已接入的契约与版本

此节对应 [ADR-010](./DECISIONS.md#adr-010)。下文列有后续产品接口，当前可调用方法以 [存储契约](../../packages/contracts/storage.ts)、[分片契约](../../packages/contracts/transfer.ts)、[RPC 分发器](../../packages/data-service/server/dispatcher.ts) 和 [角色表](../../apps/desktop/src/ipc/roles.ts) 为准。

| 边界 | 生效规则 |
| --- | --- |
| 身份 | `partitionId` 不随显示名变化。`core.ping` 仅报告就绪。`core.pairProfile` 接受配置名称、账号、分区和能力申请。桌面默认拒绝，确认后 Core 签发随机配对标识。每次 RPC 核验配对、认证版本、会话纪元、能力和目标分区。迁移还要核对发起配对和方向。 |
| 配对与时间 | 同时只受理一项桌面配对确认。已有分区句柄或稳定账号 ID 冲突时拒绝请求。Socket 使用 Core 墙钟，忽略来端 `nowMs` 并将请求创建时间限制在当前时刻以内。 |
| 收藏 | 提醒写入须提供 `authorityEpoch`。同分区请求编号不能跨帖子、保存、状态更新和删除操作复用。`mutationId` 用于请求去重，`saveId` 标识收藏代次。更新正文、状态、提醒、媒体及迁移均延续原代次。删除保留 `deletedSaveId`。自动采集遇墓碑返回 `TOMBSTONE_SUPPRESSED`。手动恢复须同时提交 `clearTombstone`、匹配的删除代次和更新的请求时间。回执清单随正文双向迁移。重放失效成功请求返回 `superseded`。 |
| 检索 | 仅查询授权分区，混合数据在存储侧统一匹配和排序。SQLite 对适用的 ASCII 正文查询预选 FTS 候选，中文、短词和索引查询失败走规则匹配。桌面启动消息只含分区摘要、空记录与失效版本，样本仅限显式演示。界面丢弃过时序号。已打开且可见的扩展共享工作台在存在已执行检索时，经 `store.watchPartition` / `store.unwatchPartition`（核验 `read_search` 与 `SHARED_SQLITE`）按单分区订阅无正文失效事件 `core.partitionInvalidated`，隐藏即退订、恢复可见补查。 |
| 持久化 | IDB v2 从 `snapshot_kv/state_v1` 升级为实体对象仓。升级异常中止整个版本事务。SQLite 将历史未登记和 v1 结构升级到 v2，为收藏、墓碑、提醒、媒体链接和已应用请求补代次。提醒按分区及提醒 ID 联合去重。SQLite v2 增补状态请求标记表和检索索引，旧版缺失代次的孤立提醒停止调度。当前两端均为 **v3**。IDB 校验旧账本、重建时间轴索引，缺失的发帖时刻保留为空。SQLite 增加回顾状态、默认关闭的回顾管理授权及时间轴元数据，按有效日期回填月日和年份。拒绝未知后续版本。升级前完成在途迁移，停写并保留两端一致的库与媒体备份。升级失败回滚版本事务，勿用旧客户端打开 v3。若要回退，在隔离环境用旧版本与配套的升级前副本核验，保留新版原件和升级后新增数据。 |
| 切换权威 | 仅配对不会改变写主。先冻结源端，再按 `migrationId` 传送 160 KiB 原始字节分片，逐片和整包校验 SHA-256。完整 Native 帧含 4 字节长度头上限 1 MiB。正向从 Core 已收连续分片继续，回迁在扩展临时 IDB 暂存已验分片。Core 将会话回执、写主切换和新 `authorityEpoch` 放入同一事务。 |
| 迁移设置 | 整包校验覆盖 `settings` 的 `footprintState`、`clearEpoch`、`footprintMutationRev`、`dailyDigestEnabled`。双端须一起升级，升级前完成旧协议在途操作。非权威 Core 接受不低于封存纪元的源快照并替换旧行。只有活跃共享分区做增量合并，沿用目标清空纪元，任一方关闭足迹时保持关闭。回迁以 Core 当前设置替换扩展旧账本。 |
| 用户中止 | 仅 `FWD_COPY_VERIFY` 可从扩展离线取消。桌面可中止尚未提交的复制或回迁冻结，撤权会同步清理该授权的未提交暂存。已提交的切换和回执保留。 |
| 中断 | 本地先记 `FWD_COMMITTING` 或 `REV_COMMITTING`。重连查询 `core.migrationStatus`，若同一会话仍处于已暂存阶段则重发同号提交。方向、分区、纪元或回执未核实前保持冻结。普通写操作已发出但没收到回执时返回 `TIMEOUT_UNCONFIRMED`，重连通过 `store.reconcileMutation` 只读核对。共享回顾更新和导入（含网页补入）发送前，在扩展配对库按分区保存配对 ID、权威纪元、请求 ID、请求摘要、操作种类与所需权限标记，不存正文。重启后仍在冲突写、换配对和迁移前核对。拒绝用其他配对、缺失字段或无权读取的空结果解除保护。 |
| 已归档媒体 | 正文切换后，单独按代次和哈希搬运扩展源 `media/<sha256>` 与桌面内容寻址文件。显示剩余项，按片持久化检查点。文件缺失或校验失败时列出未完成的原帖，其他媒体可继续处理，用户可显式重试。扩展删除时跨分区检查引用，保留封存或回迁暂存仍需的文件。关闭面板或点击暂停可停止后续片。正文中的哈希只表示清单，已验证链接才可标记可用。引用数量从 `bm_media_links` 派生，启动时校验并回收超过一小时的无引用文件。保留源副本，不请求在线原帖。 |

## 1. 四类数据分层与两种运行模式下的唯一归属表

严格遵守**「同一资料分区、同一时刻只有一份权威业务数据；只读派生缓存绝不演变为第二套可编辑库」**：

| 数据分级 | 具体数据项 | 模式 A：仅装扩展 / 未配对（`EXT_IDB`）权威位置 | 模式 B：已配对完成迁移（`SHARED_SQLITE`）权威位置 | 只读派生缓存 / 投影（不可直接编辑） | 保留期、删除与离线可读性 |
| --- | --- | --- | --- | --- | --- |
| **1. 分区共享权威业务数据**<br/>（按不可变 `partitionId` 物理隔离，`@handle` 仅作显示线索） | **收藏记录（含原生书签快照）**、**已读/归档状态**、**再读提醒与每日回顾队列**、**本人时间轴（官方档案 + 网页被动增量）**、**自动采集抑制墓碑（防删后复活）** | 扩展源 `IndexedDB`（`bm_items`, `bm_tombstones`, `reminders`, `tm_posts`） | **本地 Core `core.sqlite`**（全机唯一权威库，由持有 `core.lock` 的 Core Worker 线程串行事务写入；旧扩展 `IDB` 仅作短期回退备份） | 扩展 `storage.local` 中的 `bm.unreadAuthors.v1.{partitionId}`（仅存含未读收藏的作者轻集合，供重逢提醒页内 $O(1)$ 比对） | 持久保留至用户删除；任一端标已读或删除同步生效（删除同时使同帖迟到旧写请求作废）；Chrome 完全退出后桌面 100% 离线可查可改 |
| **2. 分区短期权威阅读记录**<br/>（按 `viewer` 物理隔离） | **浏览足迹（F03）** | 扩展源 `IndexedDB`（`fh_entries`） | **本地 Core `core.sqlite`**（`fh_entries`；迁移前明确告知桌面可见范围，无需额外“足迹同步开关”） | 无持久跨库缓存；已渲染在界面的结果在到期或清空纪元 `clearEpoch` 递增时即时剥离 | 硬上限 **7 天或 1,000 条**（以权威库当前时钟在写入/展示/检索/转存/迁移五处强制过滤过期）；暂停可查、关闭停记隐藏、单删与按号清空独立；**迁移后 Chrome 退出期间桌面亦可查未过期有效足迹** |
| **3. 收藏关联媒体二进制**<br/>（与 SQLite/IDB 索引配合） | **默认图文快照**（压缩图 + 视频封面）与 **按需完整归档**（原图 / 可用直连视频） | 元数据与 `ref_count` 在扩展 `IDB`；二进制文件在扩展源 **OPFS** | 元数据与 `ref_count` 在 `core.sqlite` `media_assets`；二进制在本地磁盘内容寻址目录 `media/<sha256>`（支持桌面自定义路径） | 渲染时生成的受控 `blob:` / 本地只读协议 URL（绝不把远程 `https://pbs.twimg.com` URL 冒充已离线归档） | 引用计数归 `0` 时事务后异步回收物理文件；支持**一键单独清理全部或完整归档媒体文件而 100% 保留收藏文字** |
| **4. 扩展专属执行主数据** | **首页过滤开关、个人黑白名单、社区公开订阅源快照与 `lastGood` 回滚槽**（F01/F02） | 扩展 `apps/extension/src/main/` 持有（2A `storage.local`，2B+ 源快照在扩展 `IDB` `bl_*`） | **仍由扩展 `apps/extension/src/main/` 权威持有**（原因：网页过滤必须在 Chrome 冷启动或桌面未安装/退出时零跨进程毫秒级生效；公共订阅源跨号可复用定义，个人名单支持显式跨号复制） | ① `storage.local` `filter.compiled.v2.{viewer}`（带 `compiledFromRev` 供内容脚本 $O(1)$ 匹配）；<br/>② 双端在线时向桌面设置页只读投影摘要 | 桌面修改过滤开关走受检 RPC 写扩展（丢回执显示“状态待核对”，重连读最新 `rev` 不重放旧值） |
| **5. 本机使用洞察聚合**<br/>（可关闭、可清空） | 按天/周粗聚合纯整数：实际遮罩数、新增收藏数、完成再读数、存储字节占用 | 扩展 `IDB` `local_insights` | **本地 Core `core.sqlite` `local_insights`** | 无 | **严禁含任何账号名、帖子 ID、URL、搜词或正文**；关闭即停计，清空即物理归零 |
| **6. 纯内存临时数据** | **DT-01 置顶临时参考卡** + **单轮临时验收诊断计数器** | 诊断计数仅在当前标签页/后台内存 | 参考卡仅在 Electron 主进程内存 `Map`（绑定原始 `viewer`）；跨端计时 `ephemeralSeq` 仅在内存 | 渲染层视图态（关卡时主进程与渲染层同步清引用） | **关卡或退出即销毁**；应用不主动写盘、不写日志、不重启恢复（不作操作系统物理内存分页级零残留夸大承诺） |
| **7. 设备级全局偏好** | 明暗主题外观、桌面全局快捷键（默认 `⌥⇧Space`）、开机自启、桌面自定义媒体目录 | 扩展 `storage.local` `device_prefs` | 桌面 `userData/preferences.json`（外观主题可在配对时同步共享，窗口坐标与系统快捷键归桌面端独有） | — | 跨分区全局共享 |

---

## 2. 媒体文件管理、迁移中断恢复与备份生命周期

### 2.1 媒体存储限额、引用计数与失败清理（Q7 落地细则）

1. **为什么二进制不进 SQLite 表页**：将数百张压缩图与按需原图/视频存入外部内容寻址文件（`sha256` 命名），使 `core.sqlite` 体积始终保持在几 MB 至几十 MB 的极速查询区间，备份、全文扫描与 WAL Checkpoint 零阻塞。
2. **引用计数与防误删事务顺序**（借鉴成熟桌面存储经验）：
   - **写入顺序**：先拉取并压缩/校验媒体字节写入临时文件 `media/.tmp/<uuid>` → 计算 `sha256` 原子 `rename` 到正式路径 → 再在 SQLite 事务内插入/递增 `media_assets.ref_count` 并关联 `bm_media_links(viewer, postId, sha256)`。若写库前崩溃，残留的 `.tmp` 或零引用孤儿文件在下次启动低优后台巡检（仅清理创建时间 `> 1 小时` 且不在 `media_assets` 中的文件）安全回收。
   - **删除顺序与防新保存插队竞态**：删除某条收藏或执行“仅清理媒体保留文字”时，**在同一个 Core SQLite Worker 串行任务队列内完成「写事务递减 `ref_count` → 复核 `ref_count === 0` → 将待删文件原子移入 `.trash/` 后物理 `unlink`」**（因为新保存的 `rename + ref_count++` 同样排在该单线程 Worker 队列内，彻底杜绝垃圾回收检查与新保存复用同一 `sha256` 图片之间的并发插队误删！）。
3. **限额与失败状态分层**：
   - 默认压缩快照：单图长边限制 `1280px` WebP/JPEG（目标 `≤ 150 KB`），视频仅存首帧封面图；足迹（F03）**完全不存任何图片二进制**。
   - 容量软告警：纯扩展 OPFS 模式默认在超过 `500 MB` 时提示整理；共享桌面模式默认 `2 GB` 软提示（用户可自定义目录与上限）。
   - 状态显式区分：`media_status` 严格区分 `none`（纯文本帖）、`thumb_saved`（默认快照已齐）、`full_archived`（用户主动完整归档已完成）、`partial_failed`（如 4 张图成功 3 张失败 1 张，记录失败索引支持单点「重试归档」）。

### 2.2 权威切换指针、旧备份清理期限与灾后恢复规则（消除足迹超期与已删复活漏洞）

- **双端持久权威账本 `authority_ledger`**：
  - Core SQLite 与扩展 `storage.local` 各自持久化每个 `partitionId` 的 `{ partitionId, displayHandle, mode: 'EXT_IDB' | 'SHARED_SQLITE', authorityEpoch: number, activeMigrationId: string | null, migrationPhase }`。
  - **正反向对称冻结裁决**：正向迁移与反向回迁均以 Core 的持久账本为共享切换裁决依据；源端在进入复制前必须持久冻结新写并排空在途请求，提交结果未知（`COMMITTING`）期间持续维持写冻结直至携带同一 `migrationId` 完成对账。
- **封存旧备份的严格边界（绝不绕过足迹 7 天期限与删除意愿）**：
  1. **切换确认后即刻物理清空旧足迹副本**：一旦 `SHARED_SQLITE` 切换确认完成，扩展**立即物理清空旧 `IndexedDB` 中的 `fh_entries` 表**——浏览足迹绝不进入封存备份，彻底杜绝第 8 天导出或灾后恢复找回超期足迹！
  2. **短期回退窗口与媒体联动清理**：旧 `IDB` 剩余的收藏与时间轴仅作为**短期迁移回退缓冲（默认保留 14 天后主动提示一键清理，清理时同步释放扩展 OPFS 旧快照）**，日常读写与工作台常规导出均只读当前权威库 `core.sqlite`。
  3. **意外卸载桌面后的有损风险预览与新独立 `partitionId`**：若桌面 `core.sqlite` 已不可得（如被直接拖入废纸篓清空），用户在扩展点从旧备份恢复时，**必须先展示备份封存时间戳与预览摘要，并显式警告「无法判断该时间点之后在桌面新增或已删除的收藏，恢复后此前已删条目可能重新出现」**（严禁无提示直接当成现行库静默恢复！）；确认恢复或另开空库时**一律生成全新的独立 `partitionId`**，确保日后重装旧桌面程序时绝不会因 `@handle` 同名而自动合并覆盖。

---

<a id="3-权限核验与连接管理规则"></a>
## 3. 权限核验与连接管理规则（全套文档唯一动作授权表）

1. **不可变分区绑定与统一六项动作授权表**：同一系统用户或同名 `@handle` **绝不自动视为已配对或同一分区**！每次跨端调用均由 Core 联合校验 `(pairingId, partitionId, sessionEpoch, authRev)` 及以下**全项目唯一标准动作权限位**：
   - `send_ref_card`：仅允许向桌面发送纯内存置顶临时参考卡；
   - `read_search`：允许读取/检索该分区收藏、时间轴与有效足迹；
   - `write_bookmarks`：允许新增/修改收藏、已读状态与提醒（**注意：若某 Chrome Profile 仅获授 `send_ref_card` 而未获授 `write_bookmarks`，其发出的参考卡绝不能静默自动入库，用户在桌面点保存时必须由桌面主进程在界面显式确认归属与写库意图**）；
   - `write_footprints`：允许向共享库写入浏览足迹（与收藏写权严格分开！）；
   - `manage_settings`：允许跨端请求切换过滤/足迹开关；
   - `import_delete`：允许执行档案批量导入、单删/清空与媒体清理。
   - 从共享库回迁导出须同时具备 `read_search` 与 `import_delete`。冻结、每片读取、提交及回迁媒体读取都复核发起配对与实时权限。含受保护回顾状态时另核对回顾管理授权。正向上传媒体按已提交会话的真实方向校验，不能借正向授权读取回迁数据。
2. **切号防混存与单 Profile 独立撤权**：置顶参考卡创建时绑定原始 `(sourcePartitionId, sourceDisplayHandle)`，切分区时隐藏或醒目标识，绝不混写进另一分区；撤销某一个 Chrome Profile 的 `pairingId` 不得影响同一分区下另一个已确认连接 Profile 的写入归属；「断开配对」与「删除本机资料」严格分离。

---

## 4. 完整端内与跨端契约总表（恢复全量定义，废弃旧混乱命名）

> **命名统一与废弃声明**：正式废弃第二轮文档中混用的 `bridge.queryExtension`、`bridge.querySearch`、`bridge.queryByRepo` 旧名称！自本版起，无论当前分区底层处于 `EXT_IDB` 还是 `SHARED_SQLITE`，所有知识域读写统一收敛为 **`store.*`（经 `StorageProvider` 路由）**，网页过滤专属控制统一为 **`filter.*`**，桌面窗口专属动作统一为 **`desk.*`**，配对与迁移统一为 **`core.*`**。**严禁暴露任何通用 SQL 执行字符串、任意磁盘文件路径或动态脚本参数！**

### 4.1 扩展端内与网页过滤契约表（`filter.*` & `viewer.*`）

| 操作名 | 允许调用方 | 接收执行方 | 核心参数（全部强类型定长校验） | 权限与账号/纪元校验 | 成功结果 | 失败、超时与失效重试处理 |
| --- | --- | --- | --- | --- | --- | --- |
| `viewer.query` | 扩展特权页 (`popup`/`workbench`) | `x.com` 内容脚本 | `{ type: 'viewer.query' }`（兼容 0.1 `filter.viewer`） | `sender.id === runtime.id` 且 `URL.pathname` 精确匹配扩展特权页 | `{ viewer: string \| null, route: string }` | 标签页无脚本则 reject；多分区或未知时 UI **停用操作并要求先选区，不偷读上一账号** |
| `filter.getState` | 扩展页 / 已配对桌面 (`core.bridge`) | 扩展 `apps/extension/src/main/business/filtering` | `{ viewer }` | 桌面调用须校验 `pairingSecret` + `manage_settings` 权限位 | `{ ok: true, viewer, enabled, rev, rebuildPending, summary }` | `{ ok: false, code: 'FORBIDDEN' \| 'INVALID_VIEWER' }` |
| `filter.setEnabled` | 扩展页 / 已配对桌面 | 扩展 `apps/extension/src/main/business/filtering` | `{ viewer, enabled: bool, expectedRev, mutationId }` | 校验 `expectedRev`；桌面调用核对当前活跃标签页未切他号；`mutationId` 幂等去重 | `{ ok: true, viewer, enabled, rev }` | • 明确冲突/无规则：`{ ok: false, code: 'REV_CONFLICT'\|'NO_RULES', actualState }`；<br/>• **跨端超时丢回执**：桌面显示**「状态待核对」**并禁重发，重连调 `filter.getState` 对齐最新 `rev`（若已升至 `rev=9` 绝不重放旧值！） |
| `filter.patchPersonal` | 扩展工作台 / `x.com` 原帖盾牌浮层 | 扩展 `apps/extension/src/main/business/filtering` | `{ viewer, op: 'add_block'\|'remove_block'\|'add_allow'\|'remove_allow', handle, tabContext? }` | 内容脚本调用**强制复核顶层 `sender.tab`、当前文档 `viewer`、`postId` 与 `author`**，单次限 1 个句柄 | `{ ok: true, rev, protectedStillVisible: bool }`（受保护时 UI 诚实提示仍显示） | 切号、换帖或导航跳走立即拒绝 `STALE_CONTEXT` |
| `filter.previewSub` / `applySub` / `rollbackSub` / `unsubscribe` | **仅扩展工作台** | 扩展 `apps/extension/src/main/business/filtering` | `{ viewer, sourceId, url?, targetVersion?, contentSha256? }` | 校验 `optional_host_permissions`；`applySub` 必须精确绑定刚预览的 `version + contentSha256` | `{ ok: true, stagedPreview \| activeVersion }` | 非法/超 `1MB`/降级包拒收；IDB 提交与 `storage.local` 发布间崩溃由 `rebuildPending` 启动幂等自愈，未确认期间已开标签页先保守放行 |

---

### 4.2 统一知识存储契约表（`store.*` —— 经 `StorageProvider` 自动路由至单端 `IDB` 或共享 `core.sqlite`）

| 操作名 | 允许调用方 | 核心参数 | 权限、时钟与纪元校验 | 成功结果 | 失败、结果未知与重试规则 |
| --- | --- | --- | --- | --- | --- |
| `store.bookmarkUpsert` | `x.com` 内容脚本（原生书签确认后 / 原帖主动保存）、扩展页、桌面参考卡/工作台 | `{ partitionId, authorityEpoch, mutationId, trigger: 'x_native_sync'\|'manual', postSnapshot, mediaUrls[] }` | 校验 `write_bookmarks` 授权与 `authorityEpoch`；**无论自动联动还是迟到的旧手动保存请求，若命中 `deletedAt >= requestCreatedAt` 的 `bm_tombstones` 墓碑一律拒绝**（唯有删除后用户发起的全新显式手动保存才带 `clearTombstone: true` 解除抑制） | `{ ok: true, bookmarkId, textSaved: true, mediaStatus: 'none'\|'pending'\|'thumb_saved' }` | • 共享模式下 Core 确定未运行：返回 `CORE_UNAVAILABLE`（仅原帖仍在且同号同帖时显示**「已存到 X，本机未保存。启动 X-Helper 后可重试」**，**严禁退回写旧 IDB**）；<br/>• 发送后超时丢回执：显示**「保存状态待核对」**，重连凭原 `mutationId` 先对账不逼重存 |
| `store.bookmarkArchiveFull` / `retryMedia` / `slimMedia` | 扩展工作台 / 桌面工作台 | `{ partitionId, authorityEpoch, postId?, targetBookmarkRev?, scope: 'single'\|'clear_all_media_keep_text' }` | 校验 `write_bookmarks` 或 `import_delete`；**媒体回写前核对记录未被删除（防已删收藏被迟到媒体回调打复活）**；流式分片 `<= 512 KB` | `{ ok: true, mediaStatus: 'full_archived'\|'partial_failed', freedBytes? }` | 部分媒体失效标记 `partial_failed` 并保留已成功的正文与缩略图，可单点重试 |
| `store.bookmarkUpdateState` / `delete` | 扩展工作台 / 桌面浮窗或工作台 | `{ partitionId, authorityEpoch, mutationId, postId, status?: 'unread'\|'read'\|'archived', remindAt?: number \| null, delete?: bool }` | 校验分区与 `authorityEpoch`；**删除操作同步写入 `bm_tombstones(partitionId, postId, deletedAt)`**，使删除前发出的在途改已读/媒体/自动采集旧请求全部失效，并在单线程 Worker 队列内安全递减媒体 `ref_count` | `{ ok: true, updatedRev }` | 已被删除的帖子拒绝一切早于 `deletedAt` 的迟到更新，绝不复活 |
| `store.footprintRecord` | **仅 `x.com` 内容脚本** | `{ partitionId, authorityEpoch, clearEpoch, postSnapshot }` |校验 `write_footprints` 授权、足迹处于 `active`、`authorityEpoch` 与 `clearEpoch` 均匹配 | `{ ok: true }`（按 7天/1000条 同事务淘汰最旧项） | 共享模式下若 Core 已退出暂停：直接停止采样不积压正文 |
| `store.footprintControl` | 扩展工作台 / 已配对桌面 | `{ partitionId, authorityEpoch, action: 'pause'\|'resume'\|'disable'\|'delete_one'\|'clear_partition', postId? }` | • **`disable`（关闭）仅修改状态位停记并隐藏，不删除底层未过期数据**；<br/>• **`clear_partition`（清空）才在同一事务内删除当前 `partitionId` 键区间记录并递增 `clearEpoch`**；<br/>• **`delete_one`（单删）递增 `footprintMutationRev` 使包含该帖的在途查询响应即刻失效** | `{ ok: true, clearEpoch, footprintMutationRev }` | 在途旧记录与旧查询结果因 `clearEpoch / footprintMutationRev` 失配立即作废 |
| `store.timelineImport` / `recordPassiveSelf` / `queryMonth` | 导入限两端工作台（分批 `<=200` 条/批，不走单条巨型消息）；被动增量允许 `x.com` 内容脚本 | `{ viewer, authorityEpoch, batchPosts[] \| singlePost, monthAnchor? }` | 硬校验本人归属与共用六类原创分类器；**短节选绝不覆盖完整正文，重导旧包缺少某条绝不倒删本地已有记录** | `{ ok: true, added, updated, skipped, monthWindow }` | 批次中途断开可原样重放。被动补入的当次响应可带 `accepted`，含已核实且无需改写的重复项，`imported` 仅计新增或变化项。旧版本与历史回执缺少 `accepted` 时保守采用 `imported`，部分接收不得猜测成功的帖子。 |
| `store.searchPartition` | 扩展工作台 / 桌面快捷浮窗或工作台 | `{ viewer, querySeq, query, filterType?: 'all'\|'repo'\|'todo', commandMode? }` | **强制要求明确传入单个 `viewer` 分区**（未传或多分区未选直接拒回 `PARTITION_REQUIRED`）；**一律使用权威存储方当前时钟 `now()` 实时剥离过期足迹与已关模块字段**。关闭个人时间轴后，检索、跨来源合并、排序与每日回顾均排除该来源。仅关闭「那年今日」不隐藏时间轴 | `{ ok: true, viewer, querySeq, sourceEpochSnapshot, items[], emptyReason?: 'no_match'\|'sources_disabled'\|'migration_incomplete' }` | UI 核对返回包的 `(viewer, querySeq, sourceEpochSnapshot)` 与当前完全一致才渲染；展示期间若用户清空足迹或到点过期，剥离足迹独有外链，仅保留独立收藏与档案 |
| `store.insightsGet` / `setEnabled` / `clear` | 两端工作台 | `{ viewer?, action }` | 仅读写纯整数聚合计数表 | `{ ok: true, counters, storageBytes }` | 清空立即物理置零 |

---

### 4.3 本地 Core 配对、迁移与桌面专属窗口契约表（`core.*` & `desk.*`）

| 操作名 | 调用方 → 接收方 | 核心参数与安全边界 | 成功与失败/恢复语义 |
| --- | --- | --- | --- |
| `core.pairRequest` / `pairConfirm` / `unpair` | 扩展 `main` ↔ 本地 Core / 桌面 `main` | 核验 `allowed_origins` 扩展 ID、生成配对令牌并绑定分区细粒度授权位；`unpair` 明确区分 `keep_split` 与 `export_back_to_ext` | 未配对前拒绝一切业务消息（`UNPAIRED`）；撤销配对不误删本机已有资料 |
| `core.migrateStart` / `migrateBatch` / `migrateCommit` / `getAuthorityState` | 扩展 `main` ↔ 本地 Core | 携带 `{ viewer, fromEpoch, toEpoch, batchIndex, items, mediaChunk?, sha256 }` | 支持五处崩溃断点幂等对账；一旦 `migrateCommit` 在 SQLite 落盘，重启调用 `getAuthorityState` 即精确对齐权威库 |
| `desk.openRefCard` | 扩展 `main` → 桌面 `main` | `{ pairingToken, reqId, sourceViewer, displayedPost }`；核验 `send_ref_card` 权限与 `guiReady === true` | 桌面存入纯内存池并 `showInactive()` 置顶；`reqId` 幂等防重（两个独立请求复用同卡也分别回执）；桌面彻底退出时返回 `DESKTOP_GUI_OFFLINE` 不重开窗口不排队 |
| `desk.saveRefCard` / `closeRefCard` | 桌面 `ReferenceWindow`（经 `preload`）→ 桌面 `main` | `saveRefCard` **强制按卡片创建时的原始 `sourceViewer` 写入该分区唯一权威库**（禁止跨号串存，也不另建第二套“桌面私有收藏表”！）；`closeRefCard` 彻底释放主进程与渲染层内存引用 | 保存成功后即成为该分区标准收藏，网页与桌面立即可见 |
