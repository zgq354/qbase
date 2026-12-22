# Delta: WorkBuddy 可插拔 Connector、概览 AI Split Button 与应用接入通用直开

- **Status**: Draft
- **Target Spec**: [../runtime-and-ipc.md](../runtime-and-ipc.md)（§4.2、§8）、[../ui-principles.md](../ui-principles.md)

## ADDED

1. **协议层能力增量与 `openVault` 模式（`packages/core/src/daemon-protocol.ts`）**：
   - `@qbase/core` 保持零宿主依赖；`ExternalAppConnectorCapability` 增量加入 `"new_chat"`，decoder 严格校验白名单且保持对老客户端兼容。
   - 新增 `VaultOpenTarget = "folder" | "obsidian" | "codex" | "workbuddy"` 与 `VaultOpenMode = "default" | "new"`。

2. **独立 WorkBuddy Connector（`packages/runtime-node/src/connectors/workbuddy.ts`）**：
   - 从 `skill-clients.ts` 独立成专属 `AppConnector` 并在 `registry.ts` 注册。
   - **零联网安装探测**：
     - macOS：扫描 `["/Applications/WorkBuddy.app", "~/Applications/WorkBuddy.app"]`，复用 `inspectMacOsAppBundle` 校验精确 `CFBundleIdentifier === "com.tencent.workbuddy.mac"`，唤起前对非 `/Applications/` 路径追加离线 `/usr/bin/codesign -dv` 元数据核验；
     - Windows：扫描 `%LOCALAPPDATA%\Programs\WorkBuddy\WorkBuddy.exe` 与 `%LOCALAPPDATA%\WorkBuddy\WorkBuddy.exe`（经 `isUnsafeRemoteOrRelativePath` + `rejectLinks` + `lstat` 普通文件校验，零联网零 `PATH`）；
     - Linux：返回 `installed: false`。
   - **能力声明**：探测到桌面应用时声明 `"open_vault"`、`"new_chat"`、`"copy_starter_prompt"`，未命中外部软链时含 `"install_skill"`。
   - **只读历史会话匹配（`findLatestWorkBuddySessionForVault`）**：
     - 使用 Node 24 内置 `node:sqlite` 的 `DatabaseSync(dbPath, { readOnly: true })` 只读读取 `~/.workbuddy/workbuddy.db`（先执行 `rejectLinks` + `lstat` 普通文件校验，绝不创建/写入文件或 WAL）；
     - 有界查询最近 200 条未删除会话（`deleted_at IS NULL OR deleted_at <= 0` 按 `updated_at DESC LIMIT 200`），按 `normalizeComparePath` 与本地非软链 `dev`/`ino` 匹配当前规范仓根；
     - 校验 `sessionId` 符合 `/^[A-Za-z0-9._-]{1,128}$/`，且绝不向前端 DTO 暴露 `sessionId`；缺失、损坏、缺表或锁库异常静默降级为 `null`。
   - **Deep Link 唤起**：
     - 唤起前执行 `reverifyVaultDirectory`（`dev`/`ino` 防 TOCTOU）与二次安装核验；
     - 默认（`mode !== "new"` 且命中近期会话）唤起 `workbuddy://chat/<encodedSessionId>` 直接续聊；
     - 新建（`mode === "new"`）或无历史会话唤起 `workbuddy://task?action=start&cwd=<encodedVaultRoot>&prompt=<encodedStarterPrompt>&skills=qbase-vault&promptAnimation=none`（预填输入框，不自动发送）；
     - 统一校验 `workbuddy://` 前缀、无控制字符/空字节与长度上限（4096 字符），经固定绝对路径无 shell 启动器拉起（macOS `/usr/bin/open`、Windows 校验 `SystemRoot` 后 `%SystemRoot%\System32\rundll32.exe url.dll,FileProtocolHandler <uri>`）。

3. **前端概览顶部去重与 AI Split Button（`packages/ui`）**：
   - `integrations-helpers.ts` 收拢 `PREFERRED_AI_LAUNCHER_STORAGE_KEY`、`resolveOverviewAiLaunchers`、`AI_STARTER_PROMPT` 与 `buildCodexTerminalCommand`。
   - 概览顶部 `.accumulation-actions` 移除重复的「访达打开 / 打开文件夹」按钮（目录链接 `个人知识库 ↗` 升级 Tooltip 为「在访达中打开 / 在资源管理器中打开 / 打开文件夹」），保留 `Obsidian` 快捷按钮，并新增复用 `useIntegrationsStatusQuery` 缓存的 AI 助手 Split Button（`[ <常用助手> | ▾ ]` / 降级 `AI 协作 ▾`），下拉菜单支持所有可直开助手打开、支持 `new_chat` 的助手新建对话、复制终端命令、复制首次对话提示词与跳转应用接入，支持点击外部与 `Escape` 关闭且零运行时 `<style>` 注入。
   - 应用接入页将 `open_vault` 升级为 AI 助手列表通用行内动作，底部收敛为通用的「终端与开场提示词」辅助卡。

## MODIFIED

1. **`POST /v1/vaults/:vk/open`（`loopback-http.ts` / `daemon.ts` / `vault-summary.ts` / `http-business.ts`）**：
   - 白名单扩展至 `folder | obsidian | codex | workbuddy`，仅接受 `{}` 或 `{ target, mode? }`，严格拒绝未知键、非法 `mode` 或非 `workbuddy` target 携带 `mode`（`400 BAD_REQUEST`）；
   - `WorkBuddyAppNotInstalledError` 映射为 `409 CONFLICT`。
2. **`docs/spec/runtime-and-ipc.md`（§4.2、§8）**：同步更新路由表与 WorkBuddy Connector 契约。

## Non-Goals

- 不向 WorkBuddy 自动发送消息（仅预填输入框），不修改或写入 `~/.workbuddy/workbuddy.db`。
- 不在前端 DTO 或页面中暴露 WorkBuddy 内部 `sessionId`。

## Verification Scenarios

1. **WorkBuddy Connector 与只读 SQLite（`packages/runtime-node/src/connectors.test.ts`）**：
   - macOS `WorkBuddy.app` 与 Windows `WorkBuddy.exe` 探测、错误 Bundle / 软链拒绝、非 `/Applications/` 离线 codesign 校验；
   - 真实 `node:sqlite` 只读临时 `workbuddy.db` 续聊匹配（过滤 `deleted_at > 0`、取最新 `updated_at`、绝不泄露 `sessionId`）、`mode: "new"` 或无历史会话回退 `workbuddy://task?action=start&cwd=...&skills=qbase-vault`、损坏/缺失 DB 降级、TOCTOU 复验与 HTTP `POST /v1/vaults/:vk/open` 参数白名单校验。
2. **前端契约与 Preview Mock（`packages/ui/test/`）**：
   - `resolveOverviewAiLaunchers` 排序、偏好记忆与失效回退；概览去掉重复 `访达打开` 并保留目录直开 + AI Split Button；应用接入页通用行内直开；Preview Mock（macOS/Windows）与 CSP 零 `<style>` 验证。
