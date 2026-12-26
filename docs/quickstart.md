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
Expand-Archive qbase.zip -DestinationPath qbase-portable -ErrorAction Stop
./qbase-portable/qbase.cmd --version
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

### 桌面端安装与恢复（可选）

首批桌面端将随 `preview` 开放。届时可从[官网](https://qbase.zgq.me/)或[发布页](https://github.com/zgq354/qbase/releases)选择对应安装包。

- **macOS（Apple Silicon）** 打开经签名公证的 `.dmg`，将 qbase 拖入「应用程序」。首次打开时按引导自动安装本地服务和命令行入口，随后就能新建或接入知识库，全程无需输入命令。
- **Windows（x64）** 当前提供的是**未签名实验预览安装包**，功能不受签名状态影响。首次运行若遇 Microsoft Defender SmartScreen 提示，请先核对下载来源，再点击「更多信息 → 仍要运行」。想避开这类弹窗，可用上方 PowerShell 步骤运行 `install.ps1`，再用 `qbase ui` (experimental) 打开浏览器工作台。

在桌面端「设置」中可以一键重启、修复或安全卸载本地服务。卸载默认保留知识库、备份、跟踪列表、偏好与 Skill，也可在确认框里勾选一并卸载已安装的 AI 助手 Skill。需要排障时，点「打开日志目录」。安装或连接失败时也能从失败页打开目录。只要命令行入口仍在，即使服务未启动，也能用 `qbase logs` 离线查看本地诊断日志。

### 已安装用户如何升级

- **常规升级**：直接运行 `qbase update`（仅检查新版本可用 `qbase update check`）。更新默认跟随当前安装通道，对外推荐 **`preview`** 通道（显式指定可用 `qbase update --channel preview`，`--channel` 优先于 `QBASE_CHANNEL`）；`canary` 为自动构建轨，仅供开发与前沿自测，不作为普通用户默认推荐。
- **早期版本与首装补齐组件**：尚未内置 `qbase update` 的极早期版本，重跑第 1 步的安装脚本即可覆盖升级（已有受管更新器的安装会被安装脚本拦截）。从早期预览版首次升级，或通过安装脚本首装后如需补齐本地 Web UI 等新增组件，请**再运行一次 `qbase update`**（首轮升级完成后不会自动提示缺失组件）。
- **升级中断或后台占用**：升级过程意外中断时，直接重试 `qbase update` 会自动恢复未完成事务。使用早期预览版首次升级前，请**先执行 `qbase daemon stop`** 确认后台服务已退出，再运行 `qbase update`；若升级后遇到后台服务未退出或健康检查超时，先用 `qbase daemon status --json` 核对实例并在写入完成后执行 `qbase daemon stop`，确认退出后再从当前入口重启。归属不明时保留现场，不要手动删除锁文件或目录。

### 卸载与重装排障

若首装提示旧安装或残留文件，先等更新和写入结束，再使用第 1 步下载的最新版脚本。卸载无需联网，会尝试停止本地服务。若提示 PID，请核对进程归属，确认是 qbase 后按提示停服并重试。Windows 若提示文件占用，先停止本地服务。

:::tabs
:::tab macOS / Linux
```bash
sh qbase-install.sh --uninstall
```

断网且脚本不可用，或无法使用随附或系统 Node 24 校验安装时，确认本地服务已退出、入口是带有 `# qbase-managed-forwarder` 或 `# qbase-managed` 标记的受管入口脚本后，才可手工执行：

```bash
rm -f "$HOME/.local/bin/qbase"
rm -rf "$HOME/.local/share/qbase/managed"
```
:::tab Windows
```powershell
./qbase-install.ps1 -Uninstall
```

脚本不可用时，确认本地服务已退出、入口只调用同一 `managed/` 目录下的受管 Node 和 CLI 后，才可手工执行：

```powershell
$managed = Join-Path $env:LOCALAPPDATA 'qbase\managed'
Remove-Item -LiteralPath $managed -Recurse -Force
```
:::endtabs

手工删除前请核对路径，遇到链接、自定义入口或归属不明的目录就停下。入口已丢失时只清理已确认归属的 `managed/` 目录。**绝不删除 `backups/` 或整个 qbase 数据目录。** 知识库、配置、Skill 和多仓跟踪列表 `runtime/registry.yaml` 均保留。重装直接运行第 1 步的安装命令。若曾异常中断，重装后进入各知识库运行 `qbase check` 核查一致性。

## 2. 装入 `qbase-vault` Agent Skill

一行命令自动将 Skill 安装到你的 Agent 客户端（自动识别或指定 `--target codex|claude|agy|pi|dsh|workbuddy`，其他客户端可用 `--dir <skills-dir>`）：

```bash
qbase skill install
```

## 3. 初始化仓库并用编辑器打开

默认路径避开容易被 iCloud 或 OneDrive 接管的「桌面」与「文稿」目录。也可以换成你自己的路径。

一行命令建好 7 区目录、`AGENTS.md`、`wiki/index.md` + `log.md`、初始 Git 快照，并自动在系统本地应用数据目录绑定一份默认备份镜像：

```bash
qbase init ~/qbase/my-qbase --name my-qbase
```

- **全仓浏览与日常记录**：打开 Obsidian，点击左下角「仓库切换器 → 管理仓库 → 打开本地仓库」，选择目录 `~/qbase/my-qbase`（`.obsidian/` 与 `.DS_Store` 默认忽略）。
- **沉浸式长文写作**：也可以直接用 **Typora** 打开 `works/` 目录或单篇 Markdown，共享同一份磁盘文件，零导出。

## 4. 直接对你的 Agent 说话

在 `~/qbase/my-qbase` 中打开已装好 Skill 的 Agent（Codex / Claude Code / agy / Pi / dsh / WorkBuddy），日常无需记忆底层命令，直接用自然语言协作即可：

- **冷启动巡检**：「看看仓库现在什么状态，有什么待处理的？」
- **日常记录**：「帮我在今天 daily 里记一条刚才的想法」
- **素材收编**：「把我刚在 Obsidian / Typora 里粘贴的截图整理一下」
- **知识提炼**：「把 `raw/` 里这篇摘录提炼成一页 wiki，并更新目录和日志」
- **存档与备份**：「刚才的方案差不多定下来了，帮我存个快照」（如需追加外接硬盘备份，告诉 Agent 绑定目录即可）
- **持续升级**：「检查一下 qbase 有没有更新，顺便看看最新 changelog 写了什么」（确认后由 Agent 调 `qbase update` 与 `qbase skill install` 一键完成升级）

想查阅全部底层命令、备份恢复细节或手动安装方式，见 [CLI & Skill 参考](/skill.html)。
