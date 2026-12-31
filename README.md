# qbase

**本地优先、AI 友好的个人知识库框架。**

把笔记、资料、项目和附件留在本地目录里：平时用 Obsidian / Typora 正常读写，整理、检索、存档和备份交给任意 AI 助手。底层以开放的目录规范、纯文本 Git 快照与独立二进制素材库做保障，不绑定特定软件或大模型，随时切换最强 Agent，换工具不用搬家：

- **Obsidian 开箱可读**：纯 Markdown 与普通相对路径素材，脱离特定软件直接可读；
- **Git 文本快照 + 二进制隔离**：内置 Binary Guard 阻止未受管大文件污染 Git，素材按 `sha256` 落只读 `assets/blobs/`；
- **不绑定模型与 Agent**：通过标准 `AGENTS.md` 与 `qbase-vault` Agent Skill，兼容 Codex、Claude Code、Antigravity (`agy`)、Pi、DSH、WorkBuddy 等客户端，随时切换最新最强 Agent 协同工作；
- **可扩展为个人应用底座**：支持在个人工作台与自建小应用中消费同一套目录上下文，外部应用持久化数据可通过 `path` / `command` 契约接入统一备份。

> 官网与文档：[qbase.zgq.me](https://qbase.zgq.me)（[下载页](https://qbase.zgq.me/download.html) · [核心方法论](https://qbase.zgq.me/methodology.html) · [快速上手](https://qbase.zgq.me/quickstart.html) · [CLI & Skill](https://qbase.zgq.me/skill.html)）  
> 方法论溯源：[《从知识管理到个人数字基建》](https://zgq.me/posts/personal-digital-infrastructure/) · [0xFFFF Wiki · 自我管理体系的建立](https://wiki.0xffff.one/getting-started/self-management)  
> 讨论社区：[0xFFFF](https://0xffff.one)

---

## 核心理念

1. **只管内核，不绑定工具**：模型按月换代，上下文按年沉淀。将个人判断、决策推导与长期经验留在开放目录中，避免被单一软件或模型默认值锁定。
2. **协议与方法论合一**：清晰区分只读原件（`raw/`）、时间捕获（`daily/`）、有界行动（`projects/`）、长期责任边界（`domains/`）与跨领域稳定沉淀（`wiki/`），并内置 LLM-Wiki 轻量闭环（`wiki/index.md` + `wiki/log.md`）。
3. **保留纯人类慢思考空间**：默认 `human_only_paths` 只包含 `works/`。用户主导 `inbox/` 的分流，助手可按规则轻记录。额外只读区以本仓配置为准。即使彻底关闭所有 AI，纯编辑器 / Obsidian / Typora + Git 仍可独立运转。
4. **清晰数据面，备份极简**：
   - **文本与协议配置**（`AGENTS.md`、Markdown、`.qbase/config.yaml`、轻量文本账本 `.qbase/data/`）→ 进 Git
   - **不可变二进制素材**（`assets/blobs/<前2位>/<sha256>.<ext>`，默认只读）→ 出 Git，内容寻址去重
   - **本机运行态与缓存**（`.qbase/local/`，索引、锁、本机备份目标与外部应用备份契约）→ 出 Git，可随时重建

完整备份只需两样：**Git 仓库 + `assets/blobs/`**（以及可选的外部应用备份产物）。

---

## 快速上手

以 **Skill + CLI** 最小闭环起步（自带私有 Node 与精简 Git 运行时，无需预装开发环境）：

**macOS / Linux：**

```bash
curl -fsS https://qbase.zgq.me/install.sh -o qbase-install.sh && sh qbase-install.sh
export PATH="$HOME/.local/bin:$PATH"
```

**Windows (PowerShell)**

请在允许运行脚本的 PowerShell 中执行。Windows 用户也可从[官网下载页](https://qbase.zgq.me/download.html)或 GitHub 发布页下载安装包 `qbase-setup-<版本号>.exe`。

```powershell
Invoke-WebRequest -UseBasicParsing https://qbase.zgq.me/install.ps1 -OutFile qbase-install.ps1
./qbase-install.ps1
```

安装后即可装入 Skill、初始化目录并开始协作：

```bash
# 1. 装入 Agent Skill（支持 codex / claude / agy / pi / dsh / workbuddy 或 --dir）
qbase skill install

# 2. 初始化个人知识库目录（或直接映射已有 Obsidian Vault）
qbase init ~/qbase/my-qbase --name my-qbase
```

后续更新时，先运行 `qbase update check --json`，优先核对目标通道的独立更新摘要。经用户确认后执行 `qbase update`，切轨时指定 `--channel <name>`。完成后重新运行 `qbase update check --json`。若提示版本不足或已装 Skill 不兼容，先升级到满足要求的同轨 CLI 再复查。状态不可用时先排查，不能据此判定已是最新。若 `qbase --help` 列出 `skill update`，用 `qbase skill update --all` 批量更新或用 `qbase skill update --target <name>` 指定助手。旧版（如 beta.3）用 `qbase skill install --target <name>` 逐个更新。

完整上手步骤见 [`docs/quickstart.md`](docs/quickstart.md)，CLI 命令与 Skill 协作契约见 [`docs/skill.md`](docs/skill.md)。

---

## 仓库结构

```text
qbase/
├── docs/                  # 文档与协议真源
│   ├── methodology.md     # 核心方法论（官网单源）
│   ├── quickstart.md      # 快速上手指南（官网单源）
│   ├── skill.md           # CLI & Skill 使用参考（官网单源）
│   ├── onboarding.md      # Agent 交互式引导安装说明（官网单源）
│   ├── roadmap.md         # 对外演进路线图
│   └── spec/              # 协议与方法论 v0 权威规范、模板及 Delta 变更记录
│       ├── protocol-v0.md                # 文件协议与子规范索引
│       ├── runtime-and-ipc.md            # 本地服务与通信
│       ├── desktop-shell.md              # 桌面端
│       ├── distribution-and-update.md    # 安装、更新与卸载
│       ├── diagnostics.md                # 本地诊断与排障
│       ├── ui-principles.md              # 界面架构与体验
│       ├── capability-and-compatibility.md # 能力协商与兼容
│       ├── capabilities.json             # 能力清单
│       ├── templates/     # config.yaml、schema.yaml、单屏 AGENTS.md
│       └── changes/       # 轻量 Delta 变更记录
├── skills/
│   └── qbase-vault/       # 对外分发的标准 Agent Skill（SKILL.md）
├── packages/              # 开源源码包
│   ├── core/              # @qbase/core：零宿主依赖的纯 TypeScript 协议内核
│   ├── runtime-node/      # @qbase/runtime-node：Node 24 CLI / 本地服务 与私有 Git 封装
│   ├── ui/                # @qbase/ui：纯静态 Web UI
│   └── shell-tauri/       # Tauri v2 桌面端
├── examples/
│   └── minimal-vault/     # 最小可跑示例仓（Obsidian 开箱可读）
├── site/                  # qbase.zgq.me 静态站（由 scripts/sync-site.mjs 同步并经 Pages 部署）
├── scripts/               # 站点同步（sync-site.mjs）与多通道打包发布脚本（scripts/release/）
├── .github/workflows/     # CI 校验、main 自动发布 canary、手动发布 beta 与 macOS / Windows 桌面端构建工作流
└── CHANGELOG.md           # 变更日志（同步发布至 qbase.zgq.me/changelog.md）
```

---

## 当前状态

日常安装与升级以 **`beta`** 为准。`canary` 供开发自测。本地文件夹、CLI 与 Agent Skill 可以独立完成记录、素材整理、快照和备份。

- 运行 `qbase ui` 可打开浏览器工作台，与桌面端共用本地服务，支持新建或接入知识库、管理跟踪列表及连接常用应用。
- 桌面端构建覆盖 macOS（签名公证）与 Windows（x64），可用 `qbase gui status` 查询状态。两端都可检查更新、单独升级本地服务。macOS 桌面端支持应用内自动更新，Windows 桌面端需下载新版安装包覆盖安装。
- 设置页支持重启、修复和安全卸载本地服务。服务无法启动时，可运行 `qbase logs` 离线排障。

详见 [`docs/spec/protocol-v0.md`](docs/spec/protocol-v0.md)、[`docs/skill.md`](docs/skill.md)、[`docs/roadmap.md`](docs/roadmap.md) 与 [`CHANGELOG.md`](CHANGELOG.md)。

## 本地开发与贡献

需要 Node.js 24+ 与 pnpm（分支保护、PR Squash 规范与 Spec-Driven 轻量变更流见 [`AGENTS.md`](AGENTS.md)）：

```bash
pnpm install
pnpm verify       # 构建、类型检查与全部测试
pnpm site:sync    # 从单源 Markdown 同步生成 site/ 静态页面与清单
```

## 开源协议

[MIT](LICENSE)
