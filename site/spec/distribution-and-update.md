# qbase 多通道分发、原子自更新与本机目录生命周期（Spec）

- **Status**: Active（2026-12-22 拆出独立维护）
- **Applies To**: `scripts/release/**`、`site/install.sh`、`site/install.ps1`、`packages/runtime-node/src/distribution/{distribution,gui}.ts`
- **Related**: [能力协商与跨版本兼容](capability-and-compatibility.md)（跨层演进规则）、[protocol-v0.md](protocol-v0.md)（协议总览）、[runtime-and-ipc.md](runtime-and-ipc.md)（本地运行态与 IPC/HTTP）、[desktop-shell.md](desktop-shell.md)（桌面壳）、[ui-principles.md](ui-principles.md)（UI 原则）

本规范定义 `qbase` 多通道发布清单、安装身份与收据、静态 UI 托管校验、内部受管入口与跨安装器锁、桌面壳更新与通道偏斜判定、原子自更新事务与崩溃恢复、本机目录所有权分层及首装/卸载守卫。

---

## 1. 安装身份、通道与收据

- **程序目录与通道独立**。Unix 使用 `~/.local/share/qbase/managed/`，Windows 使用 `%LOCALAPPDATA%\Programs\qbase\managed\`；Windows 桌面程序安装在 `%LOCALAPPDATA%\Programs\qbase\`，运行数据仍位于 `%LOCALAPPDATA%\qbase\`。切轨不迁目录。Unix 内部入口标记为 `# qbase-managed`，外部入口标记为 `# qbase-managed-forwarder`，转发到 `$HOME/.local/share/qbase/managed/bin/qbase`。
- **旧版兼容**。仅当 `release.json` 缺席时读取旧收据。旧根原地升级继续持有 `preview.install.lock`，并为旧更新器保留同内容的 `preview.json`。安装脚本遇到旧根时提示先显式卸载。桌面首装、修复和 CLI 原地升级、切轨、回滚均先探测目标 CLI。旧版目标使用 `preview.json` 和 Unix 绝对路径 `# qbase-preview` 入口，新版目标使用 `release.json` 和 `# qbase-managed`。
  目标 CLI 未声明 `managed_layout: true` 时，脚本为该版本补写旧收据，Unix 用旧标记和绝对路径，避免旧 CLI 拒绝首次升级。
- **不可变运行身份（权威定义）**：`install_id` 为规范化安装根的摘要，`release_id` 为规范化 release 目录的 SHA-256。本地服务启动后 `install_id`、`release_id` 与 `channel` 固定不变，发现元数据（`daemon.json`）与 IPC `health` 必须一致（CLI 写转发对版本与 `release_id` 的校验见 [runtime-and-ipc.md](runtime-and-ipc.md) §1.2）。
- **安装模式区分**：`install.json`（schema 1）区分 `managed` 与 `portable`，`portable` 模式禁止原地自更新。
- **通道声明一致性**：受管版保留每版 `release.json` 作为组件收据。可选 `install.json.channel` 必须与收据一致；旧版缺字段时读取收据，两者均未声明时沿用 `beta`；非法值或冲突立即中止更新。
- **v2 收据与持久迁移标记**：v2 更新每版写入 `release-v2.json` 并投影兼容的 `release.json`；受管根保留持久迁移标记 `v2-migrated.json`，即便回滚至桥接版也不得清除。
- **不可变共享运行时**：声明 `shared_runtime_v1: true` 且 `managed_layout: true` 的 CLI 可使用 `runtime/node.<sha256>` 与 `runtime/git.<sha256>`。运行时先在同级 staging 解压并核验，再原子重命名；已核验目录直接复用。共享布局的 release 只含 CLI、收据、安装元数据与 UI。桌面首装与修复在下载前先对已有共享运行时执行白名单结构校验与轻运行探针（`node --version` / `git --version`），通过且目标支持共享布局时直接跳过对应运行时下载与解压，并在持双锁提交前复核；需下载组件归档时，先按无软链约束与全量 SHA-256 只读复用 `managed/cache/`。若已有共享运行时目录仅含受管白名单条目但缺失必需文件、权限异常或运行探针失败，持双锁将其移至临时备份后原子换入新解压目录，提交失败时完整回滚；若目录为软链或含外来未知文件，仍 fail-closed 拒绝替换。
- Windows 共享入口使用短 `bin/qbase.cmd` 尾调用不可变的 `release.<id>/run.cmd`，避免 `cmd.exe` 更新后按旧文件长度偏移回读启动器。
- **双布局兼容**：共享与历史内嵌启动器均须可读取、校验、升级、回滚。切轨至不支持共享运行时的旧版时，更新器补齐内嵌 Node 与 Git 并写入历史模板；启动与恢复根据 release 收据选择 Node。
- 旧内嵌受管布局只由可删除适配器 `legacy-embedded-runtime-compat.ts` / `legacy_embedded_runtime.rs` 承载，待 `stable` 覆盖旧版安装后移除；Windows Portable 的单目录内嵌布局永久保留。

---

## 2. 静态 UI 托管与校验边界

- 本地服务从当前 release 的 `ui/` 目录提供静态页面，逐层校验目录链、`ui-manifest.json` 以及全部资源大小与 SHA-256 摘要。
- 构建期多 chunk 异步分包、闭合依赖图可达性与体积预算门禁由 [ui-principles.md](ui-principles.md) §2 持有。
- 仅允许访问根页面与清单登记内的静态资源，页面与全部错误响应禁止缓存（`Cache-Control: no-store`）。
- 私有 IPC 健康检查报告 `ui_mode`、`ui_version`、`api_compat` 与 `max_scope`。完整 UI 缺失或损坏时只提供只读探针，运行中失效后的读写会话撤销规则见 [runtime-and-ipc.md](runtime-and-ipc.md) §3.1。

---

## 3. 纯 v2 发布与回滚

- **发布轨解耦**：
  - `main` push 自动串行发布 `canary`（`dl-qbase-canary-channel`）；
  - `beta` 仅通过手动 `workflow_dispatch` 串行发布与回滚（`dl-qbase-beta-channel`）。
- **纯 v2 清单结构**：发布器只读写 `channels/v2/<channel>.json`，按平台列出 Node、Git、CLI 与可选 GUI，共享静态 UI；组件存放于 `blobs/<module>/<aa>/<sha256>.<ext>`。历史 dual-manifest 计划只读取并验证 `v2`，忽略 `v1`。平铺 `channels/<channel>.json` 与 `objects/` 双写已退役。新版本不再打包 Windows portable。
  - 桌面安装包使用独立 `gui_installer` 元数据：Windows 为带版本号的 EXE，macOS 为带版本号的 DMG；包含 SHA-256、大小、规范 R2 路径、官方直链及可选更新说明。macOS DMG 必须与同版本签名 ZIP `gui` 原子成对发布；历史仅含 ZIP 的计划仍有效。
  - `gui_installer.mirrors` 可选，须为 1–8 条 `{ id, label, url }`，同一安装包内 ID 与 URL 唯一，URL 为不含凭据或路径穿越的 HTTPS 地址。序列化 v2 频道清单最大为 1 MiB。
- **原子发布与回滚**：
  - 发布器核验 `blobs/` 组件，上传并回读不可变计划 `channels/history/<channel>/<release_plan_id>.json`，再切换 v2 指针；计划只写 `release_plan_id`、前驱/回滚元数据与 `v2`。
  - 回滚复用已校验历史计划与 blob 生成新计划。`installers/<channel>/<platform>/...` 路径按 GUI 版本固定；若同路径已有字节与新包大小或摘要不同，发布器拒绝覆盖。R2 GC 仅删除至少达到配置年龄且不可达的对象；apply 前复读活跃 v2 指针，计划 ID 变化时中止。
- **官网脚本首装**：`install.sh` 与 `install.ps1` 直接读取 `channels/v2/beta.json`，从 `blobs/` 下载 Node、Git、CLI 与完整 UI，并校验组件摘要和 UI manifest。首装写入 `release-v2.json`、兼容投影 `release.json` 与根级 `v2-migrated.json`。

### 3.1 可选 Skill 引用

`channels/v2/<channel>.json` 的 `components.skill` 为全平台共享的可选对象。无包时省略，拒绝数组与 `null`。

| 字段 | 校验规则 |
| --- | --- |
| `name`、`protocol`、`format` | 分别固定为 `qbase-vault`、`qbase/v0`、`tar.gz` |
| `skill_version`、`min_cli_version` | 均使用目标通道的严格 SemVer。stable 仅三段数字，beta 和 canary 分别追加 `-beta.N`、`-canary.N`。N 为正整数，各段禁止多余前导零和构建元数据 |
| `sha256`、`manifest_sha256`、`entry_sha256` | 分别对应压缩包、包内 `skill-manifest.json`、注入版本后的 `SKILL.md` 原始字节，各为 64 位小写十六进制 |
| `path` | 严格等于 `blobs/skill/<aa>/<sha256>.tar.gz`，aa 取归档摘要前两位 |
| `size` | 归档字节数，正整数且不超过 2 MiB |
| `summary`（可选） | 非空白单行文本，最多 280 个 Unicode 码点，禁止控制字符及孤立代理项 |
| `requires_capabilities`（预留可选） | 标识符数组，各段以小写字母开头，后接小写字母、数字或下划线，段间用点分隔 |

### 3.2 源码与归档

默认源码目录为 `skills/qbase-vault/`。根目录 `skill.json` 声明 `schema_version: 1`、`name: "qbase-vault"`、`protocol: "qbase/v0"` 和分轨映射 `min_cli_versions`。当前 canary 为 `0.1.0-canary.200`，beta 为 `0.1.0-beta.3`，可增补 stable。仅取目标轨的值作为引用的 `min_cli_version`，缺失或格式不符即拒绝。可选的 `requires_capabilities` 随引用传递。

打包器读取 UTF-8 的 `SKILL.md`，要求文件开头有以 `---` 分隔的 YAML frontmatter，其中有唯一、独占一行、无缩进的 `version: <严格 SemVer>`。缺失、重复或格式异常即拒绝。仅在内存中替换为目标 `skill_version`，以替换后的字节计算摘要和大小，不回写源码。

归档根目录直接包含 `SKILL.md`、可选附属文件（如 `references/guide.md`）与生成的 `skill-manifest.json`。源码根目录的 `skill.json` 不入包，生成清单的路径保留。清单为紧凑 UTF-8 JSON，末尾一个 LF，字段依次为 `schema_version: 1`、`name: "qbase-vault"`、`skill_version`、`files`。数组按路径 ASCII 字典序列出全部安装文件，每项依次为相对路径 `path`、文件原始字节的小写十六进制 `sha256` 和字节数 `size`。清单自身不列入数组。

- 路径以 `/` 分段，限 100 字节。每段匹配 `^[a-zA-Z0-9_+-][a-zA-Z0-9_.+-]*$`，不得以点结尾。拒绝绝对路径、空段、点文件、路径穿越、大小写折叠冲突和 Windows 设备名（CON、PRN、AUX、NUL、COM1–9、LPT1–9，含带扩展名形式）。
- 拒绝符号链接、硬链接与特殊文件。按路径字典序写入 USTAR 普通文件，不写目录条目或扩展前缀。权限固定为 `0644`，uid、gid、mtime 均为 0，按 512 字节补零，末尾两个零块。gzip 压缩级别 9，mtime 为 0。
- 归档不超过 2 MiB。最多 64 个文件，正文合计不超过 8 MiB，两项均含包内清单，正文不计 tar 头与填充。`SKILL.md` 注入前后均不超过 256 KiB，源码元数据与包内清单各不超过 64 KiB。

### 3.3 独立发布与回滚

构建 core 后运行以下命令。目标通道须已有活跃计划。

```sh
node scripts/release/publish-skill.mjs --dry-run --channel beta --version 0.1.0-beta.4 --summary "更新引导"
node scripts/release/publish-skill.mjs --dry-run --channel beta --rollback "$release_plan_id"
```

- `--channel` 必填，取 canary、beta 或 stable。发布时用 `--version` 指定目标轨版本。仅 canary 可省略，使用 runtime-node 包版本的三段数字与完整历史的 `git rev-list --count HEAD` 生成 `-canary.N`，推导时拒绝浅克隆。
- 仅演练时可用 `--skill-dir <dir>` 覆盖源码目录。可选 `--summary <text>` 或 `--notes-file <path>`，两者互斥。文件按 UTF-8 读取，移除末尾一个 LF 或 CRLF 后按引用摘要文本规则校验。
- 先校验各版本均符合目标通道格式，再按严格 SemVer 比较，要求 `min_cli_version <= active.v2.version`。禁止跨轨比较。已有活跃 Skill 时，新版本须更高；同版本仅允许完整引用深度相等的幂等重试，包括三项摘要与全部可选元数据。重试仍生成新计划。
- `--rollback <release_plan_id>` 与版本、摘要、说明文件及源码目录参数互斥。仅从同轨历史计划恢复 Skill，可显式降级，仍须通过归档校验及当前 CLI 最低版本门禁。历史无引用即拒绝。新计划记录 `skill_rollback_of`。
- 必须且只能指定 `--dry-run` 或 `--publish`。前者只读公开对象，在内存模拟归档、历史和指针写入与回读，输出包含通道、CLI 版本、新旧计划 ID、Skill 引用及适用时回滚来源的 JSON，不写真实 R2。
- `authorizePublish("skill", channel)` 在真实发布或回滚前校验授权。仅允许 GitHub Actions 在 `zgq354/qbase` 的 main 分支运行，工作流引用须匹配该分支，HEAD 须与事件 SHA 一致，已跟踪文件须干净。beta 仅允许 `release-skill.yml` 的 `workflow_dispatch`；canary 允许 `release-skill-canary.yml` 或 `release-canary.yml` 的 `push` 和 `workflow_dispatch`。stable 真实发布继续关闭。

- `release-canary.yml` 用完整历史比较 push 前后两端，按 `canary-paths.mjs` 分别判定 CLI 和 Skill。仅变更 `skills/qbase-vault/**`、Skill 打包与发布脚本、路径判定脚本或 `release-skill.yml` 时只发 Skill。混合推送在同一个发布作业中持有 `dl-qbase-canary-channel`，先完成 CLI 指针回读，再按最新活跃计划发布 Skill。CLI 失败则跳过 Skill。手动触发沿用原 CLI 发布、初始化或整体回滚流程。
- `release-skill.yml` 仅手动触发，`channel` 限 beta。提供 `version` 和可选的 `summary` 或 `notes_file`，或仅提供 `rollback_plan_id`。说明文件须为仓内已跟踪普通文件，拒绝穿越、绝对路径和任一层软链。与其他 beta 发布共用 `dl-qbase-beta-channel`。两轨均设置 `cancel-in-progress: false`。

发布器加载历史与活跃计划时校验引用，核实归档存在、大小和 SHA-256 一致，并核对活跃指针与历史清单。每次提交写入新的不可变历史计划，回读验证后切换并回读通道指针。

| 操作 | Skill 来源 | 其他内容 |
| --- | --- | --- |
| CLI 或 UI 发布（含暂存 UI） | 活跃计划 | 按原流程更新 |
| GUI、安装包或 Git 发布 | 活跃计划 | 更新目标平台组件 |
| 独立发布 Skill | 校验通过的新包 | 保留活跃计划的 version、ui、platforms、release_notes，跳过 UI 打包 |
| 整体回滚 | 指定历史计划，无引用时移除 | 恢复该历史版本及组件，沿用原有旧格式迁移规则 |
| 独立回滚 Skill | 指定历史计划，缺少引用则拒绝 | 与独立发布 Skill 相同 |

R2 GC 保护全部活跃计划、全部 beta 和 stable 历史及保留窗口内的 canary 历史引用。跨通道共享或回滚重新引用的归档只要仍可达就保留。发现非法 Skill 引用立即中止，不生成删除计划。

### 3.4 官网公开发行快照

`skills/qbase-vault/` 是唯一开发源码真源，入口 `SKILL.md` 的版本基线为 `0.1.0`。日常编辑无需手动递增，打包时注入发行版本。`site/skills/qbase-vault/` 是源码经打包发行后落盘的只读快照，也是唯一公开明文副本。初始快照保留官网已发布的 `0.1.0-beta.1` 原始字节。Skill 版本独立于 CLI 和桌面安装包版本。

`docs/releases/skill.json` 记录 `schema_version: 1`、`name: "qbase-vault"`、`channel: "beta"`、`skill_version`、`min_cli_version`、`protocol: "qbase/v0"`、`source_plan_id`（初始基线或无计划的本地归档为 null）、`entry_sha256` 和按路径排序的 `files: [{ path, sha256, size }]`。公开目录严格匹配清单，保留原始字节，不包含打包控制文件。禁止手改官网副本或由该目录反向生成发行清单。

维护者将通道清单和对应归档保存到本地后执行以下命令。本地打包演练也可提供含 `channel` 和 `components.skill` 的清单及对应归档。刷新仅更新离线快照，独立于 `sync-downloads.mjs`，不读取或改写安装包信息和发布日期。

```sh
node scripts/release/sync-skill-site.mjs --manifest beta.json --archive skill.tar.gz
pnpm site:sync
node scripts/release/sync-skill-site.mjs --check
```

刷新前在内存中校验引用、归档、包内清单和入口三项摘要、规范 USTAR 字节、路径、文件集合、大小及逐文件摘要。入口须有合法 UTF-8 frontmatter、匹配的名称与版本及非空正文。只有 `sync-skill-site.mjs` 的归档刷新模式可更新快照。先暂存并复核全量文件，再整体替换官网目录以移除旧版残留，最后原子替换发行清单。写入清单失败时恢复旧目录。刷新期间或异常中断留下 `.skill-site-refresh` 时，站点构建拒绝继续，须核对暂存目录中的备份与清单。

`pnpm site:sync` 在写入站点前只读校验发行清单和官网目录。文件多余、缺失、链接不安全、大小、摘要或版本不符时立即失败，提示从受验归档刷新。校验通过后据此生成 `site/manifest.json` 的 `skill` 对象。生成过程不复制开发源码、不改写公开目录。`--check` 还会离线只读核对完整的 `skill` 对象。

`v0.1.0-beta.3` 只读取官网清单和单文件入口，忽略最低版本。公开快照仅接受最低 CLI 版本不高于该基线的 beta 包，拒绝依赖额外能力的包。审查者须确认仅下载入口即可独立使用，附属文件只能补充说明。若新包不兼容，保留既有快照。`skill` 对象固定名称 `qbase-vault` 和地址 `https://qbase.zgq.me/skills/qbase-vault/SKILL.md`，保留 `channel`、`version`、`build_id` 与实际入口字节的 `sha256`。版本与入口 frontmatter 及快照一致。

---

## 4. 更新检查、切轨与两阶段清单迁移

- **通道解析顺序**：`qbase update [check] [--channel <name>] [--json]` 按命令行参数、`QBASE_CHANNEL`、已装通道依次选择 `stable | beta | canary`，并在输出中报告通道来源。
- **v2 优先与受控回退**：优先从 `https://dl-qbase.zgq.me` 读取目标通道 v2 清单；发布只读取 v2 清单；旧客户端迁移兼容仍按其自身能力执行。清单损坏或字段冲突不得视为未迁移。
- **更新触发与 Skill 提示**：通道、版本或本平台组件摘要变化均触发更新（版本仅比较相等性）。Skill 摘要与待同步客户端列表（`outdatedSkills`）独立报告，存在待同步 Skill 时在文本输出末尾给出同步提示。
- **有界瞬时重试与失败分类**：清单与组件下载只对幂等 GET 的瞬时失败有界重试，默认最多 2 次（退避 300 ms 与 900 ms），范围为 `429`、`502`、`503`、`504` 与连接重置、DNS 抖动、超时等网络错误。
  `404`、其他 `4xx`、`500`、重定向拒绝、超出体积上限与 `SHA-256` 校验失败一律立即失败，不重试。每次重试前写入 `daemon.update` 的 `download_retry`（`WARN`），字段仅 `attempt` 与固定失败码，按 [diagnostics.md](diagnostics.md) §3 收敛为 `TIMEOUT`、`NETWORK_ERROR`、`HTTP_404`、`HTTP_429`、`HTTP_4XX`、`HTTP_5XX`、`REDIRECT_BLOCKED`、`SIZE_LIMIT`，不记录原始 URL 与异常文本。
- **两阶段清单迁移**：
  - 早期纯 v1 受管安装首次更新经 v1 获得桥接 CLI，第二次更新经 v2 补齐完整 UI；官网脚本首装直接使用 v2 并安装完整 UI，同时写入迁移标记；
  - 校验归档大小、SHA-256 与解压边界后，以 v2 清单中的 `ui_manifest_sha256` 核验 UI 清单原始字节，再逐项校验资源；同版本亦支持修复损坏 UI。

---

## 5. 内部受管入口与跨安装器锁

- **能力探测与转发入口**：官网 Unix 首装探测目标 CLI 的 `--distribution-capabilities`。当同时声明 `shared_runtime_v1: true` 与 `managed_layout: true` 时，脚本将 Node、Git 按清单 SHA-256 原子写入 `<managedRoot>/runtime/{node,git}.<sha>`，release 仅保留 CLI、收据与安装元数据。
  若 CLI 同时声明 `internal_launcher: true`，脚本还写入调用共享 Node 的 `<managedRoot>/bin/qbase`，并让外部 `~/.local/bin/qbase` 转发到该内部入口（`# qbase-managed-forwarder`）；否则外部入口直接调用共享 Node。未声明共享能力时保留历史内嵌布局与兼容入口。
- `shared_runtime_v1` 独立协商运行时布局；缺失或为 false 时沿用内嵌布局。回收按活动、回滚及运行中 release 的收据引用保留运行时；活动收据未能给出有效 Node、Git 哈希时跳过运行时回收。
- **离线发布自检**：新版 CLI 提供单进程 `--self-test [--probe-vault <dir>]`，一次返回版本、更新通道、分发能力及可用时的 UI 能力；指定目录时还执行与 `qbase init <dir> --json` 相同的初始化并报告 `init_ok`。
  更新器优先调用该命令，严格校验每个字段与初始化产物；命令成功但任一结果不符时立即失败，不得降级掩盖不匹配。仅当目标 CLI 不支持或执行该命令失败时，回退到旧版 `--version`、`--update-capabilities`、`--distribution-capabilities`、收据写入、`--verify-ui` 与初始化验证步骤。独立探针参数继续保留以兼容历史更新器、安装脚本与桌面壳。
- **桥接切换与 Windows 入口**：桥接更新器在锁内先创建内部入口再替换外部入口，中断后可安全重试；Windows 沿用内部 `bin/qbase.cmd`。
- **Windows portable 退役**：新发布不再生成 portable ZIP；历史频道计划仍可读取和回滚。更新器继续拒绝旧版解压式 portable 安装目录。
- **跨安装器锁顺序**：安装脚本、更新器与桌面引导共用稳定父目录的 `<managedRoot>/../managed.install.lock`（Unix 依赖 Perl）。锁序固定为先取安装锁、再取更新锁；卸载持锁直至清理结束。历史更新器未参与安装锁，首跳迁移前建议先停服，避免并发安装、卸载与更新。

---

## 6. 桌面壳私有控制 IPC、原子换壳与通道偏斜判定

- 纯 CLI 安装默认不安装桌面壳，也不启用 Loopback HTTP。
- `qbase gui install | update | status` 通过独立的桌面壳私有控制 IPC（`shell.json`、Unix socket 或 Windows 命名管道）查询运行状态。
- `qbase gui update` 的前置拦截统一归类为稳定错误码：`target_missing`（目标路径未安装应用）、`alternate_or_mounted_running`（当前运行的桌面端位于挂载镜像或其他目录）、`version_mismatch`（运行中版本与目标目录版本不一致）、`duplicate_app`（检测到多个桌面端副本）。带 `--json` 调用失败时向 stdout 输出 `{ "ok": false, "code": "<guard_code>", "error": "<message>" }` 并以退出码 **1** 退出，供桌面壳映射为可操作中文引导；旧 CLI 无 JSON 输出或未知错误码时桌面壳回退通用提示。`qbase gui install` 继续保留运行中壳与多副本守卫。
- 更新桌面壳时，`quit_for_update` 绑定事务、壳实例与安装身份，撤销活跃窗口会话并优雅退出桌面壳，同时保留本地服务继续运行；更新器核验目标包签名、确认旧壳进程已退出后执行原子替换，并按 `gui-update-state.json` 与磁盘状态支持中断恢复。
- **通道未发布一等状态（权威定义）**：当目标通道 v2 清单合法但当前平台缺失或显式声明 `null` 的 `gui` 组件时：
  - `qbase gui status` 通过 `gui_update.state` 报告 `not_published_on_channel`（将 `unavailable` 严格留给网络、超时、清单校验或版本解析错误）；
  - `qbase gui install` / `qbase gui update`（含 `--json`）返回错误 `code: "not_published_on_channel"` 并以退出码 **1** 退出。
- **CLI 与桌面壳版本及通道**：`canary` 两类产物统一使用 `<base>-canary.<commitCount>`，计数来自完整 Git 历史；发布前拒绝浅克隆。历史桌面壳版本可能带 `.g<shortSha>`，OTA 按严格 SemVer 比较保持平滑升级。`beta` 使用 `<base>-beta.<N>`，`stable` 使用 `<base>`。桌面壳构建通过 `QBASE_GUI_VERSION` 与 Tauri 外置 `--config` 注入同一版本，不修改受跟踪文件；发布端校验产物版本与目标通道一致。
- **桌面壳 OTA 比较**：同轨更新仅接受严格 SemVer 升级，避免降级；跨轨时优先提供与当前通道匹配的目标版本，允许用户将壳对齐到所选通道。非法 SemVer 或 build metadata 视为不可用。
- Windows 与 macOS `gui_installer` 只产生应用内手动下载提示；`qbase gui install/update` 不下载或替换安装包。Windows 为 EXE，macOS 为 DMG；macOS 自动 OTA 继续使用成对清单中的 ZIP `gui`。安装包及镜像链接均须为 HTTPS、不得含凭据、控制字符或路径穿越，最长 512 字节。
- `GET /v1/update/check` 从已读取的 v2 清单返回当前平台的 `gui` 版本元数据。统一活跃期感知由主窗在打开、获焦或恢复可见时触发，Core 与 GUI 共用 Daemon 内存缓存，成功检查后 2 小时内不再外联；失败后退避 15 分钟。
- 被动请求离线失败静默返回，手动检查强制绕过缓存与失败退避并与在途检查合并。`autoCheckUpdates` 默认开启；关闭后，本地服务被动检查与桌面壳 bootstrap 后台自动检查均零网络请求，并清除桌面端缓存提示。按 [UI 规范](ui-principles.md) 的优先级，本地服务或桌面端有更新、或 Skill 要求升级本地服务时，主窗提示为「有新版本可用 · 前往更新」，并打开或前置定位到设置页 `#settings-about`。仅 Skill 可更新时显示「Skill 有新版本 · 前往更新」，点击直达「应用接入」，已在该页时隐藏。
- **切轨保留桌面壳**：`qbase update` 切换或更新至不含本平台 `gui` 组件的通道且本机已装桌面壳时，绝不卸载或改动桌面壳，而是明确提示本地服务与界面已切换、现有桌面壳继续以兼容模式运行。

---

## 7. 四态实例探测、锁内原子事务与崩溃恢复

### 7.1 四态实例探测与启动互斥（权威定义）

| 探测状态 | 判定条件 |
|---|---|
| `running` | IPC 健康握手匹配（`install_id` / `release_id` / `channel`）且未处于排空态 |
| `absent` | 无运行元数据且实例锁可立即获取 |
| `confirmedDead` | 元数据中 PID 返回 `ESRCH`，并在取得实例锁后复验元数据与进程死亡状态 |
| `unknown` | 其余全部情况（元数据损坏、仅存在持锁者、探测超时、正在排空中等） |

- 普通启动（含前台模式）与自更新互斥；更新器通过专用子进程管道授权拉起新实例。
- 停服严格绑定预期 `instance_id`；新实例验证须同时匹配子进程、安装身份、`release_id`、通道、版本与健康握手。

### 7.2 锁内 7 步原子更新事务

受管更新持有 `<managedRoot>/update.lock.sqlite`，严格按以下顺序推进：

1. 复验当前入口归属并先恢复任何未完成事务；
2. 联网获取清单并判断是否需要更新；
3. 停服前完成全部组件 SHA-256 比对、旁路解压、版本与离线初始化自检，以及三轨能力检查（所有切入与回滚目标，含 `beta`，均须支持三轨）；
4. 在 `update-state.json` 原子持久化旧入口内容、新旧两版路径与停服意图；
5. 若原服务在运行，按 `expectedInstanceId` 请求停服排空；
6. 原子替换受管入口（Windows 遇 `EBUSY / EPERM / EACCES` 执行有界重试）；
7. 按需拉起并验证新实例，全部通过后提交 `committed`。

- 首次从旧版迁入由历史更新器执行，兼容仅带 `preview.json` 收据的版本。旧根重装必须先显式卸载。

### 7.3 五态崩溃恢复决策

| 事务前服务态 | 当前入口指向 | 恢复动作 | 持久化终态 |
|---|---|---|---|
| 未运行 | 旧入口 | 保持原状并完成事务收口 | `rolled_back` |
| 未运行 | 新入口 | 核验新 release 完整可用并补交迁移标记 | `committed` |
| 运行中 | 旧入口 | 旧实例健康直接收口；若旧实例已确认退出则先核验并恢复旧实例 | `rolled_back` |
| 运行中 | 新入口 | 新实例健康直接核验并补交；若新实例已确认退出则核验旧版、恢复旧入口与旧实例 | `committed`（新实例健康）/ `rolled_back`（旧版恢复成功） |
| 任意 | 身份冲突 / `unknown` / 退出未确认 / 恢复失败 | 保留新旧两版，停止自动切换并提示人工检查 | 可写入时记 `recovery_required` |

- 若 `update-state.json` 本身损坏或不可解析，更新器直接中止并保留新旧两版，要求人工检查入口与恢复现场（不覆写损坏事务文件）。
- 历史早期版本的 `rolled_back` 状态同样须复验；缺失旧入口内容时，仅允许从完整核验的旧目录与元数据重建。

---

## 8. 本机目录所有权、有界 GC 与首装/卸载守卫

### 8.1 三类本机目录所有权（权威定义）

| 类别 | 路径范围 | 生命周期与清理边界 |
|---|---|---|
| 用户资产 | `<DATA_HOME>/backups/`、`<DATA_HOME>/runtime/registry.yaml`、用户配置与 Skill | 永不自动清理，显式卸载时完整保留 |
| 本地诊断 | `<DATA_HOME>/runtime/logs/{shell,daemon,cli}.log` 及各自的 `.1` | 卸载可保留，不进备份。轮转、权限与软链边界见 [diagnostics.md](diagnostics.md) |
| 运行态与锁 | `<DATA_HOME>/runtime/daemon.{json,sock,lock.sqlite}`、启动门锁、`<DATA_HOME>/runtime/shell.{json,sock}` 与各类锁/事务文件 | 进程级或事务级生命周期，按规程核验清理 |
| 受管程序与缓存 | 单一固定受管根 `<managedRoot>` 下的 `release.*`、`cache/` 与 `runtime/{node,git}.<sha256>` | 所有通道共享该安装根原地切轨，有界 GC 清理历史残留，设置窗卸载按受管清单逐项移除 |

### 8.2 受管目录有界 GC

- 由更新器在同时持有安装锁、更新锁与启动门锁的状态下执行，仅在事务已达终态（`update-state.json` 缺失、`committed` 或已闭环 `rolled_back`）且本地服务探测非 `unknown` 时生效。
- 保留集合始终包含：当前生效 release、上一可用回滚 release（若存在）以及当前存活本地服务的 release（常规至多保留 **2** 版）。
- 同步修剪 `cache/` 中未被保留 release 的 `release.json` / `release-v2.json` 引用的悬空归档。
- 仅当活动收据成功解析出有效 Node、Git 哈希时修剪 `runtime/`；保留集合来自所有存活 release 的两类收据。仅删除未引用的合法哈希目录和命名合法的 staging 残留。
- 裁剪前以严格 `lstat` 和既有祖先 `realpath` 解析检查数据目录；允许 Linux 标准数据目录位于受管根父级，Windows 新受管根 `%LOCALAPPDATA%\Programs\qbase\managed\` 与数据目录 `%LOCALAPPDATA%\qbase\` 分置于不同分支，拒绝与待删 release、共享运行时或缓存目录相等或重叠的数据目录。解析异常或可疑链接时跳过裁剪。
- 每个待删 release、共享运行时和 staging 目录均须通过递归载荷清单、收据与 UI 清单校验；仅接受平台已知文件及两个指向同级 Git 可执行文件的 Unix 辅助软链。未知或不完整 release 保留，并阻止基于不完整引用集合裁剪共享运行时和缓存。
- 删除前复核目录与子项的文件身份，按已校验条目逐项移除；身份变化、未知文件或占用均保留现场并写脱敏 `prune_skipped` 诊断记录。
- 主触发点为更新提交完成后，过渡期在检查无新版本时同步执行一次以收敛历史堆积；单条删除容错，遇文件占用不阻断更新。

### 8.3 首装守卫与显式卸载

- **桌面安装、修复与设置窗补齐命令行**仅管理固定位置。Unix 核验当前用户、普通文件、精确 `0755` 和完整模板，兼容绝对路径与 `$HOME` 转发器及旧直接入口。自动以不覆盖方式发布新文件，迁移前复核原入口。外部文件或软链冲突时保留原状，继续安装内部入口。仅卸载时清理已确认归属的入口。
  Windows 核验内部 `qbase.cmd` 后仅在安装、补齐时添加或卸载时移除用户 PATH 中对应的目录项。设置与安装共用注册表原值读写，保留字符串类型和其他项的变量引用，写前复核、写后校验并广播环境变更。
- **设置窗卸载**先取得 `managed.install.lock` 和 `update.lock.sqlite` 的立即事务，再复用安装修复的终态检查。拒绝更新进行中、记录损坏、回滚缺少恢复证据、数据根位于安装根内或进程归属不明。停服前逐层核对入口、发布收据、组件路径、界面清单、缓存摘要和事务文件。
  发现未知条目、异常链接或遗留 SQLite 辅助文件时拒绝操作。仅允许打包约定的两个 Git 辅助链接，核对相对链接值后只删除链接本身。停服后复核清单，保留外部冲突文件。双锁下按清单逐项删除，关闭 SQLite 后仍持安装锁删除锁文件和空目录。卸载后进入安装页，可重新初始化或退出并移除应用。
- `runtime/` 仅允许合法 SHA-256 命名的 Node / Git 普通目录，并逐文件核验平台白名单；Git 的两个 helper 软链必须精确指向同目录 `git`。未知条目、`.tmp-*`、软链或目录替换一律拒绝，禁止递归盲删。

- **首装守卫**：受管入口丢失时，若 `managed/` 下仍存在 `release.*`、`update-state.json` 或任何 `runtime/` 目录条目（包括链接或非目录路径），首装必须拒绝并提示先执行卸载；仅残留 `cache/` 时允许重试。Windows 共享安装的 `bin/qbase.cmd` 是短 CRLF 尾调用 `release.<id>/run.cmd` 跳板（短于历史内嵌入口），release 启动器再调用共享 Node。
- 脚本卸载先锁 `managed.install.lock`；仅当历史 `%LOCALAPPDATA%\qbase\preview\` 存在时才取得 `preview.install.lock` 并核对旧根，否则旧根参数为空、不创建旧锁也不扫描旧根。用本地 Node 核对参与卸载的根的数据目录、目录和文件类型、收据、缓存摘要与终态事务。已有 SQLite 更新锁须取得立即写事务。所有参与根预检均通过后才停服，复扫一致后逐项删除，最后移除空目录。Windows 保留用户 PATH 的注册表类型与其他项原始变量引用。
- **独立卸载入口**：`install.sh --uninstall` 与 `install.ps1 -Uninstall` 不依赖旧 CLI 可用。
- **入口归属校验**：Unix 以完整的直接入口或转发脚本模板及 `0755` 权限、Windows 以受管单行 `qbase.cmd` 模板确认入口归属，遇软链或用户自定义入口拒绝删除。
- **停服与残余运行态清理**：存在受管入口时限时尝试 `qbase daemon stop`。Unix 核对当前数据根下的 `runtime/daemon.json`，PID 存活时拒删并提示 PID 与手工停服命令（无法确认时保留现场）；确认陈旧后只清理该元数据和经 `lstat` 确认为 socket 的 `runtime/daemon.sock`。Windows 遇文件占用时提示停服后重试。
- **资产保留红线**：卸载只移除已确认归属的受管入口和程序目录（含旧安装），完整保留所有知识库、`<DATA_HOME>/backups/`、`runtime/registry.yaml`、配置与 Skill。

### 界面偏好的保留范围

`<DATA_HOME>/preferences.json` 属于用户资产，切换端口、升级、修复、卸载和重装本地服务均保留。`schema_version: 1` 的闭合字段集是 `theme`、`preferredAiLauncher` 和 `autoCheckUpdates`，默认分别为 `system`、`null` 和 `true`。`autoCheckUpdates` 缺省或损坏时单独回退为 `true`。拒绝软链、非常规文件和超过 64 KiB 的文件。严格解码 UTF-8，文件缺失、无法解码、JSON 损坏或版本未知时按默认值读取。已知版本逐字段校验，单个字段无效时保留其余有效字段。

只有后续新增持久化字段或改变字段语义时才递增 `schema_version`；同版本重写仅保留上述已知字段。所有写入方必须在 `<DATA_HOME>/runtime/preferences.lock.sqlite` 上取得独立的 SQLite 立即事务锁，再读取、校验和合并。使用同目录独占创建的 0600 临时文件，刷盘后复核目标，再原子替换并释放锁。两次检查发现未来版本均拒写。

`<DATA_HOME>`、其父路径及运行目录由当前用户控制。拒绝数据目录和偏好文件本身为软链，打开后复核普通文件和大小。Unix 核对设备号和 inode，本地服务在可用时禁止跟随末级软链。Windows 桌面端拒绝重解析点，本地服务用 Node 文件系统接口检查链接与文件身份，无法识别所有重解析点类型。锁只协调遵循协议的写入方，无法防止其他进程在最终检查与替换之间恶意调换路径。

### 通道断代边界

活跃分发轨为 `stable`、`beta`、`canary`。`preview` 通道已断代，旧 `preview` 收据只由受控卸载与历史目录回收路径读取；活跃身份解析、更新和发布不接受 `preview` 别名。官网安装脚本现已切至 `channels/v2/beta.json`，且卸载校验同时接受新旧收据。旧客户端的三轨能力数组不兼容新枚举，须卸载旧本地服务后安装 `beta`，不得放宽能力协商校验。
