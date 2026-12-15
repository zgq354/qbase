---
title: 核心方法论
eyebrow: "METHODOLOGY · 从自我管理体系走向个人数字基建"
description: "从自我管理体系走向个人数字基建：个体有限性下的三个聚焦、放下 Block 回归 Page 粒度、溯源与复杂性边界，以及五区 + 纯人类空间结构。"
lead: "qbase 的方法论不是从工具出发，而是从「知识管理 + 项目管理」的多年自我管理实践演化而来，在 AI Agent 成熟后进一步收敛为面向个人数字基建的轻量文件系统协议。"
cta_primary_label: "下一步：快速上手 →"
cta_primary_href: "/quickstart.html"
cta_secondary_label: "获取 Agent Skill"
cta_secondary_href: "/skill.html"
---

## 1. 起点：个体有限性下的三个聚焦

这套体系延续自 [0xFFFF Wiki · 自我管理体系的建立](https://wiki.0xffff.one/getting-started/self-management) 与 [《从知识管理到个人数字基建》](https://zgq.me/posts/personal-digital-infrastructure/)：用同一套骨架承接**知识管理**（DIKW：信息固定 → 组织内化 → 交流碰撞）与**项目管理**（行动跟踪与规划），以日常记录作为两者的原料。一切设计服务于个体有限性下的三个聚焦：

- **注意力聚焦**：认知可以发散，但行动力有限，当下行动必须有边界、有优先级；
- **知识聚焦**：不追逐囤积所有信息（对抗松鼠病），只把真正消化的内容锚入自己的知识网络；
- **对外影响聚焦**：工作、学习、生活与长期作品落在稳定的责任域中持续积累，而不是东一棒西一锤。

## 2. AI 时代的信息原子：放下 Block，回归 Page 粒度

过去笔记软件热衷于 Block 级 ID 与强结构化双链，前提假设是「程序无法理解非结构化自然语言」，人不得不承担高昂的机械整理成本。LLM 与 Agentic AI 打破了这一前提——跨文件关联、摘要与一致性检查可以交由 Agent 辅助完成，数据结构化可以回归简洁透明的三类原子：

- **非结构化文本 + 结构化 Metadata（Markdown + Frontmatter）**：以文档 Page 为基本单位，兼顾人类阅读、AI 理解与机器解析，无需强制维护重型双链。
- **不可变二进制 Blob + Metadata（`assets/blobs/`）**：图片、PDF 等大文件与文本分离存放，内容寻址且默认只读，不污染 Git 历史，同时 Obsidian 开箱渲染。
- **结构化数据与元数据（`.qbase/data/` 与应用状态）**：`qbase` 自身的核心轻账本以规范 YAML / JSONL 随仓存放；外部应用的关系数据库或结构化状态不强行绑定 Git 文本序列化，按需通过统一备份与扩展契约接入。

更重要的是将**易变的模型与 Agent 算力层**和**持久的个人上下文层**彻底解耦：大模型和 Agent 的领先地位几乎按月更替，而个人上下文与判断沉淀是按年累积的资产。qbase 只专注把开放目录上的上下文底座与标准 Skill 做好，不绑定任何模型或客户端——换工具不搬家，始终直接吃上最新最强模型的能力红利。

## 3. 核心问题：溯源、熵减与价值选择边界

AI 可以轻松生成「逻辑自洽的胡说八道」，仅靠行文自洽已不足以判断可靠性。无论 LLM-Wiki 还是个人数字基建，落到根上都是**信息的溯源与可靠性如何有效传递**：

- **信任根与溯源（`raw/` + `sources:`）**：外部原件进入 `raw/` 后绝对只读；所有提炼与抽象通过 `sources:` 回指来源，并显式区分事实基线与本地推论，保留可检查、可证伪、可撤回的结构。
- **熵减推理（可继承信任）**：让 AI 对人已认可的原始材料做摘要、去重、归并与结构化梳理——输入可信，压缩后的产出大概率可靠，这是 AI 提效最稳的区间。
- **熵增生成（必须人类见证）**：演绎生成新结论、跨越个人认知边界的产出默认未经验证，必须经过人充分的上下文见证，不把未确认的 AI 产出混入正式知识库。
- **复杂性边界与默认价值取舍陷阱**：AI 能够实质性压缩所有**目标已定、可验证的复杂性**（既包括偶然复杂性，也包括本质复杂性中结构与组合求解的那一半）；但本质复杂性中涉及**语义定义、价值取舍与责任承担**的另一半无法外包——事实推不出价值，AI 也不承受后果。若不显式沉淀个体视角的取舍，模型会用统计平均值暗中替代本该由人拍板的决定（默认价值取舍陷阱），同时在现实反馈到来前仍须保留认知从混沌到清晰的演化空间。

## 4. 结构分工：五区信息流 + 纯人类慢思考空间

借鉴 P.A.R.A 的分工直觉但不做机械四分——不设松鼠病式的 Resource 囤积区，也不单设孤立 Archive 目录（完成项目直接改状态标记），而是按信息生命周期与写主权划分角色：

| 目录 | 信息角色 | 定位与边界 |
|---|---|---|
| `raw/` | 只读外部原件 | 信任根。严禁修改；只收准备消化的材料，否则不如丢掉。 |
| `daily/` | 时间流捕获 | 日常记录与信号捕获（`YYYY/MM/YYYY-MM-DD.md`），构成知识与行动的原料。 |
| `projects/` | 有界行动载体 | 单次有始有终的目标与执行上下文（`projects/<slug>/`），记录状态、检查点与退出条件；完成后标为归档并回流结论。 |
| `domains/` | 长期责任边界 | 体系升级的核心层：工作、开源与做饭、运动、理财等生活领域平等纳入，一面收束行动，一面沉淀长期方向与 roadmap；**支持按密度渐进展开与按需递归嵌套子域**（如 `domains/personal/finance/`、`domains/homelab/ops/`）。 |
| `wiki/` | 跨领域稳定沉淀 | 采用 LLM-Wiki 轻量约定（`index.md` + `log.md`），沉淀可复用的概念、方法与知识地图。 |
| `inbox/` | 待消化捕获队列（可选） | **纯人类空间**：快速固定、延后推理，由人按自己的节奏筛选分流或丢弃。 |
| `works/` | 深度写作与作品（可选） | **纯人类空间（`human-only`）**：写作本身是思考的锻炼，不可外包；AI 退居幕后做检索、核对与整理，不代笔正文。 |

主干信息流向如下：

```mermaid
flowchart LR
  subgraph S1["捕获与信任根"]
    daily["daily/<br/>时间流记录"]
    inbox["inbox/<br/>待消化（可选）"]
    raw["raw/<br/>只读原件"]
  end

  subgraph S2["经营与执行"]
    domains["domains/<br/>长期域 · backlog / planning"]
    projects["projects/<br/>有界项目 · 内部 todo"]
  end

  subgraph S3["沉淀与输出"]
    works["works/<br/>纯人类作品（可选）"]
    wiki["wiki/<br/>跨领域稳定沉淀"]
  end

  inbox -->|分流| daily
  inbox -->|留档| raw
  daily -->|触发| domains
  daily -->|立项| projects
  daily -->|提炼沉淀| wiki
  raw -->|ingest 溯源| wiki

  domains -->|立项| projects
  projects -->|复盘回流| domains
  projects -->|记录进展| daily
  domains -->|抽象沉淀| wiki
  wiki -->|指导执行| projects

  wiki -->|提供素材| works
  domains -->|长期输出| works
```

- **入口与信任根**：`inbox/` 负责低摩擦暂存，筛选后外部原件入只读 `raw/`、个人信号入 `daily/`，避免囤积。
- **两条核心闭环**：`domains/` 拆出有界的 `projects/`，项目收口时必须把经验**复盘回流**；`raw/` 与 `domains/` 提炼进 `wiki/`（标注 `sources:`），再反向**指导执行**。
- **纯人类输出**：`works/` 只消费上游已沉淀的材料，保持 `human-only` 不反客为主。

**行动载体按粒度分级（按重量选最轻容器，不把所有小事都建成项目）：**

- **轻量待办（`backlog.md` / todo）**：零散或单步事项，直接记在所属 `domains/<slug>/backlog.md`（跨领域或暂未归类的记在 `domains/backlog.md`），随做随勾。
- **单主题规划（`planning/`）**：需要展开方案与内部 todo、但无需多线协调的中等事项，留在 `domains/<slug>/planning/<topic>.md`。
- **有界项目（`projects/<slug>/`）**：跨多轮推进、需要独立目标、检查点与内部任务清单的专项，完成后标为归档并把经验回流给 `domains/` 或 `wiki/`。

**默认方法论是起点，而非教条（`AGENTS.md` + 可选 `docs/`）：**

每个人的工作与生活节奏不同，五区结构只提供开箱可用的起点。当你在使用中长出自己的信息流裁剪、常用模板、复盘 SOP 或结构调整决策时，简短规则直接写进仓库根 `AGENTS.md` 的「我的自定义规则」，成体系的约定按需新建仓内 `docs/` 沉淀并在 `AGENTS.md` 留一条指针链接——这些仓内约定**优先于**通用 `qbase-vault` Skill 的默认方法论，且永不随 `qbase` 升级被覆盖，换任何 Agent 打开目录都能按你自己的体系继续协作。

## 5. `wiki/` 的 LLM-Wiki 轻量闭环

受 Andrej Karpathy 的 [LLM Wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) 启发，在 `wiki/` 下内置两个纯 Markdown 元文件，作为知识目录与演进记录：

- `wiki/index.md`：内容导向目录（相对路径 + 一句话摘要），作为 Agent 回答概念/方法问题时的第一站，避免盲目整仓通读。
- `wiki/log.md`：append-only 知识演进日志（`## [YYYY-MM-DD] <ingest | query | lint> | <主题>`），只记知识演进，不替代 Git 快照或 `daily/`。

依托这两个元文件，日常维护收敛为三类互补操作：

- **`ingest`（提炼入库）**：从 `raw/`、`inbox/` 或成熟项目提炼进 `wiki/` → 标 `sources:` → 更新 `index.md` → 追加 `ingest` 日志。
- **`query`（索引检索与回流）**：先读 `index.md` 精准定位作答；有长期价值的综合结论经人确认后落页并追加 `query` 日志。
- **`lint`（语义巡检）**：排查漏挂 `index.md` 的孤儿页、过时/矛盾陈述与缺失互链，修订后追加 `lint` 日志。

## 6. 外部 Workspace 闭环

代码仓、构建产物与高频修改的办公草稿不嵌套进知识库，按任务生命周期与重量留在仓库外部作业，并在阶段完成后显式**毕业回流**（稳定结论写回 `projects/` / `domains/` / `wiki/`；需要随知识库长期引用的终稿二进制可按需入 `assets/blobs/`，其余历史工程产物也可由用户自行归档到外部盘或直接清理，不强迫全部进入素材库）：

- **临时作业区（推荐 `~/Desktop/` 桌面临时目录）**：改单个文档/PPT、临时整理附件等用完即走的小活，贴合桌面原本的临时工作台直觉，**无需登记台账**，完成后按需回流结论或终稿并直接清理即可（注意：带 `node_modules/`、构建产物或 GB 级大工程不要放开启了 iCloud / OneDrive 同步的桌面）。
- **长期或较大规模作业区（推荐 `~/workspaces/<slug>`）**：跨周推进、多文件协作或需要持续跟进的工程与办公目录，可通过 `qbase workspace init` 登记进 `.qbase/data/workspaces/`，让 Agent 协助跟踪未毕业工作区并在收尾后归档。
- **独立代码仓（推荐 `~/repos/<name>`）**：拥有独立 Git 历史与发布周期的代码项目，只在知识库中保留链接、决策与复盘。

上述目录仅为推荐惯例，**内核不限制外部作业区必须落在固定父目录**，可按个人习惯指向任意物理路径；跨设备场景下通过 `device_id + 物理路径` 绑定记录多机落点，避免不同机器的目录习惯互相冲突。

## 7. 预留扩展面：个人上下文的应用内核

当 AI 编程把「手搓个人小应用」（个人工作台、闪念流、题库、阅读器等）的门槛压低后，真正稀缺的不是应用本身，而是稳定、统一、可备份的个人上下文底座。qbase 在协议层预留了 `.qbase/data/<module>/`（带自描述 `schema.yaml` 的 YAML / JSONL 轻账本）、外部应用备份契约与 `assets/blobs/` 统一素材引用，并规划了本机 Daemon Loopback API——让任意个人应用直接复用同一份上下文与备份链路，应用随时可重写、可废弃，数据不形成孤岛。

## 延伸阅读

- [从知识管理到个人数字基建（zgq.me）](https://zgq.me/posts/personal-digital-infrastructure/)
- [自我管理体系的建立（0xFFFF Wiki）](https://wiki.0xffff.one/getting-started/self-management)
- [LLM Wiki 原文（Andrej Karpathy）](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f)
- [qbase 协议原文（protocol-v0.md）](/spec/protocol-v0.md)
