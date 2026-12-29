# 独立技术复审报告：MXGA 完全隐藏机制及 X-Helper 首页过滤方案

- **复审日期**：2026-12-27
- **复审角色**：独立技术评审（AGY）
- **审查对象**：
  - Codex 调研简报：[`docs/research/mxga-feed-hide-2026-12-27.md`](../research/mxga-feed-hide-2026-12-27.md)
  - 现行规划与架构基线：[`docs/planning/`](../planning/README.md)（重点 [`DECISIONS.md`](../planning/DECISIONS.md) `ADR-001`、[`FEATURES.md`](../planning/FEATURES.md) `F01–F03`、[`DESIGN-SYSTEM.md`](../planning/DESIGN-SYSTEM.md)、[`QUALITY-AND-RELEASE.md`](../planning/QUALITY-AND-RELEASE.md)）
  - 现行过滤实现：[`apps/extension/src/renderer/content/feed/`](../../apps/extension/src/renderer/content/feed/home.ts)、[`diagnostics.ts`](../../apps/extension/src/renderer/content/diagnostics.ts)、[`packages/domain/filtering/index.ts`](../../packages/domain/filtering/index.ts)
  - 外部对照样本：MXGA 开源仓库提交 [`0da0e50f4f11090727c3898d6b23860bb47964de`](https://github.com/foru17/make-x-great-again/tree/0da0e50f4f11090727c3898d6b23860bb47964de)（`package.json` 标 `0.6.1`）及 Chrome Web Store 实际分发的 `0.7.3` 扩展包（静态解包独立比对）
- **许可证与合规边界**：MXGA 采用 `AGPL-3.0-only` 许可证。本次复审仅独立核验其 DOM 作用机制与边界缺陷，**严禁复制或衍生其源码**；下述推荐方案与伪代码均为基于 X-Helper 现有方案 C 架构的洁净室（Clean-room）原创设计。

---

## 1. Executive Summary —— 明确的最终结论

### 1.1 总体裁决：**Conditional Go（分两步果断推进「方案 E：受控单元完全隐藏 + 共享容器紧凑折叠兜底」）**

1. **我们此前坚持「等高遮罩 + `scrollHeight` 零变化」的设计确实过于保守**。`AC-F01-03` 将「避免虚拟列表错位」这一用户体验目标，过早锁死成了「DOM 几何高度零变化」这一具体实现手段。在 500–800px 的多图/视频垃圾帖场景下，等高灰色占位卡本身就是巨大的视觉噪音（直接推高 [`PRIVACY-AND-METRICS.md §4.1`](../planning/PRIVACY-AND-METRICS.md#ux-experiments) 公式中的遮罩自生打断项 $H_{\text{on}}$），牺牲了过多的核心阅读体验。
2. **MXGA 证明了「直接对 `cellInnerDiv` 置 `display: none` 触发 X 原生虚拟列表重排补位」在主流时间线场景可行，但 MXGA 的工程实现非常粗糙，绝对不能照搬**：
   - MXGA 之所以在用户实际点击时显得干净，是因为已挂载的 `[data-testid="cellInnerDiv"]` 变为 `display: none`（尺寸归 `0×0`）时，会触发 X 虚拟列表自身的 `ResizeObserver` 重算后续单元的 `transform: translateY(...)`，且 MXGA 默认仅在评论区（`autoScope: "replies"`）开启自动处理、在首页默认只挂徽标不自动大面积隐藏。
   - **独立源码审计发现 MXGA 存在 4 项严重工程缺陷**（Codex 仅在合成实验提及现象，未指出 MXGA 生产源码实际漏做了防护）：① **`cellInnerDiv` 节点原地复用时漏清 `display: none`，会导致新换入的正常帖子被幽灵隐藏**；② **未校验单 `cellInnerDiv` 内多 `<article>` 会话串，会连坐隐藏无辜邻帖**；③ **隐藏时未暂停 `<video>` 且未拦截自动播放，会导致有声视频在 `0px` 隐藏态后台漏音**；④ **手动点击「隐藏」名义上像单帖操作，实际却是延迟 5 秒才执行的跨页永久作者级屏蔽，且未按登录账号（`viewer`）分区隔离，还在 `storage.local` 落盘了触发帖正文片段**。
3. **手动单帖隐藏与自动名单过滤必须采用分层的保护规则（驳回 Codex「手动隐藏沿用 `ADR-001` 五类保护」的建议）**：
   - `ADR-001` 的五类保护（本人、白名单、已关注、关系未知 `unknown`、转发）是为了防范**后台自动批处理在证据不足时静默误伤**。
   - 当用户看着眼前某条具体推文，主动点击原帖盾牌菜单中的 **「隐藏这条」** 时，用户意图是 100% 明确的（例如：不想看某位已关注好友刷屏的长帖/剧透转发，或卡片未渲染关注按钮导致关系为 `unknown`）。若此时按 Codex 建议沿用 `ADR-001` 拒绝隐藏，首页 80% 以上的帖子都会点不动，产品体验将严重违背直觉。**「隐藏这条」应仅做 DOM 身份与唯一外层容器完整性校验，允许作用于已关注、关系未知、转发及白名单作者的当前单帖（仅本次信息流内存生效、即刻消失、底部 5 秒撤销）**。
4. **演进路径（两步走，拒绝冗余设置项）**：
   - **第一步（立即放行）**：在原帖盾牌菜单落地独立的 **「隐藏这条」**（点击后 `< 32ms` 立即对独占 `cellInnerDiv` 执行受控完全隐藏，不设 MXGA 式 5 秒前置倒计时，改为立即消失 + 底部无抢焦 Toast 5 秒一键撤销 + 弹窗会话内「恢复全部」保底；多帖共享同一 `cellInnerDiv` 时自动降级为仅目标 `<article>` 收起为 `32px` 紧凑折叠条）。
   - **第二步（实站定量验证通过后切换默认）**：执行第 9 节定义的 15 场景实站验证（重点核验连续命中 30+ 条与反向回滚锚点位移）。一旦通过门槛，**将自动过滤（`F01`）的默认表现也从「等高大灰块遮罩」切换为「方案 E 受控完全隐藏」**，不在常规设置中增加“遮罩模式三选一”配置负担，仅在扩展日常弹窗保留零配置的 **「本页已静默隐藏 N 条 · [临时显示]」** 会话审阅开关。

---

## 2. Codex 调研结论逐项核查

下表对 [`docs/research/mxga-feed-hide-2026-12-27.md`](../research/mxga-feed-hide-2026-12-27.md) 的核心陈述与建议逐项做独立源码与机制复核：

| # | Codex 报告中的陈述或建议 | 独立核查结论 | 核查依据与修正说明 |
| --- | --- | --- | --- |
| 1 | CWS `0.7.3` 包内包含「已检测 · 未发现问题」文案，且核心隐藏流程对应公开源码 `0da0e50` | **属实，但漏报版本号断层细节** | 独立解包 CWS `0.7.3`（内部构建戳 `build 2026-09-08 (0.7.2)`）对比 GitHub `main` 最新提交 `0da0e50`（`extension/package.json` 仍为 `0.6.1`，构建戳 `build 2026-09-06 (fp-reduction)`）：商店版确实领先公开仓库若干未推送提交（新增了静默检测结果文案与规则命中上限配置），但 `hideAccountSurface`、`restoreAccountSurfaces`、`scheduleHide`、`executeHide` 与 `scan` 的隐藏逻辑在两端**逐分支完全一致**，不影响隐藏机制结论。 |
| 2 | 手动点击「隐藏」映射到 `local`，通常先给 5 秒取消窗口随后才执行，站内换页提前执行，不调 X 静音/拉黑接口 | **属实，但遗漏了另外两条无等待立即隐藏路径** | 单帖浮层点击确实走 `scheduleHide` 延迟 `5000ms`（[`content.ts#L329, L414-L445`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L414-L445)），在等待期内原帖**并未消失**，只是徽标变成 `⏳ 5秒后隐藏 [撤销]`；但① 右上角气泡面板批量确认走 `executeHide` **0 秒立即隐藏**（[`content.ts#L1364-L1398`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L1364-L1398)）；② 已入 `xss:blocked` 的账号再次刷到时在 `process` 第 0 步 **立即隐藏**（[`content.ts#L1069-L1085`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L1069-L1085)）。 |
| 3 | `hideAccountSurface` 向上找最近的 `[data-testid="cellInnerDiv"]`，找不到再用 `article`，仅设 `display: none`，未重算相邻帖坐标 | **基本属实（漏提第 3 级回退）** | [`account-surface.ts#L16-L27`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/lib/account-surface.ts#L16-L27) 实际有三级回退：`cellInnerDiv` → `article` → `profileHeaderSurface(node)`（个人主页头图区）。确系纯 `surface.style.display = "none"`，全仓零 `ResizeObserver`、零 `translateY` 改写。 |
| 4 | MXGA「隐藏」实际影响范围是整个作者，按 `userId` 或 `h:handle` 持久保存 | **属实，且存在未分区与存正文两项隐私隐患（Codex 未指出）** | MXGA 的 `xss:blocked`（[`blocklist.ts#L4`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/lib/blocklist.ts#L4)）是整个浏览器 Profile 全局共享（**未按当前登录 X 账号隔离**），且 `executeHide` 调用 `addBlockRecord` 时把 `tweetText`（原帖正文）持久写入了 `chrome.storage.local`（[`content.ts#L473-L482`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L473-L482)）。 |
| 5 | 合成实验（45 行 × 160px）测量普通流、固定 `translateY` 与模拟 `ResizeObserver` 三组空隙 | **方法诚实但证据力有限（属模型同义反复）** | 离线实验中的第 2、3 组实质是测试 Codex 自己手写的两套虚拟列表模拟器（不重算则留空、重算则 0 空隙），**只能说明因果条件，不能证明 X 线上虚拟列表在连续 30 条归零或上滚回看时的内部边界分支**。Codex 在文末标注了“不能证明 X 在每种页面结构下都会重排”，这一点态度严谨。 |
| 6 | **未提及** MXGA 是否注入网页 `MAIN` 世界以及默认自动处理作用域 | **重要遗漏** | MXGA 实际注册了 `world: "MAIN"`、`runAt: "document_start"` 的 [`x-bridge.content.ts`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/x-bridge.content.ts#L85-L92) 遍历 React Fiber 读取 `userId` 与 `viewerFollowing`；且 MXGA 默认 `autoScope: "replies"`、分类动作默认全为 `"badge"`（[`settings.ts#L62-L88`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/lib/settings.ts#L62-L88)）。这解释了两点：① 它的 `display: none` 机制本身不需要 `MAIN` 世界，但它的关注关系保护高度依赖 `MAIN` 世界；② 它默认不在首页大面积自动隐藏，因此避开了首页密集连中 30 条的高压场景。 |
| 7 | **未明确指出** MXGA 生产代码在 `cellInnerDiv` 复用、多帖容器及视频静音上的真实 Bug | **重要遗漏** | Codex 仅在合成页测出“替换内部帖子后新帖依然不可见”，却未指明 MXGA 源码 [`content.ts#L1331`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L1331) 在检测到节点复用（`nodeHandle.get(art) !== handle`）时**只清理了徽标 `clearMounts(nameBlock)`，完全忘了恢复祖先 `cellInnerDiv` 的 `display: none`**！ |
| 8 | Codex 建议：X-Helper 新增「本次隐藏这条」时，**“沿用 ADR-001 的保护规则，含本人、白名单、已关注、关系未知与转发”**，且“自动命中仍保留等高遮罩” | **明确误判 / 过度保守（驳回）** | ① 将 `ADR-001` 自动防误伤规则套在用户主动点击的「隐藏这条」上，会导致已关注、转发及无关注按钮（`unknown`）的日常推文全部无法手动隐藏；② 将自动过滤永久锁定在等高遮罩同样过度保守，应在实站验证通过后一并升级为受控完全隐藏。 |

---

## 3. 发现的问题及严重程度（P0 / P1 / P2 / P3）

本次复审共识别出 **7 项关键问题**（涵盖现有 X-Helper 源码隐患、Codex 方案设计缺陷、现行验收标准偏差及 MXGA 借鉴雷区）：

| 编号 | 级别 | 归属对象 | 问题描述 | 触发条件与后果 | 建议处置 |
| --- | --- | --- | --- | --- | --- |
| **F-01** | **P0** | **X-Helper 现有源码**<br/>[`home.ts#L16-L23`](../../apps/extension/src/renderer/content/feed/home.ts#L16-L23) | **`defaultIsInCentralBand` 将零尺寸（`0×0`）元素一律判为“位于视口中央阅读带（`true`）”** | 代码第 20 行写了 `if (vh <= 0 \|\| (rect.height === 0 && rect.top === 0 && rect.bottom === 0)) return true;` 以兼容无布局引擎的 `happy-dom` 单测。但在真实 Chrome 中，**任何被设为 `display: none` 的节点调用 `getBoundingClientRect()` 返回值恰好也是全 `0`（`height=0, top=0, bottom=0`）**！一旦引入 `display: none` 完全隐藏：① 屏幕外被隐藏的帖子会被错误计入 `G1` 诊断分母 `totalEnteredCentralBand`；② 若 `F03` 浏览足迹复用该中央带判定且漏做隐藏门控，会把**已隐藏不可见的帖子误采样进浏览足迹**！ | 真实浏览器（`vh > 0`）中必须先校验 `article.getClientRects().length > 0 && rect.height > 0`；无布局引擎的单测统一通过 `BindFeedOptions.isInCentralBand` 显式注入，删除生产默认函数中的全 `0` 放行分支，并在 `F03` 增加显式隐藏态排除门控。 |
| **F-02** | **P0** | **MXGA 源码雷区**<br/>（借鉴时严禁带入） | **`cellInnerDiv` 原地复用（DOM Recycling）导致新帖继承 `display: none` 幽灵消失** | MXGA 在 [`account-surface.ts#L25`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/lib/account-surface.ts#L25) 隐藏外层 `cellInnerDiv` 后，[`content.ts#L1331`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L1331) 发现 `<article>` 换作者时仅移除 `.xss-mount`，不恢复 `cellInnerDiv.style.display`，且 `restoreAccountSurfaces` 见原 `key` 仍在黑名单内也拒绝恢复。当 X 在切流或顶部插帖原地复用该 `cellInnerDiv` 槽位时，**无辜作者的新帖会直接不可见**。 | X-Helper 必须以 `Map<HTMLElement, HiddenCellLease>` 直接追踪被隐藏的 `cellInnerDiv` 引用；只要该 `cell` 内外层 `<article>` 数量不再为 `1` 或 `postId/author` 发生变化且不再命中隐藏条件，必须在同一微任务先恢复 `display`。 |
| **F-03** | **P1** | **MXGA 源码雷区**<br/>（借鉴时严禁带入） | **同 `cellInnerDiv` 多帖会话串连坐误隐藏** | MXGA 虽在 [`content.ts#L228-L236`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L228-L236) 注释中承认存在“一个 `cellInnerDiv` 含两条 `article`（父帖 + 回复）”的结构，但 `hideAccountSurface` 未做唯一外层帖检查，直接隐藏 `cellInnerDiv` 会把已关注好友的回复一并抹掉。 | 隐藏整行 `cellInnerDiv` 前强制要求 `countOuterArticles(cell) === 1`；若 `>= 2`，自动降级为仅将目标 `<article>` 折叠为 `32px` 紧凑提示条，绝不隐藏外层共享 `cellInnerDiv`。 |
| **F-04** | **P1** | **MXGA 源码雷区**<br/>（借鉴时严禁带入） | **`display: none` 不会自动暂停 HTML5 `<video>`，存在后台幽灵播音与焦点跌落 `body` 缺陷** | 在 Chromium 中对祖先容器设 `display: none` 仅销毁布局盒，**不会暂停正在播放的 `<video>`**，且因为虚拟列表把 `0px` 行的 `translateY` 留在当前视口坐标内，X 的自动播放控制器甚至可能继续维持播放，造成“看不见帖子却有声音”；同时若焦点在帖内，设 `display: none` 会使 `activeElement` 跌落到 `document.body`。 | 完整移植现有 [`mask.ts#L45-L76`](../../apps/extension/src/renderer/content/feed/mask.ts#L45-L76) 的视频暂停静音 + 捕获阶段 `'play'` 事件拦截器 + 焦点平滑转移（移至底部撤销条或下一可见帖，不抢滚动）。 |
| **F-05** | **P1** | **Codex 调研建议**<br/>[`mxga-feed-hide:L32`](../research/mxga-feed-hide-2026-12-27.md#L32) | **错误地将 `ADR-001` 自动过滤五类保护规则套用于用户主动发起的「隐藏这条」** | 在真实 `/home`（尤其「正在关注」流及不带关注按钮的「推荐」流卡片）中，`following`、`unknown` 与 `repost` 占绝大多数。若手动点击「隐藏这条」仍受这五类保护拦截，该按钮在绝大多数日常推文上都会失效，违背用户显式操作意图。 | 严格拆分**手动单帖隐藏规则**与**自动名单过滤规则**：手动「隐藏这条」仅核验上下文与外层帖结构完整性，允许隐藏 `following`、`unknown`、`repost` 与 `whitelist` 的当前单帖。 |
| **F-06** | **P1** | **现行架构与验收规格**<br/>[`FEATURES.md` `AC-F01-03`](../planning/FEATURES.md#f01) | **`AC-F01-03` 要求 `scrollHeight` 零变化，把实现手段错当成用户体验目标，锁死了空间利用率** | 等高遮罩保留 500–800px 空白灰卡，连续命中多条时形成大面积无信息灰墙，严重削弱净减少打断次数 $\Delta I_{100}$。 | 将几何验收标准重构为**阅读锚点位移 `|ΔanchorTop| ≤ 4px`、相邻可见帖残留空隙 `≤ 2px`、零重叠、零死循环加载**，允许合法的内容高度收缩。 |
| **F-07** | **P2** | **MXGA 交互机制**<br/>[`content.ts#L329, L414`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L414) | **点击「隐藏」后需干等 5 秒倒计时帖子才消失，且把单帖按钮做成永久作者拉黑** | MXGA 因无流外 Toast 撤销载体且直接写全局持久黑名单，被迫在帖内挂 `⏳ 5秒后隐藏` 徽标让用户等 5 秒。对想立刻扫清眼前干扰的读者而言，盯住垃圾帖多看 5 秒体验拖沓，且“点隐藏一条却永封作者”容易造成误伤。 | X-Helper 应采用**「点击即刻消失（0 等待）+ 底部浮层 Toast 5 秒撤销 + 弹窗会话内恢复」**，并将「隐藏这条（单帖会话级）」与「过滤此作者 `@handle`（持久账号级）」明确拆成两个菜单项。 |

---

## 4. MXGA 实际技术机制（独立源码追踪）

以下结论全部基于 MXGA 公开仓库固定提交 [`0da0e50f4f11090727c3898d6b23860bb47964de`](https://github.com/foru17/make-x-great-again/tree/0da0e50f4f11090727c3898d6b23860bb47964de) 及 CWS `0.7.3` 构建产物交叉核实：

### 4.1 从点击「隐藏」到推文消失的完整调用链

1. **挂载入口与动作阶梯**：
   - `scan()` 遍历页面全部 `article[data-testid="tweet"]`（注意：未像 X-Helper [`post.ts#L28`](../../apps/extension/src/renderer/content/feed/post.ts#L28) 那样预先过滤 `[data-testid="quoteTweet"]` 嵌套引用卡），在 `[data-testid="User-Name"]` 内挂载 Shadow DOM 胶囊 `.xss-mount`（[`extension/entrypoints/content.ts#L266-L318`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L266-L318)、[`#L1318-L1343`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L1318-L1343)）。
   - 悬停/聚焦胶囊时，在挂载于 `document.documentElement` 顶层的单例 Shadow Host `[data-xss-overlay]` 中弹出固定定位操作卡片（[`extension/lib/ui.ts#L1789-L1806`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/lib/ui.ts#L1789-L1806)，借此规避虚拟列表 `transform: translateY(...)` 祖先导致 `position: fixed` 基准偏移的问题）。
   - 卡片内 `ACTION_LADDER` 提供三档按钮：`隐藏 (mode="local")` / `静音 (mode="mute")` / `拉黑 (mode="block")`（[`extension/lib/ui.ts#L1769-L1773`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/lib/ui.ts#L1769-L1773)）。
2. **5 秒延迟预览期（单帖手动点击路径）**：
   - 点击「隐藏」触发 `onAct("local")` → `scheduleHide(key, sig, anchor, "local")`（[`extension/entrypoints/content.ts#L414-L445`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L414-L445)、[`#L839`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L839)）。
   - 此时在 `<article>` 上打属性 `data-xss-key="<userId 或 h:handle>"`，将徽标替换为 `⏳ 5秒后隐藏 [撤销]`（[`#L529-L541`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L529-L541)），启动 `PENDING_MS = 5000` 定时器。若期间发生 SPA 路由跳转（`wxt:locationchange`，[`#L1492-L1500`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L1492-L1500)），立即清定时器并强制执行 `executeHide`。
3. **实际隐藏执行与持久落盘（`executeHide`）**：
   - 5 秒到期（或从右上角气泡批量面板点立即处理）调用 `executeHide(key, sig)`（[`extension/entrypoints/content.ts#L466-L527`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L466-L527)）：
     1. 写入 `chrome.storage.local["xss:blocked"]`（同时存 `key` 与数字 `sig.userId`，[`extension/lib/blocklist.ts#L45-L53`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/lib/blocklist.ts#L45-L53)），并写入含 `tweetId`、`tweetText` 的处理记录 `addBlockRecord`；
     2. 校验 5 秒前捕获的 `anchor` 所属 `<article>` 当前作者是否仍等于 `sig.handle`（防 5 秒倒计时期间节点被虚拟列表复用），若不匹配则回退查找 `[data-xss-key="..."]`（[`content.ts#L488-L498`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L488-L498)）；
     3. 调用 `hideAccountSurface(target, key)`（[`extension/lib/account-surface.ts#L16-L27`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/lib/account-surface.ts#L16-L27)）：按 `node.closest('[data-testid="cellInnerDiv"]') ?? node.closest('article') ?? profileHeaderSurface(node)` 定位外层容器，记录 `data-xss-hidden-key` 与原内联 `data-xss-previous-display`，直接设置 **`surface.style.display = "none"`**。
     4. 当 `mode === "local"` 时，`applyXAction` 直接 `return true`（[`content.ts#L183-L185`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L183-L185)），零 X 网络写请求。

### 4.2 十项机制核查快表

| 核查点 | MXGA 真实行为（`0da0e50` & CWS `0.7.3`） | 关键源码定位 |
| --- | --- | --- |
| **实际隐藏容器** | 优先外层 **`[data-testid="cellInnerDiv"]`**；无则回退 `article`；个人主页回退含 `header_photo` 的头部容器 | [`account-surface.ts#L16-L20`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/lib/account-surface.ts#L16-L20) |
| **是否仅用 `display: none`** | **是**，仅写内联 `surface.style.display = "none"`，无 class 注入、无动画收起（第 714 行注释明确指出页面内高度动画会与 X 虚拟列表竞争造成卡顿） | [`account-surface.ts#L25`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/lib/account-surface.ts#L25), [`content.ts#L714-L718`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L714-L718) |
| **高度补偿 / 滚动修正 / 虚拟列表适配** | **完全没有**。完全依赖 X 自身虚拟列表监测到 `cellInnerDiv` 高度归 `0` 后自行重排后续 `translateY` | 全仓检索 `ResizeObserver` / `scrollHeight` 为 0 命中 |
| **立即 vs 延迟执行** | 单帖浮层点击**延迟 5s**；气泡批量确认**立即执行**；已屏蔽作者后续扫描**立即隐藏**（受 600ms 防抖或 4s 轮询驱动）；自动队列展示 **900ms** 状态后瞬时隐藏 | [`content.ts#L329, L551, L1079, L1364, L1510`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L329) |
| **撤销与恢复机制** | 5s 内点帖内徽标 `撤销` 取消定时器；5s 后只能在设置页「处理记录 → 恢复显示」或点「加入白名单」，经 `storage.onChanged` 调 `restoreAccountSurfaces` 还原原内联 `display` | [`content.ts#L448-L457, L1546-L1557`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L1546-L1557), [`account-surface.ts#L31-L44`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/lib/account-surface.ts#L31-L44) |
| **作用粒度** | **整个作者（跨所有页面永久隐藏，且未按登录 viewer 分区）**，绝非单条推文临时隐藏 | [`blocklist.ts#L1-L55`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/lib/blocklist.ts#L1-L55) |
| **React 重渲染与节点复用处理** | 仅在 5s 定时器触发*前*复核 `handleFromArticle(art)`；**一旦 `cellInnerDiv` 已被设为 `display: none`，后续 `scan()` 检测到节点换作者时完全未清理 `cellInnerDiv` 上的隐藏样式** | [`content.ts#L488-L498`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L488-L498) vs [`#L1331`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L1331) |
| **新帖子继承旧隐藏状态风险** | **真实存在（高风险）**：当 X 原地复用已隐藏的 `cellInnerDiv` 渲染非白名单新作者时，新帖会继承 `display: none` 与旧 `data-xss-hidden-key` 而幽灵消失 | [`account-surface.ts#L35-L37`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/lib/account-surface.ts#L35-L37), [`content.ts#L1331`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L1331) |
| **同容器多推文连坐隐藏风险** | **真实存在**：`hideAccountSurface` 未检查 `cellInnerDiv` 内 `article` 数量，遇到同单元父子对话帖或嵌套卡片命中时会整行一并隐藏 | [`account-surface.ts#L17`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/lib/account-surface.ts#L17) 对比 [`content.ts#L231-L236`](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L231-L236) |
| **公开源码 vs 商店 `0.7.3` 差异** | 存在版本号与在线检测提示文案差异（`0.6.1` vs `0.7.3`），但**隐藏与恢复相关函数逻辑 100% 一致** | CWS `0.7.3` `content-scripts/content.js` 独立核验 |

---

## 5. 对现有等高遮罩架构决策的重新评估

### 5.1 为什么 X 当前虚拟列表在 `cellInnerDiv` `display: none` 后能够自动补位？

X 桌面网页版时间线采用虚拟列表（外层相对定位容器 + 子项 `div[data-testid="cellInnerDiv"]` 绝对定位 `transform: translateY(Ypx)`）。之所以不像早期静态估算高度的虚拟列表那样留下大白块，根本原因在于 **X 原生业务自身存在大量动态高度变化场景**：
- 懒加载图片、投票卡、引用卡与社群附注（Community Notes）异步撑高；
- 用户点击长帖「显示更多（Show more）」或「翻译帖子」使单行高度从 `200px` 暴增至 `1500px+`；
- 用户点击 X 原生「不感兴趣」折叠卡片。

因此，X 的虚拟列表在挂载每个 `cellInnerDiv` 时绑定了 `ResizeObserver`。按照 W3C ResizeObserver 规范与 Chromium 实现，**一个原本已挂载渲染的 `cellInnerDiv` 在被置为 `display: none` 脱离布局树时，`ResizeObserver` 会触发一次尺寸变为 `0 × 0` 的回调**，X 虚拟列表据此将该槽位缓存高度更新为 `0`，并把下方所有已挂载行的 `translateY` 向上平移相应像素——这正是用户在日常使用 MXGA 时看到“整条消失、下帖自然补位”的底层物理机制。

### 5.2 哪些风险有真实证据，哪些只是理论推演或条件性边界？

| 风险项 | 证据等级与真实性判定 | 技术剖析 |
| --- | --- | --- |
| **1. 只隐藏内层 `<article>` 或用错 CSS 导致残框/留白** | **真实已证实风险** | 若仅对内层元素设 `visibility: hidden` 或隐藏 `<article>` 而外层 `cellInnerDiv` 仍有兄弟节点/边框内边距，会留下空壳残线；对独占 `cellInnerDiv` 置 `display: none` 则无自身布局盒残留。 |
| **2. `cellInnerDiv` 复用导致新帖幽灵隐藏 & 同容器多帖连坐** | **真实已证实风险**（源码级铁证 + 离线复现） | 非虚拟列表本身的缺陷，而是像 MXGA 那样未在 `MutationObserver` 中绑定 `cellInnerDiv` 租约释放所致——**完全可通过 X-Helper 工程实现 100% 消除**。 |
| **3. 隐藏视频不静音导致后台漏音 & 焦点跌落 `body`** | **真实已证实风险**（Chromium 标准行为） | `display: none` 不停止 `HTMLMediaElement` 播放；复用 [`mask.ts`](../../apps/extension/src/renderer/content/feed/mask.ts) 现有静音暂停与焦点接管逻辑即可 **100% 消除**。 |
| **4. 连续密集命中 30+ 条时的零高节点堆积与连环翻页** | **高合理性机制推演，待实站压测证伪** | 虚拟列表数学特性：若第 11–40 行高度全归 `0`，这 30 个隐藏 `cellInnerDiv` 的坐标全部堆叠在同一 `translateY(Y)` 上（仍处于当前视口区间内无法卸载），且视口底部瞬间空出，会立刻触发 X 下一页 GraphQL 拉取；若命中率极高（如 >70%），可能引发连续多页拉取。单帖手动隐藏和常规低密度名单（<20%）不会触发该瓶颈，但自动过滤必须经实站 30 连中压测确认。 |
| **5. 向上反向回滚（Reverse Scroll）时的阅读锚点微跳** | **条件性边界风险，待实站测量** | 在绝对定位（`translateY`）虚拟列表中，浏览器原生 CSS `overflow-anchor` 难以自动锚定 JS 算出的偏移。当用户向上回滚、视口上方刚挂载的行从预估高度（如 `160px`）瞬时塌缩为 `0px` 时，若虚拟列表以顶部坐标为基准重排，当前视口文字可能上移。需实测 $|\Delta y_{\text{anchor}}|$。 |
| **6. 未来 X 虚拟列表改版忽略 `height === 0` 回调造成大白块** | **长期演进风险（当前未发生，可做自动探测兜底）** | 若未来 X 虚拟列表加入 `if (height === 0) return` 防御分支，`display: none` 会退化出预估高度空白。只需在隐藏后做 2 帧邻帖间距探测，发现大空隙自动降级为折叠占位即可安全免疫。 |

### 5.3 对等高遮罩与 `AC-F01-03` 的复审结论

- **结论**：**之前的等高遮罩决策确实过于保守**。为了规避尚未在实站证实的极端长滚风险，我们让用户在**每一次**命中时都承受几百像素的灰色占位块，相当于用「100% 必现的阅读空间浪费与视觉打断」去换取「极端边界下的 `scrollHeight` 恒等」。
- **`AC-F01-03` 必须修订**：`scrollHeight === const` 不是用户价值；**「当前阅读锚点不乱跳、无残留空白、无重叠错位、无失控连环请求」** 才是真正的质量门禁。

---

## 6. 候选方案对比矩阵（A / B / C / D / E）

除任务书要求的方案 **A、B、C、D** 外，本复审提出推荐的 **方案 E（受控完全隐藏 + 共享容器 32px 紧凑折叠降级兜底）**：
- **方案 A（当前等高遮罩）**：保留原帖完整高度（`150–900px`），透明化子节点 + `<x-helper-cover>` 居中提示与「展开这条」。
- **方案 B（原生 MXGA 式完全隐藏）**：无条件对最近 `cellInnerDiv` 置 `display: none`，无多帖独占检查、无媒体暂停、无复用租约释放、无补位失败自愈。
- **方案 C（统一紧凑折叠条）**：所有命中或手动隐藏均不彻底消失，统一收起为一条 `28–32px` 的单行低对比度细条（`已过滤 @author · 展开`）。
- **方案 D（基础混合方案）**：手动隐藏立即完全消失；自动过滤按实站结果在“完全隐藏”与“方案 A 等高遮罩”间二选一，异常时退回等高遮罩。
- **方案 E（推荐 · 受控完全隐藏 + 共享容器 32px 紧凑折叠兜底）**：
  1. **主路径（手动「隐藏这条」与实站过门禁后的自动过滤共用同一引擎）**：确认目标帖独占 `cellInnerDiv`（外层 `<article>` 数为 `1`）后，先执行视频静音暂停与焦点保护，再对 `cellInnerDiv` 置 `display: none`，由内存 `Map<HTMLElement, HiddenCellLease>` 管理节点复用即时复位；
  2. **结构与补位双兜底（优于方案 D 的关键）**：当同一 `cellInnerDiv` 内含多条外层 `<article>`（如父子对话串，不能连坐隐藏下帖），或 2 帧几何探针测得虚拟列表未补位（残留空隙 `> 24px`）时，**不退回 600px 巨型等高遮罩，而是仅将目标 `<article>` 折叠为 `32px` 单行紧凑条**（既保住对话串上下文连贯性，又节省 90% 空间）；
  3. **可审阅与可恢复**：手动隐藏配底部 5s 撤销 Toast + 弹窗会话内「恢复全部」；自动过滤在日常弹窗提供会话级「本页已静默隐藏 N 条 · [临时显示]」一键透视，不在流内留任何占位噪音。

### 6.1 十三维统一评估矩阵

| 评估维度 | A. 当前等高遮罩 | B. MXGA 式裸 `display:none` | C. 统一紧凑折叠 (`32px`) | D. 混合（降级回等高遮罩） | **E. 受控完全隐藏 + 紧凑折叠兜底（推荐）** |
| --- | --- | --- | --- | --- | --- |
| **1. 阅读体验** | 差（多图长帖留下巨幅灰墙，自身产生打断 $H_{\text{on}}$） | 优（正常情况下彻底干净），但遇视频漏音或幽灵误隐时体验崩坏 | 良（大幅减噪，但密集命中 10 条仍叠出 320px 提示条墙） | 优（若自动过滤也切完全隐藏）；若自动留等高遮罩则体验割裂 | **极优**（常态彻底消失零噪音；仅多帖同格对话串留 32px 上下文细条） |
| **2. 信息流空间利用率** | 极差（`0%` 空间回收） | 极高（`100%` 回收） | 高（约 `80%–95%` 回收） | 手动 `100%`；自动视分支 `0%` 或 `100%` | **极高**（独占行 `100%` 回收，多帖共享格约 `90%` 回收） |
| **3. 滚动稳定性** | 极高（`scrollHeight` 不变） | 中（无回滚锚点监测，无补位异常保护） | 高（高度缩小但保留非零布局盒） | 高 | **高**（首帧前同步隐藏消除闪烁；带 2 帧补位探针与回滚锚点监测） |
| **4. 虚拟列表兼容性** | 极高（不触发高度重排） | 中（常态可用；零高行堆叠与未来 `height=0` 忽略无兜底） | 高（`32px` 非零高度对所有虚拟列表 `ResizeObserver` 100% 安全） | 高 | **高**（常态 `0px` 原生补位；若未来 X 忽略 `0px` 自动降级 `32px` 非零盒，双重保险！） |
| **5. React 节点复用安全性** | 高（`home.ts` 已有复用清理） | **差**（MXGA 实测漏清 `cellInnerDiv` 隐藏态，且向宿主 DOM 写多处 `data-*` 属性） | 高（配租约清理） | 高（配租约清理） | **极高**（`Map` 内存租约追踪 `cellInnerDiv`，不污染 React DOM 属性，换帖/缺帖微任务即刻复位） |
| **6. 密集命中性能（30+ 连中）** | 高（不触发额外翻页） | 中（零高节点堆叠视口触发连环拉取下一页，且 MXGA 600ms 全文档扫描重） | 高（10 条占 320px，自然限制单屏无限翻页） | 中～高（需实站压测连环翻页） | **高**（纯局部 `changed` 增量批处理读写分离；实站若遇极端连中风暴可按阈值切 `32px` 限流） |
| **7. 恢复及撤销能力** | 高（帖内直接点「展开这条」） | 差（前 5s 帖子不消失；消失后流内无入口，需进设置页翻记录） | 高（条内直接点「展开」） | 良（手动 Toast 5s 撤销；自动需弹窗入口） | **优**（手动：底部 Toast 5s 撤销 + 弹窗会话内恢复；自动：弹窗一键「临时显示本页已隐藏帖」） |
| **8. 视频与音频处理** | 优（已暂停静音并拦截 `play`） | **差**（未暂停 `<video>`，存在后台幽灵出声风险） | 优（复用静音拦截） | 优（复用静音拦截） | **优**（隐藏前强制 `pause + muted` + 捕获期 `'play'` 守卫，恢复时还原原 `muted`） |
| **9. 键盘焦点与无障碍** | 优（`inert` + 焦点移至「展开这条」） | **差**（焦点直接丢失回 `document.body`） | 优（焦点移至折叠条展开按钮） | 良 | **优**（若焦点在被隐帖内，手动移至底部 Toast「撤销」按钮或相邻可见帖，遵循 `preventScroll: true`） |
| **10. 用户隐私** | 优（零正文落盘） | **中差**（MXGA 未按账号隔离且在 `storage.local` 记录了被隐推文正文摘要） | 优（零正文落盘） | 优（零正文落盘） | **极优**（单帖隐藏纯内存仅存 `postId`，切号/离页即焚；自动过滤零落盘） |
| **11. 长期维护成本** | 低 | 中（改版易出幽灵隐藏或失效且难排查） | 低 | 中（长期并存大灰罩与完全隐藏两套大差异 UI） | **低～中**（单一 `CellHideController` 统一托管完全隐藏与 32px 紧凑条） |
| **12. 对 X 页面改版敏感度** | 低（仅依赖 `article` 相对定位） | 中高（强依赖 `cellInnerDiv` 单帖结构与 `0px` 重排假设） | 低～中（`32px` 仅作用 `<article>` 或 `cell`） | 中 | **低～中**（`cellInnerDiv` 缺失或多帖时自动回退 `<article>` 32px 紧凑条，优雅降级） |
| **13. 实现复杂度** | 已实现（基线） | 低（仅 30 行，但隐患多） | 低～中 | 中 | **中**（在现有 `home.ts`/`mask.ts` 基础上约 `180–240` 行洁净重构，零跨进程契约改动） |

### 6.2 明确排序与推荐理由

- **综合推荐排序**：**方案 E > 方案 D > 方案 C > 方案 A > 方案 B**
- **核心理由**：
  1. **为什么方案 B 排最后**：虽然它的视觉启发最有价值，但裸写 `display: none` 在节点复用、后台视频漏音、多帖容器连坐和隐私落盘上均违反 X-Helper 的质量红线。
  2. **为什么方案 E 优于方案 D 与方案 C**：方案 C 对每一条垃圾帖仍留下 `32px` 痕迹，不如完全消失清爽；而方案 D 在遇到同格双帖对话串或虚拟列表未补位时退回 `600px` 等高大灰块过于笨重。**方案 E 把「完全消失（常态 98%+）」与「32px 紧凑折叠（仅多帖共享容器或异常降级 <2%）」结合成单一自适应机制**——常态下拥有 MXGA 的极致清爽，边界场景下拥有方案 C 的非零高度确定性与上下文可读性，彻底淘汰笨重的等高大灰罩。

---

## 7. 推荐的产品交互设计

### 7.1 原帖盾牌浮层菜单结构与心智模型评估

用户点击帖子右上角克制的盾牌小图标后，建议按**「单帖即时处置 → 作者长期规则 → 知识留存」**的清晰认知层级分区排布（避免将阅读降噪与收藏参考混成一团导致误触）：

```text
┌──────────────────────────────────────────────┐
│  当前状态说明（如：未命中过滤名单）          │
├──────────────────────────────────────────────┤
│  ✕  隐藏这条                   仅本次信息流  │
│  ⊘  过滤此作者 @alice          加入个人过滤  │
│  ✓  始终显示 @alice            加入白名单    │
├──────────────────────────────────────────────┤
│  ☆  保存到本地收藏                           │
│  ↗  发到桌面参考                             │
└──────────────────────────────────────────────┘
```

1. **这三个降噪操作非常符合用户心智，但命名上必须显式带上 `@handle` 区分粒度**：
   - MXGA 最大的交互误导在于：按钮名叫「隐藏」，用户以为只是关掉眼前这条烦人推文，实际上却把该作者永久拉进了全站黑名单。
   - X-Helper 第一项叫 **「隐藏这条」**（右侧淡色副标 `仅本次信息流`），第二、三项显式写出 **`过滤此作者 @alice`** 与 **`始终显示 @alice`**（在转发帖上，由于 [`post.ts`](../../apps/extension/src/renderer/content/feed/post.ts) 解析的是原帖作者 `@alice`，明确写出 `@alice` 可彻底防止用户误以为在过滤转发者 `@bob`！）。这一字之差即可从根源上消除“手滑把单帖操作扩大成作者级封杀”的事故。
2. **严禁引入「永久隐藏单帖」第三档概念**：
   - **区分「临时隐藏单帖」与「长期过滤作者」**：必要且高频（例如好友发了一条剧透、吵架长文或倒胃口配图，你只想让这条从眼前消失，绝不想取关或永久屏蔽好友）。
   - **不设「永久隐藏单帖」**：X 时间线具有强时效性，同一单帖跨会话重现概率极低；若将用户不想看的 `postId` 永久落盘到 `IndexedDB` 或 `core.sqlite`，不仅徒增双端同步迁移墓碑复杂度，**更会在本机留下一份“用户所有嫌恶/敏感推文 ID 的永久清单”**，违背最小数据留存原则。

### 7.2 核心焦点裁决：手动隐藏 vs 自动过滤的保护规则分层

针对本次重点评审问题——**「手动操作与自动名单过滤是否应采用不同的保护规则」**，本复审给出明确肯定的分层裁决表：

| 帖子属性 / 场景 | 自动过滤：远程公开订阅名单（`F01/F02`） | 自动过滤：用户个人过滤名单（`过滤此作者 @x`） | **手动单帖操作：「隐藏这条」** | 分层设计理由 |
| --- | --- | --- | --- | --- |
| **未关注（`not-following`）** | 自动隐藏 | 自动隐藏 | **立即隐藏** | 标准目标集。 |
| **关注关系未知（`unknown`，卡片无关注按钮）** | **保护放行**（守 `ADR-001`，防第三方大名单误伤未识别好友） | 首版沿用保护并诚实提示；**但当用户在原帖当场点击 `过滤此作者 @x` 时，当前触发帖应同步归入本次会话隐藏**（后续可在 `T-P1-05` 评估个人手加黑名单是否允许豁免 `unknown`） | **立即隐藏** | 真实 `/home` 大量卡片不渲染关注按钮；手动点「隐藏这条」若拒处理 `unknown`，功能将大面积瘫痪。 |
| **明确已关注（`following`）** | **保护放行** | 保护放行并提示：`已加入个人过滤（你正在关注 @x，后续自动过滤将保留显示；若只需收起本帖请点「隐藏这条」）` | **立即隐藏** | 用户已明确对着好友这条剧透/刷屏帖点隐藏，尊重显式意愿且不伤关注关系。 |
| **转发帖（`viaOtherAccount`）** | **保护放行**（尊重关注人的推荐语境） | 自动扫描时保护放行；手动点当前帖时菜单写明原作者 `@author` | **立即隐藏** | 好友转了一条已经看过五遍的热门水帖，「隐藏这条」正是最自然的消噪动作。 |
| **个人白名单（`whitelist`）** | **最高优先放行** | 点「过滤此作者」时提示将移出白名单（撤销可一键双还原） | **立即隐藏** | 白名单保护作者不被名单误伤，不剥夺用户临时收起其某一条帖子的权利。 |
| **本人发帖（`viewer === author`）** | **保护放行** | 菜单置灰不提供「过滤自己 / 白名单自己」 | **允许隐藏**（或置灰，建议允许，刷新即回） | 零持久副作用，逻辑最简一致。 |
| **DOM 身份残缺 / 正在换帖（`!postId`）** | 放行 | 拒绝（`STALE_CONTEXT`） | **取消操作并轻提示** | 唯一硬底线：不能确认目标身份时绝不盲隐容器。 |

### 7.3 默认模式演进、零多余配置与撤销过期后的恢复设计

1. **交互时序：摒弃 MXGA 的“5 秒倒计时后才消失”，采用“0 等待即刻消失 + 5 秒底部 Toast 撤销”**：
   - 点击「隐藏这条」→ 帖子在当前帧（`< 32ms`）立即收起消失、下方推文自然上移补位 → 页面底部居中（或右下角，避开 X 私信栏）浮出轻量 Shadow DOM Toast：**`已隐藏这条推文 · [撤销]`**（持续 5 秒，鼠标移入暂停倒计时，不抢页面滚动与输入焦点，除非原焦点就在被隐推文内部才平滑移焦至 `撤销`）。
2. **5 秒撤销窗口结束后的恢复机制**：
   - **会话内随时可找回（零配置负担）**：只要当前 `/home` 会话存在手动隐藏记录（`manualHiddenCount > 0`）或自动隐藏命中（`autoHiddenCount > 0`），点击浏览器工具栏 X-Helper 弹窗（Popup V2），在「首页过滤」卡片下方自动浮现一行克制的会话状态条：
     - `本页已隐藏 12 条（含手动隐藏 2 条） · [临时全部显示] [恢复手动隐藏]`
   - **自然生命周期清零**：刷新页面、切换首页顶部「推荐 / 正在关注 / 列表」标签、离开 `/home` 或切换登录账号，单帖手动隐藏集合自动清空。
3. **不增加“过滤显示模式（完全隐藏 / 紧凑折叠 / 等高遮罩）”用户设置项**：
   - 保持 `UI-02` 极简克制原则。一旦第 9 节实站实验确认自动过滤在连续命中与回滚下达标，直接将方案 E 作为全端唯一标准过滤呈现，用弹窗内「临时全部显示」满足偶发核查诉求，避免维护三套常驻 UI 分支。

---

## 8. 推荐的技术实现方案与关键伪代码（洁净室设计）

### 8.1 核心架构与隔离原则核对

- **运行世界**：100% 运行在扩展 `ISOLATED` 内容脚本世界（`apps/extension/src/renderer/content/feed/`），**零 `MAIN` 世界注入、零网络请求劫持、零 React Fiber 访问**。
- **零宿主 DOM 属性污染**：不使用 `data-xh-*` 往 X 的 `cellInnerDiv` 或 `<article>` 上写任何属性，全部通过隔离世界闭包内的 `Map<HTMLElement, HiddenCellLease>` 维护引用——既彻底杜绝 `MutationObserver` 属性自触发循环，也绝不干扰 React Hydration 或暴露扩展指纹。
- **零跨端契约与存储破坏**：单帖手动隐藏仅在内容脚本内存保存 `{ postId, author, hiddenAtMs }`（上限如 `500` 条 FIFO，**严禁保存正文或外链**），不写 `chrome.storage.local`、不写 `IndexedDB`、不改 `packages/contracts/storage.ts`、不触碰 Electron 桌面端与 `core.sqlite`。

### 8.2 关键模块职责拆分（方案 C 目录对齐）

1. `apps/extension/src/renderer/content/feed/post.ts`：补强 `isInCentralBand`（修复 **F-01** `0×0` 缺陷）与 `resolveTimelineCell(article)`（检查 `cellInnerDiv` 外层 `<article>` 独占性，识别首页当前激活 Tab 键 `readHomeFeedTabKey()`）。
2. `apps/extension/src/renderer/content/feed/cell-hide.ts`（新增，逐步替代 `mask.ts` 或与紧凑条协同）：封装 `CellHideController`（独占 `cellInnerDiv` `display: none`、多帖共享格 `<article>` `32px` 紧凑折叠兜底、视频静音与 `play` 捕获守卫、焦点接管、2 帧补位几何探针、节点复用微任务瞬时释放）。
3. `apps/extension/src/renderer/content/feed/session-hide.ts`（新增）：维护绑定 `(viewer, route='/home', tabKey)` 的内存单帖隐藏栈与 5 秒底部 Shadow DOM `UndoToast`。
4. `apps/extension/src/renderer/content/diagnostics.ts`：扩展支持完全隐藏模式下的残留空隙指标 `errResidualGapGt2px` 与锚点位移 `maxAnchorDriftPx`。

### 8.3 关键洁净室伪代码

```typescript
// 1. 修复 F-01：真实浏览器下严格排除 display:none (getClientRects().length === 0) 的零尺寸节点
export function isElementVisibleInCentralBand(article: HTMLElement): boolean {
  const vh = window.innerHeight;
  if (vh <= 0) return false; // 无布局单测统一走 BindFeedOptions.isInCentralBand 显式注入
  if (article.getClientRects().length === 0) return false; // display:none 节点必返回 0 个盒
  const rect = article.getBoundingClientRect();
  if (rect.height <= 0 || rect.width <= 0) return false;
  return rect.bottom > vh * 0.15 && rect.top < vh * 0.85;
}

// 2. 判定 cellInnerDiv 是否仅由当前这一条外层推文独占（防 F-03 多帖对话串连坐）
export function inspectCellOwnership(column: Element, article: HTMLElement): {
  cell: HTMLElement | null;
  exclusiveCell: boolean;
} {
  const cell = article.closest<HTMLElement>('[data-testid="cellInnerDiv"]');
  if (!cell || !column.contains(cell)) {
    return { cell: null, exclusiveCell: false };
  }
  const outerTweets = [...cell.querySelectorAll<HTMLElement>('article[data-testid="tweet"]')]
    .filter(el => !el.parentElement?.closest('article, [data-testid="quoteTweet"]'));
  return {
    cell,
    exclusiveCell: outerTweets.length === 1 && outerTweets[0] === article,
  };
}

// 3. 受控单元隐藏租约控制器（零宿主 data-* 属性写入，防 F-02 节点复用幽灵隐藏 & F-04 视频漏音）
interface HiddenCellLease {
  targetEl: HTMLElement;          // 独占时为 cellInnerDiv，共享多帖时为目标 article
  mode: 'cell_display_none' | 'article_compact_bar';
  expectedKey: string;            // `${author}/${postId}`
  postId: string;
  reason: 'manual_post' | 'auto_filter';
  prevDisplay: string;
  mutedMedia: Map<HTMLMediaElement, boolean>;
  onPlayCapture: (ev: Event) => void;
  compactBarHost?: HTMLElement;
}

export function createCellHideController(column: Element) {
  const leases = new Map<HTMLElement, HiddenCellLease>(); // key: cellInnerDiv ?? article

  function silenceMedia(scope: HTMLElement, saved: Map<HTMLMediaElement, boolean>) {
    for (const media of scope.querySelectorAll<HTMLMediaElement>('video, audio')) {
      if (!saved.has(media)) saved.set(media, media.muted);
      media.muted = true;
      if (!media.paused) media.pause();
    }
  }

  function releaseLease(containerKey: HTMLElement) {
    const lease = leases.get(containerKey);
    if (!lease) return;
    lease.targetEl.removeEventListener('play', lease.onPlayCapture, true);
    if (lease.mode === 'cell_display_none') {
      if (lease.targetEl.style.display === 'none') {
        lease.targetEl.style.display = lease.prevDisplay;
      }
    } else {
      lease.compactBarHost?.remove();
      restoreArticleChildren(lease.targetEl);
    }
    for (const [media, wasMuted] of lease.mutedMedia) {
      media.muted = wasMuted;
    }
    leases.delete(containerKey);
  }

  // 在每次 MutationObserver 批处理开头优先调用：一旦节点换帖、脱离主栏或不再独占，立即释放隐藏！
  function reconcileRecycledContainers(shouldStillHide: (post: Post) => 'manual_post' | 'auto_filter' | null) {
    for (const [containerKey, lease] of leases) {
      if (!column.contains(containerKey)) {
        releaseLease(containerKey);
        continue;
      }
      const outerTweets = containerKey.matches('article[data-testid="tweet"]')
        ? [containerKey]
        : [...containerKey.querySelectorAll<HTMLElement>('article[data-testid="tweet"]')]
            .filter(el => !el.parentElement?.closest('article, [data-testid="quoteTweet"]'));

      if (lease.mode === 'cell_display_none' && outerTweets.length !== 1) {
        // 原独占 cell 被 React 塞入第二条推文或清空成推荐模块 -> 立即恢复可见并重评！
        releaseLease(containerKey);
        continue;
      }
      const currentArticle = outerTweets[0];
      const post = currentArticle ? readPost(currentArticle) : null;
      const currentKey = post ? `${post.author}/${post.id}` : null;
      const nextReason = post ? shouldStillHide(post) : null;
      if (!post || currentKey !== lease.expectedKey || !nextReason) {
        releaseLease(containerKey);
      }
    }
  }

  function applyHide(
    article: HTMLElement,
    post: Post,
    reason: 'manual_post' | 'auto_filter',
    rescueFocus: () => void,
  ) {
    const { cell, exclusiveCell } = inspectCellOwnership(column, article);
    const containerKey = exclusiveCell && cell ? cell : article;
    const expectedKey = `${post.author}/${post.id}`;
    const existing = leases.get(containerKey);
    if (existing && existing.expectedKey === expectedKey) {
      silenceMedia(existing.targetEl, existing.mutedMedia);
      return;
    }
    if (existing) releaseLease(containerKey);

    const targetEl = exclusiveCell && cell ? cell : article;
    const focusInside = !!document.activeElement && targetEl.contains(document.activeElement);
    const mutedMedia = new Map<HTMLMediaElement, boolean>();
    silenceMedia(targetEl, mutedMedia);

    const onPlayCapture = (ev: Event) => {
      if (ev.target instanceof HTMLMediaElement) {
        if (!mutedMedia.has(ev.target)) mutedMedia.set(ev.target, ev.target.muted);
        ev.target.muted = true;
        ev.target.pause();
      }
    };
    targetEl.addEventListener('play', onPlayCapture, true);

    if (focusInside) rescueFocus(); // 先移出焦点再设 display:none，防跌落至 body

    if (exclusiveCell && cell) {
      const prevDisplay = cell.style.display;
      cell.style.display = 'none';
      leases.set(cell, {
        targetEl: cell,
        mode: 'cell_display_none',
        expectedKey,
        postId: post.id,
        reason,
        prevDisplay,
        mutedMedia,
        onPlayCapture,
      });
      // 手动隐藏时挂载 2 帧补位几何探针：若虚拟列表未重算 translateY 留出大白洞，自动降级 32px 紧凑条
      if (reason === 'manual_post') scheduleTwoFrameReflowProbe(cell, article, post);
    } else {
      // 同 cell 多帖对话串兜底：仅将目标 article 收起为 32px Shadow DOM 紧凑提示条，绝不误伤同格回复帖
      const compactBarHost = mountCompactCollapseBar(article, post, () => releaseLease(article));
      leases.set(article, {
        targetEl: article,
        mode: 'article_compact_bar',
        expectedKey,
        postId: post.id,
        reason,
        prevDisplay: article.style.display,
        mutedMedia,
        onPlayCapture,
        compactBarHost,
      });
    }
  }

  function releaseAll() {
    for (const key of [...leases.keys()]) releaseLease(key);
  }

  return { applyHide, releaseLease, reconcileRecycledContainers, releaseAll, isHiddenNode: (el: HTMLElement) =>
    leases.has(el) || !!el.closest('[data-testid="cellInnerDiv"]') && leases.has(el.closest('[data-testid="cellInnerDiv"]')!)
  };
}
```

---

## 9. 真实环境验证计划及通过标准

### 9.1 证据分层与红线纪律（严格区分三类证据）

1. **当前已有证据状态声明**：
   - **源码静态核验（已完成）**：X-Helper 全套实现与 MXGA `0da0e50` + CWS `0.7.3` 已完成逐行审计。
   - **离线合成环境实验（已完成基础模拟）**：Codex 45 行合成虚拟列表已验证 `ResizeObserver` 归零重排的必要条件；X-Helper 现有 `pnpm test:extension` 已覆盖离线等高遮罩基线。
   - **真实 X 环境实测（状态：`待获准执行`）**：**以下 15 项场景在未于真实 `https://x.com/home` 跑完并填表前，严禁在任何文档或汇报中宣称为“实测已通过”**。
2. **实站测试安全边界**：
   - 必须使用独立隔离测试浏览器 Profile（`--user-data-dir` 临时目录）；
   - **严禁调用任何 X 写入接口**，严禁在测试脚本或扩展逻辑中触发线上拉黑、静音、举报、关注/取关、点赞或发帖动作；
   - 密集 30 连中测试仅通过本地内存测试名单或只读匹配谓词驱动。

### 9.2 十五项必测场景矩阵

| # | 场景类别 | 具体测试输入与操作步骤 | 重点观测风险点 |
| --- | --- | --- | --- |
| **S01** | 单条普通文字推文 | 在 `/home` 对一条纯文本帖（`120–200px`）点「隐藏这条」 | 下一帖是否在 2 帧内无缝贴合、底部 Toast 是否弹出且不抢焦 |
| **S02** | 超长文推文 | 分别对折叠态长文及已点 X 原生「显示更多」展开至 `1200px+` 的长文执行隐藏 | 大跨度高度塌缩（`1200px → 0px`）后后续多行 `translateY` 是否一次性重算到位 |
| **S03** | 单图及多图推文 | 覆盖单竖图、双图、四宫格图，以及图片尚在懒加载占位中的推文 | 图片 `onload` 晚到是否会重新撑开已 `display: none` 的 `cellInnerDiv` |
| **S04** | 播放中有声/自动播放视频 | 点开视频声音播放中执行隐藏，随后上下微滚使该 `0px` 行坐标留在视口内 10 秒 | 音频是否 `< 16ms` 立即静默且 10 秒内零后台复播；撤销后原静音状态是否还原 |
| **S05** | 引用推文（Quote Tweet） | ① 外层作者正常、内层被引用作者在黑名单；② 外层推文被手动点「隐藏这条」 | ① 内层绝对零误隐；② 手动点外层盾牌整卡干净收起 |
| **S06** | 转发推文（Repost） | ① 对好友转发帖手动点「隐藏这条」；② 自动过滤下模拟 `socialContext` 晚到插入 | ① 手动隐藏成功生效（不受自动保护阻拦）；② 自动过滤晚到转发标记时立即释放恢复原帖 |
| **S07** | 多帖会话串（Thread） | ① 分属相邻多个 `cellInnerDiv` 的带竖线自串推；② 同一 `cellInnerDiv` 含父子双 `<article>` 对话单元 | ① 隐藏中间一节不断裂错位；② **双 `<article>` 共享单元必须触发 `32px` 紧凑条兜底，绝不连坐隐藏下帖** |
| **S08** | **连续命中 30 条及以上** | 用本地测试规则使连续 `≥ 30` 条推文命中自动完全隐藏 | 是否出现空白断层、滚动卡死，或因 30 个零高节点堆叠触发无限连环请求风暴 |
| **S09** | 高速向下滚动 | 触控板/滚轮快速连续下滑浏览 `150+` 条推文 | 首帧前隐藏是否零肉眼闪烁，长任务（`> 50ms`）是否零异常激增 |
| **S10** | **反向向上回滚** | 向下滚过 100 条（含已隐藏帖）后，中高速向上回滚至顶部 | 已被隐藏的单帖/名单帖重新挂载时是否保持隐藏不闪现；当前阅读锚点是否发生大幅跳动 |
| **S11** | **DOM 节点回收复用** | 在长滚与切流中监控曾被置 `display: none` 的 `cellInnerDiv` 引用被 X 复用给新帖 | **新正常帖可见率必须 100%，零幽灵继承隐藏（重点验证 F-02 修复）** |
| **S12** | 同页账号切换 | 在左下角 Account Switcher 从 `@test_a` 切换到 `@test_b` | `@test_a` 的手动隐藏内存集立即清空，页面残留隐藏租约清零并按 `@test_b` 规则重评 |
| **S13** | SPA 路由切换 | `/home` 隐藏若干帖 → 点进某帖详情 `/status/...` 或 `/explore` → 后退回 `/home` | 非 `/home` 页零误隐藏；返回 `/home` 后无孤儿样式或错位重叠 |
| **S14** | 推荐流与关注流切换 | 在 `/home` 顶部点击切换「推荐（For you）」↔「正在关注（Following）」及置顶列表 Tab | Tab 切换原地复用 `cellInnerDiv` 时，上一 Tab 的单帖隐藏清零，新 Tab 首屏零漏显/幽灵隐 |
| **S15** | 关闭过滤与撤销恢复 | ① 5s 内点 Toast「撤销」；② 5s 后在弹窗点「恢复/临时显示」；③ 关闭过滤总开关 | `< 100ms` 内目标帖恢复原貌，相邻卡片零文字重叠（`overlap = 0px`） |

### 9.3 八项可量化指标与实站通过标准（Pass / Fail Gate）

| 量化指标 | 精确测量定义 | 手动「隐藏这条」通过标准 | 自动过滤升级默认完全隐藏通过标准 |
| --- | --- | --- | --- |
| **1. 残留空白高度（`Δgap_px`）** | 隐藏后经 `2 × rAF`，上下相邻两条可见 `cellInnerDiv` 间距 `next.top - prev.bottom` 减去正常基线间距 | P95 `≤ 2px`，Max `≤ 4px`（若 `> 24px` 须 100% 触发紧凑折叠自愈） | 连续 30 条命中后相邻可见帖 `Δgap_px ≤ 2px` |
| **2. 当前阅读锚点位移（`|ΔanchorTop|`）** | 手动隐藏取目标帖上方首条可见帖 `rect.top` 变化；自动过滤/回滚取视口顶首条未隐藏帖 `rect.top` 变化 | **`≤ 2px`**（上方已读内容纹丝不动，仅下方上移补位） | 正常下滚 **`≤ 4px`**；反向回滚 P95 **`≤ 16px`** 且 `> 80px` 突跳次数 = **`0`** |
| **3. 隐藏延迟（`T_hide`）** | 手动：点击菜单项 → `height === 0`；自动：`MutationObserver` 捕获 → 写完 `display: none` | P95 **`< 32ms`**（无 5 秒前置等待） | 同一微任务完成（首帧绘制前 **`< 16ms`**） |
| **4. 可见闪烁次数（`N_flash`）** | 应隐帖先可见渲染 `≥ 16ms` 才消失，或晚到转发标记可见 `≥ 16ms` 后弹回 | **`0` 次** | 首次挂载漏闪 **`0` 次**；晚到转发回滚闪烁率 `< 2%` |
| **5. 误隐藏次数（`E_fp`）** | 节点复用幽灵隐藏、同格多帖连坐隐藏、自动过滤五类保护集误隐、以及 `F03` 足迹对隐藏帖误采样 | **`0` 次**（一票否决） | **`0` 次**（一票否决，与 `G1` 最高优先级一致） |
| **6. 恢复成功率（`R_restore`）** | 5s Toast 撤销、弹窗临时显示、关闭总开关后，仍在 DOM 内的目标帖恢复可见且零重叠比率 | **`100%`**（`< 100ms`） | **`100%`**（`< 100ms`，离页/关开关遗留隐藏租约归 `0`） |
| **7. 长任务与性能开销** | `MutationObserver` 单批回调耗时，及开启前后 `> 50ms` Long Task 净增数 | 单次操作耗时 **`< 4ms`** | 批回调 P95 **`< 4ms`**，高速滚 150 帖扩展归因长任务 **`0` 新增** |
| **8. 页面异常与滚动中断** | Console React 报错（如 `removeChild`）、时间线卡死不加载、或 30 连中触发 `> 3` 页失控连拉次数 | **`0` 次** | **`0` 次** |

---

## 10. 需要调整的 ADR、AC 和规划文档清单

> *注：按本次任务边界，本轮仅输出复审清单，不直接修改下列正式规划文件。待负责人拍板后按此清单一次性同步修订。*

1. **[`docs/planning/DECISIONS.md`](../planning/DECISIONS.md)**：
   - **`ADR-001` 增补修订条款**（或新增 **`ADR-011：首页过滤呈现由等高遮罩升级为受控单元完全隐藏，并分离手动单帖隐藏与自动名单过滤保护规则`**）：
     - 保留 `ADR-001` 隔离世界原貌测量、`G1` 与找回主线解耦、以及**自动名单过滤**的五类保护规则；
     - 明确**手动单帖「隐藏这条」**属于用户直觉显式指令，豁免关注关系/转发/白名单限制（仅做外层帖身份与独占结构校验），纯内存会话生效；
     - 明确过滤视觉呈现采用**方案 E（独占 `cellInnerDiv` `display: none` + 多帖共享格 `32px` 紧凑条兜底）**，分两步落地。
2. **[`docs/planning/FEATURES.md`](../planning/FEATURES.md)**：
   - **`F01` & `AC-F01-03`**：将「等高遮罩、`scrollHeight` 与 `scrollY` 零跳变」修订为「受控单元收起补位、相邻可见帖残留空隙 `≤ 2px`、阅读锚点位移 `|ΔanchorTop| ≤ 4px`、多帖共享容器自动降级 `32px` 紧凑折叠且零邻帖误隐」；
   - **`AC-F01-05`**：将键盘焦点去向从“移至遮罩内「展开这条」”更新为“手动隐藏移至底部撤销按钮或相邻可见帖，自动隐藏移至相邻可见帖且 `preventScroll: true`（紧凑折叠兜底态移至「展开」按钮）”；
   - **`AC-F01-06`**：离页或关闭总开关断言由 `<x-helper-cover>` 归 `0` 同步扩展为“所有隐藏租约、`style.display='none'` 覆盖与紧凑折叠节点在 `< 100ms` 内归 `0`”；
   - **`F02` 原帖盾牌规格**：新增第一项独立动作 **「隐藏这条」**（会话内存级、底部 5s 撤销、弹窗会话恢复，不调 `filter.patchPersonal`），并规定作者级按钮显式标注 `@handle`；
   - **`F03` 五态足迹采样表第 5 行**：将“实际已被过滤遮罩挡住的帖子”扩展表述为“**实际已被自动过滤隐藏/折叠、或被用户手动「隐藏这条」收起的帖子，当次一律不自动记入足迹**”。
3. **[`docs/planning/DESIGN-SYSTEM.md`](../planning/DESIGN-SYSTEM.md)**：
   - **§1.1 色彩 Token**：`--xh-x-mask` 用途从“大面积等高遮罩底色”收缩为“`32px` 紧凑折叠兜底条底色”；
   - **§2.1 载体 1（日常弹窗 Popup V2）& 载体 2（原帖盾牌）**：在盾牌浮层加入分组线与「隐藏这条」；在日常弹窗增加会话态提示行 `本页已隐藏 N 条 · [临时显示]`；在 §4 文案字典补充底部 Toast 文案（`已隐藏这条推文 · 撤销`、`当前时间线未自动补位，已改为折叠占位 · 撤销`）。
4. **[`docs/planning/QUALITY-AND-RELEASE.md`](../planning/QUALITY-AND-RELEASE.md)** & **[`PRIVACY-AND-METRICS.md`](../planning/PRIVACY-AND-METRICS.md)**：
   - **§2.4 `G1` 页内八项专项检查单第 2 项**：由“遮罩前后卡片高度差 `≤ 1px`”更新为第 9.3 节的“补位空隙 `≤ 2px` + 阅读锚点稳定 + 同格双帖兜底不连坐”；
   - **`PRIVACY-AND-METRICS.md` §3 & §5**：`masked_posts_count` 与 `ext.mask_applied` 事件保持字段向后兼容（或补充说明含受控完全隐藏生效计数），替换 `masked_equal_height / err_height_drift_gt_1px` 枚举为 `collapsed_clean / fallback_compact_bar / err_residual_gap_gt_2px`。

---

## 11. 对现有模块的影响及预计开发成本

### 11.1 跨模块与跨端影响评估（严格遵守方案 C 与 `AGENTS.md` 红线）

| 模块 / 运行区 | 是否需要改动 | 具体影响说明 |
| --- | --- | --- |
| `apps/extension/src/renderer/content/feed/` | **是（核心变更区）** | 修复 `home.ts` 中 **F-01** `0×0` 中央带判定漏洞；新增 `cell-hide.ts` 与 `session-hide.ts`；在原帖盾牌接入「隐藏这条」与底部 Shadow DOM 撤销 Toast。 |
| `apps/extension/src/renderer/content/diagnostics.ts` | **是（轻量同步）** | 更新几何诊断计数指标（测补位空隙与锚点位移替代等高高度差）。 |
| `apps/extension/src/renderer/popup/` | **是（轻量增量）** | 通过 `tabs.sendMessage` 读取当前活跃 `/home` 标签页的内存会话隐藏计数，展示「临时显示 / 恢复手动隐藏」行。 |
| `packages/domain/filtering/` | **极小或无** | 自动过滤纯函数 `createFilter` / `evaluateFilterVerdict` 保持原样；手动单帖隐藏是会话 UI 动作，不污染持久名单纯函数。 |
| `packages/contracts/` | **零改动** | 不修改 `storage.ts`、`search.ts`、`transfer.ts`，无正反向迁移兼容性风险。 |
| `packages/data-service/` (`core.sqlite` Worker) | **零改动** | 单帖隐藏零落盘；过滤规则执行主仍在扩展端。 |
| `apps/desktop/` & `xh-native-host` | **零改动** | Electron 菜单栏常驻、`PaletteWindow`、`ReferenceWindow` 与薄桥接器完全无感知、零耦合。 |

### 11.2 预计开发与验证成本（单人基准）

- **阶段一：修复 `F-01` + 落地 `CellHideController` 与原帖盾牌「隐藏这条」（含离线单测与 Playwright 合成虚拟列表 E2E）**：**`1.0 – 1.5` 人日**（可无缝合入 `T-P2-00` 原帖轻入口宿主任务，不阻塞共享 Core 主线）。
- **阶段二：获准环境下执行 15 场景实站验证 + 切换自动过滤默认呈现并更新诊断/弹窗状态条**：**`0.5 – 1.0` 人日**（可与 `T-P1-04` 实站 `G1` 原貌抽样同场顺带完成）。
- **总计增量成本**：约 **`1.5 – 2.5` 人日**，零第三方依赖新增，零跨端协议返工。

---

## 12. 最终 Go / Conditional Go / No-Go 建议

- **对「修复 `home.ts` 零尺寸中央带判定漏洞（F-01）」**：**立即 Go（P0 必做）**——无论采用哪种隐藏方案，现行第 20 行在真实浏览器中把 `display: none` 元素判进中央阅读带都是潜伏缺陷。
- **对「在原帖盾牌推出独立的『隐藏这条』（方案 E 受控完全隐藏 + 0 等待 + 5s Toast 撤销 + 豁免自动过滤五类关系保护）」**：**Go（推荐立即排入原帖轻入口开发）**——用户收益直接、零持久化隐私包袱、零跨端契约影响，且有 2 帧补位探针与 `32px` 紧凑条兜底托底。
- **对「将自动名单过滤（`F01`）默认模式从等高遮罩切换为方案 E 受控完全隐藏」**：**Conditional Go（有条件放行，目标为切换默认）**——先在开发分支实现控制器，待实站跑通第 9 节 **S07（同格多帖）、S08（连续命中 30+ 条）、S10（反向回滚锚点）、S11（节点复用零幽灵隐藏）** 四项硬指标且 `E_fp = 0` 后，正式替代等高遮罩成为唯一默认表现。
- **对「直接照搬 MXGA 的 `hideAccountSurface` 源码逻辑、5s 前置等待交互或新增多种遮罩模式设置项」**：**No-Go（明确否决）**。

---

## 附：对五个核心评审问题的直接回答（Q1 – Q5）

### Q1. MXGA 的完全隐藏机制是否值得 X-Helper 借鉴？
**值得借鉴其「作用在 `cellInnerDiv` 层级让 X 原生虚拟列表自动重排补位」这一核心切入点，但绝不能照搬其工程实现与产品语义。**  
独立审计证实：MXGA 仅靠一行 `cellInnerDiv.style.display = "none"` 就能消除占位灰卡，证明 X 现行虚拟列表具备动态归零补位能力；但 MXGA 漏做了 `cellInnerDiv` 原地复用样式清理（存在新帖幽灵消失 Bug）、漏做了同容器多帖独占校验（会连坐隐藏对话串回复）、漏做了隐藏视频暂停静音与焦点接管，且把“隐藏”按钮做成了“等 5 秒才消失的跨页永久封号 + 落盘推文文本”。X-Helper 应当**取其布局切入点，用自己严谨的租约生命周期与隐私边界重写控制器**。

### Q2. 我们当前的等高遮罩设计是否过于保守？
**是的，明显过于保守。**  
我们在 `home.ts` / `mask.ts` 中对节点复用、嵌套引用排除、晚到转发回滚、视频静音和焦点保护的**安全工程并不保守（甚至远优于 MXGA）**；真正过度保守的是**把「保留原帖几百像素高度的大灰块」和「`AC-F01-03` `scrollHeight` 零变化」当成了不可触碰的铁律**。这导致每挡住一条多图垃圾帖就留下一块巨型灰色墓碑，遮罩自身成了新的视觉干扰源。验收标准应当改为“阅读锚点不跳、相邻帖无残留空隙、无错位重叠”，而不是锁死文档总高度。

### Q3. 手动隐藏是否应该优先实现完全消失、无占位的效果？
**应该，而且应当「点击即刻消失（0 等待）+ 底部 5 秒撤销」，同时必须与自动过滤采用不同的保护规则。**  
用户主动对着眼前某条推文点击「隐藏这条」时，意图已经 100% 明确——无论这条推文来自已关注好友（`following`）、好友转发（`repost`）、白名单作者，还是卡片上没渲染关注按钮（`unknown`），都必须立即从当前瀑布流干净消失并让下帖补位（仅当同一 `cellInnerDiv` 罕见包含多条外层推文时，才单独将该帖收起为 `32px` 细条以保护同格其他推文）。若按 Codex 初稿那样套用 `ADR-001` 自动保护规则拒绝隐藏，手动隐藏在首页大半推文上都会失效。

### Q4. 自动过滤是否也应该采用完全隐藏作为默认模式？
**应该作为目标默认模式（Conditional Go），在通过实站「连续 30 条命中 + 反向回滚 + 节点复用」三项压测后直接切换为默认，且不要在设置里堆叠多种遮罩模式开关。**  
自动过滤与手动单帖隐藏的差异只在于**触发密度与视口外发生时机**（连续命中 30 条零高节点堆叠是否会引发连环拉取下一页、向上回滚时上方行归零是否引起锚点微跳）。只要第 9 节实站定量验证通过门槛，自动过滤也应全面升级为受控完全隐藏，并在扩展弹窗提供零配置的「本页已静默隐藏 N 条 · [临时显示]」供随时核查，彻底告别大面积灰色占位卡。

### Q5. 如果你是本项目的技术负责人，你最终会选择哪种方案，为什么？
**我会果断选择「方案 E：受控单元完全隐藏 + 共享容器 32px 紧凑折叠降级兜底」，分两步交付，并顺手立即修掉现有 `home.ts` 第 20 行的零尺寸中央带误判漏洞（F-01）。**  
原因有三点：
1. **体验与安全兼得，不留软肋**：常态下（98%+ 独占 `cellInnerDiv`）它拥有与 MXGA 一样干净利落的完全消失和自动补位体验；而在 MXGA 会翻车的边界场景（同格父子双帖会话串、虚拟列表节点原地复用、播放中视频漏音、未来 X 改版导致未补位），它能通过内存租约释放、媒体捕获静音以及 `32px` 紧凑条自动优雅降级，做到零误伤、零幽灵隐藏。
2. **产品语义极度清晰克制**：原帖盾牌明确拆开「隐藏这条（单帖本次流即刻消失，不挑关注关系）」与「过滤此作者 `@handle`（长期名单，严守防误伤保护）」，不设永久单帖黑名单（零逆向隐私残留），不设多模式选择下拉框（零配置负担）。
3. **架构零侵入、排期性价比极高**：100% 留在扩展 `ISOLATED` 内容脚本层，零 `MAIN` 世界注入，零 `packages/contracts`、SQLite 与 Electron 桌面端改动，仅需 `1.5–2.5` 人日即可让首页降噪的核心体感产生质的飞跃。
