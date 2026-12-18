# Changelog

记录 `qbase` 协议、Agent Skill（`qbase-vault`）与 CLI 的演进。每一条同时作为用户升级说明与实践复盘底料。

## 未发布 · D1e / Desktop v0（D2a–D3b）/ 发布与存储治理

- **显式卸载与首装保护（D1e）**：`install.sh --uninstall` 与 `install.ps1 -Uninstall` 支持离线尽力停服并安全移除已确认归属的受管入口与程序目录（保留知识库、`backups/`、`runtime/registry.yaml` 与 Skill）；入口丢失但存在残留 `release.*` 或 `update-state.json` 时首装主动拦截并提示先卸载。
- **Desktop v0 与双清单 v2 分发（D2a–D3b，PR #20）**：
  - 按需启用受保护的本机 Loopback HTTP / SSE API（`127.0.0.1:0`），配套 `packages/ui` 纯静态 Web UI 与 `packages/shell-tauri` 形态 A 瘦身 Tauri v2 托盘壳；面向用户通过 `qbase ui (experimental)` 与 `qbase gui (experimental)` 提供，暂不作为普通用户默认推荐入口。
  - 引入 `schema_version: 2` 分桶双清单（`channels/v2/<channel>.json`、`blobs/<module>/<aa>/<sha256>.<ext>`、`channels/history/<channel>/<plan_id>.json`）与 Unix Option B 内部启动器 / 外部转发脚本（`# qbase-preview-forwarder`）；历史 D1d 客户端或经 v1 脚本首装的用户需连续执行两次 `qbase update`（两跳迁移）以补齐 v2 静态 UI。
- **发布轨解耦（PR #22）**：对外面向普通用户默认仍以手动发版的 **`preview`** 通道为准；`main` 分支合入自动推送 **`canary`** 通道，仅供开发与前沿自测。
- **受管目录有界 GC（PR #23）**：受管更新器在持锁终态下常规至多保留 2 版 release（当前生效版 + 上一可回滚版，若存活 Daemon 占用其他版本则一并保留），并同步修剪 `cache/` 中未被保留版本引用的悬空归档。

## 未发布 · D1d

- 受管 CLI 支持按通道、版本及 Node、Git、CLI 三项摘要检查和更新。同版本的组件变更也会被发现。对外默认主轨为 `preview`。
- 首次迁移时，只有 `update check` 的早期版本可重跑安装器。D1b 先停 Daemon 再更新。D1c 若遇健康探测超时，核对旧实例并确认停服，再从当前入口重启。
- **旧 Windows 便携 ZIP 请重新下载并解压到新目录，禁止运行 `qbase update`。** 新版便携包主动拒绝原地更新。
- 更新前记录旧入口和实例状态。若无法确认进程已退出，请保留两份 release，按诊断提示核对实例。详见 [升级指引](https://qbase.zgq.me/quickstart.html)。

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
