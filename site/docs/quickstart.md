---
title: 快速上手
eyebrow: "QUICKSTART · 从零跑通第一轮闭环"
description: "10 分钟从零初始化一个 qbase 仓库，连接裸 Obsidian 与 AI Agent，跑通素材规整、快照与本地备份。"
lead: "预览版安装包自带 Node 与 Git，无需预装开发环境。编辑 Markdown 可使用裸 Obsidian，无需安装插件。"
cta_primary_label: "前往 Agent Skill 入口 →"
cta_primary_href: "/skill.html"
cta_secondary_label: "阅读核心方法论"
cta_secondary_href: "/methodology.html"
---

## 1. 准备 `qbase` CLI

preview 仅供内测，组件版本与摘要见[频道清单](https://dl-qbase.zgq.me/channels/preview.json)，第三方源码与构建说明见[组件索引](/preview-sources.txt)。macOS 版尚未完成签名公证，遇到系统签名拦截时请停止安装并反馈。

:::tabs
:::tab macOS / Linux
Apple 芯片 Mac 或 Linux x64 在终端运行：

```bash
curl -fsS https://qbase.zgq.me/install.sh -o qbase-install.sh && sh qbase-install.sh
export PATH="$HOME/.local/bin:$PATH"
```
:::tab Windows
Windows x64 在允许运行脚本的 PowerShell 中执行，安装后重新打开终端：

```powershell
Invoke-WebRequest -UseBasicParsing https://qbase.zgq.me/install.ps1 -OutFile qbase-install.ps1
./qbase-install.ps1
```

如果 PowerShell 执行策略受限，无需修改策略，直接下载便携 ZIP 校验后解压（后续用 `./qbase.cmd` 代替 `qbase`）：

```powershell
$base = 'https://dl-qbase.zgq.me'
$digest = (Invoke-RestMethod "$base/channels/preview.json").'win32-x64-portable'
if ($digest -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid digest' }
Invoke-WebRequest -UseBasicParsing "$base/objects/$digest.zip" -OutFile qbase.zip -ErrorAction Stop
if ((Get-FileHash qbase.zip -Algorithm SHA256).Hash -ne $digest) { throw 'Checksum mismatch' }
Expand-Archive qbase.zip -DestinationPath qbase-preview -ErrorAction Stop
./qbase-preview/qbase.cmd --version
```
:::tab 源码开发
另需仓库访问权限、Node.js 24、pnpm 和 Git：

```bash
git clone https://github.com/zgq354/qbase.git
cd qbase
pnpm install && pnpm build
mkdir -p ~/.local/bin
chmod +x packages/runtime-node/dist/cli.js
ln -sf "$(pwd)/packages/runtime-node/dist/cli.js" ~/.local/bin/qbase
qbase --help
```
:::endtabs

安装后运行 `qbase --version` 确认版本。后续随时运行 `qbase update check` 检查更新，或直接运行 **`qbase update`** 原地自主升级（仅下载发生变化的组件，校验 SHA-256 并通过离线自检后原子切换，升级失败自动保留旧版）。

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

运行以下命令安装或更新。只有一个已识别的客户端时自动选择；多个客户端可交互选择，或显式指定 `--target codex|claude|agy|pi|workbuddy`。其他客户端用 `--dir` 指向技能根目录，命令会在其中创建 `qbase-vault/SKILL.md`。

```bash
qbase skill install
```

安装器按官网清单核对 SHA-256。已有内容相同则跳过，遇到本地改动会停止，保留原文件。手动安装详见 [Agent Skill 入口页](/skill.html)。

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
