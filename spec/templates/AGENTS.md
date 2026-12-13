# AGENTS.md

本目录是一个 **qbase** 仓库（Obsidian vault + Git 仓库 + Agent 共享工作区）。
协议配置与目录映射真源位于 `.qbase/config.yaml`。

> **Agent 入口约定**：进入本仓库后，请优先加载 **`qbase-vault`** Agent Skill 配合操作（包含现状巡检、inbox 分流、检查点维护、素材规整与 `qbase` CLI 联动规则）；若当前环境尚未安装该 Skill，至少遵守下方目录地图与协作红线。

## 目录地图

- `raw/` — 只读外部原件（严禁修改，仅可引用与摘录）。
- `inbox/` — 待消化捕获队列（由人主导筛选与分流）。
- `daily/` — 时间流日志与随手记录。
- `projects/` — 活跃有界行动载体（动手前先读对应项目的 `README.md` 与当前检查点）。
- `domains/` — 长期责任边界（密度升高时可包含子级 `README.md` 与 `backlog.md`）。
- `wiki/` — 跨项目、跨领域的稳定沉淀。
- `works/` — 纯人类作品与深度写作空间（默认只读，禁止代笔）。
- `assets/blobs/` — 默认只读的内容寻址二进制素材（不进 Git，统一走 `qbase asset` 管理）。

## 协作红线

1. 改动前先读 `.qbase/config.yaml` 与目标项目或领域入口。
2. 严禁修改 `raw/`、`assets/blobs/` 以及 `.qbase/config.yaml` 中声明的 `human_only_paths`（除非当次被显式委托做机械校对或格式化）。
3. 从 `raw/` 或外部材料提炼内容时，在 frontmatter 标注 `sources:` 溯源，并区分事实与推断。
4. 保持改动经 Git diff 可审查；修改权威计划、决策或规范前须交由人见证。
5. 对 `.qbase/data/` 与二进制素材的确定性操作优先调用 `qbase` CLI，不手工改写 hash 或账本。
