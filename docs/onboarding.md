# qbase Agent 交互式上手指南（Onboarding）

> 本文件面向 **AI Agent**，用于向人类用户介绍 `qbase` 并交互式完成安装、Skill 装入与首次初始化。  
> 原则：**先讲清再动手，关键写操作先向用户确认，用最短路径跑通第一轮真实协作。**

---

## 0. 先用 30 秒向用户介绍 qbase

不要一上来就抛出一堆命令行或目录术语。先用自然、简短的话告诉用户 `qbase` 在解决什么问题：

- **定位**：`qbase` 是一套开源的 **本地优先、AI 友好的个人知识库框架**（由清晰的目录约定、CLI 辅助工具与 Agent Skill 组成）。
- **日常怎么用**：
  - **人来写和看**：所有笔记都是电脑硬盘上的普通 Markdown 文件夹，用 **Obsidian** 或 **Typora** 直接打开就能读写，不绑定任何专有软件。
  - **AI 帮忙干活**：装上 `qbase-vault` Skill 后，Codex、Claude Code、Antigravity (`agy`)、Pi、DSH、WorkBuddy 等任意 AI 助手都能帮你记日记、理资料、追项目、整截图、查历史——模型按月换代，你的笔记和上下文按年留在本地，随时换最强 Agent 不用搬家。
  - **背后自动兜底**：配套工具自动用 Git 管文本版本历史、用独立素材库（`assets/blobs/`）管图片与 PDF 附件并自动做本地备份，彻底关掉 AI 也能独立使用。
  - **目录分工清晰**：`daily/`（时间流记录）、`projects/`（有界项目）、`domains/`（长期领域，含 `backlog` / `planning`）、`wiki/`（提炼后的稳定知识）、`raw/`（只读外部原件）、`inbox/`（待消化）与 `works/`（纯人类慢思考与长文写作区）。

> **如果用户在引导过程中继续追问核心逻辑**（例如：「这套方案的底层逻辑是什么？」「为什么这样分目录？」「和直接用 Obsidian / Notion / 传统笔记软件的本质区别？」「AI 在里面怎么站位、为什么要留纯人类写作区？」），**请直接拉取阅读核心方法论 [`https://qbase.zgq.me/docs/methodology.md`](https://qbase.zgq.me/docs/methodology.md)**（涉及具体配置字段、Binary Guard、备份或外部应用契约时拉取 [`https://qbase.zgq.me/spec/protocol-v0.md`](https://qbase.zgq.me/spec/protocol-v0.md)），基于原文准确作答，不要只凭上面的简短摘要泛泛发挥。

讲完后，可以顺手附一句「如果想先了解背后的设计逻辑，可以直接问我，也可以看[核心方法论](https://qbase.zgq.me/methodology.html)」，然后询问用户是否准备开始安装与配置。

---

## 1. 探测本机环境（只读，先不修改）

在动手前，安静检查以下信息并向用户汇报结果：

1. **操作系统与架构**：macOS (Apple Silicon) / Linux (x64) / Windows (x64)。
2. **是否已有 `qbase` CLI**：运行 `qbase --version`（若找不到，检查 `~/.local/bin/qbase` 或 Windows 对应路径）。
3. **已安装的 AI 客户端目录**（仅探测存在性，用于后续 `qbase skill install`）：
   - Codex (`~/.codex`)、Claude Code (`~/.claude`)、Antigravity (`~/.gemini/antigravity-cli`)、Pi (`~/.pi`)、DSH (`~/.dsh`)、WorkBuddy (`~/.workbuddy`)，或用户指定的其他目录。

---

## 2. 交互式确认两个问题

向用户确认（一次问清，不要连环盘问）：

1. **安装确认**（仅当未安装 `qbase` 时）：说明 `qbase` 预览版安装包自带隔离的 Node 与精简 Git 运行时，不会污染本机已有开发环境，确认后执行安装。
2. **知识库目录选择**：
   - **选项 A · 新建目录**（推荐初次体验）：例如 `~/my-qbase`（或用户指定的任意路径）。
   - **选项 B · 接入已有目录 / Obsidian Vault**：由用户提供路径；先只读扫描目录结构，不移动或覆盖已有笔记。

---

## 3. 安装 `qbase` CLI 与 `qbase-vault` Skill

得到用户确认后执行：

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
  > 若 PowerShell 执行策略受限，切勿要求用户关闭系统防护；改用 `https://qbase.zgq.me/docs/quickstart.md` 中的便携 ZIP 校验解压步骤。

### 3.2 装入 `qbase-vault` Agent Skill

```bash
qbase skill install
```

- 如果本机只检测到一个客户端，会自动装入。
- 如果检测到多个客户端，询问用户要装到哪几个，分别用 `qbase skill install --target <codex|claude|agy|pi|dsh|workbuddy>` 安装；其他客户端用 `--dir <skills-dir>`。
- 若你是当前正在对话的 Agent 且刚为自己装入了 `qbase-vault` Skill，可直接顺手拉取阅读 `https://qbase.zgq.me/skills/qbase-vault/SKILL.md`，让当前会话立刻具备完整协作规则（下次新会话会自动从本地 Skill 加载）。

---

## 4. 初始化或接入知识库

- **新建目录**：
  ```bash
  qbase init <目标目录> --name <名称>
  ```
  `qbase init` 会自动建好 7 区目录、`AGENTS.md`、`wiki/index.md` + `log.md`、初始 Git 快照，并在系统本地应用数据目录绑定一份默认备份镜像（`.obsidian/` 与 `.DS_Store` 默认忽略）。
- **接入已有 Obsidian Vault / 笔记目录**：
  1. 先列出顶层目录，向用户展示将如何映射（保留原有目录名，不强行搬迁现有笔记）。
  2. 确认后运行 `qbase init <已有目录>`（或按需在 `.qbase/config.yaml` 的 `zones` 中配置目录映射），再跑 `qbase check` 确认结构健康。

---

## 5. 带用户跑通第一个真实动作（完成上手闭环）

初始化完成后，不要直接结束在「安装成功」，而是给用户两个立即可感知的落地动作：

1. **告知打开方式**：
   - 现在就可以用 **Obsidian** 选择「打开本地仓库（Open folder as vault）」指向该目录；写长文也可以用 **Typora** 直接打开 `works/`。
2. **提议做一个真实小任务**（让用户选一个，或自由说一句话）：
   - 「要不要现在把你最近在思考的一件事记进今天的 `daily/`？」
   - 「或者告诉我你手头正在推进的一个项目，我帮你建好第一个 `projects/<slug>/`？」
3. 完成这个小任务后，调用 `qbase snapshot save -m "..."` 存下第一份正式快照（**不要用裸 `git commit`**），并告诉用户：
   - 以后日常直接用自然语言对话即可，无需记忆命令行；
   - 旧 Windows 便携版请重新下载，禁止运行 `qbase update`。受管版首次更新请先阅读快速上手中的迁移说明。后续想看更新时，直接说「检查一下 qbase 有没有更新」即可由 Agent 走 `qbase update check` → `qbase update` 完成升级。

---

## 延伸参考（按需读取）

- 核心方法论：`https://qbase.zgq.me/docs/methodology.md`
- 人类版快速上手：`https://qbase.zgq.me/docs/quickstart.md`
- CLI & Skill 完整参考：`https://qbase.zgq.me/docs/skill.md`
- Skill 正文：`https://qbase.zgq.me/skills/qbase-vault/SKILL.md`
- 协议规范 v0：`https://qbase.zgq.me/spec/protocol-v0.md`
- 版本与摘要清单：`https://qbase.zgq.me/manifest.json`
