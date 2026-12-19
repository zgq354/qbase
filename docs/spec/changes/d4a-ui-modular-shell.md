# Delta: D4a 模块化 Web UI、双窗口托盘壳与备份/更新只读契约

- **Status**: Proposed & implemented (pending PR review)
- **Target Spec**: `docs/spec/protocol-v0.md` (§8)

## ADDED

1. **只读更新检查端点（`GET /v1/update/check`）**：
   - 需已认证 Bearer 会话（`read` 与 `read_write` 均可调用），遵循既有 `Host` / `Origin` 白名单边界。
   - 按需动态调用 `checkUpdates()` 返回脱敏检查结果：`{ version, available, channel, needsUpdate, outdatedSkills }`；异常时返回白名单错误码 `EXEC_FAILED`。不在此端点执行自更新写操作。
2. **受控备份目录打开端点（`POST /v1/vaults/:vk/backup/open`）**：
   - 必须持有 `read_write` 会话，请求体仅接受单个字段 `{ targetName: string }`（拒绝多余字段、空串或含 `\0`；不接受客户端传入任意文件系统路径）。
   - 服务端从该已核验仓库自身的 `.qbase/local/backup.yaml` 解析目标目录，校验本地绝对路径与非 symlink 真实目录（`pinnedRoot` 下附带 `rejectLinks` 祖先检查），唤起系统文件管理器（macOS `open`、Windows `explorer.exe`、Linux `xdg-open`）并等待启动结果，启动失败或非零退出（Windows `explorer.exe` 例外）向上报错，防止 UI 误报成功。
3. **备份列表只读统计与路径展示字段（`backup.list` / `GET /v1/vaults/:vk/backups`）**：
   - 向后兼容扩展可选字段：`displayPath`（家目录前缀折叠为 `~`）、`isDefault` 与 `stats`（`{ initialized, truncated?, totalBytes, repoBytes, blobBytes, blobCount, snapshotCount, noteFileCount, lastBackupAt }`）。
   - 统计前对 `targetPath`、`repo.git`、`repo.git/HEAD` 与 `blobsDir` 校验相对路径合法性与祖先 symlink（`pinnedRoot` 下同步走 `checkDerived`），越界或遇链接直接省略 `stats`。
   - 目录遍历保持 `50,000` 条上限；触达上限时显式返回 `truncated: true` 并将被截断的容量/素材计数/最近备份时间置为 `null`，不把部分合计冒充精确总数。
   - `noteFileCount` 排除所有含 `.` 开头路径段的仓内元数据（如 `.gitignore`、`.qbase/*`）及 `assets/blobs/*`，仅统计真实工作区文档。
4. **单入口多 Chunk 异步分包与体积预算门禁（`packages/ui/bundle.mjs`）**：
   - 保持 `ui-manifest.json`（`schema_version: 1`、`entry: "index.html"`）与 Daemon `StaticUi` 完全兼容。
   - 升级 `bundle.mjs` 按依赖拓扑自底向上计算 SHA-256 重命名并重写父 JS / `index.html` 引用，执行从 `index.html` 出发的闭合依赖图可达性校验（零孤立文件、零悬空引用、零循环依赖），并设硬预算门禁：初始同步 JS ≤ `260 KB`，全量 `dist/` ≤ `512 KB`。

## MODIFIED

1. **双窗口管理与 Surface 分发（`protocol-v0.md` §8「会话与窗口」）**：
   - Tauri 托盘壳拆为 `main` 与 `settings` 两个命名业务窗槽位（外加低频 `aux` 引导/等待窗），每扇业务窗独立申请并保存内存会话，关窗时销毁对应 WebView 并经绑定实例私有 IPC `http.revoke_session` 注销该窗会话；macOS 仅在全部窗口关闭时切回 `Accessory`。
   - `window.qbaseSession` 在 `modern` 模式下附加只读 `surface: "main" | "settings"`；托盘菜单补充 `Settings…`。
   - `main` 窗口的 `on_new_window` 精确拦截与当前会话同源的 `<origin>/#surface=settings` 以打开独立设置窗，并始终返回 `NewWindowResponse::Deny`（不新增业务 `tauri::command`，不放宽 CSP 或暴露 `remote` capability）。
   - 任意窗口关闭（含 `Aux` 与 `Main`/`Settings` 业务窗）均取消 `Gate` 以即时中断进行中的 `connect()` 重连循环；worker 循环对已入队的 `Close` / `Quit` / `Remote` 事件豁免 generation 过滤，避免连续关多窗时丢弃前一个关窗请求。
2. **页面侧非破坏性会话失效与浏览器 Surface 调试（`protocol-v0.md` §8「浏览器引导与权限」「会话与窗口」）**：
   - 页面挂载后若发生会话失效、实例变化或排空：前端保留当前已挂载视图为只读状态、在顶栏下方展示温和状态条，并立即停止 `focus` 监听、SSE 订阅、待触发防抖与写提交，不再抹空整页丢失用户正在查阅的内容或未保存备注；桌面壳仍按既有有界重连机制在 Daemon 恢复后以新会话接管窗口。仅在首次 `connect()` 挂载前失败时渲染轻量空态页。
   - 浏览器调试模式（`qbase ui`）消费 `#ticket` 后立即用 `history.replaceState` 抹除一次性票据，同时保留并响应 `#/settings` 与 `#/`，支持在普通浏览器下调试两种 Surface。

## REMOVED

无。不破坏既有 CLI 参数、D3a `ui-manifest.json` 格式或 D3b v1/v2 双清单分发契约。

## Verification Scenarios

1. **前端分包与 Surface 单测（`packages/ui/test/*.test.mjs`）**：
   - 验证多 chunk 拓扑重写与 `--verify` 通过，证伪孤立资产、悬空引用、循环依赖、超初始/总体积预算均被拒绝；
   - 验证浏览器模式抹除 `#ticket` 同时保留 `#/settings` 并响应 `hashchange`。
2. **后端统计、安全边界与打开器单测（`packages/runtime-node/src/{cli,loopback}.test.ts`）**：
   - 验证 `runBackupList` 返回完整 `stats`，`noteFileCount` 精确排除 `.gitignore` / `.qbase/*` / 隐藏元数据文件；
   - 验证遍历超限时返回 `truncated: true` 与 `null` 合计，不输出低估精确数；
   - 验证备份目录内含 `assets -> 外部目录` 软链或越界 `blobsDir` 时 `inspectBackupStats` 返回 `undefined`；
   - 验证 `launchDirectoryOpener` 在缺失打开器时 reject，`POST /v1/vaults/:vk/backup/open` 对非法参数返 `400`、只读会话返 `403`、未知目标返 `404`。
3. **壳单测与全平台 CI**：
   - `cargo test --no-default-features` 验证 `window.qbaseSession` 同时支持 `"main"` 与 `"settings"` 的 `surface` 注入及 legacy 兼容；
   - 全平台 `CI/verify`、`CI/shell-tauri`（macOS / Windows / Ubuntu）、`CI/migration` 与 `pnpm site:sync` 漂移检查全绿。
