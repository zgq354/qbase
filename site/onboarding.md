# qbase Agent 交互式上手指南（Onboarding）

> 本文件面向 **AI Agent**，用于向人类用户介绍 `qbase` 并交互式完成安装、Skill 装入与首次初始化。  
> 原则：**先讲清再动手，关键写操作先向用户确认，用最短路径跑通第一轮真实协作。**

---

## 0. 先用 30 秒向用户介绍 qbase

不要一上来就抛出一堆命令行或目录术语。先用自然、简短的话告诉用户 `qbase` 在解决什么问题：

- **定位**：`qbase` 是一套开源的 **本地优先、AI 友好的个人知识库框架**（由清晰的目录约定、本地服务与 CLI 工具、可选桌面端及 Agent Skill 组成）。
- **日常怎么用**：
  - **人来写和看**：所有笔记都是电脑硬盘上的普通 Markdown 文件夹，平时直接对话就能让 AI 读写，也可以随时用 **Obsidian**（可选的免费本地笔记查看与编辑软件，非必装）或 **Typora** 直接打开浏览与写作，不绑定任何专有软件；同时提供 macOS / Windows 桌面端与本地工作台，不敲命令也能新建知识库、看备份和连接常用工具。
  - **AI 帮忙干活**：装上 `qbase-vault` Skill 后，Codex、Claude Code、Antigravity (`agy`)、Pi、DSH、WorkBuddy 等任意 AI 助手都能帮你记日记、理资料、追项目、整截图、查历史——模型按月换代，你的笔记和上下文按年留在本地，随时换最强 Agent 不用搬家。
  - **背后自动兜底**：配套工具自动用 Git 管文本版本历史、用独立素材库（`assets/blobs/`）管图片与 PDF 附件并自动做本地备份，彻底关掉 AI 也能独立使用。
  - **目录分工清晰**：`daily/`（时间流记录）、`projects/`（有界项目）、`domains/`（长期领域，含 `backlog` / `planning`）、`wiki/`（提炼后的稳定知识）、`raw/`（只读外部原件）、`inbox/`（待消化）与 `works/`（纯人类慢思考与长文写作区）。

> **如果用户在引导过程中继续追问核心逻辑**（例如：「这套方案的底层逻辑是什么？」「为什么这样分目录？」「和直接用 Obsidian / Notion / 传统笔记软件的本质区别？」「AI 在里面怎么站位、为什么要留纯人类写作区？」），**请直接拉取阅读核心方法论 [`https://qbase.zgq.me/docs/methodology.md`](https://qbase.zgq.me/docs/methodology.md)**（涉及具体配置字段、Binary Guard、备份或外部应用契约时拉取 [`https://qbase.zgq.me/spec/protocol-v0.md`](https://qbase.zgq.me/spec/protocol-v0.md)），基于原文准确作答，不要只凭上面的简短摘要泛泛发挥。

讲完后，可以顺手附一句「如果想先了解背后的设计逻辑，可以直接问我，也可以看[核心方法论](https://qbase.zgq.me/methodology.html)」，然后询问用户是否准备开始安装与配置。

---

## 前置 · 权限与沙箱引导（桌面 / 编码客户端必读）

若当前 Agent 运行在带有沙箱或审批限制的桌面 / 编码客户端中（例如 ChatGPT / Codex 桌面端、Claude Code 等），在安装 `qbase`、写入客户端 Skill 目录或同步系统本机自动备份目录时，联网或访问当前目录之外的路径可能会被客户端安全策略拦截。

**纯网页聊天 AI 兜底**：如果当前对话环境没有本机文件读写或终端执行能力（例如普通网页版聊天 AI），不要假装能探测本机，也不要让用户照着一串命令自行排障。请直接说明网页对话无法访问本机文件与安装工具，引导用户前往 [`https://qbase.zgq.me/download.html`](https://qbase.zgq.me/download.html) 下载桌面端；之后可搭配支持本地目录的 AI 客户端（如 Codex、WorkBuddy、Claude Code、Antigravity）一起使用。

遇到拦截时，必须遵守以下原则：

- **严禁直接甩终端命令**：不要把一大段 `curl`、`export PATH` 或 `~/.zshrc` 配置命令直接抛给非技术用户自行排障。
- **先用人话说明原因并引导界面放行**：清楚告知用户「安装 `qbase` 工具、装入 Skill 以及写入系统本机自动备份目录，需要联网并访问当前文件夹之外的系统路径，目前被客户端的安全限制拦住了」，并引导用户在客户端界面放开权限（例如 Codex / ChatGPT 桌面端左下角切换为「完全访问权限」，或在弹窗中点击「允许」）。
- **放开后由 Agent 一站式代劳**：用户放开权限后，由 Agent 直接继续完成安装、Skill 装入、初始化与首次备份；**仅当用户主动选择自己动手时**，才提供对应的终端命令。

---

## 1. 探测本机环境（只读，先不修改）

在动手前，安静检查以下信息并向用户汇报结果：

1. **操作系统与架构**：macOS (Apple Silicon) / Linux (x64) / Windows (x64)。
2. **是否已有 `qbase` 桌面端、CLI 与知识库**：
   - 检查 `qbase --version`（若找不到，检查 `~/.local/bin/qbase` 或 Windows `%LOCALAPPDATA%\Programs\qbase\managed\bin\qbase.cmd`）；
   - 检查是否已安装桌面端（macOS：`/Applications/qbase.app` 或 `~/Applications/qbase.app`；Windows：`%LOCALAPPDATA%\Programs\qbase\qbase.exe`）；
   - 若 `qbase` 可用，顺手运行只读的 `qbase vault list` 查看是否已有登记的知识库。
3. **已安装的 AI 客户端目录**（仅探测存在性，用于后续 `qbase skill install`）：
   - Codex (`~/.codex`)、Claude Code (`~/.claude`)、Antigravity（共享目录 `~/.gemini/config`，覆盖独立 App、Gemini 内嵌、IDE 与 CLI；历史目录 `~/.gemini/antigravity`、`~/.gemini/antigravity-cli`、`~/.gemini/antigravity-ide` 中已有的安装会一并更新，设置 `AGY_HOME` 时仅使用指定目录）、Pi (`~/.pi`)、DSH (`~/.dsh`)、WorkBuddy (`~/.workbuddy`)，或用户指定的其他目录。

> **桌面端接棒原则**：如果探测发现用户已经通过桌面端装好 `qbase` 并建好了知识库，**不要重复运行安装脚本**；只需核对当前 AI 客户端是否已装入 `qbase-vault` Skill（若缺少则补跑 `qbase skill install`），然后直接跳到 **§5** 带用户跑通第一轮真实协作。

---

## 2. 交互式确认安装路线与目录（一次问清）

根据操作系统和用户偏好分流为两条路线（最终汇合到同一套本地目录与 §5 上手闭环）：

### 2.1 选择安装路线（仅当尚未安装 `qbase` 时）

- **路线 A · 桌面端起步（macOS Apple Silicon / Windows x64 推荐，尤其非技术用户或偏好图形界面）**：
  - Agent 先读取 [`https://qbase.zgq.me/docs/download.md`](https://qbase.zgq.me/docs/download.md) 获取当前最新版本号、官方直链与 SHA-256 摘要（不要凭记忆编 URL），同时把可视化下载页 [`https://qbase.zgq.me/download.html`](https://qbase.zgq.me/download.html) 发给用户：
    - **macOS（Apple Silicon）**：下载经签名公证的 `.dmg`，将 `qbase` 拖入「应用程序」；首次打开按界面引导即可自动安装本地服务、命令行入口并新建或接入知识库。（若知识库放在「文稿 / 桌面 / 下载」等系统受保护目录，提醒用户在系统弹出目录访问授权窗口时点击「允许」。）
    - **Windows（x64）**：提前用平实语言打预防针——当前早期内测安装包尚未签发代码签名且初期下载量较少，通过浏览器下载与首次双击运行时可能先后触发两道 Microsoft Defender SmartScreen 保护提示：
      1. 浏览器拦截下载时点击 **「删除 ▾ → 保留 → 显示详细信息 → 仍然保留」**；
      2. 双击安装器弹出「Windows 已保护你的电脑」时点击 **「更多信息 → 仍要运行」**。
      同时告知可用 `Get-FileHash -Algorithm SHA256` 对照下载页或 `SHA256SUMS.txt` 校验完整性；如果用户不想处理未签名安装包弹窗，直接平滑切到下方 **路线 B**（PowerShell 脚本 + `qbase ui` 浏览器工作台）。
  - 用户装完桌面端并走完首次引导后回到对话，Agent 复核 `qbase --version`、`qbase vault list` 与当前客户端的 `qbase-vault` Skill（缺则补装），无缝接棒进入 **§5**。
- **路线 B · Agent 一站式 CLI 起步（Linux / 偏好终端 / Windows 免弹窗替代）**：
  - 说明 `qbase` 内测版安装包自带隔离的 Node 与精简 Git 运行时，不会污染本机已有开发环境，确认后由 Agent 一站式完成 **§3–§4**；装好后可选运行 `qbase ui` 在浏览器打开本地工作台（macOS 后续也可随时通过 `qbase gui install` 补装桌面端）。

### 2.2 确认知识库目录（走路线 B 或桌面端尚未建仓时一次问清）

用日常白话问清，首次沟通不要裸抛 `~/` 路径符号：

- **选项 A · 新建知识库**：默认建在个人目录下的 `qbase/my-qbase` 文件夹（`~/qbase/my-qbase`），避开容易被 iCloud 或 OneDrive 接管的桌面与文稿目录。也可由用户指定位置。
- **选项 B · 接入已有的本地笔记文件夹或 Obsidian 仓库**：由用户告诉文件夹位置；先只读扫描目录结构，不移动、不重命名也不覆盖已有笔记。（若用户此前未接触过 Obsidian，可附一句说明：Obsidian 是一款可选的免费本地笔记软件，不装也完全不影响使用 `qbase`。）

---

## 3. 安装 `qbase` CLI 与 `qbase-vault` Skill

得到用户确认后执行（若用户已通过路线 A 装好桌面端并自动配置了本地服务，可跳过 3.1 直接核对 3.2）：

### 3.1 安装 CLI（若尚未安装）

- **macOS / Linux**：
  ```bash
  curl -fsS https://qbase.zgq.me/install.sh -o /tmp/qbase-install.sh && sh /tmp/qbase-install.sh
  rm -f /tmp/qbase-install.sh
  export PATH="$HOME/.local/bin:$PATH"
  qbase --version
  ```
- **Windows (PowerShell)**：
  ```powershell
  Invoke-WebRequest -UseBasicParsing https://qbase.zgq.me/install.ps1 -OutFile "$env:TEMP\qbase-install.ps1"
  & "$env:TEMP\qbase-install.ps1"
  qbase --version
  ```
  > 若 PowerShell 执行策略受限，切勿要求用户关闭系统防护；可改从 `https://qbase.zgq.me/download.html` 或 GitHub 发布页下载 `qbase-setup-<版本号>.exe` 安装器，并按 §2.1 说明核验 SHA-256 与放行 SmartScreen。

### 3.2 装入 `qbase-vault` Agent Skill

```bash
qbase skill install
```

- 如果本机只检测到一个客户端，会自动装入。
- 如果检测到多个客户端，询问用户要装到哪几个，分别用 `qbase skill install --target <codex|claude|agy|pi|dsh|workbuddy>` 安装；其他客户端用 `--dir <skills-dir>`。
- 刚为当前助手安装后，本次会话优先读取安装目录下的 `qbase-vault/SKILL.md`，按需读取同包文件。仅在确认安装的是官网快照，或版本与摘要均与官网一致时，才读取官网单文件 `https://qbase.zgq.me/skills/qbase-vault/SKILL.md`。

---

## 4. 初始化或接入知识库（若桌面端尚未建仓）

- **新建目录**：
  ```bash
  qbase init <目标目录> --name <名称>
  ```
  `qbase init` 会自动建好 7 区目录、`AGENTS.md`、`wiki/index.md` + `log.md`、初始 Git 快照，并在系统本地应用数据目录绑定一份默认备份镜像（`.obsidian/` 与 `.DS_Store` 默认忽略）。
- **接入已有 Obsidian Vault / 笔记目录**：
  1. 先列出顶层目录，向用户展示将如何映射（保留原有目录名，不强行搬迁现有笔记）。
  2. 确认后运行 `qbase init <已有目录>`（或按需在 `.qbase/config.yaml` 的 `roles` 中配置目录映射），再跑 `qbase check` 确认结构健康。

---

## 5. 带用户跑通第一个真实动作并完成日常交接（上手闭环）

初始化完成后，不要直接结束在「安装成功」或「已保存快照 `xxxxxxx`」，而是带用户完成一个立即可感知的真实小任务，并做好日常用法交接：

1. **提议做一个真实小任务**（默认只给 1–2 个低门槛选项，或让用户自由说一句话）：
   - 「要不要现在把你最近在思考的一件事记进今天的日记（`daily/`）？」
   - 「或者告诉我你手头正在推进的一个项目，我帮你建好第一个项目页？」
2. **存档并用人话汇报结果**：完成小任务后，调用 `qbase snapshot save -m "..."` 存下第一份正式存档（**不要用裸 `git commit`**；若触发沙箱拦截，按「前置 · 权限与沙箱引导」说明并放行后补跑 `qbase backup sync`）。汇报时用自然语言说清**记到了哪个文件、已经自动存档并完成本机备份**，不要裸抛 7 位 commit hash。
3. **跑通之后怎么日常用（4 点必交接）**：
   1. **把知识库文件夹设为客户端的项目 / 工作目录**：明确引导用户把刚建好的 `my-qbase`（或接入的文件夹）添加到当前桌面客户端的项目列表中（例如在 Codex 桌面端点击「选择项目」添加 `my-qbase`），这样以后每次新开对话都会直接连上你的知识库，不必每次重新指路。
   2. **日常直接用自然语言对话即可**：记待办、理资料、整理截图附件、查以前记过的内容、让 AI 提炼总结，全都可以直接说人话，无需记忆任何命令行。目录不用一开始就搭全，先照自己的习惯记，等哪天找起来费劲了，再一起调整。
   3. **会话可以随时丢弃重开**：聊完一个话题、确认已存档后，随时关掉窗口新开对话即可——真正的记忆都在本地知识库文件夹里，不绑死在单条聊天记录上。
   4. **随时可换工具、也可搭配桌面端与本地编辑器**：同一个文件夹随时可以换其他 AI 助手（如 WorkBuddy、Claude Code、Antigravity 等）继续协作，也可以随时用免费的本地笔记软件 **Obsidian** 或 **Typora** 浏览与写长文（打开 Obsidian，点击左下角「仓库切换器 → 管理仓库 → 打开本地仓库」，选择知识库目录）。若已安装 qbase 桌面端，还可在系统托盘一键切换知识库、拉起 Obsidian / AI 助手，并在设置页查看本地服务状态与日志目录。
4. **顺手交代后续更新方式**：
   - 桌面端默认开启自动检查更新。两端都可检查更新、单独升级本地服务。macOS 桌面端支持应用内自动更新，Windows 桌面端需下载新版安装包覆盖安装。
   - 在对话里直接说「检查一下 qbase 有没有更新」也可由 Agent 走 `qbase update check` → `qbase update`（以及同步新版 Skill）完成升级；旧版解压式 Windows 安装目录不支持 `qbase update`，请先卸载后再安装新版。

---

## 延伸参考（按需读取）

- 下载页（人类版）：`https://qbase.zgq.me/download.html`
- 下载与校验单源（Markdown）：`https://qbase.zgq.me/docs/download.md`
- 核心方法论：`https://qbase.zgq.me/docs/methodology.md`
- 人类版快速上手：`https://qbase.zgq.me/docs/quickstart.md`
- CLI 常用命令与 Skill 参考：`https://qbase.zgq.me/docs/skill.md`
- Skill 正文：`https://qbase.zgq.me/skills/qbase-vault/SKILL.md`
- 协议规范 v0：`https://qbase.zgq.me/spec/protocol-v0.md`
- 版本与摘要清单：`https://qbase.zgq.me/manifest.json`
