# MXGA 怎样让帖子从信息流里消失

2026-12-27 · 扩展端调研与离线实验，未改动产品规格。

**建议给原帖盾牌增加独立的「本次隐藏这条」。** 点一下就收起当前帖，让下一条补位，底部提供 5 秒撤销。同一作者的其他帖子照常显示。「加入个人过滤」继续负责长期过滤作者，自动命中仍保留等高遮罩。

## MXGA 实际做了什么

静态检查了 [Chrome 商店](https://chromewebstore.google.com/detail/make-x-great-again-mxga/aeoldnecphbkkckeedfgfcdcekkljdea) 分发的 0.7.3 包。其 `content-scripts/content.js` 包含截图中的「已检测 · 未发现问题」和下列隐藏流程。下面的链接定位到公开源码提交 `0da0e50` 的对应逻辑。截图本身无法确定安装版本。

1. **手动操作有等待期。** [盾牌按钮](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/lib/ui.ts#L1769-L1773)把「隐藏」映射到 `local`。[处理队列](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L414-L457)通常先给 5 秒取消，随后执行。[站内换页](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L1492-L1500)可能提前执行。该动作[不调用 X 静音或拉黑接口](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L183-L190)。
2. **视觉上收起整行。** [执行时复核作者并定位锚点](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L466-L504)。[隐藏函数](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/lib/account-surface.ts#L12-L45)从锚点向上找最近的 `[data-testid="cellInnerDiv"]`，找不到再用 `article`。它保存隐藏键与原来的内联 `display`，设置 `display: none`，恢复时写回原值。节点保留，流内没有占位条。该函数没有重新计算相邻帖的坐标。
3. **影响范围是作者。** [本机名单](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/lib/blocklist.ts#L1-L60)按用户 ID 或备用的 `h:handle` 保存。帖子 ID 用于记录触发这次操作的帖子。[后续扫描](https://github.com/foru17/make-x-great-again/blob/0da0e50f4f11090727c3898d6b23860bb47964de/extension/entrypoints/content.ts#L1043-L1085)先检查保护规则，再隐藏匹配项。同一作者的其他帖子也可能消失。

## 下一条能否自动补位

在 Chromium 空白页构造 45 行，每行 160 px，滚动容器高 380 px，初始 `scrollTop` 为 1,600 px。从第 12 行起隐藏 1 行或连续 30 行，等待两帧后测量上一条底边到下一条顶边的距离。实验只复现布局操作，未安装或运行 MXGA，也未访问真实 X 时间线。

| 布局方式 | 隐藏 1 行后的空隙 | 隐藏 30 行后的空隙 |
| --- | ---: | ---: |
| 普通文档流 | 0 px | 0 px |
| 绝对定位，保持原有 `translateY` | 160 px | 4,800 px |
| 绝对定位，由模拟列表用 `ResizeObserver` 重算偏移 | 0 px | 0 px |

恢复后，三组总高度都回到 7,200 px，滚动位置均为 1,600 px。另测得同一行有两个外层帖子时，隐藏整行会让两帖一起消失。保留隐藏的外壳、替换内部帖子后，新帖依然不可见，直到清除旧样式。

**结论的边界**　隐藏整行可以消除自身布局盒。虚拟列表能否补位，还取决于列表是否更新后续行的位置。以上数据不能证明 X 在每种页面结构下都会重排，也不能推断 MXGA 在实站发生了误隐藏。

## X-Helper 实验建议

现有 [mask.ts](../../apps/extension/src/renderer/content/feed/mask.ts) 通过透明度、`inert` 和绝对定位遮罩保留高度。[AC-F01-03](../planning/FEATURES.md#f01) 要求自动过滤和临时展开时滚动几何稳定。整行收起会主动改变内容高度，应单独验收。建议先在 [F02 盾牌](../planning/FEATURES.md#f02) 试验以下交互。

- **限定本次首页。** 仅在当前标签页的 `/home` 主栏生效。内存记住当前阅读账号、首页流、外层帖子 ID 与作者，向上滚动、帖子重新加载时再次匹配。撤销时移除记录，切号、切流、离页、刷新或关闭模块时清空。只保留必要标识，不存正文，不调用[个人名单契约 `filter.patchPersonal`（§4.1）](../planning/DATA-AND-CONTRACTS.md)。
- **确认后再收起。** 复用 [post.ts](../../apps/extension/src/renderer/content/feed/post.ts) 和 [home.ts](../../apps/extension/src/renderer/content/feed/home.ts) 的外层识别与节点变化检查。点击时重读上下文，换帖或身份不明就取消。沿用 [ADR-001](../planning/DECISIONS.md#adr-001) 的保护规则，含本人、白名单、已关注、关系未知与转发。只在单元唯一属于目标帖时收起整行。节点换帖、转发标记晚到时先恢复旧样式。
- **即时反馈与撤销。** 隐藏时暂停媒体、处理键盘焦点，在列表外显示「已隐藏这条 · 撤销」。5 秒仅限制快捷撤销入口。若邻帖未补位或结构有歧义，恢复原样并明确提示，避免改写 X 的定位坐标。撤销时只恢复仍匹配的行，不能让已经滚出视口的帖子抢回焦点。
- **实站验收仍待做。** 分别检查长图、视频、对话串、连续隐藏、回滚重挂、切号及离页。记录相邻帖空隙、上一条可见帖的位置变化、撤销还原和邻帖误隐藏。手动操作的结果单列，避免污染 [G1 自动过滤测量](../planning/QUALITY-AND-RELEASE.md#g1-gate)。
