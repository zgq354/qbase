---
title: qbase-vault Agent Skill
eyebrow: "AGENT SKILL · 统一协作方法论与 CLI 联动"
description: "获取与安装 qbase-vault Agent Skill，让 Codex、Claude Code、WorkBuddy 等任意 Agent 按统一方法论与确定性 CLI 协作。"
lead: "qbase-vault 是面向主流 AI 编码与桌面 Agent 的标准 Skill 包。装入后，任意 Agent 进入 qbase 仓库都会按同一套信息角色、只读红线、两档快照节奏与 qbase CLI 开展协作。"
cta_primary_label: "打开 SKILL.md 原文"
cta_primary_href: "/skills/qbase-vault/SKILL.md"
cta_secondary_label: "查看 manifest.json"
cta_secondary_href: "/manifest.json"
---

## 原始 Skill 与发布清单地址

```text
Skill:     https://qbase.zgq.me/skills/qbase-vault/SKILL.md
Manifest:  https://qbase.zgq.me/manifest.json
Changelog: https://qbase.zgq.me/changelog.md
```

## 安装到常见 Agent 客户端

已安装 `qbase` CLI 时，直接一行自动安装并校验 SHA-256（支持 `codex`、`claude`、`agy`、`pi`、`workbuddy` 或任意 `--dir`）：

```bash
qbase skill install --target codex   # 可选: codex | claude | agy | pi | workbuddy
```

也可以手动拉取同一份 `SKILL.md` 到对应客户端目录（仓库内可在 `.qbase/skills/` 追加私有扩展 Skill）：

```bash
# Codex
mkdir -p ~/.codex/skills/qbase-vault
curl -fsSL https://qbase.zgq.me/skills/qbase-vault/SKILL.md \
  -o ~/.codex/skills/qbase-vault/SKILL.md

# Claude Code
mkdir -p ~/.claude/skills/qbase-vault
curl -fsSL https://qbase.zgq.me/skills/qbase-vault/SKILL.md \
  -o ~/.claude/skills/qbase-vault/SKILL.md

# Antigravity (agy)
mkdir -p ~/.gemini/antigravity-cli/skills/qbase-vault
curl -fsSL https://qbase.zgq.me/skills/qbase-vault/SKILL.md \
  -o ~/.gemini/antigravity-cli/skills/qbase-vault/SKILL.md

# Pi
mkdir -p ~/.pi/agent/skills/qbase-vault
curl -fsSL https://qbase.zgq.me/skills/qbase-vault/SKILL.md \
  -o ~/.pi/agent/skills/qbase-vault/SKILL.md

# WorkBuddy
mkdir -p ~/.workbuddy/skills/qbase-vault
curl -fsSL https://qbase.zgq.me/skills/qbase-vault/SKILL.md \
  -o ~/.workbuddy/skills/qbase-vault/SKILL.md
```

## 装入后 Agent 的协作边界

- **冷启动轻感知**：进仓先读 `AGENTS.md` 与 `.qbase/config.yaml`，查概念先读 `wiki/index.md`，不盲目整仓通读。
- **六种标准交互模式**：现状巡检、inbox 捕获分流、项目推进与检查点、LLM-Wiki（`ingest / query / lint`）、素材规整体检、纯人类写作只读陪跑。
- **两档快照节奏**：确定性一次性任务（记一条、整理图片、修断链）完成后无感直存 `qbase snapshot save`；多轮纯文档讨论收敛后再提醒确认存档。
- **硬边界与持续更新**：严禁直接跑裸 `git commit` 绕过 Binary Guard 与本地备份；严禁修改 `raw/`、`assets/blobs/` 与 `works/`；随时可通过 `manifest.json`（`sha256` + `build_id`）向站点检查并同步最新 `-dev` 改动。

## 常见对话示例

- 「看看仓库现在什么状态，有什么待处理的？」
- 「帮我在今天 daily 里记一条刚才的想法」
- 「把我刚在 Obsidian 里粘贴的截图整理一下」
- 「把 `raw/` 里这篇摘录提炼成一页 wiki，并更新目录和日志」
- 「检查一下 qbase 有没有更新，顺便看看最新 changelog 写了什么」
