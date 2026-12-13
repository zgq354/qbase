# AGENTS.md

本目录是 **qbase** 最小示例仓（Obsidian vault + Git 仓库 + Agent 共享工作区）。
协议配置与目录映射位于 `.qbase/config.yaml`。

> **Agent 入口约定**：进入本仓库后，请优先加载 **`qbase-vault`** Agent Skill 配合操作（包含现状巡检、inbox 分流、检查点维护、素材规整与 `qbase` CLI 联动规则）；若当前环境尚未安装该 Skill，至少遵守下方目录地图与协作红线。

## 目录地图

- `raw/` — 只读外部原件（严禁修改）。
- `inbox/` — 待消化捕获队列（由人主导筛选）。
- `daily/` — 时间流日志与随手记。
- `projects/` — 活跃有界行动载体。
- `domains/` — 长期责任边界。
- `wiki/` — 跨领域稳定沉淀。
- `works/` — 纯人类作品与深度写作区（默认只读，禁止代笔）。
- `assets/blobs/` — 默认只读的内容寻址二进制素材（不进 Git）。

## 协作红线

1. 改动前先读 `.qbase/config.yaml` 与目标项目或领域入口。
2. 严禁修改 `raw/`、`assets/blobs/` 或 `works/`（`human_only_paths`），除非当次被显式委托做机械校对或格式化。
3. 从 `raw/` 提炼内容时标注 `sources:` 溯源，所有重要改动经 Git diff 可审查。
