# Changelog

记录 `qbase` 协议、Agent Skill（`qbase-vault`）与 CLI 的演进。每一条同时作为用户升级说明与实践复盘底料。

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
