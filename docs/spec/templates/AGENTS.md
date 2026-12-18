# AGENTS.md

本目录是一个 **qbase** 仓库（Obsidian vault + Git 仓库 + Agent 共享工作区）。
协议配置与目录映射真源位于 `.qbase/config.yaml`。

> **Agent 入口约定**：进入本仓库后，**无论用户请求的是整理、记录还是「提交 / 保存 / 备份 / 查状态」**，都先加载 **`qbase-vault`** Agent Skill 配合操作；若当前环境尚未安装该 Skill，至少严格遵守下方硬规则。
>
> **快照与版本操作硬规则（严禁直接跑裸 git 提交）**：
> - **禁止直接运行 `git add`、`git commit`、`git reset` 或 `git checkout -- <file>`**（会绕过 `qbase` 自动本地备份同步与后续 Daemon 写锁）。
> - 凡「提交 / 保存 / 存快照 / 存个档 / 看改动 / 恢复旧版 / 备份」请求，一律改用 `qbase snapshot status / save / log / restore` 与 `qbase backup ...`。
> - **快照时机分层**：确定性一次性任务（记一条、整理图片、修断链、单次明确归档）完成后**直接无感执行 `qbase snapshot save`** 并在回复报快照号；多轮纯文档讨论或探索性修改不中途乱存，等讨论收敛或未保存文件积压较多（如 `>= 5` 个）时再提醒确认存快照。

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

## 我的自定义规则

本文件与仓内可选的 `docs/` 目录完全归你所有，**不会随 `qbase` 升级被覆盖**。默认方法论只是起点——你可以随时基于自己的习惯调整信息流、目录分工或写作模板：

- 简短的个人习惯与偏好，直接记在本节下方（优先级高于通用 `qbase-vault` Skill 的默认方法论）；
- 当个人流程、模板、SOP 或结构演进决策逐渐成体系时，按需新建 `docs/` 目录沉淀，并在此处留一行链接指针，保持 `AGENTS.md` 一屏可读。
