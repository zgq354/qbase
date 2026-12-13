# qbase

**一套 Agent 无关、本地优先的个人数字基建文件系统协议与协作方法论。**

`qbase` 不是又一款封闭的笔记软件，而是**笔记方案与个人数字基建的一统内核**。在 AI 时代，单一「编辑界面」的壁垒已基本消失，但各类笔记软件仍频发丢笔记、同步覆盖与换工具破图；真正稀缺的是以个体视角为核心的整合内核——让 Obsidian、VS Code、Typora、AI 手搓工作台与任意 Agent 都退回可替换视图层，底层由一个持久、透明的本地目录统一承载：

- **Obsidian Vault**：纯 Markdown + 普通相对路径素材，脱离任何插件开箱可读；
- **Git 仓库**：文本真源与结构化账本版本化、可审 diff、绝不静默丢稿；
- **任意 Agent 共享工作区**：通过标准 `AGENTS.md` 与可安装的 `qbase` Agent Skill，兼容 Claude Code、Codex、WorkBuddy、Pi、OpenClaw、Cursor 等任意客户端，换模型、换平台零迁移成本。

> 展示与方法论导航站：`https://qbase.zgq.me`（规划中）  
> 个人知识管理社群：[0xFFFF](https://0xffff.one)  
> 发起人长文溯源：[zgq.me](https://zgq.me)

---

## 核心理念

1. **在稳定内核下沉淀个体选择**：AI 可以吸收编辑界面、样板搬运与可形式化的组合求解，但无法替代涉及主体担责的价值裁决。`qbase` 让重要的选择、决策推导与边界有迹可循，防止工作流被模型的统计默认值静默接管。
2. **协议与方法论合一**：清晰区分只读原件（`raw/`）、时间捕获（`daily/`）、有界行动（`projects/`）、长期责任边界（`domains/`）与跨领域稳定沉淀（`wiki/`）。
3. **保留纯人类慢思考空间**：深度思考与长文写作不可外包。可选 `inbox/`（待消化队列）与 `works/`（纯人类写作区）受 `human-only` 边界保护；即使彻底关闭所有 AI，纯编辑器 / Obsidian + Git 仍可独立运转。
4. **四类清晰数据面，备份极简**：
   - **文本与协议配置**（`AGENTS.md`、Markdown、`.qbase/config.yaml`）→ 进 Git
   - **结构化数据真源**（`.qbase/data/<module>/`，YAML / 按月分片 JSONL，全局唯一 ID）→ 进 Git
   - **不可变二进制素材**（`assets/blobs/<前2位>/<sha256>.<ext>`，默认只读）→ 出 Git，内容寻址去重
   - **本机运行态与缓存**（`.qbase/local/`，SQLite 索引与物化库、锁、设备标识）→ 出 Git，可随时无损重建

完整备份只需两样：**Git 仓库 + `assets/blobs/`**。

---

## 4 步入门路径

1. **纯人类先跑起来（10 分钟零依赖）**：复制 `examples/minimal-vault/`，或在 `.qbase/config.yaml` 中直接映射现有 Obsidian vault 的目录名（零搬迁接入），先确认不开 AI 也能顺畅使用。
2. **接上任意 Agent + `qbase-vault` Skill**：在常用 AI 客户端装入 `skills/qbase-vault/SKILL.md`，让 Agent 一进仓即可感知项目进度、待处理事项与 `raw/` / `human-only` 禁写边界。
3. **按真实痛点渐进解锁**：长期事务变密时独立成 `domains/<slug>/`；截图/PDF 增多后用 `qbase asset` / `ingest` 收编进只读 `assets/blobs/`；写代码或高频改稿拆去外部 `workspace`，完成后毕业回流并归档。
4. **长期安全感与同路人**：只备份 Git + `assets/blobs/`，不被任何平台锁定；欢迎前往 [0xFFFF](https://0xffff.one) 交流不同领域的组织实践。

---

## 仓库结构

```text
qbase/
├── spec/                  # 协议与方法论 v0 规范及标准模板
│   ├── protocol-v0.md
│   └── templates/         # config.yaml、schema.yaml、单屏 AGENTS.md
├── skills/
│   └── qbase-vault/       # 对外分发的标准 Agent Skill（SKILL.md）
├── examples/
│   └── minimal-vault/     # 最小可跑示例仓（裸 Obsidian 开箱可读）
├── site/                  # 核心方法论展示与 Skill 分发站（qbase.zgq.me）
└── packages/              # 开源内核、Node 24 CLI/Daemon、Web UI 与轻量桌面壳（后续阶段）
```

---

## 当前状态

处于 **v0（协议、Agent Skill 与最小示例仓）** 阶段。详见 [`spec/protocol-v0.md`](spec/protocol-v0.md) 与 [`skills/qbase-vault/SKILL.md`](skills/qbase-vault/SKILL.md)。

## 开源协议

[MIT](LICENSE)
