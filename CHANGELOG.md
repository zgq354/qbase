# Changelog

## [0.1.0-beta.4] - 2026-12-31

qbase-vault Skill 可独立更新，桌面端修复时优先复用已验证的组件。

- **Skill 独立更新**。qbase-vault 采用建构主义渐进脚手架，按需引导记录、整理与反思。Skill 按通道独立发布。「应用接入」展示新版说明，可写会话中至少两个已安装助手符合条件时可「一键更新」，命令行也可用 `qbase skill update`。
- **修复与首装**。「修复服务」优先复用兼容且健康的运行环境和校验通过的缓存，按需下载组件，支持原子回滚。首次安装本地服务时可查看实时下载速率。
- **更新反馈**。有历史版本记录时，升级重启后工作台提示「已更新至」，切轨或回滚后提示「已切换至」。首次从 beta.3 升级可能只记录版本。设置页手动检查已是最新时会轻提示。界面统一使用 qbase-vault Skill，批量更新不再逐个提示未安装或无需更新的助手。
- **升级与降级**。可从 v0.1.0-beta.3 原地升级，保留知识库、快照、备份与偏好。两端都可检查更新、单独升级本地服务。macOS 桌面端支持应用内自动更新，Windows 桌面端需下载新版安装包覆盖安装。若要退回 beta.3，先备份并运行 `qbase update check --channel beta --json`，确认通道确实提供目标版本，否则停止。退回 beta.3 前，记录原路径并保存本地修改，用新版逐个卸载所有使用 v2 收据的副本，具名助手用 `qbase skill uninstall --target <name>`，自定义目录用 `qbase skill uninstall --dir <skills-dir>`。归属不明、收据损坏或卸载遭拒时停止。核实已退回 beta.3 后，按原路径逐个运行 `qbase skill install --target <name>` 或 `qbase skill install --dir <skills-dir>` 重装。

## [0.1.0-beta.3] - 2026-12-29

统一内测发布轨命名，并改进 macOS 运行位置提示与桌面端更新报错引导：

- **内测轨统一为 `beta`**。发布与更新通道收口为 `stable` / `beta` / `canary` 三轨（原 `preview` 内测轨退役）。历史 `preview` 安装保留独立卸载兼容；升级至本版本请先卸载旧本地服务，再使用新版安装包或安装脚本重新安装（本地知识库、备份、偏好与 Skill 均完整保留）。
- **macOS 运行位置提醒与桌面更新引导**。当应用从挂载的 `.dmg` 磁盘映像（`/Volumes/`）或系统临时隔离目录（`AppTranslocation`）运行时，概览与设置页显示温和非阻断提醒；`qbase gui update --json` 与桌面端「更新桌面端 / 全部更新」在遇到挂载副本、目标缺失、版本不一致或多副本冲突时，均输出明确可操作的中文处理步骤。
- **稳定命令标签与全站发布同步**。移除 `qbase ui` 与 `qbase gui` 的 `(experimental)` 标注（CLI 与 Skill 仍保持独立自闭环，不强绑桌面端）；官网首页与下载页统一由单一版本真源生成，避免版本显示漂移。

## [0.1.0-beta.2] - 2026-12-29

聚焦首次上手与 AI 协作体验的增量优化：

- **起步清单与破冰协作**。直开桌面 AI 客户端旁新增「复制破冰首句」按钮（先复制或先启动均可继续，启动后仍保留），内联装完 Skill 后提示新开会话生效；优化首句提示词以同时照顾新建空仓与已有知识库。
- **空态与首次安装文案**。未检测到本机 AI 助手时在「起步清单」与「应用接入」列出常见客户端并提供显式「刷新」按钮；桌面端首次安装本地服务页面文案更贴合初次开箱体验。
- **Skill 与官网文档同步**。`qbase-vault` Skill 补齐全新空仓破冰引导并移除退役解压版指引，`onboarding.md` 补齐纯网页聊天 AI 兜底说明。

## [0.1.0-beta.1] - 2026-12-29

qbase 首个包含 macOS 与 Windows 桌面端的内测版本。

- **桌面端与本地工作台**。支持 macOS（Apple Silicon）与 Windows（x64）桌面应用，也可用 `qbase ui` (experimental) 在浏览器中管理知识库或通过 `qbase gui` (experimental) 管理桌面端。桌面端提供托盘快捷切换、开机自启、统一偏好、窗口布局适配和更新说明；后台服务意外退出时会尝试恢复，主动停服后不会自行重启。
- **新建知识库与应用接入**。按界面引导即可新建知识库或接入已有文件夹，无需输入命令。可从跟踪列表打开 Obsidian 仓库，也可连接 Codex、Antigravity、WorkBuddy、Claude Code 等工具并检查 `qbase-vault` Skill 更新。
- **安装、升级与卸载**。日常使用默认跟随 `preview`，开发自测可选 `canary`。支持定时自动检查更新（可在设置中关闭）、新版本横幅直达更新区与组件级增量升级。Windows 安装程序与运行数据分置于 `%LOCALAPPDATA%\Programs\qbase` 和 `%LOCALAPPDATA%\qbase`；新版桌面端提供直达安装包的更新引导。桌面端支持修复与安全卸载本地服务，默认保留知识库、备份、跟踪列表、偏好和 Skill，也可在卸载确认框中勾选一并卸载已安装的 Skill。旧版解压式 Windows 安装目录不支持原地更新，请先卸载再安装新版。
- **本地诊断**。设置页及安装、连接失败页均可打开日志目录。`qbase logs` 能离线查看最近的记录，`--source` 可选 `shell`、`daemon`、`cli`、`ui`。界面渲染异常时显示中性恢复卡，并把脱敏后的错误摘要写入本机 `ui.log`，不上传、不含笔记内容与路径。日志有容量上限，不随知识库备份或自动上传。
- **协议与稳定性**。完善 `qbase/v0` 的素材与工作区记录校验，强化并发写入保护与 Windows 隐藏子进程节制。工作台会根据本地服务支持的功能显示操作入口，减少版本不一致导致的失败。
- **平台说明**。macOS（Apple Silicon）提供经 Apple Developer ID 签名与公证的 `.dmg` 拖拽安装包。Windows（x64）安装包 `qbase-setup-0.1.0-beta.1.exe` 暂未签发代码签名且初期下载量较少，通过浏览器下载与首次运行时可能先后触发两道 Microsoft Defender SmartScreen 提示：浏览器拦截下载时点击「删除 ▾ → 保留 → 显示详细信息 → 仍然保留」；双击运行弹出「Windows 已保护你的电脑」时点击「更多信息 → 仍要运行」。也可先对照 GitHub Release 中的 `SHA256SUMS.txt` 核验摘要，或改用 PowerShell 安装脚本配合 `qbase ui` (experimental)。

## [0.1.0-dev] - 2026-12-13

### 核心能力（v0.1 最小自闭环）
- **7 区目录骨架与裸 Obsidian 零插件可读**：`qbase init` 默认生成 `raw / inbox / daily / projects / domains / wiki / works`、`AGENTS.md` 与 `wiki/index.md` + `wiki/log.md`（LLM-Wiki 轻量约定）。
- **默认快照 + Binary Guard 防污染**：`qbase snapshot save` 默认拦截未忽略的二进制或超大文件进入 Git（确保 Git 严格保持纯文本引擎，不引入 LFS pointer 假文件），支持 `--auto-ingest` 一键收编附件再存快照。
- **跨平台零依赖本地备份**：初始化自动绑定系统本地应用数据目录（macOS / Windows / Linux），每次快照自动双通道镜像 `repo.git` + 只读 `assets/blobs/`，支持 `qbase backup add` 追加外接硬盘（离线自动跳过）。
- **完整基础 CLI 工具面**：`asset add / path / ingest / checkout / commit`、`check [--fix] [--clean-junk]`、`workspace init / list / archive`、`eject`。
- **客户端与系统噪声默认隔离**：默认忽略 `.obsidian/`、`.workbuddy/`、`.DS_Store`、`._*`、`Thumbs.db`、`Desktop.ini`，并支持 `qbase check --clean-junk` 按需清理。
- **两档快照节奏与站 ↔ Agent 活更新循环**：确定性一次性任务完成后无感直存快照，多轮纯文档讨论收敛后确认再存；上线 `https://qbase.zgq.me/` 与 `manifest.json` / `changelog.md`，支持通过 Agent 持续检查与同步升级。

### 老仓库升级提示
- 首次启用 v0.1，直接运行 `qbase init .` 即可无损补齐缺失的 `wiki/index.md`、`wiki/log.md` 与默认本地备份绑定（不会覆盖已有正文）。
