# X-Helper 构建与发布手册

本文负责工程操作。产品能否发布仍按[质量和发布门禁](planning/QUALITY-AND-RELEASE.md)、[方案 C 验收清单](planning/IMPLEMENTATION.md)和 [ADR-009](planning/DECISIONS.md)判断。工作流文件合入后才有远端执行记录。当前只生成测试包和草稿，不发布到商店，不推送更新。

> **公开仓库风险**　能读取仓库的登录用户可以[下载工作流附件](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts)。测试包、失败截图和日志都按公开内容处理。`unsigned-internal` 表示用途，不是访问控制。只想给指定人员试用时，用本地构建产物和受控文件共享，或选择私有仓库。不要在公开仓库手动触发需要保密的构建。

## 1. 开发者快速上手

在仓库根目录使用 [.nvmrc](../.nvmrc) 指定的官方 Node.js 22.22.1 发行包（含 LICENSE），以及 [package.json](../package.json) 指定的 pnpm 10.2.1。首次安装、下载 Electron、打包工具及浏览器可能需要联网。已装依赖的工作区也需要在锁文件变化后重新安装。

```sh
pnpm install --frozen-lockfile
pnpm check:release
pnpm check
pnpm package:extension
```

在 macOS 安装 Xcode Command Line Tools，确认有系统 Chrome 或通过 `CHROMIUM_PATH` 指定支持 Chrome Native Messaging 的 Chrome 可执行文件。在有图形会话的测试机上接着运行以下命令。

```sh
pnpm package:mac
pnpm smoke:desktop
```

| 目标 | 本地命令和前提 | Actions 运行器 | 交付物 |
| --- | --- | --- | --- |
| Chrome MV3 | `pnpm build:extension` 校验加载目录，`pnpm package:extension` 另验 ZIP。macOS/Linux 需要 unzip，Windows 需要系统 tar.exe | ubuntu-24.04 | `X-Helper-0.1.0-chrome-mv3.zip` |
| macOS Apple Silicon | 原生 arm64 Node，`pnpm package:mac` | macos-15 | `X-Helper-0.1.0-mac-arm64.dmg`，内含 .app |
| macOS Intel | 原生 x64 Node，`pnpm package:mac` | macos-15-intel | `X-Helper-0.1.0-mac-x64.dmg`，内含 .app |
| Windows x64 | 原生 x64 Node，`pnpm package:win` | windows-2025 | `X-Helper-0.1.0-win-x64-setup.exe`，仅桌面界面预览 |

- `pnpm build`、`pnpm build:desktop` 和 `pnpm start:desktop` 的开发用途保持不变。`pnpm package:desktop` 只打当前系统与 Node 架构。`pnpm package:all` 顺序生成扩展和本机桌面包。Linux 桌面和 Windows ARM64 尚未纳入。
- 只分发 `release/<版本>/<目标>/` 里的成品和同目录 `SHA256SUMS.txt`。在该目录用 `shasum -a 256 -c SHA256SUMS.txt`（macOS）、`sha256sum -c SHA256SUMS.txt`（Linux）或 `Get-FileHash -Algorithm SHA256 -Path .\*.exe`（Windows，人工对照）。校验和用于检测文件损坏，来源可信度仍依赖签名和发布权限。
- 可直接运行的目录在 `apps/desktop/dist/packaged/<目标>/` 下。macOS 为 `mac-arm64/X-Helper.app` 或 `mac/X-Helper.app`，Windows 为 `win-unpacked/`。不要单独复制内部可执行文件，避免丢失框架和资源。构建器调试文件和 blockmap 留在中间目录。
- 每次分发只取本次命令成功生成、且已完成对应冒烟测试的文件。同一版本重复构建会覆盖同名成品，失败时旧文件仍可能存在。记录 Git 提交或本地快照摘要、工具版本和文件哈希。锁文件约束依赖版本，系统工具、时间戳和签名仍可能改变二进制哈希。

### 扩展安装

将 ZIP 解压到稳定目录，在 `chrome://extensions` 开启开发者模式，选择“加载已解压的扩展程序”，指向含 `manifest.json` 的目录。开发也可直接加载 `.output/chrome-mv3`。以后在相同路径替换文件后重新加载，保留同一 Chrome Profile，避免扩展 ID 与本地存储身份改变。切勿为升级直接卸载有本地资料的扩展。无桌面时扩展继续使用独立存储。

[WXT](https://wxt.dev/guide/essentials/publishing) 负责生产构建和 ZIP。校验器逐项检查 MV3、版本、权限、X 域名、后台和内容脚本、弹窗、工作台、HTML 引用、文件白名单及 ZIP 解压后的每个文件摘要。新增权限、资源类型或入口时同时评审 [extension.mjs](../scripts/packaging/extension.mjs)。没有配置 `wxt submit`。

## 2. 桌面运行和 Native Host

[Electron 官方分发指南](https://www.electronjs.org/docs/latest/tutorial/application-distribution)推荐 Forge。[Forge](https://www.electronforge.io/core-concepts/build-lifecycle) 的 Packager 和 Maker 能串联应用封装及安装器，单用 Packager 还要另配安装器。这里选用 [electron-builder 26](https://www.electron.build/v26/docs/)，直接消费既有 esbuild 输出，一套配置覆盖 DMG 和 [NSIS](https://www.electron.build/v26/docs/nsis/)。只增加一个直接开发依赖，保留 WXT、单根工程与 Electron 45.7.0。运行时不依赖开发机 Node、pnpm 或 node_modules。

| 路径（相对桌面 Resources 或 resources） | 用途 |
| --- | --- |
| `app.asar` | 临时白名单目录封装启动入口、主进程、Preload、页面、CSS 和 JS。继续使用沙盒、上下文隔离及关闭 Node 集成 |
| `app.asar.unpacked/core-sqlite-worker.cjs` | [ASAR](https://www.electronjs.org/docs/latest/tutorial/asar-archives) 外的真实文件路径。仅 Core 启动 Worker 访问内置 node:sqlite。开发和测试继续用 dist 同级路径 |
| `bridge/` | 无状态桥接脚本、同版本同架构的独立 Node 二进制和许可文件。macOS 额外带启动器和注册工具。增加安装体积，换取 Chrome 能直接启动 Host，保持 Electron 的 [RunAsNode 与环境变量 Fuse](https://www.electronjs.org/docs/latest/tutorial/fuses) 关闭 |

### macOS 注册、移动、升级和卸载

1. 将应用复制到当前用户的固定本地目录，退出磁盘映像。内部包只有 ad-hoc 签名，未经公证，Gatekeeper 可能拒绝运行。遇到阻止时请联系维护者获取签名包，勿关闭系统防护。
2. **仅需要桌面联通的用户**在 Chrome 扩展管理页确认要信任的 X-Helper ID。在存放 `X-Helper.app` 的目录执行以下命令，按提示粘贴 32 位 ID。独立模式跳过此步。

```sh
printf 'Chrome 扩展 ID > '
read -r extension_id
./X-Helper.app/Contents/Resources/bridge/xh-native-host install "$extension_id"
```

3. 工具按 [Chrome 规范](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)在当前用户的 `$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/` 原子生成 `org.xhelper.bridge.json`，只允许一个确切来源。遇到开发版或其他安装器的同名清单会拒绝覆盖。开发脚本 `pnpm host:install` 依赖工程路径，仅限开发。注册不授予库权限，仍需桌面确认、选择分区及迁移，退出桌面后共享分区不得退回旧 IDB。
4. 升级先退出旧桌面，替换整个应用，再启动新副本。启动入口只修复已有且属于本安装器的清单，沿用原 ID。不要同时从不同路径启动多个副本。若扩展 ID 改变，先确认独立库备份与配对状态，再执行移除和重新注册。删除应用前从应用所在目录执行以下命令。

```sh
./X-Helper.app/Contents/Resources/bridge/xh-native-host remove
```

5. 移除只撤下本工具管理的清单，保留桌面资料、配对和浏览器数据库。需要撤销授权或转回扩展独立存储时，先按[契约](planning/DATA-AND-CONTRACTS.md)完成撤销或反向迁移并核对回执。拖走应用不会自动执行卸载脚本，遗漏时需重新取得同一可信应用再撤下注册。

### Windows 预览限制

NSIS 按用户安装，安装结束不自动启动，默认卸载保留数据。当前 Core 依赖 Unix Socket 权限语义，Windows 的命名管道和访问控制尚未交付。当前包不写 Native Messaging 注册表，也不承诺共享库可用。没有改写数据层来绕过这个限制。

转正式支持前，数据服务负责人先实现当前用户专属管道与访问控制。打包侧再接入独立签名的原生 Host 启动程序、当前用户 `HKCU\Software\Google\Chrome\NativeMessagingHosts\org.xhelper.bridge` 的默认清单路径、显式 ID 授权、升级改址和卸载时的归属核对。在干净虚拟机覆盖双架构注册表视图、路径空格、中文目录、拒绝来源、断连和保留用户资料的升级卸载。

## 3. 三条工作流

| 文件 | 触发与责任 | 结果 |
| --- | --- | --- |
| [ci.yml](../.github/workflows/ci.yml) | 分支推送、普通标签和 PR。版本标签由发布流程调用同一门禁 | 固定工具链、冻结安装、一次 `pnpm check`、生产清单复查、Chromium 上的 `test:extension` 和 `test:idb` |
| [build.yml](../.github/workflows/build.yml) | 手动选择 `all`、`chrome-mv3`、`mac-arm64`、`mac-x64`、`win-x64`，或由发布流程调用 | 按原生架构出包，校验后上传独立附件，保留 7 天。不创建 Release |
| [release.yml](../.github/workflows/release.yml) | 推送 `v*` 标签 | 标签与包版本一致 → 调用完整 CI → 调用全平台打包 → 复算四个包摘要 → 自动说明和草稿。任一步失败即停止 |

- [共享安装步骤](../.github/actions/project/action.yml)使用 pnpm 的包缓存，缓存键包含锁文件。工具版本从清单和 .nvmrc 读取。第三方 Action 固定提交摘要，升级时对照上游版本和提交审核。普通任务只读，只有最后一步所在的草稿任务有 `contents: write`。该任务不检出源码，也不执行成品。
- CI 超时 20 分钟，同一来源的新检查取消旧检查。打包每个平台 40 分钟，手动同分支同目标可取消旧任务。失败仅留指定的测试日志和合成截图 3 天，不上传用户目录、数据库、浏览器 Profile、完整构建树或环境变量。若工具安装阶段失败，从 Actions 运行日志排查。
- 为控制时间和成本，普通提交使用 Linux。手动包只验证所选目标，不能替代完整 CI。选择全平台或 Apple Silicon 时，在 arm64 Mac 上依次执行 `pnpm test:desktop`、`pnpm test:shared-core`、`pnpm test:linked`。这些测试需要图形会话，部分会改写系统剪贴板，应在专用测试机执行。两种 Mac 都执行实际 DMG 冒烟测试。标准托管运行器在公开仓库的费用规则见 [GitHub 计费说明](https://docs.github.com/en/billing/concepts/product-billing/github-actions)。转私有前重估 [各系统分钟费率](https://docs.github.com/en/billing/reference/actions-runner-pricing) 和附件额度，定期检查[运行器标签](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)。
- macOS 冒烟测试读取成品 SHA256，只读挂载 DMG，在临时目录复制、校验签名、注册并移动应用，验证真实 Chrome 通过新清单访问 Core，检查沙盒、Preload、渲染资源、空库、Worker、拒绝非法来源、退出时不可用和移除注册。只用临时用户目录。真实升级、在用资料和人工配对仍需专机验收。
- Windows 本地 `pnpm smoke:desktop` 仅运行解包目录。`--install` 限一次性 GitHub 托管运行器，实际执行静默安装、运行、卸载和目录保留检查。需在 Windows 补充实际用户升级数据保留测试，不能以界面出现推断共享库支持。

### 首次启用

1. 逐项审查 `git status --short --branch` 和 `git ls-files --cached --others --exclude-standard`。确认新脚本、工作流、类型声明和锁文件都包含在内。核对未跟踪文件、原型 HTML、图片元数据、日志、凭据、绝对路径、真实账号和并行会话的未完成改动。只选定审核过的文件，提交前另查暂存区差异和历史。
2. 在全新目录用候选文件重复第 1 节和 E2E，记录版本、提交、测试环境和失败项。经同伴 Review 再合入默认分支。管理员确认仓库允许所列 Actions，默认令牌权限只读，草稿任务允许受控写入。不要将个人令牌存进工程。
3. 工作流进入默认分支后，在 Actions 选择 **Internal unsigned builds → Run workflow**。先选 Chrome 验证下载、解压和校验和，再分别演练三个桌面目标。只有需要跨端验收时才选择 all。首次跑通前不要把尚不存在的检查设成强制条件。
4. 维护者增多时，给主干配置 PR 和成功的 CI 检查要求，为 `v*` 配置受限创建、禁止移动和删除的标签规则。工作流、安装脚本、签名配置至少经另一名维护者审阅。数据迁移或 IPC 改动请双端负责人共同评审。不要让外部 PR 接触签名环境。
5. 选定可信、已评审的提交，修改根版本后通过 PR。只有获授权的发布负责人才能在对应提交上创建版本标签。先在隔离仓库演练草稿权限和失败恢复。自动步骤调用 [gh release create](https://cli.github.com/manual/gh_release_create) 的 `--verify-tag --draft --generate-notes`，预发布附加 `--prerelease`。标签指向变化、缺失产物、摘要不符或已有发布均应停止。已存在草稿时先查证资产和构建身份，避免覆盖。
6. 负责人下载四项资产复核摘要、检查说明、测试证据、支持范围和回滚方案。本阶段草稿留作测试。正式发布须先完成下节门禁并重新构建可信安装包，切勿直接发布当前未签名草稿。当前流程不需要配置真实签名密钥或商店账号。

## 4. 版本与渠道

根 `package.json` 的 `version` 是唯一输入。[版本脚本](../scripts/packaging/version.mjs)接受三段数字和可选的 `-alpha.N`、`-beta.N`、`-rc.N`。各段满足 [Chrome 版本格式](https://developer.chrome.com/docs/extensions/reference/manifest/version)，0 到 65535，禁止多余前导零，N 为 1 到 9999。`version_name` 和文件名保留 SemVer。Windows 文件版本和 Chrome 第四段用同一递增规则。普通内部构建不需要改版本。

| 标签示例 | Chrome 整数版本 | GitHub 草稿属性 |
| --- | --- | --- |
| `v0.2.0-alpha.1` | `0.2.0.1` | 预发布 |
| `v0.2.0-beta.1` | `0.2.0.10001` | 预发布 |
| `v1.0.0-rc.1` | `1.0.0.20001` | 预发布 |
| `v1.0.0` | `1.0.0.30000` | 正式版本草稿 |

本地用 `pnpm check:release tag v0.1.0` 校验当前版本示例，不会创建标签。用 `pnpm check:release matrix all` 查看目标。相同三段版本的 macOS 内部包共用数值构建号，接入正式渠道前另设严格递增的 Apple 构建号。扩展上架前核对商店的最后版本，保持渠道单调升级，不自动降级。

## 5. 正式发布前的负责人清单

- **UI**　现有托盘和页面图标不能替代正式安装图标。内部构建先使用 Electron 默认图标。请交付 SVG 或 1024×1024 透明 PNG 母版、macOS 多尺寸 ICNS（16、32、128、256、512 及对应 2×）、Windows ICO（16、24、32、48、64、128、256）和扩展 PNG（16、32、48、128）。配置入口与白名单一起更新，见 [图标规范](https://www.electron.build/v26/docs/features/icons-and-images/)。
- **macOS 发布负责人**　确认 `org.xhelper.desktop` 的长期归属、发布者和条款。独立受保护任务使用临时钥匙串和 Developer ID Application，审核最小 Entitlements，启用 Hardened Runtime，从嵌套 Node、Helper、Framework 到外层应用逐一签名并验证。用 [Apple 公证流程](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)提交、等待并检查日志，使用 stapler 固化和验证票据，在干净机器执行 Gatekeeper 与离线首次启动验收。现有脚本主动屏蔽签名变量并使用 ad-hoc，接入需显式评审修改，单加 Secrets 无效。参见 [Electron 签名指南](https://www.electronjs.org/docs/latest/tutorial/code-signing)。
- **Windows 发布负责人**　补完管道和 Host 生命周期。使用受控 Authenticode 证书或托管签名服务，对应用、Host、卸载器及安装器签名，配置 SHA-256 和可信时间戳，使用 [SignTool](https://learn.microsoft.com/en-us/windows/win32/seccrypto/signtool) 验证签名链。在干净系统测试升级、卸载和安全提示。微软说明[新签名文件仍可能触发 SmartScreen](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation)。
- **桌面与数据负责人**　当前不包含更新客户端。后续可评估 [electron-updater 与 GitHub Releases](https://www.electron.build/v26/docs/features/auto-update/)，macOS 再提供签名 ZIP、更新元数据和差分文件，Windows 沿用 NSIS。稳定渠道只接收正式版，预发布须主动加入。核验签名、可信发布者、摘要、架构、渠道和递增版本。只读校验失败即终止。安装前停止新写入，核对在途操作并安全关闭 Worker，备份数据库与媒体。升级后复核 Schema、配对、Host 路径和跨端读写。失败先恢复可兼容的应用，涉及不可逆迁移时用已验证的成套备份恢复，禁止旧程序直接写入新库。
- **维护者与 QA**　审核第三方许可、真实 Chrome 与桌面交互、扩展独立运行、拒绝授权、断连对账、正反向迁移、临时参考卡隐私、用户数据保留和模拟升级回滚。用真实证据区分“能生成包”“能安装运行”“可对外发布”。
