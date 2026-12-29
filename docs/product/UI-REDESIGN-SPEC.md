# X-Helper 双端 UI/UX 重新设计方案（UI-03 · Graphite & Paper · 评审修订定稿）

> **阶段状态**：第一阶段评审意见全部吸收定稿 + 第二阶段最小范围落地蓝图  
> **配套可交互原型**：[`docs/product/x-helper-ui-redesign-prototype.html`](./x-helper-ui-redesign-prototype.html)  
> **架构与契约基线**：严格遵循 [`docs/planning/`](../planning/README.md) 方案 C 架构隔离、单一权威本地存储（`ADR-003`）、统一键盘契约（`ADR-005`）、推荐流自动收起（`AC-F01-09`）与外链回车四态裁决（`AC-F04-02`）。

---

## 1. 设计定位与评审确认结论

1. **视觉方向（`UI-03 Graphite & Paper`）**：
   - 采用纸白（`#FDFDFE` / `#F4F4F7`）与炭灰/石墨黑（`#222327` / `#1D1E22`）构筑安静阅读基底，彻底弃用绿色主色、装饰渐变与嵌套卡片。
   - **深色靛蓝双阶拆分（已确认）**：文字链接、未读微点与轻量强调使用 `#B0BAFF`（对比度 `8.46:1`）；开启态 Switch 与必要主操作按钮填充使用沉稳低饱和的 `#4A5ED4` 配纯白前景（对比度 `5.46:1`）。
2. **自然去术语化文案原则**：
   - 用户界面全面采用简短自然的日常表达：使用 **「已保存到本机」**、**「本地存储」**、**「本地图片快照」**、**「选择要查看的账号」**，不在普通用户界面暴露 `权威库`、`分区迁移`、`不可变 partitionId`、`EXT_IDB`、`OPFS`、`core.sqlite`、`clearEpoch` 或内部 `rev` 版本号。

---

## 2. 设计 Token 规范（`packages/ui/styles/tokens.css`）

| 语义 Token | Light（纸白） | Dark（石墨黑） | 对比度（Light / Dark） | 用途 |
| --- | --- | --- | --- | --- |
| `--xh-canvas` | `#FDFDFE` | `#222327` | — | 主窗口画布、列表与阅读区背景 |
| `--xh-sidebar` | `#F4F4F7` | `#1D1E22` | — | 侧边导航栏、底栏、代码块与链接条背景 |
| `--xh-surface-subtle` | `#F0F1F5` | `#292A30` | — | 分段控制器槽位、轻量标签底色 |
| `--xh-floating` | `#FFFFFF` | `#303137` | — | `Action Panel`、原帖菜单、Toast 浮层 |
| `--xh-hover` | `#EDEDF2` | `#2C2D33` | — | 画布与侧栏行悬停态 |
| `--xh-selected` | `#E7E8EF` | `#3B3C44` | — | 键盘当前选中行与激活导航项 |
| `--xh-floating-hover` / `selected` | `#F2F3F7` / `#E6E8F0` | `#383A42` / `#41434D` | `9.38:1`（深色选中） | 悬浮菜单内部悬停与键盘选中色阶 |
| `--xh-text-primary` | `#202128` | `#F4F4F6` | `15.77:1` / `14.29:1` | 标题、正文与主要操作（AAA） |
| `--xh-text-secondary` | `#454650` | `#D5D6DF` | `9.20:1` / `10.85:1` | 列表摘要、设置说明（AAA） |
| `--xh-text-muted` | `#626370` | `#AFB0BC` | `5.84:1` / `7.30:1` | `@handle`、时间、键帽与计数（全表面 `≥ 4.86:1`） |
| `--xh-border` / `border-strong` | `#E5E6EC` / `#D3D5DF` | `#2F3138` / `#40424C` | — | `1px` 分割线、次按钮与键帽边框 |
| `--xh-accent` | `#3E52C6` | `#B0BAFF` | `6.40:1` / `8.46:1` | 链接、未读微圆点、轻量激活态图标 |
| `--xh-accent-fill` | `#3E52C6` | `#4A5ED4` | 配白字 `6.51:1` / `5.46:1` | 开启态原生 Switch 轨道与主按钮填充 |
| `--xh-accent-surface` | `#EAEDFF` | `#343952` | — | 仓库识别标签、置顶激活态轻底色 |
| `--xh-focus-ring` | `#465DDE` | `#A8B5FF` | — | `:focus-visible` `2px` 焦点环 |
| `--xh-warn-text` / `surface` | `#8E5210` / `#FCF3E4` | `#F2C078` / `#352D21` | `5.67:1` / `8.13:1` | `[节选]`、`状态待核对`、`有更新`、跨账号保存确认 |
| `--xh-danger-text` / `surface` | `#B4382A` / `#FDECE9` | `#FF9E8E` / `#3B2524` | `5.18:1` / `7.14:1` | 服务不可读、本机未保存、危险操作区 |

---

## 3. 评审修正后的双端关键交互规格

### 3.1 Chrome 扩展过滤与工具栏弹窗（遵循 `AC-F01-09`）
- **网页推荐流默认自动收起**：
  - 正常阅读「为你推荐」时，独占单行（`cellInnerDiv`）的命中帖**默认直接整行收起（`0px`）**，相邻正常帖自然补位，不留灰色大占位块。
  - 当同一行包含多条帖子（如带正常回复的对话串）或键盘焦点位于帖内时，仅将目标帖收起为 **`32px` 单行紧凑条** 并保留 `展开这条`。
  - **等高遮罩仅用于 `G1` 诊断模式**（保护视口阅读带分母不被提前收起改变）以及虚拟列表未补位时的布局回退兜底。
- **弹窗按需展示当前页操作（无命中则不占空间）**：
  - 顶栏显示品牌与 `@账号`，主行保留「首页过滤」Switch（`已开启，仅作用于为你推荐`）。
  - **按需隐藏提示行**：仅当本页 `count > 0` 或处于临时显示态时展示 `本页已隐藏 N 条 · [临时显示]`（点击后切换为 `本页暂时显示全部 · [恢复隐藏]`）；**本页无隐藏内容时完全隐藏该行**，零额外视觉负担。
  - **原帖详情页快捷保存**：当当前激活 X 标签页位于原帖详情路由（`/<author>/status/<id>`）时，按需展示 `保存当前原帖` 快捷入口，无需跳出当前页即可一键保存到本机。
  - 名单批量编辑、本机配对迁移与临时诊断统一迁入独立「扩展工作台」页面。

### 3.2 Electron 快捷搜索浮窗（严格对齐 `AC-F04-02`）
- **回车键（`Enter`）外链四态严格裁决**（直接复用 `@xh/domain` `classifyResultEnterAction`）：
  1. **非节选且含唯一明确 HTTPS 外链**：直接复制该外链并收起浮窗归还焦点，底栏主提示显示 `复制外链 ↵`。
  2. **含多条明确 HTTPS 外链**：展开外链编号选择菜单，底栏主提示显示 `选择外链 (N) ↵`。
  3. **正文带 `[节选]`（即使已抓到 1 条外链）、仅含 `t.co` 短链、或无外部链接**：按 `Enter` **一律展开右下角 `Action Panel` 操作菜单**（底栏主提示同步显示 `展开操作 ↵`），严禁盲目复制可能不完整的外链或自动打开浏览器跳走。

### 3.3 Electron 临时参考卡（`ReferenceWindow` 跨账号防窥与保存确认）
- **切换账号默认自动隐藏**：当桌面端从 `@mori` 切换至 `@work`（或重置为未选账号态）时，主进程默认自动隐藏不属于当前账号的 `ReferenceWindow`（保留内存会话不销毁，切回 `@mori` 时恢复，或可由用户在菜单栏显式点击 `显示当前置顶参考卡 (@mori)` 查看），杜绝切号后旧账号正文直接暴露在屏幕上。
- **跨账号保存显式二次确认**：参考卡标题栏常驻 `来自 @mori`；若当前桌面处于其他账号（如 `@work`）而用户从菜单栏唤出该卡并点击 `保存收藏`，界面显式弹出确认提示：**「该卡片来自 @mori，将保存至 @mori 的收藏（不会混入 @work）」**，用户点击 `确认保存到 @mori` 后才按原始 `sourcePartitionId` 写入本机收藏。

### 3.4 三栏桌面工作台与设置页降噪
- `184px / 316px / 1fr` 三栏平铺阅读布局，窄窗自动折叠侧栏图标（`< 860px`）并切换列表/详情分层（`< 640px`）。
- 底栏与设置页全面去除工程术语（统一使用 `已保存到本机`、`本地存储`、`本地图片快照`），高级与诊断默认收起，危险操作独立放置并强制二次确认。

---

## 4. 第二阶段最小必要变更范围与安全边界核查

经核查现有源码，独立扩展工作台与跨账号参考卡保护**不能仅修改 `renderer` 与 `packages/ui`**。在不新增第三方依赖、不改变存储架构、**绝不放宽任何安全校验边界**的前提下，第二阶段最小必要变更范围如下：

| 模块与文件路径 | 变更原因 | 最小改动内容与安全边界保障 |
| --- | --- | --- |
| **1. WXT 独立工作台入口**<br/>`apps/extension/src/entrypoints/workbench/{index.html,main.tsx}` | 当前扩展仅有 `popup.html` 入口，名单编辑、配对迁移与诊断迁出弹窗后需独立特权页承载 | 新增 `workbench` HTML 入口挂载扩展工作台视图。`wxt.config.ts` 的 `permissions` 保持 `['storage', 'nativeMessaging']` 不变，零新增宿主权限。 |
| **2. 扩展消息来源白名单**<br/>`apps/extension/src/messaging/{register.ts,registry.ts}` | `register.ts#L8` 原先硬编码仅接受 `popup.html`，直接从 `workbench.html` 发消息会被静默丢弃 | 将发送方校验扩展为严格匹配本扩展顶层特权页 `popup.html` 或 `workbench.html`（允许 `?`/`#` 查询参数，且要求 `(sender.frameId ?? 0) === 0`）。**来自 `https://x.com` 内容脚本或任意子帧的请求仍被 100% 拒绝**。 |
| **3. 原始 X 标签页上下文传递与校验**<br/>`apps/extension/src/main/core/active-tab.ts`<br/>`apps/extension/src/main/composition/library.ts`<br/>`apps/extension/src/renderer/runtime/popup.ts` | 打开独立 `workbench.html` 标签页后，`active: true` 标签页变为工作台自身，原 `activeTab()` 查询当前激活页会报 `STALE_CONTEXT` | • 从弹窗打开工作台时携带来源 X 标签页 `tabId`（及初始 `viewer` / `section`）；无参数直接打开时在同窗口查找唯一已登录 X 标签页；<br/>• `activeTab(viewer, sourceTabId?)` 与 `activePost(viewer, sourceTabId?)` 支持对指定 `sourceTabId`（校验正整数与 `frameId: 0`）发送 `filter.viewer` / `library.snapshot` 实时复核账号与原帖未发生切号或换帖（`STALE_CONTEXT` 保护丝毫不减）；<br/>• 弹窗自身在 X 原帖详情页保留快捷「保存当前原帖」，在推荐流保留「临时显示 / 恢复隐藏」。 |
| **4. 桌面参考卡切号自动隐藏与跨号保存确认**<br/>`apps/desktop/src/main/core/windows/{coordinator.ts,factory.ts}`<br/>`apps/desktop/src/main/composition/container.ts`<br/>`apps/desktop/src/ipc/{registry.ts,roles.ts,handlers/validate.ts}`<br/>`apps/desktop/src/preload/index.ts` | ① `factory.ts` 窗口底色仍为旧青绿 `#19262a/#101a1e`；<br/>② `selectPartition` 切号时未自动隐藏其他分区的 `ReferenceWindow`；<br/>③ `reference` 窗口角色尚无受检保存通道 | • 窗口原生 `backgroundColor` 对齐 `UI-03`（`#222327` / `#FDFDFE`）；<br/>• `coordinator.notifyPartitionSwitched(nextPartitionId)` 在 `activeReferenceCard.sourcePartitionId !== nextPartitionId` 时自动调用 `refWin.hide()`（切回原分区时若卡片未销毁则恢复 `showInactive()`，菜单栏亦可显式唤出）；<br/>• 为 `reference` 角色新增窄具名方法 `saveReferenceCard({ cardId, confirmCrossPartition })`：主进程强制按卡片原始 `sourcePartitionId` 写入收藏，当桌面当前选定分区与 `sourcePartitionId` 不一致且 `confirmCrossPartition !== true` 时拒绝写入并要求前端二次确认，**严禁跨分区混存**，且 `PaletteWindow`/`WorkbenchWindow` 的 `activeReferenceCard` 依然保持 `null` 零正文泄露。 |
| **5. 双端共享样式与渲染层组件升级**<br/>`packages/ui/styles/tokens.css`<br/>`apps/desktop/src/renderer/**`<br/>`apps/extension/src/renderer/**` | 落地 `UI-03` 石墨黑/纸白/低饱和靛蓝视觉系统与全部 7 类界面载体 | 更新语义 Token、统一线性图标、`PalettePage`（一体化顶栏 + 右下角 `Action Panel` + 动态回车提示）、`WorkbenchLayout` & `LibraryPage`（三栏阅读工作台）、`ReferenceCardView`（折叠与跨号保存确认）、`SettingsPage`（Raycast 行式设置）及扩展 `Popup` + `ExtensionWorkbench`，同步更新端内镜像单测与 E2E 用例。 |
