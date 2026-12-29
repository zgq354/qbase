# qbase 协议与方法论 v0

`qbase` 定义一套 **Agent 无关、本地优先的文件系统协议与协作方法论**。一个本地文件夹同时承担三重身份：Obsidian vault、Git 仓库与任意 AI Agent 的共享工作目录。

AI 可以吸收偶然复杂性（编辑界面、样板代码、机械整理）以及目标可形式化的组合求解，但无法替代涉及主体担责的**语义 / 价值型本质复杂性**——个体必须亲自拍板并承受后果的选择、取舍与边界。`qbase` 提供一个稳定、透明的本地内核，把个体视角的选择与决策推导持久化沉淀下来，让重要判断有迹可循并约束每一个接入的 Agent，避免工作流被模型的统计默认值静默接管。

## 1. 核心方法论

1. **真源留在仓库里，不留在 Agent 会话里**：计划、状态、决策与检查点全部落盘在版本化文件中，换任何模型或客户端打开目录即可冷启动接续，不依赖聊天历史或私有记忆服务。
2. **五类清晰的信息角色**：
   - `raw/` — 只读原件（外部文章、网页快照、PDF）。Agent 只读不改，保证溯源起点不被污染。
   - `daily/` — 时间捕获层（日志、随手记）。只负责低摩擦捕获，不承担长期组织主轴。
   - `projects/` — 有界行动载体，带明确目标、推进状态与退出条件，完成后归档。
   - `domains/` — 长期责任边界（工作、财务、某个长期研究方向），密度升高时可按需递归长出自己的 `README.md`、`backlog.md` 与 `planning/`。
   - `wiki/` — 跨项目、跨领域的稳定沉淀与抽象。
3. **保留纯人类慢思考空间**：深度思考与长文写作不可外包给 AI。可选 `inbox/`（待消化收件箱）与 `works/`（纯人类作品与写作区）支持快速固定、延后推理，并受 `human-only` 规则保护；彻底关闭所有 AI 工具时，仅凭普通编辑器 / Obsidian 与 Git 仍可完整运转。
4. **可靠性沿加工链传递**：守住 `raw/` 不可改、二次整理标注 `sources:` 溯源、区分事实与推断；低风险整理（熵减）可由 Agent 辅助起草，高风险决策与结构性改动（熵增）须经 Git diff 由人审查见证。

## 2. 仓库结构与四类数据面

```text
my-qbase/
├── AGENTS.md                 # [进 Git] 单屏 Agent 通用入口（地图与协作边界）
├── CLAUDE.md                 # [进 Git，可选] 2 行跨平台薄指针（指向 AGENTS.md，避开 Windows symlink 坑）
├── .gitignore                # [进 Git] 默认排除 .qbase/local/、assets/blobs/、.obsidian/ 与 .workbuddy/ 等本机客户端状态
│
├── .qbase/                   # 协议与机械层（显式避开 Obsidian 内置 Bases 的 .base 后缀）
│   ├── config.yaml           # [进 Git] 协议版本、目录角色映射、human-only 路径声明
│   ├── data/                 # [进 Git] 全部结构化数据真源（内置与扩展统一走此层）
│   │   ├── assets/           # 内置核心：schema.yaml + index.yaml
│   │   ├── repos/            # 可选：长期外部代码/项目仓台账
│   │   ├── workspaces/       # 可选：有生命周期的外部作业区台账
│   │   └── <module>/         # 扩展数据槽（如 memos、自定义应用模块）
│   ├── plugins/              # [进 Git] 预留插件配置槽（<plugin-id>/config.yaml）
│   ├── skills/               # [进 Git] 可选仓内薄技能入口
│   └── local/                # [出 Git] 单仓本机运行态：*.sqlite、device.yaml、backup.yaml、sync.yaml、write.lock.sqlite（OS 释放型写锁）与 write.lock.info.json（诊断）
│
├── assets/
│   └── blobs/<前2位>/<sha256>.<ext>  # [出 Git] 默认只读的内容寻址二进制字节
│
├── docs/                     # [进 Git，可选] 仓库自身约定、自定义信息流与演进决策（按需建立，永不随升级覆盖）
├── raw/                      # [进 Git] 只读原件
├── inbox/                    # [进 Git，可选] 纯人类待消化队列
├── daily/                    # [进 Git] 时间流捕获
├── projects/                 # [进 Git] 有界行动载体
├── domains/                  # [进 Git] 长期责任边界（支持按需递归嵌套子域）
├── wiki/                     # [进 Git] 跨领域稳定沉淀（推荐含 index.md 目录 + log.md 演进日志）
└── works/                    # [进 Git，可选] 纯人类作品与深度写作区（默认 human-only）
```

**数据面原则**：小体积文本真源与不可重建元数据进 Git；大体积不可变二进制与本机可重建运行态出 Git。

**完整备份** = `Git 仓库` + `assets/blobs/`。`.qbase/local/` 中的任何 SQLite 数据库均可从 `.qbase/data/` 无损重建。初始化时默认开启快照并自动绑定系统本地应用数据目录下的默认备份镜像（macOS `~/Library/Application Support/qbase/backups/`、Windows `%LOCALAPPDATA%\qbase\backups\`、Linux `$XDG_DATA_HOME/qbase/backups/`），同时支持经 `.qbase/local/backup.yaml` 追加绑定任意外接盘或本地目录（`qbase backup add`），每次 `qbase snapshot save` 自动执行跨平台零依赖双通道增量备份（bare `repo.git` + append-only `assets/blobs/`），离线目标优雅跳过不阻塞保存。

## 3. 刚性内核与自由区边界

- **刚性内核**：`.qbase/config.yaml`（`protocol: qbase/v0`）、`.qbase/data/<module>/schema.yaml`、`assets/blobs/<前2位>/<sha256>.<ext>` 与 `.qbase/local/`。
- **用户自定义演进层（`AGENTS.md` + 可选 `docs/`）**：`AGENTS.md` 与仓内可选 `docs/` 完全归用户所有，永不随 `qbase` 升级覆盖。用户可基于默认方法论因地制宜裁剪自己的信息流、目录规范、模板与演进决策；简短规则直写 `AGENTS.md`，成体系的规则按需落进 `docs/` 并在 `AGENTS.md` 挂单行指针。在信息流与协作偏好上，本仓 `AGENTS.md` + `docs/` **优先于**通用 `qbase-vault` Skill 默认值。
- **零强迁兼容**：既有 Obsidian vault 无需重命名或搬迁旧目录，直接在 `.qbase/config.yaml` 中将旧目录映射到对应角色即可。
- **Frontmatter（零强制、按需生成 `id`）**：任意普通 Markdown 均合法。推荐保留字段为 `id`（被 `.qbase/data/` 或 API 持久引用时按需生成 ULID / UUID，移动或重组目录时内部结构化引用不断链）、`title`、`status`、`updated`、`sources`、`authoring: human-only`。Markdown 正文之间仍保持普通相对路径，保证裸 Obsidian 零插件可读。
- **`wiki/` 的 LLM-Wiki 轻量约定（推荐内置、零强迁）**：`qbase init` 默认在 `wiki/` 下生成 `index.md`（内容导向目录：每页相对链接 + 一句话摘要，作为 Agent `query` 的第一站）与 `log.md`（按时间序 append-only 活动日志，记录 `ingest / query / lint` 三类知识演进事件，不替代 Git 快照或 `daily/`）。既有 vault 未包含这两个文件仍完全合法。

## 4. 二进制素材约定（`assets/blobs/`）

- **为何 v0 置于 `assets/blobs/`**：理想形态下内容寻址字节应与 `.git/objects/` 同构归口于 `.qbase/` 下，但裸 Obsidian 在 vault adapter 层硬性忽略所有 `.` 开头的点目录（`.obsidian/` 例外）。v0 显式接受这一面向 Obsidian 的兼容妥协以换取零插件开箱渲染；在 Obsidian 内的隐藏/弱化展示归为平台特定投影（如 `Excluded files` / 侧边栏 CSS），同时通过 `protocol` 与 `schema_version` 保留后续演进空间。
- **默认只读与受控编辑**：`assets/blobs/` 下文件默认设为只读（`0444`），严禁原地修改破坏 `sha256` 校验和。高频改稿的二进制工程文件（DOCX / PPTX / PSD / 视频工程）留在外部 `workspace`，到里程碑或定稿时冻结入库；修订已入库素材走 `checkout → edit → commit` 临时会话（复制可读副本编辑 → 生成新只读 Blob 与新 Representation → 预览更新旧 `head` 引用 → 清理临时副本）。
- **规整、防御门禁与导出**：`qbase asset ingest` 收编直接粘贴进 Obsidian 默认目录的未纳管附件；`qbase snapshot save` 内置 **Binary Guard**（默认拦截未忽略的二进制或超大文件直接进入 Git，确保 Git 严格保持纯文本引擎，支持 `--auto-ingest` 自动收编 Markdown 附件或 `--allow-binary` 显式例外，不引入破坏裸 Obsidian 可读性的 LFS pointer 假文件）；`qbase check --fix` 依托唯一 64 位 `<sha256>` 自动修复因移动笔记层级导致的相对路径断链；`qbase eject` 导出人类可读文件名与普通目录结构的只读快照而不改动原仓。

## 5. 结构化数据与插件预留槽

- 严禁将 `.sqlite`、`-wal`、`-shm` 或原始 SQL `.dump` 纳入 Git。
- 每个 `.qbase/data/<module>/` 目录包含自描述 `schema.yaml`（`module`、`schema_version`、`format: jsonl | yaml`、`primary_key`），**仅用于天然适合文本化的小型核心账本**（如 `assets`、`workspaces`、`repos`），不强迫外部应用数据库做双向文本序列化。
- 实体主键统一采用全局唯一 ID（ULID / UUID），禁用自增整数；追加型流式数据采用按月分片 JSONL，低频目录/实体表采用按主键排序的规范 YAML。
- **外部应用状态与独立备份契约（存储引擎无关）**：承载 SQLite、DuckDB、LevelDB 或其他自定义状态引擎的应用不进 Git、也不强行绑死单一数据库驱动，而是通过极薄的**备份契约**接入 `qbase backup` 的独立通道（`<backup-target>/apps/<app>/`），支持两种接口：
  - **路径接口（`path`）**：声明静态文件或应用自行维护的导出目录，由 `qbase backup` 统一镜像；
  - **命令接口（`command`）**：声明一条确定性导出命令，接收临时目录 `$QBASE_BACKUP_STAGE` 并吐出一致性快照（如 SQLite `VACUUM INTO` 或应用自带 `export --out`），再由 `qbase backup` 镜像到所有在线目标（单应用失败独立报错，不阻塞主仓库快照）。为守住安全边界，可执行命令契约仅在 `.qbase/local/` 本机显式授权生效，仓库内共享配置不能静默授予命令执行权限。
  - **跨设备应用同步边界（预留，v0 不定细节）**：单向备份与双向同步显式解耦；天然适合文本化的轻数据可放 `.qbase/data/<app>/` 直接委托 `qbase Sync` 合并，重状态应用的跨设备双向同步契约（由应用自持合并语义或走快照级 `Normal / Full Sync` 安全阀）留待首个真实多端应用出现后再定稿。
- v0 不提前设计动态插件框架与 Hook 列表，仅通过 `.qbase/plugins/<plugin-id>/config.yaml`、`.qbase/data/<plugin-id>/` 与 `.qbase/local/plugins/<plugin-id>/` 预留清晰命名空间隔离槽。

## 6. 外部作业面（`repos` / `workspaces` / `device_id:~/path`）

- 独立代码仓、构建产物与高频办公草稿不嵌套进 `qbase` 目录树。
- **按生命周期分层且不写死父目录**：临时一次性修改（如桌面临时目录）默认无需登记台账；中长期或大体积作业区登记进 `.qbase/data/workspaces/`，独立代码仓登记进 `.qbase/data/repos/`。`~/Desktop/`、`~/workspaces/`、`~/repos/` 仅为推荐惯例，内核与台账包容用户本机任意物理路径（含外接盘或自定义目录）。
- **跨设备寻址与设备命名解耦**：工作区台账记录逻辑实体及按 `device_id` 索引的多设备物理路径映射（`device_id → path`），不把单机绝对路径硬编码为全局唯一真源；本机 `.qbase/local/device.yaml`（出 Git）声明当前设备的 `device_id` 与可选显示别名，允许用户保留可读起名空间（如 `mba`、`office-pc`），不强绑定易变或杂乱的 OS 默认主机名。
- 完整生命周期：在 `qbase` 中讨论立项 → 按需在外部创建或绑定工作区 → 外部独立执行 → 显式**毕业回流**（结论进 `projects/` / `domains/` / `wiki/`；需随知识库引用的终稿二进制按需入 `assets/blobs/`，也可由用户自行外部归档）→ 归档或清理工作区。

## 7. 本地备份与跨设备仓库同步（`qbase Backup` / `qbase Sync`）

协议在 v0 明确区分**单机本地备份**（已实现，防单盘损坏与误删）与**跨设备仓库同步**（协议配置槽与数据面边界已预留，供后续多端传输实现直接挂载）：

- **单机本地备份（`.qbase/local/backup.yaml`，已实现）**：本机私有绑定，支持系统本地应用数据目录默认镜像与任意外接盘/自定义目录，由 `qbase snapshot save` 自动触发或 `qbase backup sync` 手动触发，走 bare `repo.git` + 只增不改 `assets/blobs/`。
  - 在目标根目录独占创建 `.qbase-backup.lock`，从清单校验到清单发布全程持锁，禁止素材目录占用锁路径。争用时每 50 毫秒重试，最多 40 次。超时只停止当前目标，不删除已有锁。正常结束或出错时校验文件身份后释放自己的锁。
  - 目标根目录保留 `backup-manifest.json`，素材目录不得占用该路径或其子路径。清单为 UTF-8 JSON 普通文件，最大 64 KiB。初始化或写镜像前拒绝路径链接、非普通文件、超限、非法 UTF-8 或无效 JSON。`schema_version` 必须为数字 `1`，不兼容时停止该目标并提示升级 qbase。存在且非 `null` 的 `vault_id` 必须与当前配置一致，否则报冲突。无清单的旧镜像允许继续同步。
  - Git 镜像和素材复制完成后在同目录独占创建临时文件，再原子重命名为清单。字段为 `schema_version: 1`、`kind: "qbase-backup"`、`vault_id`（旧库未声明时为 `null`）、`vault_name`、`layout`（`git: "repo.git"` 和配置中的 `blobs_dir`）、`last_backup_at`（UTC ISO-8601）、`latest_commit`（HEAD 完整哈希，无提交为 `null`）和 `created_by_version`（本次写入的 CLI 版本）。旧清单在同步失败时保留。
- **跨设备同步协议槽位（`.qbase/config.yaml` + `.qbase/local/sync.yaml` + `.qbase/local/device.yaml`）**：
  - 跨设备共享的**逻辑仓库标识与同步策略**落在 `.qbase/config.yaml` 的可选 `vault_id` 与 `sync:` 节（`mode: manual | on-snapshot | daemon`、`transport: none | git-and-blobs | git-and-s3 | p2p | managed`、`conflict_policy: keep-both | manual`、`blobs_pull: eager | on-demand`），**不含任何凭据或设备绝对路径**；
  - 本机特定的**远端端点、覆盖策略、对象可用性记录与对端绑定**落在 `.qbase/local/`（出 Git），设备身份落在 `.qbase/local/device.yaml`（出 Git），密钥/Token 一律留 OS 凭据库或 XDG operator 配置；
  - 既有未声明 `vault_id` 或 `sync:` 的 v0 仓库自动按 `transport: none` 兼容解析，零强迁成本。
- **按四类数据面分治合并**：
  - `assets/blobs/`：按 `(sha256, ext)` 内容寻址集合并集复制（**天然零冲突**）；轻端 `on-demand` 缺失对象由 `.qbase/local/` 可用性状态（`present / deferred / pending / missing / corrupt / unknown`）显式追踪，不以 `on-demand` 笼统豁免体检或备份完整性；
  - `.qbase/data/`：领域感知确定性合并器基于 Git 共同祖先（`merge-base`）执行**字段级三方合并**——独立字段修改自动合流，同字段并发修改与「删除 + 并发编辑」显式保留冲突不静默覆盖，`updatedAt` 仅作展示与审计辅助；
  - Markdown 正文：Git 三方合并 + 真实段落冲突无损保留并提示人裁决；
  - `.qbase/local/`：永不跨设备同步，文本收敛后本地增量重建。
- **统一产品编排与安全阀**：推送时先上传新 Blob 再推 Git（防破图）；拉取时先秒级拉齐 Git 文本与账本，再后台异步补齐缺失 Blob（桌面 `eager` 全量 / 手机 `on-demand` 按需）。遇到大版本迁移或极端分叉提供显式 **Normal / Full Sync** 单向覆盖安全阀，覆盖前自动为被覆盖侧保留本地只读快照，且不牵连 `assets/blobs/` 全量重传。
- **传输拓扑解耦与去系统依赖引擎约束**：
  - 远端同步在运行时抽象为两个最小接口：**`GitEngine`**（`init / status / commit / log / showFile / fetch / merge / push`，管轻量文本与 `.qbase/data/`）与 **`BlobStore`**（`exists / put / get`，管不可变 `assets/blobs/`），同一套编排语义兼容自托管 Git + 共享文件系统（`git-and-blobs`）、Git + S3/R2/OSS/COS（`git-and-s3`）、局域网/覆盖网 P2P（`p2p`）与商业托管同步服务（`managed`）。
  - **不强依赖宿主系统安装 `git`**：`GitEngine` 允许按运行环境插拔实现——面向无系统 `git` 的桌面/移动/一体化安装包默认可内置纯 JS（`isomorphic-git`，参考 Logseq 路线，因大体积二进制已剥离出 Git 从而避开大仓瓶颈）或 Rust/WASM（如 `gitoxide` / N-API）引擎；本机已安装原生 `git` 且走 SSH 等高阶场景时可切换 `SystemGitEngine`。

## 8. 运行态、桌面壳、分发与开源边界

- **两档运行态与模块化权威子规范**：`qbase` 围绕零宿主依赖的 `@qbase/core` 提供「无常驻 CLI」与「按用户与数据根单实例托管多仓的本地服务」两档运行态；在此之上叠加可选的纯静态 Web UI（`qbase ui (experimental)`）、薄 Tauri v2 桌面托盘壳（`qbase gui (experimental)`）以及多通道原子自更新体系。各子领域的权威契约按主体拆分至以下子规范独立演进：

| 子规范 | 覆盖主体 | 适用范围 |
|---|---|---|
| [runtime-and-ipc.md](runtime-and-ipc.md) | 两档运行态、`<DATA_HOME>/runtime/` 隔离、单仓写锁与 `registry.yaml`、私有 IPC、按需 Loopback HTTP/SSE、浏览器可写工作台双层 TTL、业务路由安全矩阵、排空、零命令行引导与外部应用 `AppConnector` | `packages/core/src/daemon-protocol.ts`、`packages/runtime-node/**` |
| [desktop-shell.md](desktop-shell.md) | 薄 Tauri v2 托盘壳边界、窄 OS 宿主胶水 ACL、单实例托盘与命名业务窗、纯内存会话、安全退出、跨平台开机自启、后台礼让保活、跨通道/跨版本偏斜兼容与桌面端首装引导 | `packages/shell-tauri/**`、`packages/ui/**`（宿主注入边界） |
| [distribution-and-update.md](distribution-and-update.md) | 安装身份与收据、静态 UI 托管校验、纯 v2 清单发布与回滚、更新检查与两阶段迁移、内部受管入口与跨安装器锁、原子换壳、四态探测与 7 步原子事务、5 态崩溃恢复、目录所有权与有界 GC、首装守卫与卸载 | `scripts/release/**`、`site/install.{sh,ps1}`、`packages/runtime-node/src/distribution/{distribution,gui}.ts` |
| [capability-and-compatibility.md](capability-and-compatibility.md) | 能力协商、通道兼容边界与跨版本验证 | 桌面壳、本地服务与 CLI、Web UI、Agent Skill |
| [diagnostics.md](diagnostics.md) | 本地诊断日志、隐私与排障入口 | 桌面端、本地服务、CLI 与 Web UI |
| [ui-principles.md](ui-principles.md) | 滚动容器与布局边界、单入口与无环分包预算、本地优先离线可用、页面保活、非破坏性降级与表达克制 | `packages/ui/**`、`packages/shell-tauri/**`（窗口表面边界） |

- **对外分发的 Agent Skill**：核心协作方法论与 CLI / 本地服务联动纪律封装在 `skills/qbase-vault/SKILL.md`，用户仓库根只需保留极简单屏 `AGENTS.md`。
- **核心底座开源**：协议 Spec、Core、CLI、本地服务与基础插件全部保持开源，以软件透明性与个人可控换取长期信任。

## 9. 面向非技术用户的表达契约（预制）

### 9.1 双层受众与分层表达

`qbase` 同时服务两类受众，底层工程原语保持精准，所有面向用户的交互面（Onboarding、Skill 回复、Desktop UI、报错提示）统一走白话层：

- **开发者 / 技术用户**：可直接阅读与操作目录结构、CLI 命令、Git 历史与协议字段，保留完整的可控性与高 DIY 上限。
- **专业非技术用户**（如运营、产品、研究、写作者）：不应被迫理解终端、Git、沙箱机制或 `~/` 路径符号即可顺畅上手并完成日常积累。

### 9.2 工程原语 ↔ 日常白话术语映射（种子表）

作为后续全产品易懂术语体系的种子，面向非技术用户的交互面应优先使用右侧白话表达，仅在排障或用户主动追问底层细节时展开左侧工程原语：

| 工程原语 | 日常白话表达 | 表达约束 |
|---|---|---|
| `vault` / `~/qbase/my-qbase` | 知识库文件夹 | 首次介绍避免直接裸抛 `~/` 路径符号，说清位置（如「个人目录下的 `qbase/my-qbase` 文件夹」） |
| `snapshot save` / commit hash | 存档并自动备份 | 日常回复说清「记到了哪里、已自动存档备份」，不裸抛 7 位 commit hash |
| `assets/blobs/` / `asset ingest` | 附件库 / 整理图片与文件 | 不要求用户理解内容寻址或 `sha256` |
| `Binary Guard` | 大文件自动分流保护 | 触发时用白话说明原因与一键整理选项，不直接甩原始拦截术语 |
| `daemon` | 本地服务 | 面向用户的界面与公开文档统一称「本地服务」，仅在命令与排障时露出 `daemon` |
| sandbox 拦截 | 客户端安全限制，需在界面放开访问权限 | 先用人话解释为什么被拦以及在界面哪里点允许，不甩终端报错栈 |
| `Obsidian` | 可选的免费本地笔记软件 | 首次提及须明确「可选、非必装」，不作为使用 `qbase` 的前置条件 |

### 9.3 跨面交互护栏

1. **权限前置不甩终端**：当客户端沙箱或审批策略拦截联网或仓库外写入时，先用人话说明触发原因与界面放行路径，由 Agent 在权限放开后一站式代劳；仅在用户主动选择手动执行时才提供终端命令。
2. **首轮闭环必交接日常用法与绑定项目目录**：首次跑通不得停留在「已保存快照」即结束，必须完成日常使用方式说明，并引导用户将新建或接入的知识库目录绑定为客户端项目 / 工作目录，确保新开会话可直接接续。
3. **渐进披露**：默认每次只暴露 1–2 个当下可感知、可立即执行的动作，不一次性倾倒完整目录规范、全部 CLI 子命令或高阶配置项。
