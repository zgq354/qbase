# Delta: WorkBuddy 可插拔 Connector、概览 AI Split Button 与应用接入通用直开

- **Status**: Implemented
- **Target Spec**: [../runtime-and-ipc.md](../runtime-and-ipc.md)（§4.2、§8）、[../ui-principles.md](../ui-principles.md)

## ADDED

1. **协议层向后兼容扩展与 `openVault` 模式（`packages/core/src/daemon-protocol.ts`）**：
   - `@qbase/core` 保持零宿主依赖；`ExternalAppConnectorCapability` 严格维持原有 4 个稳定枚举值（`"open_vault" | "install_skill" | "copy_launch_command" | "copy_starter_prompt"`），确保老版客户端 `decodeIntegrationsStatus` 100% 兼容。
   - 在 `ExternalAppConnectorStatus` 上新增可选布尔字段 `supportsNewChat?: boolean`；新增 `VaultOpenTarget = "folder" | "obsidian" | "codex" | "workbuddy"` 与 `VaultOpenMode = "default" | "new"`。

2. **独立 WorkBuddy Connector（`packages/runtime-node/src/connectors/workbuddy.ts`）**：
   - 从 `skill-clients.ts` 独立成专属 `AppConnector` 并在 `registry.ts` 注册。
   - **零联网安装探测**：
     - macOS：扫描 `["/Applications/WorkBuddy.app", "~/Applications/WorkBuddy.app"]`，复用 `inspectMacOsAppBundle` 校验精确 `CFBundleIdentifier === "com.tencent.workbuddy.mac"`，唤起前对非 `/Applications/` 路径追加离线 `/usr/bin/codesign -dv` 元数据核验；
     - Windows：扫描 `%LOCALAPPDATA%\Programs\WorkBuddy\WorkBuddy.exe` 与 `%LOCALAPPDATA%\WorkBuddy\WorkBuddy.exe`（经 `isUnsafeRemoteOrRelativePath` + `rejectLinks` + `lstat` 普通文件校验，零联网零 `PATH`）；
     - Linux：返回 `installed: false`。
   - **能力声明**：探测到桌面应用时声明 `"open_vault"`、`"copy_starter_prompt"` 与 `supportsNewChat: true`；仅当客户端已检测到或已安装 Skill 且未命中外部软链时声明 `"install_skill"`。
   - **只读历史会话匹配（`findLatestWorkBuddySessionForVault`）**：
     - 校验主库不超过 256 MiB，且 `workbuddy.db` 及若存在的 `-wal` / `-shm` 辅助文件均经 `rejectLinks` + `lstat` 核验为非软链普通文件；使用 Node 24 内置 `node:sqlite` 以 `{ readOnly: true }` 只读连接查询（不执行应用层写入，不可写/锁定 WAL 环境下优雅降级为新开对话）；
     - SQL 层加类型与长度约束（`typeof(id)='text' AND length(id)<=128 AND typeof(cwd)='text' AND length(cwd)<=4096`），先按严格 `updated_at DESC` 有界扫描最近 200 条未删除会话（逐字符相等即时命中，其余在 50 次 `lstat` 预算内仅按有效 inode `dev`/`ino` 一致命中，确保更新的等价路径会话胜出较旧的精确路径会话且绝不跨仓误命中），未命中再以 `cwd = ? LIMIT 1` 精确查询兜底；
     - 校验 `sessionId` 符合 `/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/`，且绝不向前端 DTO 暴露 `sessionId`；缺失、损坏、缺表或锁库异常静默降级为 `null`。
   - **Deep Link 防劫持唤起与 TOCTOU 收口**：
     - 在查库与构造 URI 完成后、紧邻启动器调用前执行 `reverifyVaultDirectory`（`dev`/`ino` 防 TOCTOU）；
     - 默认（`mode !== "new"` 且命中近期会话）唤起 `workbuddy://chat/<encodedSessionId>` 直接续聊；新建或无历史会话唤起 `workbuddy://task?action=start&cwd=<encodedVaultRoot>&prompt=<encodedStarterPrompt>&skills=qbase-vault&promptAnimation=none`（预填输入框，不自动发送）；
     - 严格校验 URI 仅匹配 `workbuddy://chat/<validSessionId>` 或 `workbuddy://task?action=start&...`、禁止控制字符与原始双引号 `"`、长度上限 4096 字符；macOS 经 `/usr/bin/open -a <verifiedBundle> <uri>`、Windows 直接经 `<verifiedExe> <uri>`（`shell: false`）绑定已验证应用本体唤起。

3. **前端概览顶部去重与 AI Split Button（`packages/ui`）**：
   - `integrations-helpers.ts` 收拢 `PREFERRED_AI_LAUNCHER_STORAGE_KEY`、`resolveOverviewAiLaunchers`、`hasCopyLaunchCommandCapability`、`AI_STARTER_PROMPT` 与 `buildCodexTerminalCommand`（Windows PowerShell 安全转义 ASCII/Unicode 弯单引号并附 `-ErrorAction Stop; if ($?) { codex }`）。
   - `app-store.ts` 共享 `preferredAiLauncher` 状态并在 `openVault` 成功后才持久化；`invalidateAllOperational` 纳入 `integrationsStatus`。
   - 概览顶部 `.accumulation-actions` 移除重复的「访达打开 / 打开文件夹」按钮（目录链接升级 Tooltip），保留 `Obsidian 打开` 快捷按钮，并新增复用 `useIntegrationsStatusQuery` 缓存的 AI 助手 Split Button（有可直开桌面 AI 时为 `{label} 打开 | ▾`；首次加载中或本机未安装任何 AI 助手时渲染置灰 `AI 助手打开` 按钮并附 Tooltip；仅装有 CLI 助手或探测出错时降级为可点击 `AI 协作 ▾` 下拉按钮；含完整 WAI-ARIA 键盘导航、`aria-controls` / `id`、错误可见重试提示与零运行时 `<style>` 注入）。
   - 应用接入页将 `open_vault` / `supportsNewChat` 升级为 AI 助手列表通用行内动作；未检测到本机安装的客户端不声明 `install_skill` 且不展示安装/复制命令按钮；移除底部的终端与开场提示词子卡片（收敛至概览下拉菜单）。

## MODIFIED

1. **`POST /v1/vaults/:vk/open` 与 IPC `vault.open`（`vault-summary.ts` / `loopback-http.ts` / `daemon.ts` / `http-business.ts`）**：
   - 共用 `parseVaultOpenArgs`，白名单扩展至 `folder | obsidian | codex | workbuddy`，仅接受 `{}` 或 `{ target, mode? }`，严格拒绝未知键、非法 `mode` 或非 `workbuddy` target 携带 `mode`（HTTP 返回 `400 BAD_REQUEST`）；
   - `WorkBuddyAppNotInstalledError` 映射为 `409 CONFLICT`。
2. **`docs/spec/runtime-and-ipc.md`（§4.2、§8）**：同步更新路由表与 WorkBuddy Connector 契约。

## Non-Goals

- 不向 WorkBuddy 自动发送消息（仅预填输入框），不对 `~/.workbuddy/workbuddy.db` 执行应用层写入。
- 不在前端 DTO 或页面中暴露 WorkBuddy 内部 `sessionId`。

## Verification Scenarios

1. **WorkBuddy Connector、安全边界与只读 SQLite（`packages/runtime-node/src/connectors.test.ts`）**：
   - macOS `open -a <verifiedBundle> <uri>` 与 Windows `<verifiedExe> <uri>` 绑定验证；查库期间替换仓目录触发 TOCTOU 拒绝且启动器调用为 0；WAL/SHM 软链与超限主库安全降级；大小写敏感目录与末尾反斜杠目录不误命中；HTTP/IPC 共享 `parseVaultOpenArgs` 校验；所有 `runInit` 测试隔离 `QBASE_DATA_HOME`。
2. **跨版本旧客户端解码器兼容与前端契约（`packages/ui/test/`）**：
   - 固化老版 `main` `decodeIntegrationsStatus` 规则验证带 `supportsNewChat: true` 的新响应 100% 兼容；`resolveOverviewAiLaunchers` 排序与偏好回退；PowerShell 弯单引号与 `-ErrorAction Stop` 校验；Split Button WAI-ARIA 键盘与错误提示；Preview Mock 参数校验顺序与 CSP 零 `<style>` 验证。
