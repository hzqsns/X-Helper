# X-Helper 桌面网页端需求调研

2026 年 12 月 22 日 · 桌面浏览器 · 中文重度读者优先 · 公开资料研究

## 立项结论

**值得做一个窄范围原型，暂缓综合扩展立项。** 首先服务在电脑上打开技术帖、想弄清作者后来补充了什么的读者。第一次使用只给一个承诺，**打开一条热帖，先读作者的补充，再决定要不要翻其他回复。** 公开名单负责减少打扰。阅读时不要求用户逐条举报，也不让他先维护关键词库。

最有把握的是评论区噪音和反复手工处理带来的负担。用户愿不愿意为了“作者补充”单独装一个扩展，证据还弱。建议与已启用自动隐藏的 [MXGA](https://chromewebstore.google.com/detail/make-x-great-again-mxga/aeoldnecphbkkckeedfgfcdcekkljdea) 比较。它默认仅标记，试验前应开启评论区本地自动隐藏，避免低估现有工具。如果看完相同帖子花费的时间、漏掉的有效回复和实际使用意愿没有改善，就停止独立开发这一路线。

另一条可以独立验证的路线面向常收集图片、视频、案例的读者。他们要能**从电脑里的一张图找回作者、配文、组图和原帖**。这批人已经在使用成熟下载工具。需要先证明找回出处的体验比这些工具强，才值得再写下载器。

### 三个会改变决策的发现

1. **高亮可能让噪音更抢眼。** [V2EX 第 38 楼](https://v2ex.com/t/958849)与 [FeedSieve 的用户追评](https://github.com/realchendahuang/feedsieve/issues/9#issuecomment-5645598844)相隔三年，都在抱怨这一点。不建议默认展示三色风险徽章，疑似项不自动处置，理由和恢复入口按需显示。
2. **“只看作者”有明确请求，“很多人只为找被埋的 GitHub 链接”还缺证据。** [Control Panel #622](https://github.com/insin/control-panel-for-twitter/issues/622)希望只留下作者串帖，[另一名用户](https://www.reddit.com/r/techsupport/comments/yvc5zq/)恰好需要跨人的问答。补充回复要带上它回答的那个问题。外链是可提取的结果之一，不能作为唯一价值。
3. **网页用户也会丢位置。** 有人明确在 [macOS Safari](https://www.reddit.com/r/Twitter/comments/1qsjh4m/twitter_x_scroll_position_jumpingresetting_when/) 和 [Chrome、Safari 网页端](https://www.reddit.com/r/Twitter/comments/18sq7uj)遇到点进回复再返回后跳回顶部。它支持保留阅读位置，不能拿来估计首页自动刷新发生率。桌面扩展也无法找回只在手机 App 出现过的帖。

## 样本和口径

先按时间取 GitHub 公开问题，再读相关正文和讨论。另用中、英、日文关键词定向查找 V2EX、LINUX DO、Reddit、Firefox 用户评论和 Chrome 商店页面。对产品能力核对说明及关键源码。没有联系用户、做付费调查、登录 X、安装竞品、调用 X 业务接口或进行实站注入。下文设计、比例门槛和实验流程均为提案。

| 公开项目与可复查查询 | 创建时间区间，UTC，含首尾 | Issue | 提交者 ID 数 | 本次用途 |
| --- | --- | ---: | ---: | --- |
| Control Panel for Twitter [前段](https://github.com/insin/control-panel-for-twitter/issues?q=is%3Aissue+created%3A2026-01-01..2026-07-31)与[后段](https://github.com/insin/control-panel-for-twitter/issues?q=is%3Aissue+created%3A2026-08-01..2026-12-21) | 2026-01-01 至 12-21 | 83 + 98 | 134 | 广泛发现，包括网页改版、媒体、排序、静音 |
| [TwitterMediaHarvest](https://github.com/EltonChou/TwitterMediaHarvest/issues?q=is%3Aissue+created%3A2026-01-01..2026-12-21) | 2026-01-01 至 12-21 | 69 | 65 | 下载后的整理、命名、历史、兼容性 |
| [Blue Blocker](https://github.com/kheina-com/Blue-Blocker/issues?q=is%3Aissue+created%3A2026-01-01..2026-12-21) | 2026-01-01 至 12-21 | 7 | 7 | 例外失效、自动化和网页变化 |
| [FeedSieve](https://github.com/realchendahuang/feedsieve/issues?q=is%3Aissue+created%3A%3C%3D2026-12-21) | 截至 2026-12-21 | 15 | 15 | 中文用户对名单和阅读负担的反馈 |
| [MXGA](https://github.com/foru17/make-x-great-again/issues?q=is%3Aissue+created%3A2026-09-13..2026-12-21) | 2026-09-13 至 12-21 | 50 | 21 | 取较近的申诉窗口，避免申诉模板淹没其他项目 |
| 合并去重 | 时间窗不同，不能横比件数 | **322** | **242** | 其中 241 个普通 ID，另有 1 个 GitHub 统一占位 ID `ghost` 涵盖 3 条记录 |

每段按创建时间倒序取最多 100 条，含已关闭、未关闭，排除 PR，以 Issue URL 去重，再按提交者 ID 去重。筛过 322 个标题，只对相关正文做复核。不同项目窗口、用户量、提单习惯都不同。数据包含故障、误判申诉、重复请求、维护者工单和移动端问题。**322 条不等于 322 份需求访谈，242 个 ID 也不等于 242 位桌面用户。** 定向补查的往年帖子、论坛回帖及产品文档均未混入计数。未按官方评分计算市场份额或付费转化。

**证据等级**只用来决定下一个实验。强表示多个独立读者直接描述同一任务，且至少有网页或扩展语境。中表示存在直接请求，但细分场景、时效或平台有缺口。弱表示多来自作者介绍或由相邻问题推导。强需求也可能已经被充分满足。

## 对截图里的方向逐项裁决

| 方向 | 已有证据与反例 | 判定 |
| --- | --- | --- |
| 公共名单直接屏蔽 | 有明确自动隐藏请求。MXGA、AI Anti-Slop、KeepXClean 已覆盖大量组合 | 需求强，替代多。做可选基础能力，首轮不建举报服务 |
| A. 评论区找楼主、找链接、去水评 | 有只看作者和去噪请求，也有想保留问答的反例。单独为找链接安装的证据弱 | 去噪强，作者补充中，链接弱。先比较能不能更快读懂本帖 |
| B1. 新号提到黑名单账号就一起处理 | 没找到足以支持连带封禁的读者证据。举报、引用、反诈提醒都可能包含同一账号或域名 | 证据弱、误伤代价高。只处理明确的导流动作和已确认目标，不推断账号关系 |
| B2. 针对某条原帖暂停引用刷屏 | 有用户连续几天反复看到同一引用。[Control Panel 已发布过同类功能](https://github.com/insin/control-panel-for-twitter/issues/60#issuecomment-901619842) | 需求中。可做“今天先不看这条的引用”，默认不扩大到整个话题 |
| C1. 收藏、快照、提醒 | 直接要求集中在找回、搜索、正文是否完整、取消收藏如何处理。定时催读证据较弱 | 找回强，提醒弱。优先验证保存上下文，暂缓全量同步 |
| C2. 下载原图、视频 | 工具使用规模大，问题里反复出现文件名、作者、目录、顺序、下载记录 | 需求强，单纯下载拥挤。归档是独立候选 |
| D. 右栏看评论 | 返回丢位置有网页报告，现成分栏扩展不止一款。分栏是可能的解决方式 | 问题中，指定界面弱。先试“当前讨论里的小目录”，避免重建整套 X |
| E. 长串转 Markdown | 作者串阅读有需求，导出能力已普遍存在 | 阅读中，导出独立价值弱。做附带的“复制所选问答”，不承诺抓全串 |
| 找回刷丢的帖子 | 桌面返回跳动、忘记收藏、刷新丢帖是三个问题。浏览历史产品已存在 | 支持轻量“刚才读到哪”，完整历史需单独同意，默认不记录 |
| 此前建议的跨账号语义去重、自动识别 AI 腔 | 能找到吐槽和重复引用的例子，缺少中文用户日常浏览中可节省多少时间的数据。文风无法证明发帖者身份 | 留作实验。先收确定重复的文字或同一引用，保留异议、数字变化和新材料 |

## 公共名单的需求和供给

**先验证读者打开热门帖后，能不能少看几条引流回复，少点几次屏蔽。** 有人主动要求接入公共名单，也有人明确讨厌高亮和逐条确认。按举报次数做三色风险灯可能让广告更醒目。把出处、原因和恢复放在用户需要时才打开的地方。

### 中文读者实际做了什么

| 一手记录 | 对产品的意义 |
| --- | --- |
| [V2EX 的 PureTwitter 讨论](https://v2ex.com/t/958849)第 16、38 楼，2023 年 7 月 | 一位读者自述已手动拉黑近百个账号。另一位要求关掉高亮，觉得本来会略过的广告评论反而变显眼。同帖也有读者希望保留成人内容，适宜区分骚扰式引流与自愿浏览。 |
| [MXGA #67](https://github.com/foru17/make-x-great-again/issues/67) 与 [#351](https://github.com/foru17/make-x-great-again/issues/351)，2026 年 6、8 月 | 一人发现只出红标，另一人要求队列处理时就隐藏。维护者已回复处理，不应将曾经的缺口当作当下独占机会。 |
| FeedSieve [#3](https://github.com/realchendahuang/feedsieve/issues/3) 与 [#9 的追评](https://github.com/realchendahuang/feedsieve/issues/9#issuecomment-5645598844)，2026 年 9 月 | 一人自述用完拉黑额度，希望命中后直接隐藏。另一人认为逐条点标记像在做数据标注。共同要求是减少阅读时的操作，是否改变账号关系可以另选。 |
| FeedSieve [#19](https://github.com/realchendahuang/feedsieve/issues/19) 和 [#20](https://github.com/realchendahuang/feedsieve/issues/20)，2026 年 11 月 | 一人已有超过 269 个辱骂类私有词条，希望挂载个人词库。另一人因新号更换快、社区攒票慢，明确建议可选订阅第三方数字 ID 名单，但保留手动拉黑。个人词库和公共名单是两种需求。 |

**采样与限制。** 通过 GitHub 按创建时间读取截至 2026-12-21 的 [FeedSieve 全部 15 条公开 issue](https://github.com/realchendahuang/feedsieve/issues?q=is%3Aissue+created%3A%3C%3D2026-12-21)（排除 PR，15 个提交账号），按正文人工归类。上表两项直接请求自动屏蔽或隐藏、一项明确提第三方账号名单、一项提私有词库。另有 [#10](https://github.com/realchendahuang/feedsieve/issues/10) 要跨客户端分发，不归为第三方名单订阅。V2EX 和 MXGA 功能讨论按主题挑选。问题区会聚集不满意的用户，无法衡量市场比例、留存或付费意愿。

### 已有工具和名单能做到哪一步

- [MXGA 处理逻辑](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L977-L1016)已经支持按范围、来源和类别决定自动处理。[其中一条隐藏路径](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/lib/account-surface.ts#L15-L27)直接对外层单元或文章设置 `display:none`，不能拿它证明截图所说的固定 28px 灰条一定安全。[FeedSieve 当前文档](https://github.com/realchendahuang/feedsieve/blob/1e4b4cd62a7bcc49f1a77cf0ff05e7ced88a05aa/README.md#L65-L70)也已支持社区规则包与温和折叠，别把早期 issue 回复当作当前规格。
- [AI Anti-Slop](https://github.com/StartupBros-com/ai-anti-slop/blob/89fb0942f7c5812be6ab3d5d3fca1214d97b9120/README.md#L267-L351)合并三处来源，另可添加最多五份 HTTPS 用户名表。已有本地隐藏、例外与来源提示。[判断函数](https://github.com/StartupBros-com/ai-anti-slop/blob/89fb0942f7c5812be6ab3d5d3fca1214d97b9120/src/lib.js#L755-L762)按作者命中，保留主动打开的本人页面。多榜合并本身已可替代。
- [作者 11 月 3 日测试](https://github.com/StartupBros-com/ai-anti-slop/blob/89fb0942f7c5812be6ab3d5d3fca1214d97b9120/docs/TESTING.md#L8-L24)中，两个回复串各有 12/118、13/106 条已加载的不同帖子应按榜隐藏，首页为 0/25。这里测的是名单命中，没评判内容是否真该隐藏，也没有中文代表性。[后续 Windows Chrome 三种尺寸测试](https://github.com/StartupBros-com/ai-anti-slop/blob/89fb0942f7c5812be6ab3d5d3fca1214d97b9120/docs/TESTING.md#L995-L1018)用临时名单选少量账号，折起再展开未见重叠。还需要测连续密集命中、停手连翻和长距离滚回。

**名单要能撤回。** 对 [MXGA 2026-09-13 至 12-21 的 50 条 issue](https://github.com/foru17/make-x-great-again/issues?q=is%3Aissue+created%3A2026-09-13..2026-12-21)按标题含 `[Appeal]` 计数，有 47 条，却只有 19 个 GitHub 提交者 ID，其中两个账号合计提交 26 条。申诉件数不能推算独立受害者或误判率。[官方清理记录](https://github.com/foru17/make-x-great-again/blob/data-mirror/data/README.md)显示，9 月 1 日曾一次移出 21,827 条 AI 记录，又把 30,158 条不再命中规则的记录转成可恢复移除。只追加不撤回的本地副本会持续影响已撤销者。

**先核对数据条款再打包。** [AI Anti-Slop](https://github.com/StartupBros-com/ai-anti-slop/blob/89fb0942f7c5812be6ab3d5d3fca1214d97b9120/README.md#L1217-L1220) 明确表示代码的 MIT 许可不覆盖榜单。[FeedSieve](https://github.com/realchendahuang/feedsieve/blob/1e4b4cd62a7bcc49f1a77cf0ff05e7ced88a05aa/README.md#L284-L296) 将公开名单与词库列入开源范围。[xgomi](https://github.com/mikuteto-dev/xgomi/blob/main/README.md#L152-L154) 将数据标为 CC0，但 [2026 年 8 月的统计快照](https://github.com/mikuteto-dev/xgomi/blob/main/dist/stats.json)只有 3 条，适合验证格式。[MXGA](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/README.md#L203-L210) 指向 data-mirror 的审计快照，主分支数据已冻结。核查时应把公开读取、复制分发与服务稳定性分开。

### 先检验某份名单对我的评论区到底有没有用

一个可测的差异是让读者在本机比较不同来源。只取用户自然打开的讨论串，按评论 ID 去重，逐份展示“这份榜单独多挡了哪些回复”“哪些来自已关注者”“关掉它后哪些会恢复”。来源重叠时说明还受哪条规则影响。读者只需抽看少量例子，正常刷帖时无需逐条标注。若第二份榜几乎只命中第一份已覆盖的回复，或新挡内容大多是读者想看的，就不值得为多榜管理单独安装插件。这个方向有待试验，现有反馈只支持减少手工负担。

## 读者在网页上具体卡在哪里

### 1. 打开热帖，想知道作者有没有回应质疑

**证据强的是少受干扰。** [有人在找只挡蓝标回复的扩展](https://www.reddit.com/r/Twitter/comments/14o23tt)，希望保留这些人的正常发帖。[Control Panel #864](https://github.com/insin/control-panel-for-twitter/issues/864) 要按主帖、回复、正在关注和推荐流组合条件。[#844](https://github.com/insin/control-panel-for-twitter/issues/844) 和 [#841](https://github.com/insin/control-panel-for-twitter/issues/841) 的反馈来自两个提交者，都涉及用户想隐藏回复却触发了拉黑。这是两种不同的用户意图。

**只看作者能省时间，也可能丢失答案的含义。** 例如楼主回复“没有，第二次才开”，只有看到对方问“第一轮开缓存了吗”才能读懂。反过来，楼主发的其他帖子并非当前问题的答案。[#904](https://github.com/insin/control-panel-for-twitter/issues/904) 就有人讨厌讨论中插入作者的其他内容。另一方面，按赞数强改原生排序也有人报告串帖错序，见 [#821](https://github.com/insin/control-panel-for-twitter/issues/821)、[#863](https://github.com/insin/control-panel-for-twitter/issues/863) 和 [Firefox 评价](https://addons.mozilla.org/en-US/firefox/addon/control-panel-for-twitter/reviews/?page=5)。

**建议试的是当前讨论目录。** 保持原列表顺序，在原帖旁提供“作者补充 · 问答 · 链接”。只收录真实可见的同一讨论内作者后续，连续自回复按顺序列出，回复他人的带上直接父问题。链接标明由谁贴出，从哪条回复来。点击回原处，失去锚点时只提供原帖链接。暂未加载到补充时显示“当前已加载的回复里没找到”，不能说作者没有回应。缺上下文时不自动补抓，分享或导出时也标注缺口。

**谁可能不需要它？** 只读连续自回复的用户已有 [PeekX](https://peekx.app/twitter-thread-reader/) 可用，单纯挡广告有 [X Spam Filter](https://chromewebstore.google.com/detail/x-spam-filter/gpfkmempinhlopfkomklkkbdeggaknmo)。[KeepXClean](https://chromewebstore.google.com/detail/keepxclean-block-spam-bot/plngcinmibjmkjjpfjemhfabjfjjkhhd) 已宣称支持同串复制回复、导流域名、分场景处理、可恢复折叠和单条规则调整。只图看得清爽的读者可能已经满足。最值得找来试的是需要核对楼主对质疑的答复、并把依据带走的人。

### 2. 已经静音的内容从引用、回复、列表或搜索里回来

这是截图之外值得继续挖的需求。用户的实际目标会有两种方向，必须允许分开选择。

- **我不想再看到原帖。** [重复引用案例](https://www.reddit.com/r/Twitter/comments/18ncbol)中，读者只参与了一次互动，之后几天都看到不同人引用同一条。[Firefox 用户反馈](https://addons.mozilla.org/en-US/firefox/addon/control-panel-for-twitter/reviews/?score=4)反过来要求保留他人对自己已屏蔽作者的评论。可以只遮引用卡，保留外层新观点。
- **我不想再看到任何涉及它的讨论。** [#925](https://github.com/insin/control-panel-for-twitter/issues/925) 和 [#941](https://github.com/insin/control-panel-for-twitter/issues/941) 是同一账号两次报剧透穿过回复的问题，另一条[独立反馈](https://www.reddit.com/r/Twitter/comments/1wlug1e/have_started_seeing_muted_words_when_people_do/)涉及引用。另有 [#903](https://github.com/insin/control-panel-for-twitter/issues/903) 要覆盖搜索，[#1012](https://github.com/insin/control-panel-for-twitter/issues/1012) 要覆盖列表。这四个 GitHub 工单仅对应三个 ID，其中一个为占位记录。[X 帮助中心](https://help.x.com/en/using-x/advanced-x-mute-options)明确写明静音词不覆盖搜索结果。原生账号静音和静音词的范围不能混为一谈。

**产品决定。** 在明确原帖上提供“今天收起这条的所有直接引用”和“只藏引用卡”。暂不追踪截图或同义改写。搜索默认不处理，允许用户为防剧透另开。不能把引用黑名单账号的辟谣者直接加入黑名单。[Control Panel 代码](https://github.com/insin/control-panel-for-twitter/blob/e05bf254da4d6c1eb72d06e80825f55698104ec4/script.js#L8318-L8325)已经能匹配特定被引帖，[X Keyword Blocker](https://chromewebstore.google.com/detail/x-keyword-blocker/kjjmlkponaojjfobdiiohfhmmllbmlci)也说明可检查引文和链接预览。只有读者反复需要区分“谁在引用”和“引用了谁”时，这项才值得前置。

### 3. 关注的是作品，时间线上却总是问答、推广和转发

[Control Panel #605](https://github.com/insin/control-panel-for-twitter/issues/605) 的读者关注画师是为了作品，但不想看同一画师不断分享第三方问答站链接。他[试过原生静音词仍不奏效](https://github.com/insin/control-panel-for-twitter/issues/605#issuecomment-2187500045)。另有用户想[集中看所有已关注画师的媒体](https://www.reddit.com/r/Twitter/comments/1tgva21/is_there_a_way_to_search_only_media_from_accounts/)，还有人[只想隐藏某个作者发的图片](https://www.reddit.com/r/uBlockOrigin/comments/1jnzn3i)。在中文社区，[LINUX DO 的推荐流讨论](https://linux.do/t/topic/3056871)也出现同一作者好文和水文混杂的困扰，但多数发言没交代设备，不能直接算作桌面端安装意向。

**有价值的操作是缩小范围。** 对一条带问答站域名的帖点“少看这位作者分享的这个网站”。先预览当前能匹配到的例子，不因出现域名就把其他作者或整个共享平台列黑。作用范围可以指定推荐流或正在关注。关注保护默认开启，只有用户明确选择这个作者时才覆盖。也可以允许给几位画师一起应用“优先看带原图的主帖”，同时明确图片并不等于原创。

已有 [X Timeline Filter](https://addons.mozilla.org/en-US/firefox/addon/x-timeline-filter/) 支持指定账号的关键词，[X Media Filter](https://chromewebstore.google.com/detail/x-media-filter/bgnpajnldmnlpmohjfejhonipgomfkon) 能排除纯文字。组合条件是否比手工规则省事，应以从一条不想看的帖到正确设置完成的时间来比。暂不需要通用规则编辑器。

### 4. 看图和存图是一整段操作

**浏览阶段。** 在 Control Panel 181 条记录里，人工复核出 11 条、8 个提交者 ID 涉及画廊、媒体标签、默认顺序和混排。11 条都出现在 8 月以后，可能受到同一次改版影响。[桌面端用户说网格是用网页版的原因之一](https://www.reddit.com/r/Twitter/comments/1vng9ak/grid_view_for_media_on_desktop_is_gone/)，[另一人想恢复图片与视频混排](https://www.reddit.com/r/Twitter/comments/1vuns45/media_tab_replaced_by_videos_on_desktop/)。日本也有[照片优先扩展](https://chromewebstore.google.com/detail/photos-first-for-x/enkgkhmajfdojmdgfkmjnnegkhhigpli?hl=ja)。[X Media Gallery](https://chromewebstore.google.com/detail/x-media-gallery-%E2%80%94-downloa/elblpcbpknpdgfpbgoflmamfpnknjaja) 已把加载内容转成网格并提供下载。纯复原界面容易随下一次改版贬值。

**保存以后。** Media Harvest 的 69 条记录中，按下表归入“保存后仍需整理、识别或管理记录”的有 **25 条，23 个提交者 ID**。其中 13 条标题标了 BUG，10 条标了 FEATURE 或功能，2 条未标明。这个比例只能说明现有工具的维护负担及用户所依赖的流程。不能拿来宣称 36% 的 X 用户想要新下载器。

| 归类，互斥 | 件数 | 代表性场景 |
| --- | ---: | --- |
| 文件名、作者、目录与分组 | 17 | [#417](https://github.com/EltonChou/TwitterMediaHarvest/issues/417) 希望视频名包含推文文字。[#316](https://github.com/EltonChou/TwitterMediaHarvest/issues/316) 想按主题给作者分组。[#365](https://github.com/EltonChou/TwitterMediaHarvest/issues/365) 觉得每次选目录打断浏览 |
| 下载历史、状态、迁移与性能 | 6 | [#355](https://github.com/EltonChou/TwitterMediaHarvest/issues/355) 已下载状态不可靠。[#323](https://github.com/EltonChou/TwitterMediaHarvest/issues/323) 反映长期使用后历史文件过大。[#286](https://github.com/EltonChou/TwitterMediaHarvest/issues/286) 反映拖慢启动 |
| 配文与组图顺序 | 2 | [#283](https://github.com/EltonChou/TwitterMediaHarvest/issues/283) 明确要配套文字文件。[#282](https://github.com/EltonChou/TwitterMediaHarvest/issues/282) 希望多图保存后能按原顺序浏览 |

**真正值得试的差别。** 将上面三类问题合成一个动作“带出处保存”。用户选择有权保存的素材，组图按原顺序编号，文件旁附可读的来源记录，记录外层作者、实际媒体作者、原文、永久链接和保存日期。即使没装插件也能打开。重复保存时提示同一条作品在哪次保存过，不能凭历史记录断言文件仍在磁盘。可先做只保存原文与出处的原型，验证读者几天后能否找回正确来源。

这也有强替代。[Media Harvest](https://github.com/EltonChou/TwitterMediaHarvest/blob/8346410b0046ba46cd53f817bc9c70b434f99b2d/README.md#L16-L27) 已有自定义命名和历史，[TweetWood](https://chromewebstore.google.com/detail/tweetwood-save-tweets-to/iekcphmjhbaaopgmkmcjmjnbcocgakhl) 描述了原帖、引用、媒体和 Markdown 一起打包。[X 视频帮助](https://help.x.com/en/using-x/x-videos)说明部分视频有创作者下载限制。若目标用户现成工具就能找回出处，停止这条路线。

### 5. 忘了收藏、返回跳走、收藏以后找不到，是三种不同的损失

| 用户任务 | 一手证据 | 首版应该避免的误解 |
| --- | --- | --- |
| 回到刚才的位置 | [#1008](https://github.com/insin/control-panel-for-twitter/issues/1008) 有用户甚至希望顶部自动更新，往下读时则必须保持位置。[Safari 用户](https://www.reddit.com/r/Twitter/comments/1qsjh4m/twitter_x_scroll_position_jumpingresetting_when/)说返回会重置 | 不能把人群简化为都想禁止刷新。先与中键新标签、原生返回作对比 |
| 找到看过却没收藏的帖子 | 有[中文 web 用户自制浏览历史扩展](https://www.v2ex.com/t/962111)，另有 [SeenX](https://v2ex.com/t/1245322) 提供只记录点击的选择。这两个是开发者自述 | 默认保存所有看过的帖子会抬高隐私成本。只做用户显式开启的短期历史，可暂停与立即清除，不跨账号 |
| 找回收藏的有用材料 | [Firefox 用户明确求搜索和标签](https://linux.do/t/topic/1082643)。[V2EX 第 8、10、34 楼](https://global.v2ex.com/t/1245353)分别提到文件夹检索、取消收藏后的本地副本与长文全文、已有分类仍难找 | 要把“保存了链接”和“已保存正文”分开，明确拿到的内容是否完整。取消书签和删除本地副本要让用户看懂 |
| 提醒我再次阅读 | [LINUX DO 的自制工具作者](https://linux.do/t/topic/2998979)收藏很多，后来找不到；[另一名用户](https://github.com/insin/control-panel-for-twitter/issues/937)希望去掉收藏后的弹层，尤以移动端误触为例 | 囤积的存在不能证明用户想每天被提醒。保留“今晚再看”的主动入口，先验证重找需求 |

替代工具包括 [Rewind for X](https://chromewebstore.google.com/detail/rewind-for-x/ejigodeghgpnkcicikcfmhiedgdecdal?source_platform=sspai) 的回看和搜图文字、[SideX](https://chromewebstore.google.com/detail/sidex-dock-comments-strea/ccbkagemmobenjoioicemekhjbggmpde) 的侧栏对话、[Dual-Column Reader](https://chromewebstore.google.com/detail/dual-column-reader-for-x/bgloookkeafemkkpfddhnneaapcgkmlc) 的宽屏分栏、[Xhancer](https://xhancer.com/) 的本机归档搜索、[X History & Snapshot](https://chromewebstore.google.com/detail/x-history-snapshot/mpbppcpiekckmlbplfagahbomhpjpble) 的历史快照和 [X Export](https://chromewebstore.google.com/detail/x-export-%E2%80%94-save-posts-as/ndhnmjaofmpjpeminbnmgachmmdebeag) 的长文导出。只有链接的旧收藏无法还原从未见过的全文，不能承诺找回已删原文。

### 6. 同一件事看太多遍，反感模板化中文

[中文读者讨论](https://linux.do/t/topic/3323690)里有人自述逐个屏蔽、吐槽雷同开场和机器人回复。[另一位作者](https://linux.do/t/topic/3029200)已用认证标记和粉丝量在本地过滤。[重复引用的用户案例](https://www.reddit.com/r/Twitter/comments/18ncbol)和[重复回复把旧帖推回首页的反馈](https://www.reddit.com/r/userscripts/comments/1sjav1t/script_to_remove_replies_from_the_timeline_on/)证明读者有时在意重复出现这个行为，不能由此断言对同一新闻的新视角也没兴趣。

[Timeline Dedup](https://chromewebstore.google.com/detail/timeline-dedup-for-x/gcdnfgllaemlgmlhjamifepaclcechag) 已提供本地同事件归并，[Unread Reader](https://chromewebstore.google.com/detail/unread-reader-for-x/akpmkoogfhdjgnhbffleofkjeebldnfm) 也描述了引用分组。第一版只在同一讨论中对正文、媒体和链接均相同的较长重复回复做可逆归并。短答、多人独立反馈、带新图片、数字变化、不同父问题都不自动归并。单帖纠正必须可用，个人反例回放可先作为项目测试方法。现有证据不足以把“训练自己的过滤器”作为首屏任务。

### 7. 其他有直接证据、但适合顺手解决的小问题

- 鼠标掠过名字，资料卡挡住正文。两个不同用户分别要求[延迟显示](https://github.com/insin/control-panel-for-twitter/issues/978)和[修复误触后停留](https://github.com/insin/control-panel-for-twitter/issues/985)。新入口别再做整行悬浮弹窗。
- [键盘切到下一帖时焦点留在原处](https://github.com/insin/control-panel-for-twitter/issues/982)。任何收起功能都必须检查焦点顺序，不得留下看不见却可操作的按钮。
- [拖动滚动条后被隐藏的转发重新出现](https://github.com/insin/control-panel-for-twitter/issues/1025#issuecomment-7820723391)。验收要同时包括慢滚、拖动、回滚和跳转。
- [想让自动播放默认静音](https://github.com/insin/control-panel-for-twitter/issues/995)、[希望限定可见语言](https://github.com/insin/control-panel-for-twitter/issues/970)、[想手动决定何时继续往下读](https://github.com/insin/control-panel-for-twitter/issues/916)。各有明确个案，缺少持续性证据，不据此立三个模块。

## 市场供给和实施边界

### 从商店能看出什么

调研时可见的 Chrome 商店快照显示 [Control Panel](https://chromewebstore.google.com/detail/control-panel-for-twitter/kpmjjdhbcfebfjgdnpjagcndoelnidfj?hl=en) 和 [Media Harvest](https://chromewebstore.google.com/detail/media-harvest-x-twitter-m/hpcgabhdlnapolkkjpejieegfpehfdok) 均约 20 万用户，[MXGA](https://chromewebstore.google.com/detail/make-x-great-again-mxga/aeoldnecphbkkckeedfgfcdcekkljdea) 约 5,000，[Rewind](https://chromewebstore.google.com/detail/rewind-for-x/ejigodeghgpnkcicikcfmhiedgdecdal?source_platform=sspai) 约 1,000。这是跨语言、不同上架时长、不同抓取日期的公开显示值。它们说明有人安装，但无法推出中文用户规模、哪一项功能促成安装、活跃度或付费意愿。多款小工具同时存在也可能意味着供给过剩。

还有命名问题。[Chrome 商店已有 X 助手](https://chromewebstore.google.com/detail/x-helper/opbonpagadpebiphagglonjdgpfbnbli?hl=zh-CN)，[乔木助手](https://github.com/joeseesun/qiaomu-x-helper)也使用 x-helper 字样并涉及折叠回复、搜索和书签。仓库名可保留。面向读者的产品名应直接描述阅读任务，别只写“X 助手”。[商店单一用途要求](https://developer.chrome.com/docs/webstore/program-policies/quality-guidelines/)也是暂不打包阅读过滤、批量关系清理和通用下载的理由。

### 核查截图中的实现承诺

| 截图判断 | 查到的事实 | 可接受的承诺 |
| --- | --- | --- |
| 黑名单每十条只中一两条，所以很稳 | 没有本地代表性样本。即使全页只命中一条，高 1,000px 的视频卡缩到 28px，也会突然少 972px。还要看命中是否集中、距加载边界多远 | 按窗口测收缩像素和连续命中。查表耗时与整条渲染时间分开测，未测不写 0.1ms |
| 外壳不动、内层 28px，两家竞品都这样 | [MXGA](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/lib/account-surface.ts#L15-L27) 有直接隐藏路径。Control Panel 在一种布局下将[整行设为 1px 并隐藏子项](https://github.com/insin/control-panel-for-twitter/blob/e05bf254da4d6c1eb72d06e80825f55698104ec4/script.js#L11848-L11855)，还会[尝试同步虚拟列表行高缓存](https://github.com/insin/control-panel-for-twitter/blob/e05bf254da4d6c1eb72d06e80825f55698104ec4/script.js#L13409-L13449) | 不依赖私有尺寸缓存作为唯一保障。先用独立目录和等高淡化，等高处理只能减少视觉打扰，不能节省滚程 |
| 检测换作者就能恢复 | 同一作者可以连发不同帖，同一 ID 也可能展开全文或替换引用。作者相同不足以证明绑定有效 | 比对帖子身份、外层和被引层、节点代次、路由、账号。过期就撤掉旧标记 |
| 停手护栏能保证不会连翻 | 项目提供的《受控折叠 + 长缺口主动展开》离线报告第 1、3、5 节，987 轮在模拟宿主完成。24 轮静置实验改进了停手行为，但常规密度某些配置仍多加载约 3.7–5.3 批。[Control Panel #931](https://github.com/insin/control-panel-for-twitter/issues/931) 另有读者报告密集过滤后连续加载并遇到校验 | 旧实验涉及主题筛选，无法推算黑名单流量。用户报告不能证明风控因果。发布前必须在受控条件下验证，不能承诺零风险 |
| 本地隐藏与同步拉黑差不多 | [Blue Blocker #438](https://github.com/kheina-com/Blue-Blocker/issues/438) 有解除后又被拉黑的报告，[#440](https://github.com/kheina-com/Blue-Blocker/issues/440) 有桌面改版后失效的报告。[X 自动化规则](https://help.x.com/en/rules-and-policies/x-automation)明确限制非 API 自动化 | 本机隐藏可撤销，手机端关系不变。首版不发关系写请求、不模拟点击、不自动滚动、不在后台补抓。限速和二次确认都不能保证平台许可 |

## 一周内怎样决定是否继续

以下是建议的试验设计和停止条件。本次没有招募参与者，所有门槛都应在试用前锁定。

### 先明确要赢的那一次操作

读者看到“工具更新，性能快了四成”，点进去要知道测试对象、使用条件和下载地址。先看到一个不遮挡正文的入口，例如“作者补充 3 · 问答 2 · 链接 1”。其中一项是对另一位用户质疑的回应。点开能同时看到问题和作者原话，也能回到原始上下文核实。其余内容仍可读。聚合入口显示本页已处理的回复数，点开才展示规则来源和误判纠正。这个例子是设计假设，不是已测试产品。

**第一版只验证三件事**

1. 能否轻量地收起明确名单命中的独立垃圾回复，保留作者、本人、关注对象和有价值回答依赖的父问题。
2. 能否在用户已加载的部分中，把作者自回复、回答别人的补充和作者贴出的链接放在一起。没有补充时入口保持安静。没有真实 ID 或父子关系就不要硬组装。
3. 能否原处恢复或仅对本条放行，退出后仍能继续浏览。原帖、作者身份不明、正在交互的行不处理。读者不用为每条错误承担维护名单的工作。

### 试验安排

| 阶段 | 具体操作 | 判断依据 |
| --- | --- | --- |
| 第 1 天，先查频率 | 找 8 位每周至少 3 天用电脑刷 X 的中文读者，4 位常看技术讨论，另 4 位以其他阅读为主。各回顾最近 5 次自然打开的详情页，分开记录刷首页、找作者回应、看读者意见、找链接、看图 | 先问最近一次发生了什么、怎么解决、花了多少时间。若 40 次里不足 8 次要找作者回应或资源，暂停把作者目录当主卖点 |
| 第 2 天，检查可达性 | 经同意在本地整理脱敏案例，先让读者按自己的问题标出答案。记录第一屏、正常浏览后、点开更多后分别能看到什么。将没加载、没有答案、识别失败分开 | 若自然浏览已有的内容里连 7 成目标答案都覆盖不到，就放弃“快速直达”承诺，优先试评论去噪。不要用自动抓取掩盖缺口 |
| 第 3–4 天，小规模对照 | 每人做 9 个相近但不同的任务，三种方式各 3 个，轮换顺序。A 为原生体验，允许中键开页。B 为仅做自动本地隐藏的现有工具或等效离线还原。C 为 B 加作者和问答目录。包含作者补充、他人反驳、确实没有答案各一类 | 同一任务的三种版本使用相同原始内容，不让同一人重复做同一任务。B 与 C 使用同一名单，唯一区别是目录。有条件才比较真实扩展，模拟对照必须标注。记录 90 秒内答对率、正确任务用时、错误的“没找到”、误伤、需要展开几次 |
| 第 5 天，主动找反例 | 组合长视频、同人多帖、反诈引用、真实多人同意、密集刷屏、跨账号、长文截断、滚动中途换帖、别的扩展也在工作 | 已知必留例子错藏、回复的问题张冠李戴、串号、不得不整页刷新恢复、停手后扩展继续引发加载，任何一项都阻塞自动收起 |
| 第 6–7 天，复用意愿 | 让读者在没有任务提示时自行选择继续用哪一种。单独问“拿掉哪个功能你会换回原工具”，记录现成工具已经满足的部分 | 若只在主持人要求时打开目录，先别开发完整工作台。若频率、速度、可靠性都过关，进入更长的自然使用验证 |

**建议继续的最低条件。** 至少 5/8 位参与者在两类有答案的任务中，用 C 相比 B 的个人中位耗时减少至少 25%，且总体答对率不低于 B。把超时和答错按 90 秒计入主耗时指标，另报成功任务耗时。单独检查“找他人反驳”不因强调作者而变差。第 6–7 天至少 4 人在有机会时主动重复使用。样本小，只用于判断下一步投资，不能宣传成普遍提效。

**若结果不支持首选方向。** B 与 C 接近、但都优于 A，说明大部分价值来自已有的自动隐藏，优先向现有开源项目贡献。如果主要抱怨是同一作者的部分内容，下一次只比较按作者屏蔽域名与手工关键词。若更常见的是保存素材后找不到出处，另找 5 位每周存图的用户，拿真实的旧素材做反查，比较“现有下载器 + 文件命名模板”和“带出处保存”。隔两天要求找回作者、原帖、对应配文和组图顺序，记录能正确找回几套，以及保存时多花几步。不要把两种人群混成一个留存数字。

### 可以直接使用的访谈提纲

- 最近一次在电脑上点开推文，你当时想知道什么？最后是在哪一层找到答案的？
- 最近一次没有翻到你要的东西时，你是放弃、去作者主页、用搜索，还是另开标签页？能按当时的顺序演示一次吗？
- 最近一次屏蔽了谁，又有没有过只想隐藏他某一条回复的情况？如果误藏了，你怎么发现？
- 你当前装了哪些扩展？上一次关掉或卸载某个扩展的原因是什么？
- 找一条已经收藏一周的内容。现在能否找回当时真正想留的文章、图片或评论？哪些内容你不愿意让浏览器保存？
- 最近一次需要从下载文件回到作者页是什么时候？如果从没发生，直接记“没有”，不要提示受访者应该需要这个功能。

## 附录 · 如何复查主题计数

候选来自标题筛查，然后查看正文排除误匹配。统计单位是问题单，单个问题只进本表的一个主类。标题直接标明故障或功能的数量用不区分大小写的前缀 `[BUG]`、`[FEATURE]` 或 `[功能]` 另计，不把所有未标注项猜成需求。用户数按该组独立提交者 ID 计。下面的链接可逐一核验主文的两个主题小样本。

- Control Panel 的媒体呈现及导航 11 条，[#917](https://github.com/insin/control-panel-for-twitter/issues/917)、[#918](https://github.com/insin/control-panel-for-twitter/issues/918)、[#920](https://github.com/insin/control-panel-for-twitter/issues/920)、[#923](https://github.com/insin/control-panel-for-twitter/issues/923)、[#924](https://github.com/insin/control-panel-for-twitter/issues/924)、[#926](https://github.com/insin/control-panel-for-twitter/issues/926)、[#928](https://github.com/insin/control-panel-for-twitter/issues/928)、[#942](https://github.com/insin/control-panel-for-twitter/issues/942)、[#987](https://github.com/insin/control-panel-for-twitter/issues/987)、[#999](https://github.com/insin/control-panel-for-twitter/issues/999)、[#1018](https://github.com/insin/control-panel-for-twitter/issues/1018)。
- Media Harvest 的命名、目录、分组 17 条，[#275](https://github.com/EltonChou/TwitterMediaHarvest/issues/275)、[#285](https://github.com/EltonChou/TwitterMediaHarvest/issues/285)、[#289](https://github.com/EltonChou/TwitterMediaHarvest/issues/289)、[#315](https://github.com/EltonChou/TwitterMediaHarvest/issues/315)、[#316](https://github.com/EltonChou/TwitterMediaHarvest/issues/316)、[#317](https://github.com/EltonChou/TwitterMediaHarvest/issues/317)、[#337](https://github.com/EltonChou/TwitterMediaHarvest/issues/337)、[#341](https://github.com/EltonChou/TwitterMediaHarvest/issues/341)、[#344](https://github.com/EltonChou/TwitterMediaHarvest/issues/344)、[#365](https://github.com/EltonChou/TwitterMediaHarvest/issues/365)、[#368](https://github.com/EltonChou/TwitterMediaHarvest/issues/368)、[#376](https://github.com/EltonChou/TwitterMediaHarvest/issues/376)、[#380](https://github.com/EltonChou/TwitterMediaHarvest/issues/380)、[#388](https://github.com/EltonChou/TwitterMediaHarvest/issues/388)、[#390](https://github.com/EltonChou/TwitterMediaHarvest/issues/390)、[#393](https://github.com/EltonChou/TwitterMediaHarvest/issues/393)、[#417](https://github.com/EltonChou/TwitterMediaHarvest/issues/417)。
- Media Harvest 的下载记录与状态 6 条，[#286](https://github.com/EltonChou/TwitterMediaHarvest/issues/286)、[#301](https://github.com/EltonChou/TwitterMediaHarvest/issues/301)、[#323](https://github.com/EltonChou/TwitterMediaHarvest/issues/323)、[#332](https://github.com/EltonChou/TwitterMediaHarvest/issues/332)、[#355](https://github.com/EltonChou/TwitterMediaHarvest/issues/355)、[#396](https://github.com/EltonChou/TwitterMediaHarvest/issues/396)。
- Media Harvest 的配文和顺序 2 条，[#282](https://github.com/EltonChou/TwitterMediaHarvest/issues/282)、[#283](https://github.com/EltonChou/TwitterMediaHarvest/issues/283)。

举例说明排除原则。[Control Panel #930](https://github.com/insin/control-panel-for-twitter/issues/930) 的 media 指 CSS 断点，[#888](https://github.com/insin/control-panel-for-twitter/issues/888) 明确描述手机。[Media Harvest #292](https://github.com/EltonChou/TwitterMediaHarvest/issues/292) 的核心是下载空文件。它们都没纳入上述两组。#417 标题只有“功能”，正文明确提出在文件名放入配文，归入命名。这是保守的人工归类，不能当成对全部可能需求的穷尽统计。

论坛选择同时查主动求助、工具介绍下的真实评论和反例。典型检索包含“推特 评论区 屏蔽 过滤 插件”“X 书签 取消收藏 全文”“楼主 链接 推特 评论区”“only original poster replies”“mute specific quote tweets”“back scroll position Safari”“media tab desktop”和“X メディア欄 画像 デフォルト”。结果受可索引性、语言和活跃社区影响。同一讨论在不同镜像、同一问题的重复反馈、开发者自己宣传的功能都不作独立验证。文中 GitHub 实现链接尽量固定到核对过的提交，商店数字与可用性会变化。
