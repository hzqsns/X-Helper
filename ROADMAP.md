# X-Helper 开发路线图

[第一次参与](./docs/COLLABORATION.md) · [入门任务](https://github.com/hzqsns/X-Helper/issues?q=is%3Aissue+is%3Aopen+no%3Aassignee+label%3A%22good+first+issue%22+label%3A%22help+wanted%22) · [全部可认领任务](https://github.com/hzqsns/X-Helper/issues?q=is%3Aissue+is%3Aopen+no%3Aassignee+label%3A%22help+wanted%22) · [置顶进度索引 #9](https://github.com/hzqsns/X-Helper/issues/9)

X-Helper 想解决两个问题。读 X 时，怎样减少打断，又不误遮关注的内容？离开浏览器后，怎样在编辑器里找回刚才读到的资料？扩展可以独立使用。配对并确认迁移后，桌面端和扩展共享本地资料库。

## 选一项工作

| 想参与的方向 | 从哪里开始 | 交付什么 |
| --- | --- | --- |
| 单元测试 | [入门任务](https://github.com/hzqsns/X-Helper/issues?q=is%3Aissue+is%3Aopen+no%3Aassignee+label%3A%22good+first+issue%22+label%3A%22help+wanted%22)中的桌面或业务规则测试 | 限定文件内的测试、虚构样本与结果 |
| 文档与体验 | [文档任务](https://github.com/hzqsns/X-Helper/issues?q=is%3Aissue+is%3Aopen+no%3Aassignee+label%3A%22help+wanted%22+label%3Adocumentation)或[无障碍检查](https://github.com/hzqsns/X-Helper/issues?q=is%3Aissue+is%3Aopen+no%3Aassignee+label%3A%22help+wanted%22+label%3Aaccessibility) | 一篇指南、空白记录表或可复现的反馈 |
| 人工验收 | [需要验证的任务](https://github.com/hzqsns/X-Helper/issues?q=is%3Aissue+is%3Aopen+no%3Aassignee+label%3A%22help+wanted%22+label%3Aneeds-verification) | 按设备要求记录版本、操作、观察和未测项 |

先在对应 Issue 留言，等维护者确认分工。只认领有 `help wanted` 且无人负责的任务。已有实现、等待评审或受授权限制的事项即使无人分配，也请先看[维护者跟进清单](https://github.com/hzqsns/X-Helper/issues?q=is%3Aissue+is%3Aopen+label%3Amaintainer-led)。没有看板权限也能在公开 Issue 参与。

## 五个阶段

下表按产品依赖组织，允许跨阶段并行。进度按 2027-01-02 的[阅读功能代码](https://github.com/hzqsns/X-Helper/commit/63dee7cddcfea368827b1930eefe8e99fa271a9a)和隔离验收记录整理。源码进度与正式发布分开记录。 后续进度看各行关联的 Issue 和 PR，阶段没有固定上线日期。

| 里程碑 | 代码中已有的能力 | 正在推进与待验证的事项 |
| --- | --- | --- |
| [1 · 扩展与桌面验收](https://github.com/hzqsns/X-Helper/milestone/1) | F01 名单搜索、批量编辑和保守放行，F04 快捷搜索与桌面窗口 | [扩展解析](https://github.com/hzqsns/X-Helper/issues/2)和[快捷键回滚](https://github.com/hzqsns/X-Helper/issues/3)已有本地测试。[全屏焦点](https://github.com/hzqsns/X-Helper/issues/4)与[首页 G1](https://github.com/hzqsns/X-Helper/issues/5)需独立验收。[AI 降噪](https://github.com/hzqsns/X-Helper/issues/14)继续离线研究，先降低中文营销和资料激励的漏检 |
| [2 · 共享资料库与跨端找回](https://github.com/hzqsns/X-Helper/milestone/2) | 独立保存、配对、双向迁移、断连提示和桌面离线检索已有合成环境验证 | [复核迁移证据](https://github.com/hzqsns/X-Helper/issues/6)、[人工配对与撤权](https://github.com/hzqsns/X-Helper/issues/7)。DT-01 [网页发送参考卡](https://github.com/hzqsns/X-Helper/issues/8)已有本地实现。F02 远程名单取决于 G1 |
| [3 · 阅读足迹与收藏](https://github.com/hzqsns/X-Helper/milestone/3) | F03 足迹规则、F06 手动收藏、单分区检索、双端状态管理、删除确认和重新收藏 | 下一步验证原生书签确认、有效阅读采样和 DT-02 跨应用项目检索。可先验证[足迹规则](https://github.com/hzqsns/X-Helper/issues/18)与[收藏冲突合并](https://github.com/hzqsns/X-Helper/issues/19) |
| [4 · 个人时间轴](https://github.com/hzqsns/X-Helper/milestone/4) | 本地时间轴存储与检索、F05 [那年今日](https://github.com/hzqsns/X-Helper/issues/15)跨年阅读和隐藏恢复 | 已实测浏览器闹钟，通知投递由模拟接收器验证。真实档案暂缓，系统通知与签名需单独核对 |
| [5 · 再读、归档与洞察](https://github.com/hzqsns/X-Helper/milestone/5) | 收藏状态、媒体存储、三条未读回顾、F08 [本机阅读洞察](https://github.com/hzqsns/X-Helper/issues/16)可选历史看板 | 再读提醒、完整媒体归档、跨端历史授权与迁移仍待完成 |

**两个容易混淆的验收。** G1 衡量人工名单过滤覆盖率和误遮。AI 中文盲测使用独立样本，离线结果不能充当真实页面观察。实帖 AI 推理与自动折叠尚未开放。G1 不阻塞桌面找回、共享库或参考卡。

**单独评估。** [Windows 本地通信](https://github.com/hzqsns/X-Helper/issues/24)先做方案调研。F07 通用媒体下载器保留为条件课题。两项均未列入五阶段交付承诺。

## 本轮验收与下一步

本轮验收覆盖 [回顾年份切换修复](https://github.com/hzqsns/X-Helper/pull/33)和[双端阅读体验及收藏核验](https://github.com/hzqsns/X-Helper/pull/34)。使用隔离配置和合成资料，未迁移日常资料库。

| 模块 | 本轮验证范围 | 下一项验收 |
| --- | --- | --- |
| 双端 UI-03 | 弹窗、名单、收藏、连接引导、搜索和临时卡已做明暗主题及窄窗口对照。桌面实际失焦收起与窗口重建通过 | 真实登录页面、跨全屏焦点、头像来源和本地图片预览仍待核验 |
| F06 收藏管理 | 扩展已核实资料库与桌面共享工作台可标已读、恢复未读、归档、确认删除和重新收藏。代次或预期状态不匹配的请求会被拒绝。切回资料库时重新核实身份，异常成功回执保留待核对状态。双向迁移实测 5,000 条收藏和 20,000 条时间轴 | 真实登录页面稳定身份覆盖率、原生书签失败与立即撤销、历史书签可见批次导入。另验离线媒体、再读提醒和同作者提示 |
| F08 使用历史 | 双端近 30 天即时收藏状态。本机扩展库可选择开启新增收藏和主动已读次数，查看 7、30、90 天趋势。暂停、清空、切号隔离和回迁重新授权已验证 | 切到桌面共享会清除本机历史。先验收迁移告知和撤销，再设计跨端历史授权、保留与迁移。暂不收集搜索词或帖子正文 |
| F05 那年今日 | 合成分卷档案、隐藏后立即切换年份、恢复、重启、回迁及撤权通过。闹钟到期仅提交一次脱敏通知请求 | 获得可用档案后只读验收。正式签名、原生权限、锁屏展示与点击落点均需真机核对，提醒仍关闭 |
| F01 AI 研究 | 复核已有 260 条合成中文盲测。100 条目标命中 47 条，160 条正常内容中误判 2 条。53 条漏检中有 38 条在模型之前被放行 | 先试主动营销和长篇互动换资料的候选筛选，再换全新样本盲测。实帖推理与自动过滤保持关闭 |

**发布前仍需验证**　真实资料库备份与迁移、桌面原生配对和撤权、系统提醒与实帖推理各自单独验收。合成页面的过滤命中率仅用于回归。

## 怎样跟进进度

- 有项目权限的成员可以在[开发看板](https://github.com/users/hzqsns/projects/1/views/1)查看待规划、可认领、开发中、待评审、待验收、已完成六个状态。[可认领视图](https://github.com/users/hzqsns/projects/1/views/2)只展示开放、带招募标签且未分配的可认领任务。[按里程碑查看](https://github.com/users/hzqsns/projects/1/views/3)可同时核对各阶段的负责人、状态和关联 PR。
- [置顶索引](https://github.com/hzqsns/X-Helper/issues/9)提供公开入口。一个任务只维护一张 Issue，认领、分支、PR 和验收结果都在同一处更新。任务状态不一致时，先在原 Issue 核实。
- [五阶段规划](./docs/planning/MILESTONES.md)和[任务依赖](./docs/planning/TASKS.md)定义范围。[工程验证](./docs/planning/IMPLEMENTATION.md)与[质量门禁](./docs/planning/QUALITY-AND-RELEASE.md)说明如何区分自动化、隔离环境、真机和发布验收。
