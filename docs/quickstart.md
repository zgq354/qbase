---
title: 快速上手
eyebrow: "QUICKSTART · 10 分钟跑通人 + Agent 协作闭环"
description: "安装 qbase CLI 与 qbase-vault Skill，初始化仓库并用 Obsidian 与任意 Agent 跑通第一轮协作。"
lead: "预览版安装包自带 Node 与 Git，无需预装开发环境。装好 CLI 与 Skill 后，日常操作直接交由 Agent 驱动即可。"
cta_primary_label: "查看 CLI & Skill 参考 →"
cta_primary_href: "/skill.html"
cta_secondary_label: "阅读核心方法论"
cta_secondary_href: "/methodology.html"
---

## 最快方式：直接交给你的 Agent 上手

复制下面这句话发给你的 AI Agent（Codex / Claude Code / Antigravity / Pi / DSH / WorkBuddy 等），它会先向你介绍 qbase，再一步步交互式引导你完成安装、Skill 装入与仓库初始化：

:::prompt 发送给你的 Agent
请阅读 https://qbase.zgq.me/onboarding.md，向我介绍一下 qbase，并一步步引导我完成安装和初始化。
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

**Windows 便携版升级请重新下载，校验后解压到新目录。旧版便携包不能运行 `qbase update`，可能误写上级目录。**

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
另需 Node.js 24、pnpm 和 Git：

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

### 已安装用户如何升级

- 只有 `update check` 的早期版本（如 `c889898`）可以重跑安装脚本。已有受管更新器的安装会被脚本拦截。
- 首次升级由手中的旧 CLI 执行。D1b 用户先执行 `qbase daemon stop`，确认退出后再运行 `qbase update`。只有 `preview.json` 的新版目录也能继续升级。
- D1c 用户可直接更新。若旧更新器因健康检查超时跳过停服，请先用 `qbase daemon status --json` 核对实例，等待写入完成，再执行 `qbase daemon stop`，确认退出后从当前入口运行 `qbase daemon start`。归属不明时保留两个版本和 `update-state.json`，不要手动删锁或改入口。
- D1d 及之后受管版先用 `qbase update check --json` 查看 `currentChannel`、`targetChannel`、`channelSource` 和 `needsUpdate`。`--channel` 优先于 `QBASE_CHANNEL`，其余情况跟随当前安装。对外默认推荐 **`preview`** 通道（手动发版；指定该轨可用 `qbase update --channel preview`）；`canary` 为 `main` 自动构建轨，仅供开发与前沿自测，不作为普通用户默认推荐。中断后从当前入口重试，更新器会先检查并恢复未完成事务。
- **D3b 两跳升级（补齐 v2 静态 UI）**：历史 D1d 客户端首次升级经 v1 清单取得桥接版 CLI，或通过官网 v1 安装脚本首装后，需要**再运行一次 `qbase update`**（第二跳）才能经 `schema_version: 2` 清单补齐静态 Web UI 等 v2 组件。

### 卸载与重装排障

若首装提示残留受管安装，先等更新和写入结束，再使用第 1 步下载的最新版脚本。卸载无需联网，会尝试停止 Daemon。若提示 PID，请核对进程归属，确认是 qbase 后按提示停服并重试。Windows 若提示文件占用，先停止 Daemon。

:::tabs
:::tab macOS / Linux
```bash
sh qbase-install.sh --uninstall
```

断网且脚本不可用，或系统缺少 Perl 的 JSON::PP 模块时，确认 Daemon 已退出、入口是带有 `# qbase-preview-forwarder`（Option B 转发脚本）或 `# qbase-preview`（旧版直接入口）的普通文件后，才可手工执行：

```bash
rm -f "$HOME/.local/bin/qbase"
rm -rf "$HOME/.local/share/qbase/preview"
```
:::tab Windows
```powershell
./qbase-install.ps1 -Uninstall
```

脚本不可用时，确认 Daemon 已退出、入口只调用同一 preview 下的受管 Node 和 CLI 后，才可手工执行：

```powershell
$preview = Join-Path $env:LOCALAPPDATA 'qbase\preview'
Remove-Item -LiteralPath $preview -Recurse -Force
```
:::endtabs

手工删除前请核对路径，遇到链接、自定义入口或归属不明的目录就停下。入口已丢失时只清理受管 preview 目录。**绝不删除 `backups/` 或整个 qbase 数据目录。** 知识库、配置、Skill 和多仓清单 `runtime/registry.yaml` 均保留。重装直接运行第 1 步的安装命令。若曾异常中断，重装后进入各知识库运行 `qbase check` 核查一致性。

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

- **全仓浏览与日常记录**：用 **Obsidian** 选择「打开本地仓库（Open folder as vault）」指向 `~/my-qbase`（`.obsidian/` 与 `.DS_Store` 默认忽略）。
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
