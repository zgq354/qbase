# Delta: Daemon 声明式托盘快捷启动菜单与薄壳零业务逻辑透传

- **Status**: Active
- **Target Spec**: [../runtime-and-ipc.md](../runtime-and-ipc.md)（§2）、[../desktop-shell.md](../desktop-shell.md)（§3）

## ADDED

1. **Daemon 声明式托盘菜单模块（`packages/runtime-node/src/tray-menu.ts`、`connectors/obsidian.ts`）**：
   - 定义通用声明式菜单树契约 `TrayMenuNode`（`header` / `separator` / `action` / `submenu`）与 `TrayMenuSnapshot`（`{ version: 1, revision, items }`）。
   - 新增 `detectObsidianVaultsBatch`：单次构建仅读取并校验一次 `obsidian.json`，按 `dev`/`ino` 批量匹配全部候选仓。
   - 新增 `TrayMenuController`：
     - 最多展示 20 仓，复用 30 秒内存缓存的 `IntegrationsStatus`（在 `skill/install` 或 `registry.changed` 时失效）；
     - 自适应层级：0 仓返回空列表；1 仓顶层平铺（标题、已关联 Obsidian、按三档优先级排序的 `open_vault` AI 应用、可选「新建 AI 对话」子菜单、系统文件管理器）；2+ 仓顶层平铺活跃仓并将余仓收拢进「其他知识库」子菜单（最大嵌套深度 3）；
     - 不透明 `action_id`（`act_<16hex>`）基于 `[instanceId, vaultKey, target, mode ?? "default"]` 计算稳定哈希，确保菜单未变时 `revision` 稳定且不泄漏路径或 `vaultId`；真实映射保存在 Daemon 内存动作表（保留当前 + 上一版共 2 份快照映射，每版上限 256 项）。
2. **私有 IPC 扩展与活跃仓同步（`packages/runtime-node/src/daemon.ts`、`loopback-http.ts`）**：
   - `health.capabilities` 新增 `"tray.menu"` 与 `"tray.action"`；
   - 私有 IPC 新增 `op: "tray.menu"` 与 `op: "tray.action"`，均强制校验 IPC `token`、完整四元组身份及 `!draining`；
   - `tray.action` 查内存动作表并经既有 `resolveRegisteredVaultStrict` + `runVaultOpen` 执行，成功后更新 `lastActiveVaultKey` 并令菜单缓存失效，未命中返 `NOT_FOUND` 且不泄漏绝对路径或堆栈；
   - Loopback HTTP 单仓路由（`/v1/vaults/:vk/...`）同步更新内存 `lastActiveVaultKey`，`skill/install` 与 `registry.changed` 同步令集成缓存失效。
3. **Rust 薄托盘壳通用渲染与纵深护栏（`packages/shell-tauri/src/tray_menu.rs`、`daemon.rs`、`desktop.rs`）**：
   - `tray_menu.rs` 严格解析 `{ version: 1, revision, items }`，执行纵深护栏（`MAX_MENU_DEPTH = 3`、`MAX_MENU_NODES = 128`、`MAX_LABEL_CHARS = 120`、控制字符清洗、多余分隔线折叠），为动态项分配独立前缀 `dyn:<idx>` 并永远在底部附加固定中文底座项（`打开 qbase`、`设置…`、开发态 `在浏览器中打开`、`服务 · <status>`、`退出`）；
   - `daemon.rs` 新增 `supports_tray_menu()`、`tray_menu()` 与 `tray_action(action_id)`；
   - `desktop.rs` 在后台按 `revision` 差量异步刷新菜单（Boot、关窗、动作完成及 ~15 秒巡检），严格遵守更新礼让与显式停服不复活红线；点击 `dyn:` 项在后台执行，失败仅更新状态行提示不强弹主窗；旧版服务或停服/排空时静默回退纯底座菜单。

## Non-Goals

- 不在 Rust 托盘壳中解析 `registry.yaml`、识别外部应用或硬编码 URI Scheme。
- 不因托盘菜单刷新提前触发 `http.ensure`（保持 0 TCP 端口轻量化）。
- 不修改 `@qbase/core` 既有协议枚举或破坏旧版服务/旧版壳的向后兼容。

## Verification Scenarios

1. **Daemon 菜单构建与安全边界（`packages/runtime-node/src/tray-menu.test.ts`）**：
   - 覆盖 0/1/2+ 仓自适应层级与 20 仓截断、三档 AI 优先级排序、活跃仓晋升（`tray.action` 与 Loopback HTTP 双路径）、单次 `obsidian.json` 读取、30 秒缓存与失效、不透明 `action_id`、刷新竞态上一版动作表容错、非法/未知 `action_id` 拒绝、四元组身份与 `draining` 拒绝。
2. **Rust 解析护栏与真实 Daemon IPC 联调（`packages/shell-tauri/src/tray_menu.rs`、`daemon.rs`、`smoke.mjs`）**：
   - 覆盖深度 > 3 截断、节点 > 128 上限、控制字符/超长/空标签清理、首尾/连续分隔线折叠、内置 ID 碰撞免疫、中文底座文案、旧版 Daemon 能力缺失降级，以及 `smoke.mjs` 中 0 TCP 端口下真实 Node Daemon 的 `tray.menu` + `tray.action` 端到端联调。
3. **Spec 洁净与站点同步（`spec-hygiene.test.ts`）**：
   - `node scripts/sync-site.mjs` 同步 `site/spec/` 与 `site/manifest.json`，通过单行长度、零内部代号与相对链接校验。
