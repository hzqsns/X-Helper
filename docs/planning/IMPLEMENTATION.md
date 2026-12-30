# 方案 C 实施与验证

[规划入口](./README.md) · [架构与运行区](./ARCHITECTURE.md) · [ADR-010](./DECISIONS.md#adr-010) · [跨端契约](./DATA-AND-CONTRACTS.md)

## 从旧目录定位实现

两个应用共用根 `package.json`、`pnpm-lock.yaml` 和 `tsconfig.base.json`。不需要进入子目录安装依赖。目录表从仓库根开始，花括号表示同级目录。

| 旧位置 | 当前位置 | 维护内容 |
| --- | --- | --- |
| `desktop/main/index.ts` | `apps/desktop/src/main/index.ts`、`main/composition/{container,lifecycle,data-mode}.ts` | 启动、装配、生命周期与正式空态 |
| `desktop/main/{preferences,security,window-coordinator}.ts` | `apps/desktop/src/main/core/{preferences,security,windows,shortcuts,tray,diagnostics}` | Electron 适配、窗口销毁、焦点与快捷键 |
| 原桌面主进程内业务 | `apps/desktop/src/main/business/{search,bookmarks,reference-card,pairing}` | 跨端检索、收藏状态、临时参考卡和配对确认内容 |
| `desktop/shared-ipc.ts`、`desktop/preload` | `apps/desktop/src/ipc/{registry,register,roles,handlers}`、`apps/desktop/src/preload` | 按真实窗口、主帧与参数授权，按角色暴露方法 |
| `desktop/renderer`、`src/render/ui` | `apps/desktop/src/renderer/{shell,pages,runtime,shared}`、`packages/ui/styles/tokens.css` | 浮窗、参考卡、资料库、设置页面和样式变量 |
| `desktop/core/local-core-service.ts` | `packages/data-service/server/{service,dispatcher,socket-server}.ts` | 排他锁、Worker、认证、会话与本地连接 |
| `desktop/core/sqlite-worker.ts` | `packages/data-service/engine/{worker-entry.ts,database.ts,schema,repositories,queries,media}` | 方法白名单、事务、升级、搜索和文件恢复 |
| `desktop/native-host/xh-native-host.ts` | `apps/desktop/src/native-host/{index,bridge}.ts`、`packages/data-service/protocol` | 独立进程、来源白名单和帧转发 |
| `entrypoints`、`src/main/background.ts` | `apps/extension/src/{entrypoints,messaging,main/index.ts}` | WXT 入口，唤醒即注册消息，按需装配 |
| `src/main/storage` | `apps/extension/src/main/composition/{router,library}.ts`、`main/core/{storage,native-messaging}` | 独立库、配对凭据、OPFS、路由与端口 |
| `src/main/business/open-blocklist`、原路由内流程 | `apps/extension/src/main/business/{filtering,pairing,migration}` | 规则设置、配对、正文切换和媒体续传 |
| `src/render/{content,popup}`、`src/shared/diagnostics.ts` | `apps/extension/src/renderer/{content,popup,runtime}` | 内容识别与保守放行、弹窗、页面诊断及平台调用 |
| `src/shared/{storage-contracts,search,filter}.ts` | `packages/contracts`、`packages/domain/{partition,pairing,filtering,bookmarks,footprints,timeline,search,migration}` | 类型、校验、确定性规则。时钟及新代次由调用方提供 |
| `desktop/build.mjs`、`desktop/dist` | `apps/desktop/build.mjs`、`apps/desktop/dist` | 后者是忽略的构建产物。WXT 输出仍为 `.output/chrome-mv3` |

## 添加代码或测试

1. 先按宿主选应用。渲染页面经 runtime 通信。平台操作放 core，业务流程放 business，跨业务组合由 composition 注入。共享规则放 domain，跨端形状放 contracts。Node 服务不加载 Electron。`@xh/` 只允许公开入口，别名源为 `tsconfig.base.json`。
2. 普通测试以源码所在 main、renderer、native-host 或共享包为根，在 `__tests__` 下镜像相对路径。例如 `apps/desktop/src/main/core/windows/coordinator.ts` 对应 `apps/desktop/src/main/__tests__/core/windows/coordinator.test.ts`。桌面 ipc 和 preload 分别落在 main 测试根下的 ipc 和 preload。扩展 messaging 同理。
3. 旧 `tests/filter.test.ts` 迁到 domain 的 filtering，`feed` 与 `diagnostics` 迁到扩展 renderer 的 content，`desktop-core` 拆到桌面 main 的 core，`search-ui` 拆到桌面 renderer 的 pages 与 shell。跨实现行为归 `tests/contracts`，跨进程故障归 `tests/integration`，合成数据归 `tests/fixtures`，独立脚本归 `tests/e2e`。禁止在生产入口导入测试夹具。
4. `scripts/architecture/zones.mjs` 同时提供构建别名和 Vitest 项目。`check.mjs` 检查真实文件对应、唯一项目归属和 E2E runner。`typecheck.mjs` 分环境执行 `tsc -p`。`pnpm check` 依次运行架构、类型、Lint、桌面构建、Vitest 与扩展构建。

运行 `pnpm test` 时，Vitest 通过 `scripts/architecture/worker-setup.mjs` 编译最新 Worker。桌面 E2E 使用 `--test` 生成独立的 `test-results/desktop`。桌面生产构建关闭测试用的用户目录覆盖、故障注入与自动授权。Native Host 仍由启动脚本指定连接的数据目录。`test-results/architecture-changes.md` 是本机历史验收记录，共享说明以本文为准。

## 隔离联调

优先执行 `pnpm check` 后运行 `pnpm test:linked`。该脚本在临时目录创建 Chrome 配置、Host 清单与 Electron 数据目录，使用合成页面和显式测试确认。运行时仅使用本地连接，不需要 X 登录。

如需手动核对弹窗，请使用专用测试用户目录和全新临时浏览器配置。先完成双端构建，加载 `.output/chrome-mv3` 并获取扩展 ID。用同一临时 HOME 启动 Chrome，确保其用户级 NativeMessagingHosts 位置对应下方清单目录。变量指向隔离环境的绝对路径，仓库内不保存机器路径。

```sh
node apps/desktop/build.mjs --dev
pnpm host:install "$MANIFEST_DIR" "$TEST_USER_DATA" "$EXTENSION_ID"
XHELPER_TEST_MODE=1 XHELPER_USER_DATA_DIR="$TEST_USER_DATA" pnpm exec electron apps/desktop/dist/main.cjs
```

清单仅允许指定 ID，启动器固定 Node 路径、Host 入口和数据目录。脚本只支持 Unix Socket。在弹窗选分区，输入浏览器配置名称并请求配对。桌面核对账号、分区尾号和授权后确认，单独确认迁移。菜单栏支持撤权。测试环境不要启用自动确认来验收人工流程。开发清单切勿写进日用配置。

## 验证范围与回退

| 命令 | 验证边界 |
| --- | --- |
| `pnpm check` | 各运行区静态检查、双端生产构建、单测、存储契约和合成故障注入。包含内存扩展适配器与真实 SQLite Worker |
| `pnpm test:extension` | 隔离 Chrome 与离线合成 X 页面，过滤、账号切换、名单和 DOM 回收 |
| `pnpm test:idb` | Chrome 原生 IndexedDB 运行同一组收藏与检索契约，验证 v1 升级和失败中止、两万条按键导入、OPFS 引用回收 |
| `pnpm test:desktop` | 真实 Electron 进程，自动检查沙箱、焦点回执、快捷键、临时参考卡销毁及标记残留 |
| `pnpm test:shared-core` | 模拟浏览器客户端驱动真实 Host 与 Electron，检查共享读写和断连 |
| `pnpm test:linked` | 隔离 Chrome、真实 Host、Electron、IDB 与 SQLite。自动授权，双向迁移 5,000 收藏和 20,000 时间轴，重启 Chrome 后续传媒体，关闭任一端核对行为，移除临时 Host 清单后验证连续保存均明确失败 |

隔离验证包括上表的自动化检查。用例覆盖持锁进程尚未监听、IPC 发送者、主帧与窗口角色、Worker 方法白名单、两种提交前中断、丢失回执、旧请求重放、损坏媒体恢复和旧库升级回滚。媒体联调的合成文件为 390,000 字节，共三片，首片确认后重启 Chrome 并继续。

真实 X 站点、人工系统授权、全屏编辑器焦点、Windows Named Pipe、Linux 与安装包仍需独立验收。自动化从合成数据构造已归档媒体，未验证在线采集。正文分片传输仍需在进程内组装完整快照。启动媒体巡检会随文件总量增长，需另测大库启动时延。

升级前保留源码清单及校验过的副本，数据测试仅使用隔离副本。失败的版本事务保留旧格式。成功升级后不要直接降级打开新库。需要切回扩展时先完成媒体核对，通过回迁事务切换权威。若提交结果未知，保持冻结并以原迁移 ID 对账，禁止复制旧库顶替新写入。源码回退时在独立目录解包保护副本，核对差异并逐文件复核，保留并行修改。
