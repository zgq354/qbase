---
title: CLI & Skill
eyebrow: "CLI & SKILL · 确定性工具面与 Agent 协作入口"
description: "qbase-vault Agent Skill 与 qbase CLI 完整参考：Skill 安装、七种交互模式、Skill 驱动的自主更新闭环，以及全部确定性 CLI 命令。"
lead: "Skill 负责方法论与协作节奏，CLI 负责确定性操作与安全底线。两者合在一起构成完整的日常与升级闭环，并与本机 Daemon 及可选的实验性桌面 UI / GUI 透明联动。"
cta_primary_label: "打开 SKILL.md 原文"
cta_primary_href: "/skills/qbase-vault/SKILL.md"
cta_secondary_label: "查看 manifest.json"
cta_secondary_href: "/manifest.json"
---

## 1. `qbase-vault` Agent Skill

`qbase-vault` 是面向主流 AI 编码与桌面 Agent 的标准 Skill 包。装入后，任意 Agent 进入 qbase 仓库都会按同一套信息角色、只读红线、两档快照节奏与 `qbase` CLI 开展协作。

### 安装、更新与卸载 Skill

推荐直接通过 CLI 安装并自动校验 SHA-256（支持 `codex`、`claude`、`agy`、`pi`、`dsh`、`workbuddy` 或任意 `--dir`；已有相同内容自动跳过，发现本地改动安全停止不覆盖）：

```bash
qbase skill install --target codex   # 可选: codex | claude | agy | pi | dsh | workbuddy
```

要卸载 Codex 中的 Skill，运行 `qbase skill uninstall --target codex`。也可用 `--dir <skills-dir>` 指定安装目录。卸载会保留同目录的其他文件。缺少安装凭据或 `SKILL.md` 已修改时，命令会停止。请先备份文件，确认放弃修改后再追加 `--force`。路径包含符号链接时，强制卸载也会停止。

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

1. 运行 `qbase update check` 同时比对目标通道 CLI 与本机各客户端 `SKILL.md` 的 SHA-256；
2. 拉取 `/changelog.md` 简报本次改动内容与原因；
3. 旧 Windows 便携包请重新下载，禁止原地更新。受管版获确认后执行 `qbase update`（仅下载变化的组件，默认复用本机已缓存的 Node 与 Git，校验 SHA-256 并通过离线自检后原子切换，遇到身份冲突时保留两份 release 并提示人工检查）与 `qbase skill install` 同步最新 Skill。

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
| **备份** | `qbase backup list` / `add <dir> --name <名>` / `sync` | 管理本机备份目标；失败返回退出码 1 但保留本地快照，排除故障后重跑 `sync` 即可 |
| **工作区** | `qbase workspace init <slug>` / `list` / `archive <slug>` | 在仓库外生成、登记并归档代码/草稿工作区 |
| **导出** | `qbase eject <out-dir>` | 无损导出人类可读文件名与普通目录结构的脱离 qbase 快照 |
| **本地诊断** | `qbase logs [--source <source>] [--lines <n>] [--path] [--json]` | 离线读取 shell、daemon、cli 或 all（默认）日志，默认 100 行，范围 1–1000。`--path` 仅显示目录 |
| **本机 Daemon** | `qbase daemon start [--foreground] [--json]` / `stop [--json]` / `status [--json]` | 启停或查看用户级本机常驻 Daemon 状态 |
| **多仓登记** | `qbase vault list [--json]` / `register [dir] [--json]` / `unregister <vaultKey / path> [--json]` | 查看、登记或退订本机多仓发现登记簿中的仓库 |
| **Skill 与升级** | `qbase skill install` / `qbase skill uninstall` / `qbase update [check] [--channel <name>] [--json]` | 安装、更新或卸载 Skill，检查或原地原子升级 CLI（对外默认 `preview`） |
| **桌面界面（实验）** | `qbase ui [--no-open]` (experimental) / `qbase gui install` / `update` / `status [--json]` (experimental) | 可选实验能力：通过受保护的本机 Loopback HTTP 打开静态 Web UI，或管理瘦身托盘壳 |

## 4. 演进分层与本机 Daemon 联动

日常使用只需 **CLI + Skill** 两层即可完整运转；本机**用户级常驻 Daemon（配合 `registry.yaml` 统一托管多仓）**已随 CLI 落地，CLI 写操作会自动探测全局 `daemon.sock` 透明转发（未启动则无感回退单仓文件锁），现有仓库结构、Skill 习惯与命令面无需迁移。基于同一本机 Daemon 提供的静态 Web UI（`qbase ui (experimental)`）与瘦身托盘壳（`qbase gui (experimental)`）当前作为可选实验能力提供，不作为普通用户默认必需组件。
