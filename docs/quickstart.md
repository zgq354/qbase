---
title: 快速上手
eyebrow: "QUICKSTART · 10 分钟跑通人 + Agent 协作闭环"
description: "安装 qbase CLI 与 qbase-vault Skill，初始化仓库并用裸 Obsidian 与任意 Agent 跑通第一轮协作。"
lead: "预览版安装包自带 Node 与 Git，无需预装开发环境。装好 CLI 与 Skill 后，日常操作直接交由 Agent 驱动即可。"
cta_primary_label: "查看 CLI & Skill 参考 →"
cta_primary_href: "/skill.html"
cta_secondary_label: "阅读核心方法论"
cta_secondary_href: "/methodology.html"
---

## 最快方式：直接交给你的 Agent 上手

复制下面这句话发给你的 AI Agent（Codex / Claude Code / Antigravity / Pi / DSH / WorkBuddy 等），让它直接帮你完成 CLI 安装、Skill 装入与仓库初始化：

:::prompt 发送给你的 Agent
请阅读 https://qbase.zgq.me/docs/quickstart.md 和 https://qbase.zgq.me/skills/qbase-vault/SKILL.md，按指引帮我安装 qbase CLI 与 qbase-vault Skill，并引导我在指定目录初始化（或接入）一个 qbase 个人知识库。
:::endprompt

如果你想自己一步步在终端执行，按下方 4 步即可。

## 1. 安装 `qbase` CLI

preview 仅供内测，组件版本与摘要见[频道清单](https://dl-qbase.zgq.me/channels/preview.json)，第三方源码与构建说明见[组件索引](/preview-sources.txt)。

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

## 2. 装入 `qbase-vault` Agent Skill

一行命令自动将 Skill 安装到你的 Agent 客户端（自动识别或指定 `--target codex|claude|agy|pi|dsh|workbuddy`，其他客户端可用 `--dir <skills-dir>`）：

```bash
qbase skill install
```

## 3. 初始化仓库并用编辑器打开

一行命令建好 7 区目录、`AGENTS.md`、`wiki/index.md` + `log.md`、初始 Git 快照，并自动在系统本地应用数据目录绑定一份默认备份镜像：

```bash
qbase init ~/my-qbase --name my-qbase
```

- **全仓浏览与日常记录**：用裸 **Obsidian** 选择「打开本地仓库（Open folder as vault）」指向 `~/my-qbase`（零插件可读，`.obsidian/` 与 `.DS_Store` 默认忽略）。
- **沉浸式长文写作**：也可以直接用 **Typora** 打开 `works/` 目录或单篇 Markdown，共享同一份磁盘文件，零导出。

## 4. 直接对你的 Agent 说话

在 `~/my-qbase` 中打开已装好 Skill 的 Agent（Codex / Claude Code / agy / Pi / dsh / WorkBuddy），日常无需记忆底层命令，直接用自然语言协作即可：

- **冷启动巡检**：「看看仓库现在什么状态，有什么待处理的？」
- **日常记录**：「帮我在今天 daily 里记一条刚才的想法」
- **素材收编**：「把我刚在 Obsidian / Typora 里粘贴的截图整理一下」
- **知识提炼**：「把 `raw/` 里这篇摘录提炼成一页 wiki，并更新目录和日志」
- **存档与备份**：「刚才的方案差不多定下来了，帮我存个快照」（如需追加外接硬盘备份，告诉 Agent 绑定目录即可）
- **持续升级**：「检查一下 qbase 有没有更新，顺便看看最新 changelog 写了什么」（确认后由 Agent 调 `qbase update` 与 `qbase skill install` 一键完成升级）

想查阅全部底层命令、备份恢复细节或手动安装方式，见 [CLI & Skill 参考](/skill.html)。
