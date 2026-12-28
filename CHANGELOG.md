# Changelog

## 未发布

以下改动已合入 `main`，首批桌面端体验将随 `preview` 开放。

- **桌面端与本地工作台**。可用 `qbase ui` (experimental) 在浏览器中管理知识库，或通过 `qbase gui` (experimental) 管理桌面端。桌面端支持托盘快捷菜单、开机自启、统一偏好和更新说明。后台服务意外退出时会尝试恢复，主动停服后不会自行重启。
- **新建知识库与应用接入**。按界面引导即可新建知识库或接入已有文件夹，无需输入命令。可从跟踪列表打开 Obsidian 仓库，也可连接 Codex、WorkBuddy 等工具。
- **安装、升级与卸载**。日常使用默认跟随 `preview`，开发自测可选 `canary`。更新只下载有变化的组件，中断后可重试。桌面端支持修复与安全卸载本地服务，默认保留知识库、备份、跟踪列表、偏好和 Skill，也可在卸载确认框中勾选一并卸载已安装的 Skill。旧版解压式 Windows 安装目录不支持原地更新，请先卸载再安装受管版本。
- **本地诊断**。设置页及安装、连接失败页均可打开日志目录。`qbase logs` 能离线查看最近的记录，`--source` 可选 `shell`、`daemon`、`cli`、`ui`。界面渲染异常时显示中性恢复卡，并把脱敏后的错误摘要写入本机 `ui.log`，不上传、不含笔记内容与路径。日志有容量上限，不随知识库备份或自动上传。
- **协议与稳定性**。完善 `qbase/v0` 的素材与工作区记录校验，强化并发写入保护。工作台会根据本地服务支持的功能显示操作入口，减少版本不一致导致的失败。

## [0.1.0] - 2026-12-13

### 核心能力（v0.1 最小自闭环）
- **7 区目录骨架与裸 Obsidian 零插件可读**：`qbase init` 默认生成 `raw / inbox / daily / projects / domains / wiki / works`、`AGENTS.md` 与 `wiki/index.md` + `wiki/log.md`（LLM-Wiki 轻量约定）。
- **默认快照 + Binary Guard 防污染**：`qbase snapshot save` 默认拦截未忽略的二进制或超大文件进入 Git（确保 Git 严格保持纯文本引擎，不引入 LFS pointer 假文件），支持 `--auto-ingest` 一键收编附件再存快照。
- **跨平台零依赖本地备份**：初始化自动绑定系统本地应用数据目录（macOS / Windows / Linux），每次快照自动双通道镜像 `repo.git` + 只读 `assets/blobs/`，支持 `qbase backup add` 追加外接硬盘（离线自动跳过）。
- **完整基础 CLI 工具面**：`asset add / path / ingest / checkout / commit`、`check [--fix] [--clean-junk]`、`workspace init / list / archive`、`eject`。
- **客户端与系统噪声默认隔离**：默认忽略 `.obsidian/`、`.workbuddy/`、`.DS_Store`、`._*`、`Thumbs.db`、`Desktop.ini`，并支持 `qbase check --clean-junk` 按需清理。
- **两档快照节奏与站 ↔ Agent 活更新循环**：确定性一次性任务完成后无感直存快照，多轮纯文档讨论收敛后确认再存；上线 `https://qbase.zgq.me/` 与 `manifest.json` / `changelog.md`，支持通过 Agent 持续检查与同步升级。

### 老仓库升级提示
- 首次启用 v0.1，直接运行 `qbase init .` 即可无损补齐缺失的 `wiki/index.md`、`wiki/log.md` 与默认本地备份绑定（不会覆盖已有正文）。
