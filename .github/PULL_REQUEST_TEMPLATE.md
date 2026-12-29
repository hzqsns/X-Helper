## 1. 关联 Issue

- Closes #<!-- 填写关联的 Issue 编号；如无对应 Issue 请简述任务背景 -->

## 2. 修改内容

- 
- 

## 3. 修改原因

<!-- 说明为什么采用当前实现方案，如关联 docs/planning/DECISIONS.md 中的 ADR 或契约约定请一并注明 -->

## 4. 测试情况

> 请如实勾选本次**实际跑通**的验证项，明确区分「离线/合成环境自动化验证」与「真实浏览器/真机验证」：

- [ ] `pnpm check`（`check:arch` → `typecheck` → `lint` → `build:desktop` → `test` → `build`）通过

<!-- 以下五项单独运行。请按改动范围勾选，注明未运行的相关测试及原因。 -->

- [ ] `pnpm test:extension`（一次性离线 Chrome Profile 扩展 E2E）通过
- [ ] `pnpm test:idb`（Chrome IndexedDB 存储契约与升级回滚）通过
- [ ] `pnpm test:desktop`（Electron 三窗沙盒 E2E）通过
- [ ] `pnpm test:shared-core`（Electron SQLite Worker + Native Host 闭环 E2E）通过
- [ ] `pnpm test:linked`（隔离 Chrome、Native Host 与 Electron 自动配对、双向迁移、媒体续传和断连）通过
- [ ] 真实环境手动验证（请注明系统平台与具体验证范围，未验证请写“本次未在真机/实站验证”）：

## 5. UI 截图（如涉及界面或交互改动）

<!-- 如修改了 Popup、搜索浮窗 PaletteWindow、临时参考卡 ReferenceWindow 或工作台 WorkbenchWindow，请附上明/暗主题截图；无 UI 变更填“无” -->

## 6. 数据库或通信协议变更

<!-- 说明是否修改了 packages/contracts/storage.ts、router.ts、apps/desktop/src/ipc/registry.ts、Native Messaging 帧格式或 SQLite 迁移表。如无变更填“无”；如有变更请说明正反向兼容性 -->

## 7. 隐私和数据安全影响

- **新增扩展或系统权限**：<!-- 无 / 具体权限名及最小化理由 -->
- **本地落盘与权威存储影响**：<!-- 确认未违反单分区单一权威、未向已封存 IndexedDB 静默回写、临时参考卡未落盘 -->
- **脱敏自检**：已确认代码、测试与文档中不含个人真实账号、Cookie/Token 或开发者本机绝对路径。

## 8. 已知风险与后续待办

- 

## 9. Review 检查清单

- [ ] 未混入与本分支任务无关的重构、格式化或本地个人资料
- [ ] 遵守 `eslint.config.mjs` 分层约束（Renderer 未直接访问数据库或写入存储，业务模块间无跨模块直导）
- [ ] 若触及 `packages/contracts/`、`router.ts`、`apps/desktop/src/ipc/registry.ts`、数据库迁移或 `package.json`，已提醒同伴共同评审

- [ ] 单独确认 `pnpm check:arch`、镜像测试归属和构建产物隔离。
- [ ] 涉及 [Schema](../packages/data-service/engine/schema/index.ts) 或迁移时，已说明正反向兼容、权限、失效回执、隐私设置、恢复出口及 `pnpm test:idb`、`pnpm test:linked` 的实测结果。
