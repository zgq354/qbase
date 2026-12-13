---
title: wiki log
updated: 2026-12-13
---

# wiki log

按时间序的 **append-only** 知识演进日志，记录 `ingest`（来源提炼入库）、`query`（高价值综合回答回流）与 `lint`（一致性巡检修订）三类事件。

---

## [2026-12-13] bootstrap | 初始化 wiki/index.md 与 wiki/log.md

- 涉及页面：`wiki/index.md`、`wiki/log.md`
- 关键变更 / 产出：建立最小示例仓的 LLM-Wiki 目录索引与演进日志。

## [2026-12-13] ingest | 从本地优先摘录提炼笔记模型

- 涉及页面：`wiki/local-first-notes.md`、`wiki/index.md`
- 关键变更 / 产出：基于 `raw/2026-12-10-local-first-excerpt.md` 区分原件事实基线与本地实践约束，沉淀为跨领域概念页并挂入 `wiki/index.md`。
- 备注：遵循 `raw/` 只读原则，仅通过 frontmatter `sources:` 溯源。
