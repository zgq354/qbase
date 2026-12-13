# AGENTS.md

本目录是 **qbase** 最小示例仓（Obsidian vault + Git 仓库 + Agent 共享工作区）。
协议配置与目录映射位于 `.qbase/config.yaml`。

> **Agent 入口约定**：进入本仓库后，**无论用户请求的是整理、记录还是「提交 / 保存 / 备份 / 查状态」**，都先加载 **`qbase-vault`** Agent Skill 配合操作；若当前环境尚未安装该 Skill，至少严格遵守下方硬规则。
>
> **快照与版本操作硬规则（严禁直接跑裸 git 提交）**：
> - **禁止直接运行 `git add`、`git commit`、`git reset` 或 `git checkout -- <file>`**（会绕过 `qbase` 自动本地备份同步与后续 Daemon 写锁）。
> - 凡「提交 / 保存 / 存快照 / 存个档 / 看改动 / 恢复旧版 / 备份」请求，一律改用 `qbase snapshot status / save / log / restore` 与 `qbase backup ...`。
> - **快照时机分层**：确定性一次性任务（记一条、整理图片、修断链、单次明确归档）完成后**直接无感执行 `qbase snapshot save`** 并在回复报快照号；多轮纯文档讨论或探索性修改不中途乱存，等讨论收敛或未保存文件积压较多（如 `>= 5` 个）时再提醒确认存快照。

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
