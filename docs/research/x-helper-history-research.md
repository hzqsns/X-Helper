# X-Helper · 浏览足迹应该记下哪些帖子？

Q27 研究笔记 · 范围限桌面网页上的 X 阅读 · 不涉及个人发帖时间轴或主动收藏

**筛选时机和保存内容可以分别收紧。** 只记进过详情页的帖子，会漏掉在首页直接读完的内容。只要帖子出现在屏幕上就写入，一次停顿又可能把同屏的好几条都存下来。公开资料能证明这两种取舍都存在，无法给出一个普遍有效的阅读时长。

## 同类扩展如何取舍

以下按证据类型区分。商店描述只能说明开发者宣称的行为。源码只能证明对应版本的实现。没有登录 X、安装竞品或读取个人浏览记录，也没有测量找回率。

| 样本及一手来源 | 触发条件 | 记录与控制 |
| --- | --- | --- |
| [LGCALIVE/x-history](https://github.com/LGCALIVE/x-history/blob/9d1ab2243d4300e5bc246e8d26687409a9a10303/content.js#L1-L37) · 源码 | 根据详情页路径匹配帖子 ID。直接打开链接也能满足条件，无法确认是否点过卡片 | [提取](https://github.com/LGCALIVE/x-history/blob/9d1ab2243d4300e5bc246e8d26687409a9a10303/content.js#L37-L90)作者、正文、原帖链接、图片地址及时间等 |
| [Tweet Unyeet](https://github.com/dan-dr/tweet-unyeet/blob/74be031b9062807fd97db4a5734e64cbd70917d3/content.js#L1-L18) · 源码 | 首页可见面积达到 10% 即[尝试记录](https://github.com/dan-dr/tweet-unyeet/blob/74be031b9062807fd97db4a5734e64cbd70917d3/content.js#L103-L166)，排除识别出的回复和推广 | 作者、文字、链接和时间线，按帖去重，[默认 100 条，可调](https://github.com/dan-dr/tweet-unyeet/blob/74be031b9062807fd97db4a5734e64cbd70917d3/background.js#L38-L64) |
| [Rewind for X](https://github.com/yetone/rewind-for-x/blob/8d1b756ebb5708792fc9093301ac37fb72effa73/content.js#L201-L239) · 源码 | 首页露出高度达到帖子高度的 50% 和窗口高度的 40% 两者中较小值就记录。1.5 秒后再检查补全图片等信息 | 保留第一次看到的时间，[项目说明](https://github.com/yetone/rewind-for-x/blob/8d1b756ebb5708792fc9093301ac37fb72effa73/README.md#L5-L14)称最多 3,000 条 |
| [SuperX](https://github.com/bwjoke/SuperX/blob/0c3907ebc9367a049488916881d947af280eb002/README.md#L140-L148) · 项目说明 | 足迹没有停留门槛。重复看同一帖会更新位置和过期时间 | 最近一次起算 24 小时，至多 1,000 条或约 6 MB。[代码](https://github.com/bwjoke/SuperX/blob/0c3907ebc9367a049488916881d947af280eb002/extension/content.js#L1900-L1922)还考虑了清空后避免当前画面立即回填 |
| [ScrollBack](https://github.com/320km-h/scrollback/blob/e7ac85ac7c15d6e235e7d9290ddbd39a35ddbc35/utils/constants.js#L23-L26) · 源码 | [进入和离开视口](https://github.com/320km-h/scrollback/blob/e7ac85ac7c15d6e235e7d9290ddbd39a35ddbc35/content/observer.js#L1541-L1560)时恢复或暂停，计时值[可累计到 1.2 秒](https://github.com/320km-h/scrollback/blob/e7ac85ac7c15d6e235e7d9290ddbd39a35ddbc35/content/observer.js#L1465-L1487) | 配置上限 500 条 |
| [SeenX](https://github.com/wildwind0/SeenX/blob/e0842b366b97d947a388fc7e79caeab7ed9fda14/src/types/index.ts#L49-L82) · 源码 | 默认停留 1.5 秒或互动。[面积至少 25% 或露出高度至少 160 像素](https://github.com/wildwind0/SeenX/blob/e0842b366b97d947a388fc7e79caeab7ed9fda14/entrypoints/content.ts#L273-L307)即可起计，同屏多帖可同时计时。[帖内点击和详情页路径](https://github.com/wildwind0/SeenX/blob/e0842b366b97d947a388fc7e79caeab7ed9fda14/entrypoints/content.ts#L338-L372)也触发记录尝试 | 可选仅互动。数据结构含首次和最近时间、次数等，默认未设过期天数 |
| [X & YouTube History Logger](https://chromewebstore.google.com/detail/x-youtube-history-logger/kijdhlieliabekmcpjlodneddlinidld) · 商店 | X 只记打开的帖子，排除滚过和悬停预览。商店里的 10 秒仅限 YouTube | 记录正文、作者、链接、时间和次数。可暂停，按条或时段删除，支持清空 |
| [Tweet Trail](https://chromewebstore.google.com/detail/xtwitter-browsing-history/pbcilnnleboeokpciigmkcnmeckchpfb) · 商店 | 浏览超过 500 毫秒 | 正文、链接和时间存本机，支持清空 |
| [X Reading History](https://chromewebstore.google.com/detail/x-reading-history/hgkmccljdcnchgeebbjockllmcfgeejc) · 商店 | 停止滚动，停留数秒，未给出精确阈值 | 明示保留帖子直链，未说明是否还有其他字段 |

## 浏览器能告诉我们什么

1. **访问过哪个网址。** [Chrome History API](https://developer.chrome.com/docs/extensions/reference/api/history)需要 `history` 权限，查询的是网址和访问记录。首页网址不变时，它无法列出视口里出现的帖子。做站内足迹没有必要申请全浏览器历史权限。
2. **页面是否在前台。** [HTML 可见性规范](https://html.spec.whatwg.org/multipage/interaction.html#page-visibility)与[文档焦点](https://developer.mozilla.org/en-US/docs/Web/API/Document/hasFocus)可以排除后台标签、最小化窗口和已失焦页面。前台页面也可能无人阅读。严格要求焦点会漏掉用户在另一窗口做笔记时同时看的内容。
3. **帖子与可视区域重合多少。** [Intersection Observer 规范](https://www.w3.org/TR/intersection-observer/)定义了异步的几何相交信号，不能证明用户注意到了帖子。长帖高 2,500 像素，视口高 800 像素，即使横向全部可见，最多也只露出 32%。固定要求整帖露出一半会漏记这种长帖。

## 少收集的具体含义

[Chrome 商店 Limited Use](https://developer.chrome.com/docs/webstore/program-policies/limited-use)要求把浏览活动的使用限于必要、在商店页面与产品界面醒目说明的用户功能。[用户数据 FAQ 第 3、9、10 条](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq)涵盖本地处理披露、静态数据加密和显著告知。上线前要单独核对存储保护，选择 IndexedDB 本身不能证明数据已经加密。

[Chrome 扩展存储说明](https://developer.chrome.com/docs/extensions/develop/concepts/storage-and-cookies)指出，用户清除浏览器数据时，扩展自己的 IndexedDB 仍会保留。建议明确提示这一点，并在扩展内提供暂停、删一条、按时段删除、清空。删除时一并处理检索索引，避免旧任务把删掉的记录重新写回。

## 给 X-Helper 的候选方案

以下是待验证的取舍。**1.5 秒有产品先例，连续计时和每次只选一帖是额外的限制。** 这样会漏掉用户在同一屏仔细读过的第二条短帖，也会错过只扫一眼就滑走的帖子。

- **主动开启后才观察。** 足迹默认关闭，开启前说明范围、字段、期限和删除方式。可选「只记主动打开」。不保留快速划过的临时列表。暂停后丢弃候选，不追溯补记。
- **先排除，再计时。** 广告、确认过滤的帖子、隐身窗口、私信和受限内容不记。账号不明、正在切换或过滤规则尚未就绪时不写。一次性展开被过滤的帖子也不解除排除。
- **两种情况才记。** 一是用户主动打开详情、大图、全文或点播视频，并确认相应内容已在前台打开。二是页面可见且有焦点，最近有用户操作，最靠近视口中心的主要帖子连续清晰可见 1.5 秒。失焦、遮挡、换帖或长时间调度中断后从头计时。自动播放、悬停、预加载和点菜单本身都不算主动打开。
- **只留下找回用的线索。** 仅在确认后提取帖子 ID、作者账号、可见正文短节选、媒体类型和最近一次合格时间。用 ID 生成原帖链接。每账号每帖一条，重复看只更新最近时间。无独立访问日志，不存搜索词、精确阅读时长、输入内容、图片或视频。只靠节选会搜不到后半段的词。
- **按账号清理。** 建议最近 7 天或 1,000 条，先到先清。若每天新增 250 条不同帖子，满额后约剩 4 天。界面可显示实际最早保留时间。过期先从查询中排除，浏览器重启时补做清理。主动收藏的副本单独管理。
- **默认不对外发送。** 查看足迹时也不自动加载远程预览。打开原帖、转交社区表单等联网动作要让用户知道目的地和传出内容。社区上报不附带浏览历史。

### 首次启用的文案草案

> **浏览足迹**　默认关闭
>
> 帮你找回在 X 网页上看过、忘了收藏的公开帖子。仅在本机保存帖子编号、作者账号、正文节选、媒体类型和最近查看时间。每个账号最多保留 7 天、1,000 条，达到任一上限就开始清理。
>
> - **只记主动打开**　包括打开帖子详情、展开全文、查看大图或主动播放视频。
> - **也记首页停留**　在上述范围内，额外记下首页屏幕中央连续显示约 1.5 秒的帖子。快速划过的不记。
>
> 随时可以暂停或清空。清除 Chrome 浏览记录不会清除这里的足迹。
>
> **暂不开启**　　**启用所选模式**

### 一条容易忽略的边界

两个模式可以使用同一份数据格式。以首页候选帖为例，未达标时只在内存里保留用于核对身份的标识和计时状态。失效就丢弃，达标后才为足迹提取正文节选。计时期间用户点开菜单、上报或屏蔽，取消本次候选。已经保存过的足迹由用户另行删除。这样屏蔽操作本身不会生成一条新足迹。

## 待验证的场景

下面是合成场景的预期结果，未实测。可在同一批模拟帖子上对照「只记主动打开」与「停留或主动打开」，分别统计读者想找却没存下的条数、无意留下的条数。无需上传真实的浏览轨迹。

| 场景 | 候选方案预期 |
| --- | --- |
| 同屏三条停留 2 秒，随后划过十条 | 只记中间主要一条。若点击另一条并看大图，再记该条 |
| 同一帖停留 1 秒，切后台再回来 0.8 秒 | 两段不拼接，零条 |
| 复用同一节点，连续两帖各 0.9 秒 | 帖子 ID 变化使前一条计时失效，零条 |
| 自动播放 0.5 秒，随后用户主动点播另一个视频并成功 | 仅记后者 |
| 停留 1 秒后打开菜单，查看上报提示 5 秒 | 不因点击菜单或停留在浮层上而新增足迹 |
| 清空后原画面未变，旧写入回执到达 | 保持为空，等下一次新的合格浏览 |
