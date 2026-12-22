# Delta: 零命令行知识库新建/接入引导与应用接入页

- **Status**: Proposed
- **Target Spec**: `docs/spec/protocol-v0.md` (§8)

## ADDED

1. **桌面壳窄 OS 原生目录选择命令与主窗信任门禁（`packages/shell-tauri`）**：
   - 保持零仓库业务 `tauri::command` 边界，仅新增单一窄 OS 宿主文件对话框命令 `pick_vault_directory`（返回规范化目录路径 `Option<String>`，取消返回 `None`）。
   - 通过 `build.rs` 显式命令清单与 `capabilities/main-directory-picker.json`（`local: false`、`remote: { urls: ["http://127.0.0.1:*/*"] }`、`windows: ["main-*"]`、`permissions: ["allow-pick-vault-directory"]`），叠加 Rust 侧 `MainTrust` 窗口信任门禁（校验活跃 `main-*` 标签、精确活跃会话 `<origin>/` 与空请求体 `{}`，会话过期、排空或关窗时立即撤销授权）。
   - `window.qbaseSession` 的 `host_capabilities` 新增 `directory_picker: true`（先扩后收兼容旧版桌面壳与浏览器模式）。
2. **Daemon 知识库引导与新建/接入接口（能力 `vault.onboarding`）**：
   - 区分会话来源类型 `sessionKind: "desktop" | "browser"`，严禁浏览器会话经 Loopback HTTP 对任意目录执行初始化。
   - `GET /v1/onboarding/context`（只读）：返回 `{ defaultRoot, sessionKind, obsidianInstalled, obsidianVaults }`；`defaultRoot` 默认为 `~/qbase`（Windows `%USERPROFILE%\qbase`，主动避开 iCloud / OneDrive 同步目录），`obsidianVaults` 仅暴露只读元数据，绝不泄漏内部 Obsidian `vaultId`。
   - `POST /v1/vaults/probe`（只读）：校验绝对路径（拒绝空值、相对路径、空字节、根目录与软链越界），返回三态探测分类（`empty_new` / `existing_qbase` / `plain_or_obsidian` / `code_repo_warning`）、`hasObsidian`、`codeSignals` 与云盘同步风险提示 `cloudSyncWarning`（iCloud / OneDrive / Dropbox / Google Drive / 桌面与文稿提醒）。
   - `POST /v1/vaults/create`（需 `read_write`）：支持 `layout: "standard" | "minimal"`；浏览器会话仅允许在 `defaultRoot` 下新建（自定义 `parentDir` 返回 `403 FORBIDDEN`），桌面端允许 `defaultRoot` 或用户经原生选目录器选定的目录；`standard` 生成起步目录与欢迎说明，`minimal` 仅生成极简内核；创建时自动完成初始快照并登记至本地列表、触发 `vaults.changed`。
   - `POST /v1/vaults/attach`（需 `read_write`）：浏览器会话仅允许接入已有 `.qbase` 知识库或本机 `obsidian.json` 中已识别仓库（任意目录返回 `403 FORBIDDEN`）；已有 `.qbase` 零改动登记（`mode: "attached"`），代码仓库特征目录未显式 `confirmCodeRepo: true` 时返回 `409 CONFLICT`（`code: "CODE_REPO_CONFIRM_REQUIRED"`），普通目录或 Obsidian 仓库仅无损初始化极简内核（`.qbase/`、`AGENTS.md`、`assets/blobs/`，不污染既有笔记树）。
3. **应用接入状态检测、Skill 安装与 Codex 轻拉起（能力 `integrations.manage`）**：
   - `GET /v1/integrations/status`（只读、零网络）：探测本机 AI 客户端（`codex`、`claude`、`agy`、`pi`、`dsh`、`workbuddy`）安装态、已装 Skill 版本与待更新状态，以及 Codex 桌面端与 Obsidian 检测结果。
   - `POST /v1/integrations/skill/install`（需 `read_write`）：严格校验枚举白名单 `target`（拒绝任意路径），进程内调用 `installSkill` 并返回最新状态。
   - `POST /v1/vaults/:vk/open` 目标白名单扩展为 `"folder" | "obsidian" | "codex"`；当 `target === "codex"` 时校验受信 Codex 应用路径并以无 shell 参数数组拉起，未安装时返回 `409 CONFLICT`。
4. **前端 DS 弹窗、0 仓冷启动、切换器入口、首步交接条与应用接入页（`packages/ui`）**：
   - 引入 `@radix-ui/react-dialog` 封装标准 `Dialog` 组件（严格遵守 `style-src 'self'` CSP，零运行时内联样式注入，支持 `sm/md/lg` 与 Esc/遮罩关闭）。
   - 0 仓冷启动隐藏空侧栏并展示居中新建/接入引导页；主窗左上角知识库切换器新增「+ 新建或接入知识库」弹窗入口；新建或接入完成后在概览页顶部沉淀卡下方展示可关闭的首步交接条（打开目录 / Obsidian / 应用接入）。
   - 完整实现 `IntegrationsModule`（AI 助手与 Skill 状态及一键安装、Codex 快速对话入口与开场提示词复制、Obsidian 协作与开放目录说明）。
   - 在 `skills/qbase-vault/SKILL.md` 同步沉淀 `~/qbase/<name>`（Windows `%USERPROFILE%\qbase\<name>`）非云盘默认建仓推荐。

## MODIFIED

1. **`docs/spec/protocol-v0.md` §8「浏览器引导、可写权门禁与会话生命周期」「形态 A 桌面托盘壳」**：
   - 补充 `vault.onboarding`、`integrations.manage` 能力集、浏览器 vs 桌面端目录初始化边界、`CODE_REPO_CONFIRM_REQUIRED` 错误码、`POST /v1/vaults/:vk/open` 的 `codex` 目标以及主窗 `pick_vault_directory` 信任门禁。

## REMOVED

- 移除占位页 `packages/ui/src/modules/IntegrationsPlaceholderModule.tsx`，由完整 `IntegrationsModule.tsx` 替代。

## Verification Scenarios

1. **桌面壳信任门禁与路径规范化（`packages/shell-tauri` `cargo test --no-default-features`）**：
   - `picker::tests`: 验证 `trusted_main_window` 精确 `main-*` 标签与活跃会话 origin 门禁，以及 `canonicalize_selected_dir` 对合法目录、文件与缺失路径的校验。
   - `lifecycle::tests`: 验证 `host_capabilities.directory_picker` 注入与旧版兼容。
2. **Daemon 引导、安全边界与应用接入（`packages/runtime-node`）**：
   - `onboarding-integrations.test.ts`: 覆盖云盘路径检测、`GET /v1/onboarding/context`、三态探测与软链拒绝、`POST /v1/vaults/create`（浏览器禁自定义父目录、标准/极简布局、自动首版快照）、`POST /v1/vaults/attach`（浏览器禁任意目录、代码仓 409 二次确认、无损极简内核）、`GET /v1/integrations/status`、`POST /v1/integrations/skill/install` 枚举白名单与 `vault.open` 的 `codex` 目标。
3. **UI 协议解码、CSP 与对外文案底线（`packages/ui`）**：
   - `onboarding-integrations.test.mjs`、`pnpm verify` 与 `node bundle.mjs --verify` 全量通过（入口 JS gzip ≤ 180 KB、`dist/` ≤ 4 MB、严格 CSP）。
