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

## 8. 两档运行态、Skill 分发与开源边界

- **共享 `qbase Core` 的两档运行态与本机用户级登记**：
  - **本机全局运行态（`<DATA_HOME>/runtime/`，不进 Git，纯发现与调度缓存）**：位于 OS 标准本地应用数据目录（macOS `~/Library/Application Support/qbase/runtime/`、Windows `%LOCALAPPDATA%\qbase\runtime\`、Linux `$XDG_DATA_HOME/qbase/runtime/`，与 `<DATA_HOME>/backups/` 严格分离），按「当前 OS 用户 + 规范化数据根」隔离实例作用域，存放全作用域唯一的 `daemon.sock`（Windows 为命名管道 `\\.\pipe\qbase-daemon-<scope-hash>`）、`0600` 权限的 `daemon.json`（含 `pid`、`instance_id`、`install_id`、`release_id`、`channel`、`daemon_version`、`ipc_protocol_version`、`capabilities`、`ipc_path`、`token`）与并发安全的多仓发现登记簿 `registry.yaml`（短期 `registry.lock.sqlite` + 原子写，支持显式 `unregister` 退订以及重复 `vault_id` / 共享备份目标检测）。仅 `runtime/` 子目录为可重建缓存，删除它不影响单仓业务数据、配置或 `<DATA_HOME>/backups/` 真实备份；业务真源、配置与 OS 释放型单仓写锁（`<vault>/.qbase/local/write.lock.sqlite`，配套只读诊断 `<vault>/.qbase/local/write.lock.info.json`）始终按单仓自治保留。
  - **CLI（无常驻）**：`init`、`snapshot`、`backup`、`asset`、`workspace`、`check`、`eject`、`daemon`、`vault`、`skill`、`update`。控制类命令（`daemon`、`vault`、`update`、`skill install`）固定走本地入口；仓库命令在最外层统一命令边界获取一次单仓互斥权（内部嵌套写调用经执行上下文复用锁防自死锁，超时返回 `LOCK_BUSY`），并自动探测用户级 `<DATA_HOME>/runtime/daemon.json`：Daemon 存活且协议/版本兼容时携带 `request_id`、`vault_root` 与调用者 `cwd`（禁止共享 Daemon 内 `process.chdir()`）转发执行并保留部分成功退出码；未启动或确认未发请求且旧进程已退出时清理陈旧元数据并回退单仓 `.qbase/local/write.lock.sqlite` 就地执行；**写请求已发出但连接断开或超时时返回 `OUTCOME_UNKNOWN`，严禁自动回退本地重放**；版本/协议不兼容时显式拒绝并提示重启。
  - **本机 Daemon（可选常驻，按用户与数据根单实例管理多仓）**：单进程统一托管本机已登记的多个仓库，内部按单仓队列与 `.qbase/local/write.lock.sqlite` 隔离并发写入（不跨仓阻塞）；默认监听 `0600` 权限 UDS / Named Pipe（0 TCP 端口，服务 CLI 与轻量桌面壳，支持 `shutdown` 排空在途写请求后优雅退出），并可按需开启带凭证与 `Origin` 白名单校验的 Loopback HTTP API（按仓库路由，服务 Obsidian 插件与各类 AI 手搓工作台）。
  - **按需本机 HTTP**。私有 IPC 的 `http.ensure`、`http.issue_ticket`、`http.issue_session`、`registry.changed` 校验 IPC token 及实例、安装、release、通道身份。首次并发启动共享一次 `127.0.0.1:0` 监听，原子发布可选 `http_origin` 后才签发凭证。发布失败关闭监听器，进入排空后禁止迟到发布。客户端须先经 IPC 确认运行态。Unix 长路径回退目录须为当前用户所有的非链接 `0700` 目录，Windows 限制并检查命名管道与元数据 ACL。
  - **浏览器引导、可写权门禁与会话生命周期**。`qbase ui [--no-open] [--read-only]` 启动或发现兼容实例，打开或输出带一次性 `#ticket` 的地址（默认以 `api_compat: 1` 请求 `read_write`，传入 `--read-only` 时强制降权为 `read`）。受管安装且完整受验 UI（`ui_mode === "full"`、`ui-manifest.json` 校验通过）下，`http.issue_ticket` 允许签发 `read_write` 票据；降级 `probe` 或运行中 UI 完整性失效（含 5 秒定时巡检自动发现）时硬锁 `read` 并立刻撤销全部 `read_write` 会话、待兑换写票据及关联 SSE 流；开发态 `QBASE_UI_DIR` 默认维持 `max_scope: "read"`，仅在显式声明 `QBASE_UI_ALLOW_WRITE=1` 且非受管时放开写。系统级特权动作（安装、更新、换壳、卸载等）绝不暴露至 Loopback HTTP。票据有效 45 秒，页面立即经 `history.replaceState` 抹去 `#ticket` 并同源调用 `POST /v1/auth/exchange` 兑换会话，返回 `{ session_token, scope, expires_at }`。仅对 `http.issue_ticket` 兑换的浏览器会话启用基于单调时钟（免疫系统墙钟回拨）的服务端双层 TTL：**滑动闲置 2 小时**（仅在路由、权限与准入均放行的已鉴权业务 HTTP 请求与建立 `/v1/events` SSE 连接时刷新活跃计时，被拒请求 `403/404/405/429` 与 SSE 心跳注释绝不续期）与**绝对上限 12 小时**（自签发时刻起算永不顺延），超时立即撤销返回 `401 UNAUTHORIZED` 并主动关闭关联 SSE 流；桌面壳会话（`http.issue_session`）不启用浏览器 TTL。考虑 HTTP/1.1 浏览器同源 6 连接上限，浏览器会话单会话 SSE 并发上限保持 **4**（预留 2 条连接保障业务请求，第 5 个标签页返回 `429 LIMIT` 触发前端降级为手动刷新提示而不误判会话失效），桌面壳会话单会话 SSE 并发上限放宽至 **8**。浏览器模式按完整 Origin（含端口）隔离，在 `localStorage` 键 `qbase:browser-session:v1` 存储 `{ instanceId, token, scope, expiresAt }`；刷新或同端口新开标签页时必先匿名请求 `GET /v1/health` 核验 `instance_id` 一致、未过期且 token 格式合法后才启用，任一不满足立即清除且绝不发出旧 `Bearer`；前端内存保留 `expiresAt` 并在每次请求前预检，清理存储时仅条件删除匹配当前 `instanceId + token` 的条目以防旧标签页误清同端口新会话；浏览器 UI 提供显式「断开会话」（先本地断开并匿名核验 `instance_id` 一致后再调用 `POST /v1/auth/logout`，端口复用时绝不外泄旧 `Bearer`），同端口其他标签页监听 `storage` 事件联动停流并进入非破坏性只读断开态；桌面壳绝不把会话凭据读写进 `localStorage`。会话上限 32，注销、FIFO 淘汰、TTL 过期及排空均关流。原始 Host 必须唯一且精确匹配，Origin 出现时须唯一同源，兑换时必填。静态页面、白名单资源与最小健康信息允许匿名读取。业务 GET（含只读 `GET /v1/update/check` 与 `GET /v1/vaults/:vk/summary`）接受两种 scope，写入与受控目录/外部应用打开（`POST /v1/vaults/:vk/backup/open` 与 `POST /v1/vaults/:vk/open`）须 `read_write`；写接口另须限长 JSON 和调用方 `requestId`。`GET /v1/vaults/:vk/backups` 可附带可选 `displayPath` 与有界只读 `stats`（遍历上限 50,000 条，先校验祖先软链与 `blobsDir`，超限显式标记 `truncated: true` 并将被截断合计置 `null`，`noteFileCount` 排除隐藏元数据与 `assets/blobs/`）。`GET /v1/vaults/:vk/summary`（能力 `vault.summary`）返回 `VaultSummary`：含目录名 `folderName`、缩写展示路径 `displayPath`、首条快照时间 `firstSnapshotAt` 与累计版本数 `snapshotCount`、流式有界扫描的 `.md` 笔记数 `noteCount` 与 `assets/blobs` 素材数 `blobCount`（各自独立标记 `notesTruncated` / `blobsTruncated` 与汇总 `truncated`，扫描 `blobsDir` 前校验路径派生与非软链边界，遇到非 `ENOENT` 读取错误对应计数置 `null`）、`platform`、只读 Obsidian 三态 `obsidian.state`（`registered` / `installed_unregistered` / `not_installed`，绝不向前端暴露内部 `vaultId`）以及本机已安装 Skill 摘要 `skills`。`POST /v1/vaults/:vk/open`（能力 `vault.open`，不计入仓写锁）仅接受 `{}` 或 `{ target: "folder" | "obsidian" | "codex" }`，拒绝任意未知键、路径或 `vaultId` 参数与空字节（`400 BAD_REQUEST`）；底层由可插拔 `AppConnector` 注册表统一路由并共用底层安全原语（`resolveRegisteredVaultStrict`、固定仓根 `pinnedRoot`、`rejectLinks`、`lstat`、`realpath`、启动前 `reverifyVaultDirectory` 校验 `dev`/`ino` 防 TOCTOU、零 `shell` 参数数组与固定绝对系统可执行路径：macOS 固定 `/usr/bin/open`、`/usr/bin/plutil` 与 `/usr/bin/codesign`，Windows 校验 `SystemRoot` 后固定 `%SystemRoot%\explorer.exe` 与 `%SystemRoot%\System32\rundll32.exe`，Linux 固定 `/usr/bin/xdg-open`）：`folder` 唤起系统文件管理器；`obsidian` 先对本机 `obsidian.json`（上限 2 MiB、512 条记录）执行 `rejectLinks` + `lstat` 校验并对候选目录统一拒绝 UNC/相对路径/软链，实时匹配当前规范仓根的合法 `vaultId`（`/^[A-Za-z0-9_-]{1,128}$/`，绝不向前端暴露）后经跨平台无 shell 启动器打开 `obsidian://open?vault=<id>`，未登记时返回 `409 CONFLICT`；`codex` 在 macOS 按顺序扫描 `["/Applications/Codex.app", "~/Applications/Codex.app", "/Applications/ChatGPT.app", "~/Applications/ChatGPT.app"]`，对 `.app`、`Contents/Info.plist` 与 `Contents/MacOS` 全链执行 `rejectLinks` + `lstat`，经 `/usr/bin/plutil -extract <key> raw -- <plist>`（仅剥离末尾换行、不 trim，兼容 XML 与二进制 `bplist00`）核对精确 `CFBundleIdentifier === "com.openai.codex"`（拒绝 `com.openai.chat`）并验证 `Contents/MacOS/<CFBundleExecutable>` 为普通可执行文件，唤起前二次复验 bundle（非 `/Applications/` 下追加离线 `/usr/bin/codesign -dv` 元数据校验），按序优先调用经 `rejectLinks` + `lstat` + `X_OK` + `realpath` 归属校验的内置 CLI `Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex` 或 `Contents/Resources/codex-cli/bin/codex`（参数 `["app", "--", vaultPath]`），缺失时回退 `/usr/bin/open -a <verifiedBundle> <vaultPath>`，未安装或非 macOS 平台返回 `409 CONFLICT`。知识库零命令行引导（能力 `vault.onboarding`）提供只读 `GET /v1/onboarding/context`（返回默认非云盘根目录 `~/qbase` / `%USERPROFILE%\qbase`、会话来源 `sessionKind` 与只读本地 Obsidian 仓库列表，绝不暴露内部 `vaultId`）、只读 `POST /v1/vaults/probe`（拒绝相对路径、UNC/设备命名空间、根目录与软链越界；浏览器会话仅允许探测默认根目录、已登记仓库与经核验的 Obsidian 候选目录；返回三态分类与云盘同步风险提示），以及需 `read_write` 且纳入在途排空追踪的 `POST /v1/vaults/create` 与 `POST /v1/vaults/attach`：桌面端会话受信任执行本地目录新建/接入，浏览器会话严禁对任意路径初始化（新建限定在默认根目录内，接入限定已有 `.qbase` 或本机已验证的 Obsidian 仓库，越界在枚举目录前即返回 `403 FORBIDDEN`），接入代码仓特征目录未显式确认时返回 `409 CODE_REPO_CONFIRM_REQUIRED`，非 `.qbase` 目录仅无损写入极简内核并守住 Binary Guard。应用接入管理（能力 `integrations.manage`）提供零网络只读 `GET /v1/integrations/status` 与严格枚举白名单、纳入排空追踪的 `POST /v1/integrations/skill/install`（仅允许 `codex | claude | agy | pi | dsh | workbuddy`，安装前后双重校验目标路径链无软链逃逸，需 `read_write`）。`GET /v1/integrations/status` 遵循 Expand-and-Contract 契约：保留既有 `clients`、`codexApp`、`obsidian` 字段 100% 向后兼容，增量提供可选 `connectors?: ExternalAppConnectorStatus[]`（包含 `id`、`kind`、`label`、`detected`、`state`、`capabilities` 及可选 `guidance` / `detail`），注册表 `probeAllDetailed()` 单次探测并对单个 connector 异常与超时（默认 3000ms）独立隔离降级为 `state: "unknown"`，前端优先按 `capabilities` 驱动渲染并在连接旧版服务时平滑回退。接口表见 [D2a 授权矩阵](https://github.com/zgq354/qbase/blob/main/docs/spec/changes/daemon-d2a-loopback-http.md)、[D4a 变更记录](https://github.com/zgq354/qbase/blob/main/docs/spec/changes/d4a-ui-modular-shell.md)、[浏览器可写工作台变更记录](https://github.com/zgq354/qbase/blob/main/docs/spec/changes/browser-writable-workbench.md)、[知识库引导与应用接入变更记录](https://github.com/zgq354/qbase/blob/main/docs/spec/changes/d4b-vault-onboarding-and-integrations.md) 与 [外部应用 Connector 变更记录](https://github.com/zgq354/qbase/blob/main/docs/spec/changes/external-app-connectors.md)。
  - **形态 A 桌面托盘壳（D2b）**。Tauri v2 壳不打包 Node、Git 或业务前端，不提供任何仓库业务命令；通过显式 Tauri v2 Capability ACL 与 Rust 侧双重门禁，仅允许当前活跃的独立设置窗（`settings-*`，限定 `http://127.0.0.1:*/*` 且精确匹配活跃会话 origin 与请求体字段）调用极窄的 OS 宿主偏好命令（`get_autostart_status` / `set_autostart_enabled`，绝不暴露至 Loopback HTTP，且会话过期或排空时立即撤销设置窗授权），以及仅允许当前活跃的主窗口（`main-*`，经 `main-directory-picker` capability 与 `MainTrust` 代次门禁在打开对话框前后双重校验活跃代次、标签、会话 origin 与空请求体 `{}`）调用窄 OS 原生目录选择命令 `pick_vault_directory`（仅返回规范化目录路径或取消，不执行任何仓库业务逻辑，并通过 `host_capabilities.directory_picker` 按先扩后收契约暴露给前端）。开机自启在 macOS 通过 `ServiceManagement.framework` 的原生 `SMAppService.mainApp`（macOS 13+）登记、查询与注销登录项（实时反映系统设置授权与待批准状态 `pending_approval`，登录项拉起时在主线程通过 `NSAppleEventManager` 检测 `kAEOpenApplication` + `keyAELaunchedAsLogInItem` (`'lgit'`) 进入 0 窗口静默托盘模式；保留只读校验的旧版 `~/Library/LaunchAgents/me.zgq.qbase.tray.plist` 探测以保证升级可见与可关闭，开启时先确认 `SMAppService` 生效后再清理旧 plist，全程使用 `openat(O_DIRECTORY | O_NOFOLLOW)`、`fstatat(AT_SYMLINK_NOFOLLOW)` 与 `unlinkat` 防 TOCTOU 竞态）、在 Windows 写入 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`（校验 260 UTF-16 字符上限与参数分隔符，携带 `--background`，关闭时彻底移除），开启前均拒绝废纸篓、AppTranslocation、`/Volumes/` 与控制字符路径，Linux 返回不支持。壳通过固定路径、完整模板和非链接检查定位受管 CLI，按当前用户及规范化数据根独立推导 IPC 端点，校验私有目录、元数据及 Windows 管道 ACL，使用规范化安装根的 SHA-256 前 12 位十六进制值核对 `install_id`。仅在实例锁内确认缺失或死亡后才允许启动，身份不明、排空中或其他安装的实例不得接管。`--background` 或 macOS 登录项静默启动时若受管核心已就绪则以 0 TCP 端口拉起 Daemon（未安装核心则静默驻留托盘不弹安装窗；若启动时正遇更新则保留待启动意图待更新结束后自动补拉）；后台保活采用低频巡检、指数退避重试（3 次重试间隔 5s → 15s → 45s，全部失败后触发熔断，仅在连续稳定运行满 30s 或用户显式点击打开/重连后重置失败计数），并强制执行两类礼让：① 检测到 `update.lock.sqlite` 被占用、`update-state.json` / `gui-update-state.json` 处于非终态或 Daemon `draining: true` 时在任何 `daemon::probe()` 之前即静默退避且不计失败；② 检测到 `Running → Absent`（用户显式 `qbase daemon stop`）时，无论是后台保活还是已开窗口的自动重连均永不复活，直至用户显式打开或外部再次拉起并被观测为 `Running` 后重新布防崩溃保活。
  - **会话与窗口**。单实例托盘在零窗口时常驻，常规最多管理 `main` 与 `settings` 两扇命名业务窗（外加低频 `aux` 引导/等待窗），macOS 仅在全部窗口关闭时切回 `Accessory`。打开窗口前校验 v1 健康响应与运行记录，向未排空的本安装实例按 `api_compat: 1` 和 `max_scope` 为每扇窗口协商独立内存会话。凭证连同只读 `surface`（`"main"` / `"settings"`）、`gui_update` 与可选 `host_capabilities`（遵循先扩后收契约，新 UI 探测能力后再调用壳侧命令以兼容旧壳）只在已验证的 `http://127.0.0.1:<port>/` 顶层文档初始化时交给已核验的页面，禁止二次导航；`main` 窗口的 `on_new_window` 仅精确拦截同源 `/#surface=settings` 以打开独立设置窗并始终拒绝新建 WebView。关窗销毁对应 WebView 并优先经绑定实例的私有 IPC `http.revoke_session` 注销该窗会话。会话失效、实例变化、排空或原地址失联时，已挂载页面原地进入非破坏性只读提示态（立即停止 `focus` 刷新、SSE 订阅与写操作，保留当前内容不抹屏），桌面壳按有界重连机制恢复新会话与窗口几何；任意关窗与退出立即取消待完成的重连且不丢弃已入队的其他窗口关闭事件。桌面壳会话严格维持纯内存隔离（绝不将会话凭据读写进 `localStorage`），不影响外观主题等非敏感 UI 偏好。
  - **托盘退出**。Quit 注销会话后重新确认归属，以 `expectedInstanceId` 请求排空。收到 `drained: true` 后仍须确认对应进程已退出。未排空时保留托盘，提示稍后重试，不强杀、不自动重启。其他安装的服务保持运行。
  - **仓库执行与排空**。HTTP 仅接受白名单路由及参数，`check` 只读。按 `vaultKey` 唯一匹配有效登记，复核真实路径、根配置和仓身份，固定仓根至嵌套备份，拒绝派生路径越界及 Git 存储外链。自动登记发现同路径换身份时保留冲突，待显式重新登记。IPC 和 HTTP 共用在途计数和服务端写判定，写入拿锁后复验。断连不取消已接纳的持锁写入，禁止自动重放。最近 128 个写结果按来源隔离，HTTP 通过原会话查询 `GET /v1/requests/:requestId`，无法确认时返回 `OUTCOME_UNKNOWN`。排空先停 HTTP 接入、通知并关闭流及监听，保留 IPC 控制面。业务超时返回 `drained: false` 并中止更新，写完后才清理剩余连接并释放实例锁。
  - **响应与事件**。`@qbase/core/daemon-protocol` 定义 v1 响应、错误码和事件。成功响应保留 `exitCode: 0 | 1`，异常仅返回白名单错误。`GET /v1/events[?vaultKey=<vk>]` 以 `ready` 开始，心跳保活，仅发送失效与生命周期通知，无历史重放。重连前匿名核对 `instance_id`，首次连接、重连、聚焦和关键操作前重新查询权威状态。实例变化后须重新认证。语义登记变化排除单独的 `lastSeenAt` 更新。按仓共享最多两个递归监听器，先回收处于 5 秒宽限期的仓，再抢占最久未激活仓。降级保留业务通知。写后立即发 `vault.mutated`，400 ms 内发生变动则补发 `vault.dirty`。
  - **安装身份与通道**。`install_id` 保持规范化安装根的摘要，`release_id` 为规范化 release 目录的 SHA-256。Daemon 启动后两者和 `channel` 固定，发现元数据与 IPC `health` 必须一致。转发写命令要求版本与 `release_id` 均相同。`install.json`（schema 1）区分 `managed` 与 `portable`，后者禁止原地更新。受管版保留每版 `preview.json` 作为组件收据。可选 `install.json.channel` 必须与收据一致，旧版缺字段时读收据，两者均未声明时沿用 `preview`。非法值或冲突中止更新。
  - **首装与卸载**。受管入口丢失时，若 `preview/` 下仍有 `release.*` 目录或 `update-state.json`，首装须拒绝并提示先卸载，仅有 `cache/` 时允许重试。`install.sh --uninstall` 与 `install.ps1 -Uninstall` 不依赖旧 CLI 可用。Unix 以完整的直接入口或转发脚本模板及 0755 权限、Windows 以 D1d 单行 `qbase.cmd` 模板确认入口归属，遇链接或自定义入口拒删。有受管入口时限时尝试 `qbase daemon stop`。Unix 核对当前数据根下的 `runtime/daemon.json`，PID 存活时拒删并提示 PID 与手工停服命令，无法确认时保留现场。确认陈旧后只清理该元数据和经 `lstat` 确认为 socket 的 `runtime/daemon.sock`。Windows 文件占用时提示停服后重试。卸载只移除受管入口和 `preview/` 程序目录，保留所有知识库、`<DATA_HOME>/backups/`、`runtime/registry.yaml`、配置与 Skill。
  - **静态 UI**。Daemon 从当前 release 的 `ui/` 提供静态页面，校验目录链、`ui-manifest.json` 和资源大小、摘要；构建管线支持多 chunk 异步分包，自底向上按 SHA-256 重写模块引用、校验从 `index.html` 出发的闭合依赖图可达性并执行体积预算门禁。仅允许根页面和清单内的静态资源，页面与错误响应禁止缓存。私有 IPC 健康检查报告 `ui_mode`、`ui_version`、`api_compat` 与 `max_scope`。完整 UI 缺失或损坏时只提供只读探针，已签发的读写会话（含桌面壳与浏览器会话）不得静默降级到探针并立即撤销。
  - **双清单发布（D3b）**。主线 `push` 自动串行发布 `canary`（`dl-qbase-canary-channel`），`preview` 仅通过手动 `workflow_dispatch` 串行发布与回滚（`dl-qbase-preview-channel`）。平铺 v1 `channels/<channel>.json` 保留 `objects/` 引用，v2 `channels/v2/<channel>.json` 按平台列出 Node、Git、CLI、可选 GUI 和 Windows portable，共享静态 UI。v2 组件位于 `blobs/<module>/<aa>/<sha256>.<ext>`。发布器核验旧对象，上传并回读组件和不可变计划 `channels/history/<channel>/<release_plan_id>.json`，再依次切换 v2、v1。两份清单共享计划 ID。回滚复用已校验历史组件生成新计划，首次切换前的纯 v1 摘要不能用作计划 ID。
  - **检查与切轨**。`qbase update [check] [--channel <name>] [--json]` 按参数、`QBASE_CHANNEL`、已装通道依次选择 `stable | preview | canary`，报告来源。优先从 `https://dl-qbase.zgq.me` 读取目标通道 v2，仅当明确返回 HTTP 404、当前 release 无 `release-v2.json` 且受管根无 `v2-migrated.json` 时允许回退 v1。损坏或冲突不得视为未迁移。通道、版本或本平台组件摘要变化均触发更新，版本只比较相等性。Skill 摘要与待同步客户端列表（`outdatedSkills`）独立报告，存在待同步 Skill 时在文本输出末尾给出同步提示。
  - **两跳迁移与收据**。D1d 首次更新经 v1 获得桥接 CLI，第二次更新经 v2 补齐 UI。官网脚本按 v1 首装后也需更新才能取得完整 UI。校验归档大小、SHA-256 和解压边界后，以 v2 的 `ui_manifest_sha256` 核验 UI 清单原始字节，再逐项校验资源。同版本也可修复 UI。每版写入 `release-v2.json` 并投影兼容的 `preview.json`，受管根保留持久迁移标记 `v2-migrated.json`，回滚至桥接版也不得清除。
  - **Option B 入口与安装锁**。Unix 首装探测 `--distribution-capabilities`，仅当 `internal_launcher: true` 时写入 `<managedRoot>/bin/qbase` 和外部 `~/.local/bin/qbase` 转发脚本（`# qbase-preview-forwarder`）。旧 CLI 保留外部直接入口（`# qbase-preview`）。桥接更新器在锁内先创建内部入口再替换外部入口，中断后可重试。Windows 沿用内部 `bin/qbase.cmd`。安装脚本、更新器与桌面引导共用稳定父目录的 `<managedRoot>/../preview.install.lock`，先取安装锁再取更新锁，卸载持锁至清理结束。Unix 依赖 Perl。历史更新器未参与安装锁，首跳前建议停服，避免并发安装、卸载和更新。
  - **Shell 更新、跨通道偏斜兼容与 Desktop-first**。纯 CLI 默认不安装壳或启用 HTTP。`qbase gui install | update | status` 通过独立的 Shell 私有控制 IPC（`shell.json`、Unix socket 或 Windows 命名管道）查询 `status`。更新时 `quit_for_update` 绑定事务、壳实例与安装身份，撤销会话并退出壳，保留 Daemon。更新器核验签名、确认退出后原子替换，按 `gui-update-state.json` 与磁盘状态恢复。跨通道与跨版本偏斜下，桌面壳与本机 Daemon 通过 `health` 返回的 `ipc_protocol_version`（仅超出支持区间时 Fail-Closed 并给出明确升级指引）与可选 `capabilities` 集合协商能力，不依据通道名或 `semver` 猜测功能；当通道 v2 清单合法但当前平台未发布 `gui` 组件时，`gui_update` 状态机与 `qbase gui status` / `install` / `update` 统一报告一等状态 `not_published_on_channel`（将 `unavailable` 严格留给网络、超时、清单或版本解析错误），设置界面以中性信息横幅展示兼容模式说明；`qbase update` 切换或更新至不含本平台 `gui` 组件的通道且本机已装桌面壳时，绝不卸载或改动桌面壳，而是明确提示核心与界面已切换、现有桌面壳继续以兼容模式运行。Desktop-first 仅允许受信本地安装页的 `install` WebView 调用 `bootstrap_managed_core`，仅接受 `channel` 和 `enable_cli`，安装页清晰标注各通道差异，校验 v2 组件与 UI 后提交内部入口，按需启用外部 CLI。
  - **实例探测与互斥**。`running` 要求健康握手匹配且未排空；`absent` 要求无元数据且实例锁可取；`confirmedDead` 要求 PID 返回 `ESRCH`，并在取得实例锁后复验元数据与死亡状态。其余情况归为 `unknown`，包括元数据损坏、只有持锁者、超时与排空中。普通启动含前台模式与更新互斥，更新器通过专用子进程管道授权启动。停服绑定预期 `instance_id`，新实例须匹配子进程、安装、release、通道、版本与健康握手。
  - **锁内事务**。受管更新持有 `<previewRoot>/update.lock.sqlite`，先复验当前入口、恢复未完成事务，再联网或判断无变化。停服前完成组件 SHA-256 比对、旁路解压、版本和离线初始化自检、三轨能力检查，并在 `update-state.json` 原子保存旧入口、两版路径与停服意图。Windows 原子替换遇 `EBUSY/EPERM/EACCES` 有界重试。所有切入与回滚目标（含 `preview`）均须支持三轨。首次迁入由历史更新器执行，兼容仅带收据的版本。只有无更新器的旧版可以重跑首装脚本。
  - **恢复决策**。原先未运行服务时，旧入口保持原状，新入口补交 `committed`。原先运行服务时，旧入口配健康旧实例可闭环，旧实例确认退出则先恢复；新入口配健康新实例补交，确认新实例退出才可恢复旧入口与旧实例。仅在应恢复的服务已健康时记录 `rolled_back`。历史 D1c 的 `rolled_back` 也须复验，缺旧入口内容时仅从完整核验的旧目录与元数据重建。身份冲突、`unknown`、退出未确认或恢复失败须保留两版，停止自动切换并提示人工检查，未完成的恢复记为 `recovery_required`。
  - **本机目录所有权与受管目录有界清理**。本机目录按三类所有权严格分层：① **用户资产**（`<DATA_HOME>/backups/`、`<DATA_HOME>/runtime/registry.yaml` 与用户配置，永不自动清理且卸载保留）；② **运行态与锁**（`<DATA_HOME>/runtime/{daemon,shell}.{json,sock}` 与各类锁/事务文件，进程或事务级生命周期）；③ **受管程序与缓存**（单一固定受管根 `<managedRoot>` 下的 `release.*` 与 `cache/`，所有通道共享该安装根原地切轨，卸载整体移除）。受管根内由更新器在持安装锁、更新锁与启动门锁状态下执行有界 GC，仅在事务已终态（`update-state.json` 缺失、`committed` 或已闭环 `rolled_back`）且 Daemon 探测非 `unknown` 时生效：始终保留当前生效 release、上一可用回滚 release（若存在）及当前存活 Daemon 的 release（常规至多保留 2 版），并同步修剪 `cache/` 中未被保留 release 的 `preview.json` / `release-v2.json` 引用的悬空归档。主触发点为更新提交完成后，过渡期在检查无新版本时同步执行一次以收敛历史堆积（存量收敛后可按需移除）；单条删除容错，遇文件占用不阻断更新。
- **对外分发的 Agent Skill**：核心协作方法论与 CLI / Daemon 联动纪律封装在 `skills/qbase-vault/SKILL.md`，用户仓库根只需保留极简单屏 `AGENTS.md`。
- **核心底座开源**：协议 Spec、Core、CLI、本机 Daemon 与基础插件全部保持开源，以软件透明性与个人可控换取长期信任。

## 9. 面向非技术用户的表达契约（预制）

### 9.1 双层受众与分层表达

`qbase` 同时服务两类受众，底层工程原语保持精准，所有面向用户的交互面（Onboarding、Skill 回复、Desktop UI、报错提示）统一走白话层：

- **开发者 / 技术用户**：可直接阅读与操作目录结构、CLI 命令、Git 历史与协议字段，保留完整的可控性与高 DIY 上限。
- **专业非技术用户**（如运营、产品、研究、写作者）：不应被迫理解终端、Git、沙箱机制或 `~/` 路径符号即可顺畅上手并完成日常积累。

### 9.2 工程原语 ↔ 日常白话术语映射（种子表）

作为后续全产品易懂术语体系的种子，面向非技术用户的交互面应优先使用右侧白话表达，仅在排障或用户主动追问底层细节时展开左侧工程原语：

| 工程原语 | 日常白话表达 | 表达约束 |
|---|---|---|
| `vault` / `~/my-qbase` | 知识库文件夹 | 首次介绍避免直接裸抛 `~/` 路径符号，说清位置（如「个人目录下的 `my-qbase` 文件夹」） |
| `snapshot save` / commit hash | 存档并自动备份 | 日常回复说清「记到了哪里、已自动存档备份」，不裸抛 7 位 commit hash |
| `assets/blobs/` / `asset ingest` | 附件库 / 整理图片与文件 | 不要求用户理解内容寻址或 `sha256` |
| `Binary Guard` | 大文件自动分流保护 | 触发时用白话说明原因与一键整理选项，不直接甩原始拦截术语 |
| `daemon` | 后台助手 | 仅在排障或手动启停时露出技术名 |
| sandbox 拦截 | 客户端安全限制，需在界面放开访问权限 | 先用人话解释为什么被拦以及在界面哪里点允许，不甩终端报错栈 |
| `Obsidian` | 可选的免费本地笔记软件 | 首次提及须明确「可选、非必装」，不作为使用 `qbase` 的前置条件 |

### 9.3 跨面交互护栏

1. **权限前置不甩终端**：当客户端沙箱或审批策略拦截联网或仓库外写入时，先用人话说明触发原因与界面放行路径，由 Agent 在权限放开后一站式代劳；仅在用户主动选择手动执行时才提供终端命令。
2. **首轮闭环必交接日常用法与绑定项目目录**：首次跑通不得停留在「已保存快照」即结束，必须完成日常使用方式说明，并引导用户将新建或接入的知识库目录绑定为客户端项目 / 工作目录，确保新开会话可直接接续。
3. **渐进披露**：默认每次只暴露 1–2 个当下可感知、可立即执行的动作，不一次性倾倒完整目录规范、全部 CLI 子命令或高阶配置项。
