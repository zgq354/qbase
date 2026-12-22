# Delta: 外部应用可插拔 Connector 适配层与能力驱动渲染

- **Status**: Accepted
- **Target Spec**: `docs/spec/protocol-v0.md` (§8)

> 规范去向：原 `protocol-v0.md` §8 已按主体拆分，本变更对应现行权威规范见 [../runtime-and-ipc.md](../runtime-and-ipc.md)。

## ADDED

1. **协议层 Expand-and-Contract 扩展（`packages/core/src/daemon-protocol.ts`）**：
   - `@qbase/core` 保持零宿主依赖；保留 `IntegrationsStatus` 既有字段（`clients`、`codexApp`、`obsidian`）与 `VaultSummary` 100% 向后兼容。
   - 增量新增可选字段 `connectors?: ExternalAppConnectorStatus[]`（包含 `id`、`kind`、`label`、`detected`、`state`、`capabilities` 及可选 `guidance` / `detail`），以及 `IntegrationClientStatus.linkedExternal?: boolean`。
   - `decodeIntegrationsStatus` 对旧版服务省略 `connectors` / `linkedExternal` 放行，存在时严格校验所有枚举与字段类型。

2. **后端可插拔 `AppConnector` 适配层与共享安全原语（`packages/runtime-node/src/connectors/`）**：
   - `types.ts`、`primitives.ts`、`registry.ts`、`folder.ts`、`obsidian.ts`、`codex.ts`、`skill-clients.ts` 独立拆分，无循环依赖与 barrel 导出。
   - **固定仓根与 TOCTOU 防护**：`verifyVaultDirectory` 校验 `pinnedRoot` 一致性并记录仓根 `dev`/`ino`；所有外部唤起（`folder`、`obsidian`、`codex`）在触发启动器前的最后一步执行 `reverifyVaultDirectory`，二次校验非软链、`realpath` 及 `dev`/`ino` 一致性。
   - **固定绝对系统可执行路径与无 Shell 约束**：`spawnDetachedFixed` 入口断言 `cmd` 必须为本地绝对路径并强制 `shell: false`；macOS 固定 `/usr/bin/open`、`/usr/bin/plutil`、`/usr/bin/codesign`；Windows 严格校验 `SystemRoot`（仅允许本地盘符绝对路径，拒绝 UNC、设备前缀与 `..`）后固定 `%SystemRoot%\explorer.exe` 与 `%SystemRoot%\System32\rundll32.exe`；Linux 固定 `/usr/bin/xdg-open`。
   - **macOS `.app` Bundle 强校验与 Codex 实机唤起策略**：
     - 按序扫描 `["/Applications/Codex.app", "~/Applications/Codex.app", "/Applications/ChatGPT.app", "~/Applications/ChatGPT.app"]`。
     - 对 `.app`、`Contents/Info.plist`、`Contents/MacOS` 与可执行文件全链 `rejectLinks` + `lstat`，经 `/usr/bin/plutil -extract <key> raw -- <plist>`（仅剥离末尾换行、不 `.trim()`，兼容 XML 与二进制 `bplist00`）核对精确 `CFBundleIdentifier === "com.openai.codex"`（拒绝 `com.openai.chat`）及 `Contents/MacOS/<CFBundleExecutable>`。
     - 对用户可写路径（非 `/Applications/` 开头）的 bundle，在唤起前追加离线 `/usr/bin/codesign -dv -- <bundlePath>` 元数据核验（验证 `Identifier` 与非空 `TeamIdentifier`，禁止触发 OCSP 的 `--verify`）。
     - 内置 CLI 按序优先校验 `Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`、其次 `Contents/Resources/codex-cli/bin/codex`（全链 `rejectLinks` + `lstat` + `X_OK` + `realpath` 归属 bundle 内），以 `["app", "--", vaultPath]` 拉起；缺失时回退 `/usr/bin/open -a <verifiedBundle> <vaultPath>`。
     - Windows / Linux 不声明 `open_vault` 能力，仅保留 `install_skill`、`copy_launch_command`、`copy_starter_prompt`。
   - **Obsidian 安全口径统一与文件上限**：
     - `detectObsidianVault` 与 `listLocalObsidianVaults` 共享候选路径校验（拒绝相对路径、UNC、软链与非规范路径）与 `obsidian.json` 非软链校验；限制 `obsidian.json` 读取上限 2 MiB、最多扫描 512 条记录，绝不向前端暴露内部 `vaultId`。
   - **Skill 安装 TOCTOU 收口与 `linked_external` 短路**：
     - `probeSkillClient` 命中软链路径链时立即短路返回 `linked_external`，不跟读外部 `SKILL.md`；权限异常降级为 `unknown` 且不声明 `install_skill`；限制 `SKILL.md` 读取上限 256 KiB。
     - `distribution.ts` 的 `installSkill()` 在 `mkdir` 前与 `replaceFile` 前两次复验目标路径链 `rejectLinks`，关闭下载间隙的软链替换窗口。
   - **单次探测与故障/超时隔离**：
     - `ConnectorRegistry.probeAllDetailed()` 为每个 connector 提供独立异常捕获与超时（默认 3000ms，超时/异常降级为 `state: "unknown"`），`getIntegrationsStatus` 单次探测并同步投影旧字段与 `connectors`，单适配器损坏或挂起不阻塞 `/v1/integrations/status`。

3. **前端能力驱动渲染与入口去重（`packages/ui`）**：
   - `IntegrationsModule.tsx` 严格区分新服务（`connectors !== undefined`，即便为空数组）与旧版服务（`connectors === undefined` 回退旧字段）；按 `capabilities` 驱动渲染外部应用动作。
   - 移除「Obsidian 协作」与「开放目录与命令行」中重复的打开文件夹按钮；Windows 终端启动命令采用安全转义的 PowerShell 语法 `Set-Location -LiteralPath '...'; codex`。
   - `linked_external` 态统一使用白话文案（「由其他目录管理」/「其他目录管理」），不展示「复制命令」按钮且后端 `guidance` 不下发 `install` 命令。

## MODIFIED

1. **`docs/spec/protocol-v0.md` §8**：补充外部应用 `AppConnector` 边界、安全原语、TOCTOU 防护、macOS `plutil` + `CodexCLI.app` / `ChatGPT.app` / `Codex.app` 唤起策略及 `GET /v1/integrations/status` 的 `connectors` Expand-and-Contract 契约。
2. **`packages/runtime-node/src/vault-summary.ts` & `integrations.ts`**：收敛为薄门面，保持所有对外导出与测试 hooks 兼容。

## Non-Goals

- Windows MSIX 包（`OpenAI.Codex`）暂不声明桌面端 `open_vault` 能力，继续通过 Skill 安装与 PowerShell 启动命令/首聊提示词协作。
- 不暴露自定义可执行路径或客户端传入路径给 `POST /v1/vaults/:vk/open`。

## Verification Scenarios

1. **安全原语与 TOCTOU（`packages/runtime-node/src/connectors.test.ts`）**：
   - `pinnedRoot` 不一致拒绝、`reverifyVaultDirectory` 目录替换拦截、Windows 非法 `SystemRoot` 与裸命令拒绝、`obsidian.json` 软链与 UNC 拒绝、文件大小与条目上限截断、`installSkill` 软链路径拒绝。
2. **macOS Codex 探测与唤起（`connectors.test.ts`）**：
   - `ChatGPT.app`（XML + binary `bplist00`）、拒绝 `com.openai.chat` 与带空白 spoofed `CFBundleIdentifier`、`Codex.app` 优先、`CodexCLI.app/Contents/MacOS/codex` 优先于 `bin/codex` 并传递 `["app", "--", vaultPath]`、回退 `/usr/bin/open -a`、非 `/Applications/` 离线 `codesign -dv` 元数据校验、macOS CI 真实 `/usr/bin/plutil` 集成测试。
3. **单次探测与故障/超时隔离（`connectors.test.ts` & `onboarding-integrations.test.ts`）**：
   - 单 connector 抛错或超时时 `/v1/integrations/status` 仍返回 HTTP 200 且仅故障项降级为 `state: "unknown"`。
4. **前端契约与 Preview Mock（`packages/ui/test/`）**：
   - `onboarding-integrations.test.mjs`、`preview-fixture.test.mjs`、`pnpm verify`、`bundle.mjs --verify` 与 `pnpm ui:preview:build` 全量通过。
