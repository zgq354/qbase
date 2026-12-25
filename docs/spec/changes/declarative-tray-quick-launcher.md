# Delta: Daemon 声明式托盘快捷启动菜单与薄壳零业务逻辑透传

- **Status**: Active
- **Target Spec**: [../runtime-and-ipc.md](../runtime-and-ipc.md)（§2）、[../desktop-shell.md](../desktop-shell.md)（§3）

## ADDED

1. **Daemon 声明式托盘菜单模块（`packages/runtime-node/src/tray-menu.ts`、`connectors/obsidian.ts`）**：
   - 定义通用声明式菜单树契约 `TrayMenuNode`（`header` / `separator` / `action` / `submenu`，其中 `action` 使用 `id` 字段传递不透明标识）与 `TrayMenuSnapshot`（`{ version: 1, revision, items }`）。
   - 新增 `detectObsidianVaultsBatch`：单次构建仅读取并校验一次 `obsidian.json`，当两侧均具非零 `(dev, ino)` 时严格按同身份判定（与单仓 `detectObsidianVault` 语义 100% 一致，不回退大小写不敏感路径比对）。
   - 新增 `TrayMenuController`：
     - 仓候选按活跃仓与 `lastSeenAt` 排序后以有界批次做非软链、合法 `vaultKey` 去重、`realpath` 与 `.qbase/config.yaml` 普通文件校验，凑满 20 仓即止；
     - 统一节点预算 `MAX_TRAY_MENU_NODES = 256` 按整仓子树预算，绝不半途截断单个仓子菜单或丢掉文件夹打开项；
     - 批量 Obsidian 探测单次读 `obsidian.json`，外部应用整合探测另有 30 秒内存缓存（在 `skill/install` 或 `registry.changed` 时失效）；
     - 自适应层级：0 仓返回空列表；1 仓顶层平铺；2+ 仓顶层平铺活跃仓并将余仓收拢进「其他知识库」子菜单（最大嵌套深度 3）；
     - 不透明动作标识（`act_<16hex>`）基于 `[instanceId, vaultKey, vaultId, target, mode ?? "default"]` 计算稳定哈希，按 generation 原子发布（同 generation 并发构建复用 in-flight promise，过期构建丢弃不污染动作表），保留当前 + 上一版共 2 份快照映射（每版上限 256 项）。
2. **私有 IPC 扩展、排空追踪与活跃仓同步（`packages/runtime-node/src/daemon.ts`、`loopback-http.ts`）**：
   - `health.capabilities` 新增 `"tray.menu"` 与 `"tray.action"`；
   - 私有 IPC 新增 `op: "tray.menu"` 与 `op: "tray.action"`（请求载荷使用 `action_id` 字段，UTF-8 ≤ 64 字节、无控制字符），均强制校验 IPC `token`、完整四元组身份及 `!draining`；
   - `tray.action` 全程纳入 Daemon `inFlight` 排空追踪；查内存动作表后经 `resolveRegisteredVaultStrict` 复核 `vaultId` 一致性并在 `pinnedRoot.run` 上下文中调用 `runVaultOpen` 防止子仓消失时漂移至父仓；成功后更新 `lastActiveVaultKey` 并始终失效菜单缓存，未命中返 `NOT_FOUND` 且不泄漏绝对路径或堆栈；
   - Loopback HTTP 单仓路由（`/v1/vaults/:vk/...`）同步更新内存 `lastActiveVaultKey`，`skill/install` 与 `registry.changed` 同步令集成缓存失效。
3. **Rust 薄托盘壳通用渲染、分代隔离与 Windows UTF-8 管道修复（`packages/shell-tauri/src/shell/tray_menu.rs`、`daemon/client.rs`、`shell/mod.rs`、`platform/pipe.ps1`、`platform/transport.rs`）**：
   - `shell/tray_menu.rs` 严格解析 `{ version: 1, revision, items }`，执行纵深护栏（`MAX_MENU_DEPTH = 3`、`MAX_MENU_NODES = 256`、`MAX_LABEL_CHARS = 120`、ASCII 控制字符清洗、`enabled` 仅接受布尔或缺失、多余分隔线折叠、Windows/Linux `&` 转义为 `&&`），按单调渲染代次分配 `dyn:<gen>:<idx>` 并以 2 代 `ActionRegistry` 隔离防晚到旧点击误路由，底部固定附加中文底座项；
   - `daemon/client.rs` 新增 `supports_tray_menu()`、`tray_menu()` 与 `tray_action(action_id)`；
   - `shell/mod.rs` 杜绝持锁调用 Tauri API（`status()` 释放锁后经 `run_on_main_thread` 串行更新）、仅在 `set_menu` 成功且 `menu_apply_seq` 未过期时提交 `installed_revision`、集中更新礼让并把托盘刷新移出开窗关键路径；
   - `platform/pipe.ps1` 与 `platform/transport.rs` 修复 Windows 命名管道 UTF-8 字节读写（避免 ANSI/OEM 代码页破坏中文菜单）并并发读取 stdout 防止 >4KB 响应管道死锁。

## Non-Goals

- 不在 Rust 托盘壳中解析 `registry.yaml`、识别外部应用或硬编码 URI Scheme。
- 不因托盘菜单刷新提前触发 `http.ensure`（保持 0 TCP 端口轻量化）。
- 不修改 `@qbase/core` 既有协议枚举或破坏旧版服务/旧版壳的向后兼容。

## Verification Scenarios

1. **Daemon 菜单构建、安全边界与并发排空（`packages/runtime-node/src/tray-menu.test.ts`）**：
   - 覆盖 0/1/2+ 仓自适应层级、20 仓截断与 256 节点整仓预算、三档 AI 优先级、活跃仓晋升、嵌套仓删除子仓 config 经 `pinnedRoot` 拒漂移、同路径换 `vaultId` 拒旧 `action_id`、乱序并发失效不污染动作表、`shutdown` 等待在途 `tray.action`、软链仓过滤、大小写不同目录 `dev`/`ino` 批量探测不误判、UTF-8 字节上限与 `draining`/四元组拒绝。
2. **Rust 解析护栏与真实 Daemon IPC 联调（`packages/shell-tauri/src/shell/tray_menu.rs`、`daemon/client.rs`、`smoke.mjs`）**：
   - 覆盖深度 > 3 截断、节点 > 256 上限、控制字符/超长/空标签/非法 `enabled` 清理、多余分隔线折叠、`dyn:<gen>:<idx>` 分代与 2 代 `ActionRegistry`、`&` 转义、旧版 Daemon 降级，以及 `smoke.mjs` 中 0 TCP 端口（无 `http_origin`）下真实 Node Daemon 的中文「其他知识库」与未知 `action_id` 联调。
3. **Spec 洁净与站点同步（`spec-hygiene.test.ts`）**：
   - `node scripts/sync-site.mjs` 同步 `site/spec/` 与 `site/manifest.json`，通过单行 ≤ 600 字符、零内部代号与相对链接校验。
