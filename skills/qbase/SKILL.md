---
name: qbase
description: >-
  在 qbase 仓库（本地优先 Obsidian vault + Git 仓库 + Agent 共享工作区）中高效协作。
  当进入包含 `.qbase/config.yaml` 的目录，或需要感知仓库现状与待处理事项、管理 projects/domains/wiki、
  规整二进制素材、执行体检修复、或联动外部 workspace 时使用。
---

# qbase Agent Skill

在任意 `qbase` 仓库中以统一方法论与确定性工具链开展协作，快速感知仓库现状与待处理事项，守住人类主权与可靠性边界。

## 1. 进仓冷启动感知（先看现状再动手）

进入任意 `qbase` 目录时，按需执行三步轻扫描（不整仓通读）：

1. **读地图与映射**：读取 `AGENTS.md` 与 `.qbase/config.yaml`，确认各角色目录映射（`raw / inbox / daily / projects / domains / wiki / works`）以及 `human_only_paths` 禁写清单。
2. **感知活跃现场**：
   - 查看 `projects/*/README.md` 中 `status: active` 的活跃项目、当前检查点与下一步；
   - 按当前话题读取相关 `domains/*/README.md`；
   - 用户要求梳理或盘点时，检查 `inbox/` 中的待消化条目。
3. **识别待处理事项**：结合 `qbase check`（若已安装 CLI）或轻量目录检查，主动向用户提示：
   - 落在 `assets/blobs/` 之外的未纳管图片 / 附件；
   - 因移动笔记目录深度导致的素材相对路径断链；
   - `.qbase/data/assets/index.yaml` 中登记但本机缺失的 Blob；
   - 已完成但尚未毕业回流或归档的外部 `workspace`。

## 2. 协作硬边界

- **只读原件（`raw/`）**：绝对只读。不改原件，摘要与提炼写入 `wiki/`、`projects/` 或 `domains/` 并标注 `sources:` 溯源。
- **纯人类空间（`human_only_paths` 如 `works/`，或单页 `authoring: human-only`）**：默认只读不代写。不替人代笔或静默改写人写长文；仅在当次被显式委托时协助资料检索、事实核对或机械格式化。
- **只读二进制（`assets/blobs/`）**：严禁原地修改文件，避免破坏 `sha256` 校验和。高频改稿的二进制工程留外部 `workspace`；确需修订已入库素材走 `qbase asset checkout → edit → commit`。
- **见证优先于静默改写**：低风险整理与摘要（熵减）可直接起草；结构性变更、关键决策或权威规范修改（熵增）须呈现清晰边界并通过 Git diff 由人见证。
- **保持脱离工具可读**：Markdown 正文互链与素材引用一律使用普通相对路径，保证裸 Obsidian 零插件可读；frontmatter `id`（ULID / UUID）仅在被 `.qbase/data/` 或 API 持久引用时按需生成。

## 3. 确定性工具面（CLI 与 Daemon 透明联动）

严禁手工计算 `sha256`、手改 `.qbase/data/assets/index.yaml` 或直连写入 `.qbase/local/*.sqlite`。所有确定性动作统一调用 `qbase` CLI：

- `qbase check` / `qbase check --fix` — 扫描缺失 Blob、孤儿 Blob、未纳管附件、schema 异常，并自动修复断链相对路径。
- `qbase asset add <file>` / `qbase asset path <assetId> --from <md>` — 导入只读素材并计算准确的相对路径引用。
- `qbase asset ingest` — 收编直接粘贴进 Obsidian 默认目录的未纳管附件并批量改写 Markdown 引用。
- `qbase asset checkout <assetId>` / `qbase asset commit <sessionId>` — 通过临时可写会话安全修订已入库只读素材。
- `qbase workspace init / list / archive` — 在仓库外生成、查看并归档外部代码/草稿工作区。

**与本机 Daemon 透明联动**：CLI 执行写命令前会自动探测 `.qbase/local/daemon.sock`（或 `daemon.json`）。若本机 `qbase Daemon` 正在运行，CLI 自动转发给 Daemon 执行（保证唯一写权威且 UI 实时刷新）；若未启动，则自动回退本机文件锁就地执行。Agent 无需操心 Daemon 启停或硬编码端口与 Token。

## 4. 外部 Workspace 闭环

代码仓、构建产物与高频办公草稿（DOCX / PPTX / 原型）不嵌套进 `qbase`：

1. 在 `qbase`（`projects/` 或 `domains/`）完成讨论与立项；
2. 通过 `qbase workspace init` 在外部工作区根目录生成干净目录并绑定台账；
3. 阶段完成后显式**毕业回流**——稳定结论与复盘写回 `projects/` / `domains/` / `wiki/`，终稿二进制经 `qbase asset add` 入 `assets/blobs/`，随后归档或清理外部工作区。
