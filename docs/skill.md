---
title: CLI & Skill
eyebrow: "CLI & SKILL · 确定性工具面与 Agent 协作入口"
description: "qbase-vault Agent Skill 安装、七种交互模式、更新流程与常用 CLI 命令。"
lead: "用 Skill 约定协作方式，用 CLI 完成快照、备份与更新。也可以通过浏览器工作台或桌面端管理知识库。"
cta_primary_label: "打开 SKILL.md 原文"
cta_primary_href: "/skills/qbase-vault/SKILL.md"
cta_secondary_label: "查看 manifest.json"
cta_secondary_href: "/manifest.json"
---

## 1. `qbase-vault` Agent Skill

`qbase-vault` 是面向主流 AI 编码与桌面 Agent 的标准 Skill 包。装入后，任意 Agent 进入 qbase 仓库都会按同一套信息角色、只读红线、两档快照节奏与 `qbase` CLI 开展协作。

### 安装、更新与卸载 Skill

Skill 可以独立更新。支持分通道安装的 CLI 跟随本机已安装的通道，预览其他通道不会切换 Skill。默认的 `beta` 通道尚未提供独立包时，CLI 读取官网单文件。旧版 CLI 也使用这个入口，因此官网版本可能晚于通道里的版本。

推荐直接通过 CLI 安装并自动校验 SHA-256（支持 `codex`、`claude`、`agy`、`pi`、`dsh`、`workbuddy` 或任意 `--dir`；仅当受管副本与清单均已同步时自动跳过，发现本地改动安全停止不覆盖）：

```bash
qbase skill install --target codex   # 可选: codex | claude | agy | pi | dsh | workbuddy
```

若 `qbase --help` 列出了 `skill update`，可运行 `qbase skill update` 或 `qbase skill update --all`，一次更新多个助手已安装的 Skill。用 `--target codex` 只更新 Codex，追加 `--json` 可读取逐项结果。未安装、链接到其他目录、没有安装记录或有本地改动的副本会跳过。若提示本地服务版本过低，经用户确认后运行 `qbase update` 并复查。

在「应用接入」中也可以查看更新摘要。关闭自动检查后，仍可点击「检查更新」。

「一键更新」需要界面和本地服务都支持 Skill 独立更新通道。至少两个助手可更新时，可点击「一键更新」批量同步。使用旧版（如 `beta.3`）时，可在「应用接入」中逐个更新，或先运行 `qbase update` 更新本地服务。

要卸载 Codex 中的 Skill，运行 `qbase skill uninstall --target codex`。也可用 `--dir <skills-dir>` 指定安装目录。卸载会保留同目录的其他文件。没有安装记录、收据损坏或路径含符号链接时，停止并核查归属，不能用 `--force` 绕过。仅当收据已登记的文件内容发生变化时，才可在备份并确认放弃修改后追加 `--force`。

如需手动拉取，原始地址如下：

```text
Skill:     https://qbase.zgq.me/skills/qbase-vault/SKILL.md
Manifest:  https://qbase.zgq.me/manifest.json
Changelog: https://qbase.zgq.me/changelog.md
```

### 装入后的协作能力

- **冷启动轻感知**：进仓先读 `AGENTS.md` 与 `.qbase/config.yaml`，查概念先读 `wiki/index.md`，不盲目整仓通读。
- **七种标准交互模式**：现状巡检、inbox 捕获分流、项目推进与检查点、LLM-Wiki（`ingest / query / lint`）、素材规整体检、纯人类写作只读陪跑、以及个人体系定制与演进（在仓内 `AGENTS.md` + 可选 `docs/` 沉淀自定义信息流与规则，不覆盖升级）。
- **两档快照节奏**：确定性一次性任务（记一条、整理图片、修断链）完成后无感直存 `qbase snapshot save`；多轮纯文档讨论收敛后再提醒确认存档。
- **协作硬边界**：严禁直接跑裸 `git commit` 绕过 Binary Guard 与本地备份；严禁修改 `raw/`、`assets/blobs/` 与 `works/`。

## 2. Skill + CLI 自主更新闭环

当对 Agent 说「检查 qbase 有没有更新 / 升级 qbase」时，Skill 会驱动 CLI 完成整套检查与安全升级：

1. 运行 `qbase update check --json`，优先核对目标通道的独立更新摘要。官网更新日志仅作补充。
2. 旧版解压式 Windows 安装目录须先卸载再安装正式版。正式版经用户确认后执行 `qbase update`，切轨时指定 `--channel <name>`。升级或切轨完成后，重新运行 `qbase update check --json`。若提示版本不足或已装 Skill 不兼容，先升级到满足要求的同轨 CLI 再复查。状态不可用时先排查，不能据此判定已是最新。
3. 若 `qbase --help` 列出 `skill update`，用 `qbase skill update --all` 批量更新或用 `qbase skill update --target <name>` 指定助手。旧版（如 beta.3）用 `qbase skill install --target <name>` 逐个更新。逐项报告更新、跳过与失败。

## 3. `qbase` CLI 命令参考

CLI 内置隔离的私有 Node 与精简原生 Git，不依赖用户系统 Git 配置或密钥。所有确定性动作均可通过 CLI 直接执行：

| 分类 | 命令 | 说明 |
|---|---|---|
| **初始化** | `qbase init [dir] [--name <名>]` | 生成 7 区目录、LLM-Wiki 骨架、初始快照与默认系统本地备份 |
| **快照** | `qbase snapshot status` | 查看未保存改动 |
| **快照** | `qbase snapshot save -m "<说明>" [--auto-ingest]` | 存快照（内置 Binary Guard 拦截落单二进制，`--auto-ingest` 自动先收编附件）并同步本地备份 |
| **快照** | `qbase snapshot log` / `restore <rev> <file>` | 查快照历史或安全恢复单个旧版正文（不回退结构化账本） |
| **素材** | `qbase asset add <file>` / `path <id> --from <md>` | 导入只读 Blob 并计算相对路径引用 |
| **素材** | `qbase asset ingest [--dry-run]` | 收编未纳管图片/附件到 `assets/blobs/`、改写引用并清理原文件 |
| **素材** | `qbase asset checkout <id>` / `commit <sid>` | 通过临时可写会话安全修订已入库只读素材并更新引用 |
| **体检** | `qbase check [--fix] [--clean-junk]` | 查缺失/孤儿 Blob、修断链，`--clean-junk` 按需清理 `.DS_Store` / `Thumbs.db` |
| **备份** | `qbase backup list` / `add <dir> --name <名>` / `remove <name>` / `sync` | 管理本机备份目标；失败返回退出码 1 但保留本地快照，排除故障后重跑 `sync` 即可 |
| **工作区** | `qbase workspace init <slug>` / `list` / `archive <slug>` | 在仓库外生成、登记并归档代码/草稿工作区 |
| **导出** | `qbase eject <out-dir>` | 无损导出人类可读文件名与普通目录结构的脱离 qbase 快照 |
| **本地诊断** | `qbase logs [--source <source>] [--lines <n>] [--path] [--json]` | 离线读取 shell、daemon、cli、ui 或 all（默认）日志，跨上一份 `.1` 按时间合并，默认 100 行，范围 1–1000。`--path` 仅显示目录 |
| **本地服务** | `qbase daemon start [--foreground] [--json]` / `stop [--json]` / `status [--json]` | 启停或查看本地服务 状态 |
| **多仓登记** | `qbase vault list [--json]` / `register [dir] [--json]` / `unregister <vaultKey / path> [--json]` | 查看多仓跟踪列表、添加或停止跟踪知识库 |
| **Skill 与升级** | `qbase skill install` / `qbase skill update [--json]` / `qbase skill uninstall` / `qbase update [check] [--channel <name>] [--json]` | 安装、更新或卸载 Skill，检查或原地原子升级 CLI（对外默认 `beta`） |
| **图形界面** | `qbase ui [--no-open] [--read-only]` / `qbase gui install` / `update` / `status [--json]` | 打开浏览器工作台，或安装、更新桌面端及查看状态 |

两端都可检查更新、单独升级本地服务。macOS 桌面端支持应用内自动更新，Windows 桌面端需下载新版安装包覆盖安装。完整选项见 `qbase --help`。

## 4. 本地服务与可选图形界面

仅用本地文件夹、CLI 和 Skill 就能完成日常协作。CLI 写入时会自动连接本地服务。服务未启动时，CLI 使用单仓写锁，已有知识库无需迁移。

`qbase ui` 在浏览器中打开本地工作台。`qbase gui` 管理桌面端。桌面端已随 `beta` 开放（见[下载页](/download.html)），macOS 安装包经签名公证，Windows x64 安装包暂未签发代码签名。
