---
title: 快速上手
eyebrow: "QUICKSTART · 从零跑通第一轮闭环"
description: "10 分钟从零初始化一个 qbase 仓库，连接裸 Obsidian 与 AI Agent，跑通素材规整、快照与本地备份。"
lead: "准备环境：Node.js 22+（推荐 24+）、Git 与任意本地 Markdown 编辑器（推荐裸 Obsidian，无需安装任何插件）。"
cta_primary_label: "前往 Agent Skill 入口 →"
cta_primary_href: "/skill.html"
cta_secondary_label: "阅读核心方法论"
cta_secondary_href: "/methodology.html"
---

## 1. 准备 `qbase` CLI

早期预览阶段直接从仓库构建并链接到本机 PATH（后续提供免 Node 单文件二进制安装脚本）：

```bash
git clone https://github.com/zgq354/qbase.git
cd qbase
pnpm install && pnpm build
ln -sf "$(pwd)/packages/runtime-node/dist/cli.js" ~/.local/bin/qbase
qbase --help
```

## 2. 初始化第一个 qbase 仓库

一行命令生成 7 区目录、`AGENTS.md`、`wiki/index.md` + `log.md`、初始 Git 快照，并自动在系统本地应用数据目录绑定一份默认备份镜像：

```bash
qbase init ~/my-qbase --name my-qbase
cd ~/my-qbase
qbase backup list
```

默认备份目录按系统自动定位：macOS 位于 `~/Library/Application Support/qbase/backups/`，Windows 位于 `%LOCALAPPDATA%\qbase\backups\`，Linux 位于 `~/.local/share/qbase/backups/`。有外接硬盘或网盘目录可随时追加：

```bash
qbase backup add /Volumes/MyDrive/qbase-backup --name usb
```

如果 `init`、`snapshot save` 或 `backup sync` 报告某个备份目标 `failed`，命令会返回退出码 1，但已创建的本地快照仍然保留。检查目标目录及写入权限，排除故障后运行 `qbase backup sync` 重试，无需重新提交。只有 `synced` 表示 Git 镜像和附件都已同步；`offline` 表示目标离线，`no-commits` 表示还没有可推送的提交。

## 3. 用裸 Obsidian 打开（零插件，也可多编辑器混用）

在 Obsidian 中选择「打开本地仓库（Open folder as vault）」指向 `~/my-qbase`。`.obsidian/` 与 `.DS_Store` 默认已被忽略，不会污染快照历史。

需要沉浸式写长文时，也可以直接用 **Typora** 打开 `works/` 目录或单篇 Markdown（与 Obsidian 共享同一份磁盘文件，零导出）；Typora 粘贴图片设为复制到相对路径即可，写完后运行 `qbase snapshot save --auto-ingest` 自动收编进 `assets/blobs/`，Typora 与 Obsidian 均可继续直接渲染。

## 4. 装入 `qbase-vault` Agent Skill

将标准 Skill 文件放到你的 Agent 客户端技能目录（如 Codex `~/.codex/skills/qbase-vault/SKILL.md`，或 Claude Code / WorkBuddy 对应目录），详见 [Agent Skill 入口页](/skill.html)：

```bash
mkdir -p ~/.codex/skills/qbase-vault
curl -fsSL https://qbase.zgq.me/skills/qbase-vault/SKILL.md \
  -o ~/.codex/skills/qbase-vault/SKILL.md
```

## 5. 跑通日常四步闭环

在 `~/my-qbase` 中打开 Agent 直接用自然语言协作，或手工调用以下命令体验完整闭环：

```bash
# 1. 在 Obsidian 随手记笔记、直接粘贴截图，然后预览并收编图片
qbase asset ingest --dry-run
qbase asset ingest

# 2. 移动笔记目录后若图片断链，按 sha256 一键修复
qbase check --fix

# 3. 存一版快照（内置 Binary Guard 防大二进制误进 Git，并自动同步本地备份）
qbase snapshot save -m "daily: 记一条并规整截图"

# 4. 随时查看历史、恢复单文件，或无损导出脱离 qbase 的普通可读目录
qbase snapshot log
qbase eject ~/Desktop/my-qbase-readable
```

## 日常命令速查

| 场景 | 命令 |
|---|---|
| 看未保存改动 / 存快照 | `qbase snapshot status` / `qbase snapshot save -m "说明"`（加 `--auto-ingest` 自动先收编附件） |
| 查看历史 / 恢复单个旧版文件 | `qbase snapshot log` / `qbase snapshot restore <rev> <file>` |
| 收编粘贴图片 / 体检修断链 | `qbase asset ingest` / `qbase check --fix`（`--clean-junk` 清 `.DS_Store`） |
| 安全修订只读素材 | `qbase asset checkout <assetId>` → 编辑 → `qbase asset commit <sessionId>` |
| 外部代码/草稿工作区 | `qbase workspace init <slug>` / `list` / `archive <slug>` |
| 本机备份管理 | `qbase backup list` / `add <dir> --name <名>` / `sync` |
