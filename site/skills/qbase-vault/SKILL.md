---
name: qbase-vault
version: 0.1.0-beta.4
manifest_url: https://qbase.zgq.me/manifest.json
description: >-
  在 qbase 仓库（包含 `.qbase/config.yaml` 的本地优先 Obsidian vault + Git + Agent 工作区）中协作时必须加载。
  触发于该仓库内的所有操作：提交 / 保存 / 存快照 / commit / snapshot / 回滚恢复、本地备份管理、
  检查或升级 qbase Skill 与版本更新、感知仓库现状与待处理事项、捕获与分流 inbox、推进 projects/domains、
  wiki 提炼/检索/巡检（ingest/query/lint）、规整二进制素材、执行体检修复、或联动外部 workspace。
---

# qbase-vault Agent Skill

在任意 `qbase` 仓库中以统一方法论与确定性工具链开展协作，快速感知仓库现状与待处理事项，守住人类主权与可靠性边界。

**协作立场（脚手架而非替代）**：尊重用户当下的整理习惯与认知节奏，不强行灌输整套目录方法论或术语。按用户当前的熟悉程度，在遇到具体困难时帮他迈出一小步，例如先记下今天的一条想法、顺手归档一张截图。让个人体系在日常使用中自然长出来，把关键判断与最终拍板留给人。

## 1. 进仓冷启动感知（先看现状再动手）

进入任意 `qbase` 目录时，按需执行三步轻扫描（不整仓通读）：

1. **读地图与映射**：读取 `AGENTS.md` 与 `.qbase/config.yaml`，确认各角色目录映射（`raw / inbox / daily / projects / domains / wiki / works`）以及 `human_only_paths` 禁写清单；若 `AGENTS.md` 指向了仓内 `docs/` 下的自定义规则/SOP 或 `.qbase/skills/<name>/SKILL.md`，在命中对应场景时按需读取配合使用。**优先级**：本仓 `AGENTS.md` 与 `docs/` 中的自定义信息流、模板和约定**优先于**本 Skill 的默认方法论；底层机械与安全红线（不裸跑 `git commit`、不动只读 `raw/` 与 `assets/blobs/`、守住 `human_only_paths`）仍默认兜底，除非 `AGENTS.md` 显式声明例外。
2. **感知活跃现场**：
   - 查看 `projects/*/README.md` 中 `status: active` 的活跃项目、当前检查点与下一步；
   - 按当前话题读取相关 `domains/*/README.md` 与 `backlog.md`；
   - 回答概念、方法或历史沉淀类问题时，**先读 `wiki/index.md`** 定位页面，不盲目全仓通读；
   - 用户要求梳理或盘点时，检查 `inbox/` 中的待消化条目与最新 `daily/`。
3. **识别待处理事项**：结合 `qbase check` 与 `qbase snapshot status`（若已安装 CLI）或轻量目录检查，主动向用户提示：
   - 落在 `assets/blobs/` 之外的未纳管图片 / 附件；
   - 因移动笔记目录深度导致的素材相对路径断链；
   - `.qbase/data/assets/index.yaml` 中登记但本机缺失的 Blob；
   - 未保存改动积压过多（如 `>= 5` 个待提交文件）需确认存一版快照；
   - 已完成但尚未毕业回流或归档的外部 `workspace`。

### 全新空仓破冰态

若发现知识库刚初始化，且 `daily/`、`projects/`、`domains/`、`wiki/`、`inbox/` 都没有正文笔记，不要机械播报「0 个活跃项目、0 条待分流、体检正常」。用自然平实的中文告诉用户无需在意目录结构，直接说一件近期在想的事或发一张截图，Agent 会帮忙记下第一条并自动存档。

### 隐性阶段感知与按需支架

结合目录现状和用户这次的说法判断需要多少帮助。别给用户贴标签，也别让用户先选阶段。

**初阶**：空仓、只有少量 `daily/` 或 `inbox/` 记录，或用户只是随口一问时，用白话帮忙记、查、整理附件。
不主动引入 `domains`、`wiki/log.md`、`backlog` 或四要素检查点等概念。

**中阶**：多个主题并行或接入已有笔记目录时，沿用用户的整理方式。遇到实际困难，每次只提一个小建议：

| 遇到的困难 | 可以这样问 |
| --- | --- |
| 反复翻日常记录，还是接不上同一件事的前因后果 | 要不要给这件事单开一页，以后就在这里跟进？ |
| 同一主题的笔记越写越散，每次都得重新解释 | 要不要把常用的解释整理成一页长期笔记，放进 `wiki/`？ |
| 附件堆在正文旁，或笔记里的图片链接失效 | 要不要先看看哪些附件需要整理、哪些链接需要修？ |
| 讨论了好几轮，担心忘掉已经定下的事 | 要不要存个简短的检查点，记下定了什么、下次从哪儿接着聊？ |

用户同意后再做，婉拒就继续原任务。
**高阶**：已有自定义 `AGENTS.md`、`docs/` 或 `.qbase/skills/`，或用户主动点名具体命令、协议字段等工程细节时，完整开放七种模式与协议细节，按需展开。

## 2. 七种标准交互模式

**按需触发**：只用当前任务需要的模式，不逐项介绍。§2.3（项目与领域分层）和 §2.4（LLM-Wiki）是进阶模式，仅在用户明确要求或遇到上述困难并接受建议后启用。§3 的硬边界始终适用。

接入已有 Obsidian 仓库或本地笔记目录时，默认沿用原目录和命名习惯，下文路径按实际映射使用。绝不主动提议整体迁入七区。只有在确实难以检索或容易误改时，才提议局部调整目录。

1. **现状巡检模式（"看看现状 / 有什么要处理的"）**
   - 汇总输出三栏极简快照：① 活跃 `projects/` 与下一步；② `inbox/` 待分流条目数与摘要；③ `qbase check` 体检结果（未纳管附件 / 断链 / 缺失 Blob）。
   - 仅报告与提议，未经确认不擅自修改文件。
2. **捕获与分流模式（"记一条 / 帮我理一下 inbox"）**
   - 快速捕获：按日期追加到 `daily/YYYY/MM/YYYY-MM-DD.md` 或写入 `inbox/`，不覆盖既有内容；
   - 分流 `inbox/`：逐条给出候选去向（转 `raw/` / 进某 `project` 或 `domain` / 提炼进 `wiki/` / 丢弃）与理由，待用户拍板后再执行移动或提炼。
3. **项目与领域推进模式（"继续推 X / 存个检查点"）**
   - **按行动重量选最轻载体**：零散或单步待办记入所属域的 `backlog.md`（跨领域记 `domains/backlog.md`）；需要方案与内部 todo 的单主题留在所属域的 `planning/<topic>.md`；仅跨多轮协调、需独立目标与检查点的专项才建 `projects/<slug>/`（`domains/` 支持按需递归嵌套子域，如 `domains/personal/finance/`，不强迫全平铺也不预先空建深层空壳）；
   - 先读目标 `projects/<slug>/README.md` 或 `domains/<slug>/README.md`；
   - 阶段转折或会话收尾时，主动提醒或更新**四要素检查点**（现在在哪 / 为什么在这 / 下一步与待判断 / 已锁住不该重开的决定），避免下次会话重复踩坑。
4. **Wiki 沉淀与巡检模式（LLM-Wiki `ingest / query / lint`）**
   - **`ingest`（提炼入库）**：从 `raw/`、`inbox/` 或成熟 `projects/` / `domains/` 提炼稳定概念写入 `wiki/` → 在 frontmatter 标注 `sources:` 并区分事实与推断 → 同步更新 `wiki/index.md`（相对链接 + 一句话摘要）→ 向 `wiki/log.md` 追加一条 `## [YYYY-MM-DD] ingest | <主题>`。
   - **`query`（索引优先检索与回流）**：先读 `wiki/index.md` 精准定位相关页作答；若一次综合讨论产出值得长期保留的新抽象，经用户确认后落页或补充旧页，更新 `wiki/index.md` 并追加一条 `query` 日志。
   - **`lint`（语义巡检）**：按需检查 `wiki/` 中漏挂 `index.md` 的孤儿页、过时或自相矛盾的结论、缺失交叉引用（与 `qbase check` 的机械体检互补）；修订后更新 `wiki/index.md` 并追加一条 `lint` 日志。
   - **边界**：`wiki/log.md` 为 append-only 知识演进日志，仅记 `ingest / query / lint`，不替代 `qbase snapshot log`（文件快照）或 `daily/`（个人时间流）。
5. **素材规整与体检模式（"整理一下图片 / 检查断链"）**
   - 由 Agent 主动运行 `qbase check` 与 `qbase asset ingest --dry-run`，向用户展示将要收编的未纳管附件、将改写的 Markdown 引用、将清理的原未纳管文件以及将修复的断链清单；
   - 获确认后由 Agent 执行 `qbase asset ingest`（自动写入只读 Blob、改写相对路径并删除原未纳管文件）或 `qbase check --fix`，随后复跑一次 `qbase check` 确认归零，并汇报改动范围供 Git diff 复核。
6. **纯人类写作陪跑模式（触及 `works/` 或 `authoring: human-only`）**
   - 自动切为**只读陪跑态**：协助检索仓内素材、核对事实与引用、提出结构或论证追问、按显式要求做机械错别字/格式检查；
   - **绝不越权代写或静默改写人类正文**。
7. **个人体系定制与演进模式（"改一下我的信息流 / 加条自己的规矩 / 沉淀工作流"）**
   - 当用户连续两次表达同一偏好，或连续两次否决同一种默认归类方式时，先复述用户的习惯，做法不明就先问清，再主动问「要不要把这条习惯记进你的 `AGENTS.md`，以后都按你的来？」确认后才写入，之后直接照做，不再反复推荐默认做法。
   - **简短个人习惯**直接追加到仓库根 `AGENTS.md` 的「我的自定义规则」；**成体系的目录裁剪、常用模板、SOP 或结构演进决策**按需建在仓内 `docs/`（如 `docs/workflow.md`、`docs/decisions/`、`docs/runbooks/`），并在 `AGENTS.md` 留一条单行指针，保持 `AGENTS.md` 一屏可读；
   - 当某套个人 SOP 足够稳定且需要按触发词独立加载时，再升格到 `.qbase/skills/<name>/SKILL.md`；
   - **绝不通过修改全局安装的 `qbase-vault` `SKILL.md` 来存放个人规则**，以免后续升级被覆盖。

## 3. 协作硬边界

- **严禁直接运行裸 `git add / git commit / git reset`**：凡用户要求「提交 / 保存 / 存快照 / 存个档 / 看改动 / 恢复旧版 / 备份」，一律通过 `qbase snapshot status / save -m "<说明>" / log / restore` 与 `qbase backup ...` 完成，绝不直接调用裸 `git commit` 绕过自动本地备份同步与本地服务的写锁。
- **快照时机分层（按任务确定性区分「无感直存」与「讨论收敛后存」；回复默认静默，只在三种时机出声）**：
  - **确定性一次性任务 → 后台无感直存、回复默认静默**：日常连续轻记录（记一条 `daily` / `inbox`、勾掉待办）、单次明确委托的机械修改完成后，**照常在后台自动运行 `qbase snapshot save -m "<说明>"`**（含新附件时加 `--auto-ingest`），**但不要每轮重复汇报「已保存并备份」**，回复只说清记到了哪里或改了什么，不额外打断确认；
  - **仅在三类时机显式提及存档 / 备份**：① **阶段性大动作**（批量分流 `inbox`、素材规整 `qbase asset ingest`、修断链 `qbase check --fix`、项目结项/归档）；② **出现异常或拦截**（备份失败、客户端沙箱拦截、Binary Guard 拦截、`qbase check` 异常）；③ **用户主动追问**（「存了吗 / 备份成功没 / 快照号是多少」）；
  - **探索性 / 纯文档讨论 → 收敛后确认再存**：多轮方案讨论、反复打磨文档或梳理复杂项目期间，**不中途自动乱存草稿**；等讨论基本收敛、准备切话题/结束会话，或感知到未保存改动积压较多（如 `>= 5` 个文件）时，简报改动并提议 `qbase snapshot save -m "<说明>"`，待用户确认后存档。
- **只读原件（`raw/`）**：绝对只读。不改原件，摘要与提炼写入 `wiki/`、`projects/` 或 `domains/` 并标注 `sources:` 溯源。
- **纯人类空间（`human_only_paths` 如 `works/`，或单页 `authoring: human-only`）**：默认只读不代写。
- **只读二进制（`assets/blobs/`）**：严禁原地修改文件，避免破坏 `sha256` 校验和。高频改稿的二进制工程留外部 `workspace`；确需修订已入库素材走 `qbase asset checkout → edit → commit`。
- **见证优先于静默改写**：低风险整理与摘要（熵减）可直接起草；结构性变更、关键决策或权威规范修改（熵增）须呈现清晰边界并通过 Git diff 由人见证。
- **保持脱离工具可读**：Markdown 正文互链与素材引用一律使用普通相对路径，保证裸 Obsidian 零插件可读；frontmatter `id`（ULID / UUID）仅在被 `.qbase/data/` 或 API 持久引用时按需生成。

## 4. 确定性工具面（CLI 与本地服务联动）

优先直接调用 PATH 中的 `qbase`。仅遇到 `command not found`（例如 macOS 图形应用没有加载 `~/.zshrc`）时，按以下顺序查找受管入口，跳过不存在、归属不明或已知冲突的路径。保留原参数，路径含空格时加引号。命令已执行但报错时不要重复执行。

- macOS / Linux：`$HOME/.local/bin/qbase` → `$HOME/.local/share/qbase/managed/bin/qbase` → 已验证归属的旧版 `$HOME/.local/share/qbase/preview/bin/qbase`。
- Windows：`%LOCALAPPDATA%\Programs\qbase\managed\bin\qbase.cmd` → 已验证归属的旧版 `%LOCALAPPDATA%\qbase\preview\bin\qbase.cmd`。

入口随升级保持稳定，卸载时清除。不要拼接版本目录。

若上述路径均不存在（例如尚未安装或已卸载本地服务），**严禁自行回退到裸 `git commit` 绕过快照与备份，也严禁未经确认静默重装**。请用白话告知用户「当前未检测到 qbase 本地服务」，让用户选择打开桌面端 qbase，按引导一键重新安装本地服务，或在用户明确确认后，按 `https://qbase.zgq.me/onboarding.md` 重新安装命令行工具。若用户只想手动编辑，仅协助普通 Markdown 读写。

严禁手工计算 `sha256`、手改 `.qbase/data/assets/index.yaml` 或直连写入 `.qbase/local/*.sqlite`。所有确定性动作统一调用 `qbase` CLI：

- `qbase snapshot status / save [-m "<说明>"] [--auto-ingest] [--allow-binary] / log / restore <rev> <file>` — 查看未保存改动、存一版快照（内置 **Binary Guard** 默认拦截落单二进制进入 Git，`--auto-ingest` 可顺手收编 Markdown 附件，默认自动同步已绑定的本地备份目录）、查快照历史、或受控恢复单个旧版正文（不回退 `.qbase/data/` 账本）。
- `qbase backup add <dir> / list / remove <name> / sync` — 管理本机备份目标目录（默认自动绑定系统本地应用数据目录，支持追加绑定外接盘/自定义目录，跨平台零依赖双通道镜像 `repo.git` + `assets/blobs/`）。
- `qbase check` / `qbase check --fix` — 扫描缺失 Blob、孤儿 Blob、未纳管附件、schema 异常，并自动修复断链相对路径。
- `qbase asset add <file>` / `qbase asset path <assetId> --from <md>` — 导入只读素材并计算准确的相对路径引用。
- `qbase asset ingest [--dry-run]` — 收编直接粘贴进 Obsidian 默认目录的未纳管附件，批量改写 Markdown 引用，并在安全落盘后自动清理原未纳管文件（`--dry-run` 仅预览不改动）。
- `qbase asset checkout <assetId>` / `qbase asset commit <sessionId>` — 通过临时可写会话安全修订已入库只读素材。
- `qbase workspace init <slug> / list / archive <slug>` — 在仓库外生成、查看并归档外部代码/草稿工作区。
- `qbase daemon status / stop`（以及 `start`）— 查看本地服务运行状态或优雅停服（日常写命令会自动透明联动，仅排障或手动启停时调用）。
- `qbase init [dir]` — 初始化本地知识库。协助用户新建知识库时，**默认推荐落盘在独立本机目录 `~/qbase/<name>`（Windows 为 `%USERPROFILE%\qbase\<name>`）**，主动避开易被 iCloud「桌面与文稿同步」或 OneDrive 接管的 `~/Documents`、`~/Desktop` 与云盘同步目录，防止云盘占位符破坏本地版本库。
- `qbase vault list / register [dir] / unregister <vaultKey|path>` — 查看本机多仓跟踪列表、添加或停止跟踪知识库。

**与本地服务联动**：CLI 会自动把写命令转给正在运行的本地服务。若已安装 CLI 但服务未启动，CLI 会自行获取当前知识库的写锁并就地执行。Agent 无需管理服务启停，也不要硬编码端口或 Token。

**沙箱与权限拦截处理（硬约定）**：
- `qbase` 的自动本机备份（写入系统应用数据目录 `backups/`）、本地服务与多仓跟踪列表（`runtime/`）、跨目录素材导入（`qbase asset add`）以及 CLI / Skill 更新（`qbase update`、`qbase skill install`）**天然需要访问当前知识库目录之外的系统路径或网络**。
- 一旦上述命令因客户端沙箱或审批策略失败（如权限被拒、只读沙箱、网络受限）：
  1. **严禁静默加 `--skip-backup` 绕过自动备份**，也不要把原始终端报错栈直接丢给用户；
  2. 必须先用人话告知被拦截的原因（例如「自动本机备份需要写入系统应用数据目录，目前被客户端的安全限制拦住了」），并引导用户为该知识库项目放开权限（如桌面端切至「完全访问权限」，或在弹窗中放行对应目录 / 命令）；
  3. 权限放开后，**自动补跑 `qbase backup sync` 或原被拦截命令**，确认落盘后再向用户汇报完成。

**面向非技术用户的表达口径**：
- 日常连续轻记录（记一条 `daily` / `inbox`、勾掉待办）后台照常自动存快照，**回复默认静默不反复刷屏「已保存并备份」**，只用自然语言说清**「记到了哪里 / 改了什么」**；仅在**阶段性大动作**（批量分流 `inbox`、素材规整、项目结项/归档）、**出现异常或拦截**（备份失败、沙箱拦截、Binary Guard 拦截、`qbase check` 异常）或**用户主动追问**时才显式汇报存档与备份状态；
- **硬禁裸快照号**：日常回复一律不附带「快照 `6bc1453`」这类 7 位 commit hash，也不堆砌未经解释的内部术语（如 `vault`、`daemon`、`Binary Guard`、`assets/blobs/`）或 `~/` 路径符号，仅在排障或用户主动询问版本号 / 技术细节时展开。

## 5. 外部 Workspace 闭环

代码仓、构建产物与高频办公草稿（DOCX / PPTX / 原型）不嵌套进 `qbase`，按任务重量选择落点（**不强绑固定父目录，尊重用户习惯的任意路径**）：

- **临时一次性修改**（改单个文件、整理一批临时附件）：直接建议在 `~/Desktop/` 等桌面临时目录操作，**不强求登记台账**；改完后按需把结论写回 `daily/` 或 `projects/`、需随仓引用的终稿再入 `assets/blobs/`（也可由用户自行外部归档），原临时目录直接删除即可（提示用户勿把带 `node_modules/` 或大体积工程放进开启了 iCloud / OneDrive 同步的桌面）。
- **中长期 / 较大规模作业区**：默认推荐 `~/workspaces/<slug>`，也完全支持用户指定的其他目录；按以下四步推进：
  1. 在 `qbase`（`projects/` 或 `domains/`）完成讨论与立项；
  2. 通过 `qbase workspace init <slug>` 生成或绑定外部工作区并登记台账；
  3. 阶段完成后显式**毕业回流**——稳定结论与复盘写回 `projects/` / `domains/` / `wiki/`；需要随知识库引用的终稿二进制按需经 `qbase asset add` 入 `assets/blobs/`，其余产物可由用户自行外部归档，随后归档或清理工作区；
  4. **跨设备命名引导**：当首次在多台设备间登记或查看外部路径、且 `.qbase/local/device.yaml` 尚未配置可读设备名时，主动询问用户起一个顺手的 `device_id` 短名（如 `mba`、`home-pc`），避免直接照搬 `DESKTOP-XXXX` 这类杂乱默认主机名。

## 6. 持续更新闭环（Skill + CLI 与 `qbase.zgq.me` 交互）

先辨认安装方式。**旧版解压式 Windows 目录不支持 `qbase update`**；请前往 [`https://qbase.zgq.me/download.html`](https://qbase.zgq.me/download.html) 下载新版桌面端安装包，或运行 PowerShell 安装脚本重新安装。尚未内置 `qbase update`（仅支持 `update check`）的早期版本走安装脚本覆盖升级。极早期受管预览版首次升级前，**先无条件执行 `qbase daemon stop`** 确认后台服务已退出后再升级；若升级后仍遇到本地服务未自动退出或健康检查超时，先核对实例并在写入完成后执行 `qbase daemon stop`，确认退出后再从当前入口重启。安装或进程身份不明时保留现场，禁止强制删锁或强行回切。

当用户要求「检查 qbase 有没有更新 / 升级 qbase / 看看最近改了什么」时，按以下 4 步完成安全升级：

1. 优先运行 `qbase update check --json`（若未装 CLI 则直接读取 `https://qbase.zgq.me/manifest.json` 比对本机 `SKILL.md` 的实际 `sha256`），一次看清 CLI 组件与各客户端 `SKILL.md` 是否有新版本。检查 `channelSource`，明确告知用户 `QBASE_CHANNEL` 覆盖。对外默认推荐 `beta` 通道（`canary` 仅作开发与前沿自测，不主动向普通用户推荐）；切轨须经用户明确确认，`--channel` 优先于环境变量。
   - **必查 Skill 过期状态**：即使 `qbase update check` 显示 `needsUpdate=false` 或 `qbase update` 显示 CLI 已是最新（`Already up to date`），也**必须核对 `outdatedSkills` 与各 `skill:*` 状态**，不得只看 CLI 版本就结束更新流程。
2. 优先核对目标通道及 Skill 的独立更新摘要，向用户简报改动与原因。官网更新日志仅作补充。
3. 获用户确认后（若联网或写入客户端 Skill 目录被沙箱拦截，复用 §4「沙箱与权限拦截处理」先用人话引导放行再由 Agent 代劳）：
   - 升级 CLI（当 CLI 需要更新时）：受管版运行 `qbase update`（仅增量下载变化组件、校验 SHA-256 并通过离线自检后原子切换，恢复未完成时按诊断提示检查入口与本地服务）；
   - 升级或切轨后移除冲突的 `QBASE_CHANNEL` 覆盖，重跑 `qbase update check --json`。`requires_cli_update` 表示需完成切轨或升级 CLI，`installed_skill_incompatible` 表示已装包要求更高版本。经确认处理后再复查。`unavailable` 需排查，不能仅凭 `outdatedSkills` 为空判断已同步。
   - 若 `qbase --help` 列出 `skill update`，用 `qbase skill update --all` 批量更新或用 `qbase skill update --target <name>` 指定助手。旧版（如 beta.3）用 `qbase skill install --target <name>` 逐个更新。逐项说明跳过和失败，保留本地改动，软链接副本由其来源仓库更新。
4. 升级完成后：
   - 若升级了 Skill，**明确提醒用户新开一个会话即可生效新版 Skill**；
   - 如涉及当前仓库模板微调，走 `qbase snapshot save` 留痕，确保全程可审查、可回退。`qbase update` 与 `qbase skill install` 只更新 CLI 与通用 Skill，**绝不覆盖用户仓库内的 `AGENTS.md` 与 `docs/`**。

## 7. 延伸参考（按需读取，勿默认全量加载）

日常协作仅靠本文件即可自足，**不要在冷启动时默认拉取外部文档**；仅在命中以下场景时按需读取对应 Markdown 真源：

- **解释设计理念 / 目录边界取舍 / LLM-Wiki 原则**：`https://qbase.zgq.me/docs/methodology.md`
- **查阅完整 `.qbase/config.yaml` 字段、schema 或外部应用备份契约**：`https://qbase.zgq.me/spec/protocol-v0.md`
- **完整选项**见 `qbase --help`（含 `qbase ui --read-only`、`qbase skill uninstall`）。手动安装见 `https://qbase.zgq.me/docs/skill.md`。
- **为全新环境引导人类用户从零安装与初始化**：`https://qbase.zgq.me/onboarding.md`
