# Delta: 零命令行知识库新建/接入引导与应用接入页

- **Status**: Proposed
- **Target Spec**: `docs/spec/protocol-v0.md` (§8)

> 规范去向：原 `protocol-v0.md` §8 已按主体拆分，本变更对应现行权威规范见 [../runtime-and-ipc.md](../runtime-and-ipc.md) 与 [../desktop-shell.md](../desktop-shell.md)（注：本文中旧 `Codex.app` 唤起路径已被可插拔 `AppConnector` 适配层取代，以 [../runtime-and-ipc.md](../runtime-and-ipc.md) §8 为准）。

## ADDED

1. **桌面壳窄 OS 原生目录选择命令与主窗信任门禁（`packages/shell-tauri`）**：
   - 保持零仓库业务 `tauri::command` 边界，仅新增单一窄 OS 宿主文件对话框命令 `pick_vault_directory`（返回规范化目录路径 `Option<String>`，取消返回 `None`）。
   - 通过 `build.rs` 显式命令清单与 `capabilities/main-directory-picker.json`（`local: false`、`remote: { urls: ["http://127.0.0.1:*/*"] }`、`windows: ["main-*"]`、`permissions: ["allow-pick-vault-directory"]`），叠加 Rust 侧 `MainTrust` 代次门禁（在打开对话框前后双重校验活跃代次、活跃 `main-*` 标签、精确活跃会话 `<origin>/` 与空请求体 `{}`，会话过期、排空、更新礼让或关窗时立即撤销授权并丢弃在途结果）。
   - `window.qbaseSession` 的 `host_capabilities` 新增 `directory_picker: true`（先扩后收兼容旧版桌面壳与浏览器模式）。
2. **Daemon 知识库引导与新建/接入接口（能力 `vault.onboarding`）**：
   - **信任边界明确分层**：桌面壳会话（`sessionKind === "desktop"`）本身受信任执行本机任意合规目录的新建与接入；浏览器会话（`sessionKind === "browser"`）严禁经 Loopback HTTP 探测或初始化任意路径，所有浏览器授权校验均在任何目录枚举前执行。
   - `GET /v1/onboarding/context`（只读）：返回 `{ defaultRoot, sessionKind, obsidianInstalled, obsidianVaults }`；`defaultRoot` 默认为 `~/qbase`（Windows `%USERPROFILE%\qbase`，主动避开 iCloud / OneDrive 同步目录），`obsidianVaults` 经 `obsidian.json` 非软链校验、规范绝对路径与 `.obsidian` 目录特征校验后返回只读元数据，绝不泄漏内部 Obsidian `vaultId`。
   - `POST /v1/vaults/probe`（只读）：校验绝对路径（在任何文件系统访问前拒绝空值、相对路径、Windows UNC/设备命名空间、空字节、根目录与软链越界；浏览器会话仅允许探测 `defaultRoot` 及直接子目录、已登记仓库与经核验的 Obsidian 候选目录），返回三态分类（`empty_new` / `existing_qbase` / `plain_or_obsidian` / `code_repo_warning`）、`hasObsidian`、`codeSignals` 与云盘同步风险提示 `cloudSyncWarning`（iCloud / OneDrive / Dropbox / Google Drive / 桌面与文稿提醒）。
   - `POST /v1/vaults/create`（需 `read_write`，纳入 Daemon 在途排空追踪与请求体后二次鉴权）：支持 `layout: "standard" | "minimal"`；浏览器会话仅允许在 `defaultRoot` 下新建（自定义 `parentDir` 返回 `403 FORBIDDEN`），桌面端允许 `defaultRoot` 或自定义本地父目录；写入前逐项校验全部派生路径与锁文件无软链逃逸并用 `O_EXCL`（`flag: "wx"`）安全建档；`standard` 生成起步目录与欢迎说明，`minimal` 仅生成极简内核；创建时自动完成初始快照并登记至本地列表、触发 `vaults.changed`。
   - `POST /v1/vaults/attach`（需 `read_write`，纳入 Daemon 在途排空追踪与请求体后二次鉴权）：浏览器会话在枚举目录前即校验仅允许接入已有 `.qbase` 知识库或本机已验证的 Obsidian 仓库（任意目录返回 `403 FORBIDDEN`）；已有 `.qbase` 零改动登记（`mode: "attached"`），代码仓库特征目录未显式 `confirmCodeRepo: true` 时返回 `409 CONFLICT`（`code: "CODE_REPO_CONFIRM_REQUIRED"`），普通目录或 Obsidian 仓库仅无损初始化极简内核（`.qbase/`、`AGENTS.md`、`CLAUDE.md`、`.gitignore`、`assets/blobs/`，且首版提交仅暂存新增元数据，避免既有二进制附件绕过 Binary Guard）。
3. **应用接入状态检测、Skill 安装与 Codex 轻拉起（能力 `integrations.manage`）**：
   - `GET /v1/integrations/status`（只读、零网络）：探测本机 AI 客户端（`codex`、`claude`、`agy`、`pi`、`dsh`、`workbuddy`）安装态、已装 Skill 版本与基于内容摘要（无离线参考时报告 `expectedVersion: null` 与 `outdated: false`，不回退比对 CLI 版本）的待更新状态，以及 Codex 桌面端（完整校验 `.app` Bundle ID 与可执行入口、拒绝软链）与 Obsidian 检测结果。
   - `POST /v1/integrations/skill/install`（需 `read_write`，纳入 Daemon 在途排空追踪）：严格校验枚举白名单 `target`（拒绝任意路径与含软链的目标目录），进程内调用 `installSkill` 并返回最新状态。
   - `POST /v1/vaults/:vk/open` 目标白名单扩展为 `"folder" | "obsidian" | "codex"`；当 `target === "codex"` 时在启动前复验受信 Codex `.app` 包并以绝对路径 `/usr/bin/open` 无 shell 参数数组拉起，未安装时返回 `409 CONFLICT`。
4. **前端 DS 弹窗、0 仓冷启动、切换器入口、首步交接条与应用接入页（`packages/ui`）**：
   - 引入 `@radix-ui/react-dialog` 封装标准 `Dialog` 组件，采用静态 CSS `body.ds-dialog-open` 滚动锁与构建期剥离 `react-style-singleton` 保证零运行时 `<style>` 注入（严格遵守 `style-src 'self'` CSP），支持 `sm/md/lg`、焦点归还与 Esc/遮罩关闭。
   - 0 仓冷启动隐藏空侧栏并展示居中新建/接入引导页（浏览器模式保留顶栏「断开会话」入口）；主窗左上角知识库切换器新增「+ 新建或接入知识库」弹窗入口；新建或接入完成后等待知识库列表刷新再切换路由，并在概览页顶部沉淀卡下方展示可关闭的首步交接条（打开目录 / Obsidian / 应用接入）。
   - 完整实现 `IntegrationsModule`（AI 助手与 Skill 状态及一键安装、基于规范绝对路径安全转义的 Codex 快速对话入口与开场提示词复制、Obsidian 协作与开放目录说明）。
   - 在 `skills/qbase-vault/SKILL.md` 同步沉淀 `~/qbase/<name>`（Windows `%USERPROFILE%\qbase\<name>`）非云盘默认建仓推荐与日常轻记录静默快照回报口径。

## MODIFIED

1. **`docs/spec/protocol-v0.md` §8「浏览器引导、可写权门禁与会话生命周期」「形态 A 桌面托盘壳」**：
   - 补充 `vault.onboarding`、`integrations.manage` 能力集、浏览器 vs 桌面端目录初始化边界、`CODE_REPO_CONFIRM_REQUIRED` 错误码、`POST /v1/vaults/:vk/open` 的 `codex` 目标以及主窗 `pick_vault_directory` 代次信任门禁。

## REMOVED

- 移除占位页 `packages/ui/src/modules/IntegrationsPlaceholderModule.tsx`，由完整 `IntegrationsModule.tsx` 替代。

## Verification Scenarios

1. **桌面壳信任门禁与路径规范化（`packages/shell-tauri` `cargo test --no-default-features`）**：
   - `picker::tests`: 验证 `trusted_main_window`、`MainTrustState` 代次撤销（`.await` 后拒绝旧代次），以及 `canonicalize_selected_dir` 对合法目录、文件与缺失路径的校验。
   - `lifecycle::tests`: 验证 `host_capabilities.directory_picker` 注入与旧版兼容。
2. **Daemon 引导、安全边界与应用接入（`packages/runtime-node`）**：
   - `onboarding-integrations.test.ts`: 覆盖 `QBASE_DATA_HOME` 隔离、云盘路径检测、UNC/设备路径拒绝、浏览器禁止探测任意路径、`GET /v1/onboarding/context`、软链祖先与派生路径拒绝、Codex 完整 `.app` 包校验、Daemon 排空期拒绝写入、Skill 软链目录拒绝与摘要比对离线更新检测、`stageOnlySeeded` 不提交既有二进制附件。
3. **UI 协议解码、零运行时 `<style>` CSP 与对外文案底线（`packages/ui`）**：
   - `onboarding-integrations.test.mjs`、`pnpm verify` 与 `node bundle.mjs --verify` 全量通过（入口 JS gzip ≤ 180 KB、`dist/` ≤ 4 MB、构建产物零 `createElement("style")`）。
