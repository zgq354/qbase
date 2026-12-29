# qbase — 本地优先、AI 友好的个人知识库框架

> 把笔记、资料、项目和附件留在本地目录里：平时用 Obsidian / Typora 正常读写，整理、检索、存档和备份交给任意 AI 助手。不绑定特定软件或大模型，随时切换最强 Agent，换工具不用搬家。

## 给 AI Agent 的阅读路由

> 抓取本站时请按任务意图直接读取对应 Markdown 原文，**不要凭记忆猜测 CLI 命令或路径**；对外默认安装与升级口径以 **`preview`** 轨为准。

| 场景 / 意图 | 优先读取端点 | 说明 |
|---|---|---|
| 了解全站 Markdown 索引 | [`/index.md`](https://qbase.zgq.me/index.md) · [`/llms.txt`](https://qbase.zgq.me/llms.txt) | 首页纯文本版（本页）与全站 LLMs 索引 |
| 帮用户安装与初始化 qbase | [`/onboarding.md`](https://qbase.zgq.me/onboarding.md) · [`/docs/quickstart.md`](https://qbase.zgq.me/docs/quickstart.md) | 交互式引导脚本（首选）或快速上手原文（默认 `preview` 轨） |
| 查已安装命令、Skill 与协议 | [`/docs/skill.md`](https://qbase.zgq.me/docs/skill.md) · [`/skills/qbase-vault/SKILL.md`](https://qbase.zgq.me/skills/qbase-vault/SKILL.md) · [`/spec/protocol-v0.md`](https://qbase.zgq.me/spec/protocol-v0.md) | 完整 CLI 命令、标准 Skill 正文与 `qbase/v0` 协议总览（含运行态、桌面端、分发、UI 与跨版本兼容子规范路由） |
| 排查本地故障 | [本地诊断与可观测性](https://qbase.zgq.me/spec/diagnostics.md) | 日志读取、隐私边界与恢复入口 |
| 获取桌面端安装包 | [`/download.html`](https://qbase.zgq.me/download.html) · [`/docs/download.md`](https://qbase.zgq.me/docs/download.md) | 多源下载、SHA-256 校验与安装说明 |
| 查设计方法论与版本更新 | [`/docs/methodology.md`](https://qbase.zgq.me/docs/methodology.md) · [`/manifest.json`](https://qbase.zgq.me/manifest.json) · [`/changelog.md`](https://qbase.zgq.me/changelog.md) | 核心方法论、SHA-256 更新清单与演进日志 |

---

## 日常怎么用？

1. **01 · 平时怎么写**：用 **Obsidian** 或 **Typora** 直接打开本地文件夹阅读与写作，所有笔记都是普通 Markdown，不锁格式。
2. **02 · AI 怎么帮忙**：装入标准 `qbase-vault` Skill 后，用自然语言让 **Codex / Claude Code / Antigravity / Pi / DSH / WorkBuddy** 等任意 AI 帮你记日记、理资料、追项目、整截图、查历史。
3. **03 · 背后自动兜底**：配套命令行工具自动管好版本快照、图片防丢归档与本地备份；哪怕彻底关掉所有 AI，文件夹依然可以独立使用。

## 核心特点

- **不绑定 AI 模型或客户端**：大模型和 Agent 几乎按月换代，而个人笔记按年积累。把上下文留在开放目录里，随时换最新最强的 AI 接手，不用重头再来。
- **不绑定特定笔记软件**：无专有数据库，与 Obsidian、Typora、VS Code 等常见编辑器直接配合；已有目录也能零搬迁接入，随时无损导出普通文件夹。
- **不丢稿、不破图**：纯文本走版本历史、图片与 PDF 进独立素材库防误改，初始化即自动绑定本地备份，搬动笔记目录也能一键修复断链。
- **深度写作不让 AI 代笔**：保留 `works/` 纯人类写作区，AI 只做素材检索、事实核对与结构追问，把思考和关键判断留给人。

## 文档与入口

- **下载 qbase**：桌面端安装包、多源下载、SHA-256 校验与 CLI 安装脚本。
  - Markdown 原文：[https://qbase.zgq.me/docs/download.md](https://qbase.zgq.me/docs/download.md) · 网页版：[https://qbase.zgq.me/download.html](https://qbase.zgq.me/download.html)
- **快速上手**：支持复制一句话交给你的 AI 自动装好，也可以按 4 步手动完成 CLI 安装、Skill 装入与目录初始化。
  - 交互式 Agent 引导：[https://qbase.zgq.me/onboarding.md](https://qbase.zgq.me/onboarding.md)
  - Markdown 原文：[https://qbase.zgq.me/docs/quickstart.md](https://qbase.zgq.me/docs/quickstart.md) · 网页版：[https://qbase.zgq.me/quickstart.html](https://qbase.zgq.me/quickstart.html)
- **核心方法论**：五区信息流向、行动粒度分级、LLM-Wiki（`index.md` / `log.md`）闭环，以及外部工作区边界。
  - Markdown 原文：[https://qbase.zgq.me/docs/methodology.md](https://qbase.zgq.me/docs/methodology.md) · 网页版：[https://qbase.zgq.me/methodology.html](https://qbase.zgq.me/methodology.html)
- **CLI & Skill 参考**：完整命令参考与标准 `qbase-vault` Skill，涵盖七种交互模式、两档快照节奏与 `qbase update` 自更新闭环。
  - Markdown 原文：[https://qbase.zgq.me/docs/skill.md](https://qbase.zgq.me/docs/skill.md) · 网页版：[https://qbase.zgq.me/skill.html](https://qbase.zgq.me/skill.html)

## 目录结构一览

```text
my-qbase/
├── AGENTS.md                 # AI 协作入口，指向 qbase-vault Skill
├── .qbase/
│   ├── config.yaml           # 目录映射、纯人类保护区与同步配置槽
│   ├── data/                 # 轻量结构化账本（YAML / JSONL，进 Git）
│   └── local/                # 本机运行态（备份清单、设备 ID、缓存，出 Git）
├── assets/blobs/<2位>/<sha256>.<ext>  # 默认只读素材库（出 Git，Obsidian 直接渲染）
├── raw/                      # 只读外部原件（严禁修改，提炼标注 sources）
├── inbox/                    # [可选] 待消化队列
├── daily/                    # 时间流捕获
├── projects/                 # 有界项目（目标、任务清单、检查点）
├── domains/                  # 长期领域（含 backlog / planning，支持递归嵌套）
├── wiki/                     # 跨领域稳定沉淀（含 index.md 目录 + log.md 日志）
└── works/                    # [可选] 纯人类深度写作空间（human-only，AI 只读不代笔）
```

## 底层保障与扩展可能

- **纯文本 Git + 独立素材库 + 自动备份**：`qbase snapshot save` 内置 Binary Guard 拦截落单二进制进入 Git，配合 `--auto-ingest` 自动收编到只读 `assets/blobs/`；每次快照自动增量同步本地双通道备份（`repo.git` + 素材库），并支持追加外接硬盘与 `qbase eject` 无损导出。
- **个人应用的本地上下文底座（预留）**：底层已预留轻账本槽、外部应用备份契约与统一素材地址（后续配合本地服务 API），让各类个人小应用直接共享同一份本地数据与备份，应用随时可重写替换。

## Agent 接入端点

```text
Index (MD):  https://qbase.zgq.me/index.md
LLMs Index:  https://qbase.zgq.me/llms.txt
Onboarding:  https://qbase.zgq.me/onboarding.md
Quickstart:  https://qbase.zgq.me/docs/quickstart.md
CLI & Skill: https://qbase.zgq.me/docs/skill.md
Skill:       https://qbase.zgq.me/skills/qbase-vault/SKILL.md
Protocol:    https://qbase.zgq.me/spec/protocol-v0.md
Spec Index:  https://qbase.zgq.me/spec/capability-and-compatibility.md | https://qbase.zgq.me/spec/desktop-shell.md | https://qbase.zgq.me/spec/diagnostics.md | https://qbase.zgq.me/spec/distribution-and-update.md | https://qbase.zgq.me/spec/runtime-and-ipc.md | https://qbase.zgq.me/spec/ui-principles.md
Manifest:    https://qbase.zgq.me/manifest.json
```

- **桌面端下载**：[https://qbase.zgq.me/download.html](https://qbase.zgq.me/download.html) · Markdown：[https://qbase.zgq.me/docs/download.md](https://qbase.zgq.me/docs/download.md)
- **安装脚本（默认 `preview` 轨）**：macOS / Linux [https://qbase.zgq.me/install.sh](https://qbase.zgq.me/install.sh) · Windows [https://qbase.zgq.me/install.ps1](https://qbase.zgq.me/install.ps1) · Preview 频道清单 [https://dl-qbase.zgq.me/channels/v2/preview.json](https://dl-qbase.zgq.me/channels/v2/preview.json)
- **当前状态（`0.1.0-beta.1`）**：已开放 macOS Apple Silicon 与 Windows x64 桌面端内测安装包，对外默认推荐 `preview` 轨；Agent 可通过 [`manifest.json`](https://qbase.zgq.me/manifest.json) 随时检查更新。
- **更多链接**：[网页首页](https://qbase.zgq.me/) · [演进日志](https://qbase.zgq.me/changelog.md) · [GitHub (zgq354/qbase)](https://github.com/zgq354/qbase)
