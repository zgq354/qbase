# Delta: 分发计划中的可选 Skill 引用

- **Status**: Draft
- **Target Spec**: [多通道分发与更新](../distribution-and-update.md) §3、[运行态与 IPC](../runtime-and-ipc.md) §4、§6、§8 和 [UI 原则](../ui-principles.md) §5

## ADDED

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

### 源码与归档

默认源码目录为 `skills/qbase-vault/`。根目录 `skill.json` 声明 `schema_version: 1`、`name: "qbase-vault"`、`protocol: "qbase/v0"` 和分轨映射 `min_cli_versions`。当前 canary 为 `0.1.0-canary.200`，beta 为 `0.1.0-beta.3`，可增补 stable。仅取目标轨的值作为引用的 `min_cli_version`，缺失或格式不符即拒绝。可选的 `requires_capabilities` 随引用传递。

打包器读取 UTF-8 的 `SKILL.md`，要求文件开头有以 `---` 分隔的 YAML frontmatter，其中有唯一、独占一行、无缩进的 `version: <严格 SemVer>`。缺失、重复或格式异常即拒绝。仅在内存中替换为目标 `skill_version`，以替换后的字节计算摘要和大小，不回写源码。

归档根目录直接包含 `SKILL.md`、可选附属文件（如 `references/guide.md`）与生成的 `skill-manifest.json`。源码根目录的 `skill.json` 不入包，生成清单的路径保留。清单为紧凑 UTF-8 JSON，末尾一个 LF，字段依次为 `schema_version: 1`、`name: "qbase-vault"`、`skill_version`、`files`。数组按路径 ASCII 字典序列出全部安装文件，每项依次为相对路径 `path`、文件原始字节的小写十六进制 `sha256` 和字节数 `size`。清单自身不列入数组。

- 路径以 `/` 分段，限 100 字节。每段匹配 `^[a-zA-Z0-9_+-][a-zA-Z0-9_.+-]*$`，不得以点结尾。拒绝绝对路径、空段、点文件、路径穿越、大小写折叠冲突和 Windows 设备名（CON、PRN、AUX、NUL、COM1–9、LPT1–9，含带扩展名形式）。
- 拒绝符号链接、硬链接与特殊文件。按路径字典序写入 USTAR 普通文件，不写目录条目或扩展前缀。权限固定为 `0644`，uid、gid、mtime 均为 0，按 512 字节补零，末尾两个零块。gzip 压缩级别 9，mtime 为 0。
- 归档不超过 2 MiB。最多 64 个文件，正文合计不超过 8 MiB，两项均含包内清单，正文不计 tar 头与填充。`SKILL.md` 注入前后均不超过 256 KiB，源码元数据与包内清单各不超过 64 KiB。

### 独立发布与回滚演练

构建 core 后运行以下命令。目标通道须已有活跃计划。

```sh
node scripts/release/publish-skill.mjs --dry-run --channel beta --version 0.1.0-beta.4 --summary "更新引导"
node scripts/release/publish-skill.mjs --dry-run --channel beta --rollback "$release_plan_id"
```

- `--channel` 必填，取 canary、beta 或 stable。发布时用 `--version` 指定目标轨版本。仅 canary 可省略，使用 runtime-node 包版本的三段数字与完整历史的 `git rev-list --count HEAD` 生成 `-canary.N`，推导时拒绝浅克隆。
- `--skill-dir <dir>` 可覆盖源码目录。可选 `--summary <text>` 或 `--notes-file <path>`，两者互斥。文件按 UTF-8 读取，移除末尾一个 LF 或 CRLF 后按引用摘要文本规则校验。
- 先校验各版本均符合目标通道格式，再按严格 SemVer 比较，要求 `min_cli_version <= active.v2.version`。禁止跨轨比较。已有活跃 Skill 时，新版本须更高；同版本仅允许完整引用深度相等的幂等重试，包括三项摘要与全部可选元数据。重试仍生成新计划。
- `--rollback <release_plan_id>` 与版本、摘要、说明文件及源码目录参数互斥。仅从同轨历史计划恢复 Skill，可显式降级，仍须通过归档校验及当前 CLI 最低版本门禁。历史无引用即拒绝。新计划记录 `skill_rollback_of`。
- 命令行必须传 `--dry-run`。只读公开对象，在内存模拟归档、历史和指针写入与回读，输出包含通道、CLI 版本、新旧计划 ID、Skill 引用及适用时回滚来源的 JSON，不写真实 R2。
- `authorizePublish("skill", channel)` 预留真实发布授权。仅允许 GitHub Actions 在 `zgq354/qbase` 的 main 分支运行，工作流引用须匹配该分支，HEAD 须与事件 SHA 一致，已跟踪文件须干净。beta 仅允许 `release-skill.yml` 的 `workflow_dispatch`；canary 允许 `release-skill-canary.yml` 或 `release-canary.yml` 的 `push` 和 `workflow_dispatch`。stable 真实发布继续关闭。

### 官网公开发行快照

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

### 客户端安装与恢复

- 客户端按安装收据所在通道读取合法 v2 清单。仅 beta 缺少 Skill 字段时可用官网单文件。其他通道缺失、网络错误、清单或引用非法均不可用。共享投影隔离引用错误，本地服务和桌面更新仍可独立检查。
- 切轨预览不授权安装。以正式安装收据中的同轨严格版本核对最低版本，源码构建无正式版本，仅可使用兼容的官网入口。暂不确认任何必需能力。未满足条件报告 requires_cli_update，已安装包因本地服务回滚不兼容时报告 installed_skill_incompatible。同轨拒绝降级及同版本换包，切轨完成后可重新对齐。
- archive.ts 的 skill 策略流式解压至临时目录，执行上文路径、类型、权限与大小限制。核对归档、原始清单、入口及逐文件摘要与大小，文件集合必须完全匹配。内部清单不安装。
- 每目录沿用 DATA_HOME/skills/ 下以 SKILL.md 完整路径 SHA-256 命名的收据。旧纯摘要只证明匹配的入口。升级后仅写 schema_version 为 2 的 JSON，记录 name、channel、skill_version、manifest_sha256、entry_sha256、files 及最低版本。官网单文件使用合成清单。损坏收据拒写，降级到 beta.3 时应先用新客户端卸载。缺失文件可修复，入口缺失仍按清单清理。CLI 强制卸载仅允许处理已有收据登记的普通文件。
- 下载校验后按去重排序的目标取得跨进程锁，预检全部副本才写入。事务日志保存新旧收据、文件备份与预期摘要。失败逆序回滚，中断后下次操作先恢复。仅删除旧收据登记且新版不含的文件。恢复遇到未知内容或链接时保留日志并停止。

- 旧收据中的普通文件可以升级为目录，受管子树也可收为普通文件。收为文件前逐层核对目录项，遇到未登记内容或链接即停止。日志区分文件、目录和缺失状态，正向执行和恢复都先从深到浅移除旧项，再从浅到深建立目标。只移除空目录。暂存文件放在副本根目录，恢复时按日志身份与内容摘要核对。

## MODIFIED

发布器加载历史与活跃计划时校验引用，核实归档存在、大小和 SHA-256 一致，并核对活跃指针与历史清单。每次提交写入新的不可变历史计划，回读验证后切换并回读通道指针。

| 操作 | Skill 来源 | 其他内容 |
| --- | --- | --- |
| CLI 或 UI 发布（含暂存 UI） | 活跃计划 | 按原流程更新 |
| GUI、安装包或 Git 发布 | 活跃计划 | 更新目标平台组件 |
| 独立发布 Skill | 校验通过的新包 | 保留活跃计划的 version、ui、platforms、release_notes，跳过 UI 打包 |
| 整体回滚 | 指定历史计划，无引用时移除 | 恢复该历史版本及组件，沿用原有旧格式迁移规则 |
| 独立回滚 Skill | 指定历史计划，缺少引用则拒绝 | 与独立发布 Skill 相同 |

R2 GC 保护全部活跃计划、全部 beta 和 stable 历史及保留窗口内的 canary 历史引用。跨通道共享或回滚重新引用的归档只要仍可达就保留。发现非法 Skill 引用立即中止，不生成删除计划。

### 主窗顶栏更新提示与应用接入

开启自动检查时，主窗根据最新被动检查结果选择一个更新入口，每次报告变化后重新判断。

1. 本地服务需要更新（`report.needsUpdate`）、桌面端有可用更新，或 Skill 状态为 `requires_cli_update` / `installed_skill_incompatible` 时，优先显示「有新版本可用 · 前往更新」。即使同时有 Skill 更新或已在「应用接入」，点击仍通过宿主打开设置窗的「关于」更新区。
2. 本地服务和桌面端均无需更新，仅剩 `skillUpdate.status === "update_available"` 时，在其他页面显示「Skill 有新版本 · 前往更新」。点击保留当前知识库，在主窗切至「应用接入」，不打开设置窗。已在「应用接入」时隐藏这条顶栏提示。
3. 「本机已检测到」分组头只保留「检查更新」。有摘要或支持批量更新且至少两个受管助手可同步时，分组内的信息卡展示更新说明，并在可批量更新时提供「全部更新」。单个助手待更新且无摘要时只保留行内操作。需要先升级本地服务时改用警告卡，并提供直达「关于」的按钮。

## REMOVED

无。保留无 Skill 清单兼容性。真实发布工作流留待后续定义。本次不启用自动发布。运行态与 UI 契约已同步至对应权威规范。

## Verification Scenarios

1. 分别执行各常规发布，回读指针确认引用不变。整体回滚到含不同引用和无引用的历史，核对目标状态。
2. 在 UI 构建产物不可用时独立发布和回滚，验证其他组件、版本与说明不变。
3. 归档缺失、长度或摘要错误时加载失败，指针保持原值。
4. 对超过 24 小时的归档运行 GC 规划，只有失去所有保护引用的归档可删除。向活跃或历史计划注入非法引用，规划必须失败。
5. 对同一多文件源码和版本连续打包两次，逐字节比较结果并确认源码目录不变。检查 USTAR 头、校验和、尾部零块、注入版本、清单排序与排除项，重算所有文件和引用摘要。
6. 验证 100 字节合法路径可用，超长、非 ASCII、穿越、隐藏、设备名、大小写冲突、链接、异常 frontmatter 及超过任一体积或数量上限的输入均被拒绝。
7. 缺少目标轨最低版本、跨轨、版本格式非法或最低版本高于活跃 CLI 时拒绝，等于时允许。验证同轨序号 10 高于 9，拒绝普通降级和同版本内容或元数据变化，允许完整引用一致的重试。
8. 用禁止写入的底层存储演练发布与独立回滚，确认模拟计划可回读、其他组件与说明不变。历史缺少 Skill 或要求更高 CLI 时拒绝回滚。省略 `--dry-run` 的命令行调用须失败。
9. 验证 beta 手动和 canary 允许的工作流事件通过授权，错误工作流、beta push 和 stable 真实发布均被拒绝。
10. 修改开发目录后重复生成站点，核对官网入口、附属文件和清单不变。离线刷新多文件快照时无需安装包信息，刷新后不得残留旧文件。模拟清单替换失败时旧目录与原清单仍须匹配。
11. 篡改任一摘要、附属文件、入口版本、路径或最低版本，确认拒绝刷新且原快照不变。手改官网入口后运行 `pnpm site:sync`，确认在写入前失败并提示归档刷新。增加多余文件、删除或改写附属文件、替换入口 URL 时，只读检查失败且不修复。
12. 按活跃兼容基线读取官网清单，核对原地址、版本及实际单文件 SHA-256。人工复核独立阅读时不依赖附属文件。

### 客户端验证场景

1. 真实归档安装、增删附属文件及卸载保留用户文件。非法路径、摘要或清单集合不符时目标不变。
2. 旧收据冲突、损坏或附属文件改动与链接均阻止覆盖。Antigravity 任一副本失败时回滚全部副本，并发写入不能混合版本。
3. canary 缺引用和 beta 非法引用均不访问官网，后者不影响桌面更新。最低版本超前、未知能力和未完成切轨均阻止安装。
4. 在两个副本中同时交换文件和目录，分别在入口和新子文件重命名前中断。仅重试一个目录后，两份旧内容及收据均须恢复。目录含自建文件时，升级须在写入前失败。

### 应用接入与更新检查

- 被动响应只含 status、checkedAt、report。被动与手动报告在 report 内、应用接入状态在顶层可选返回 skillUpdate，保留 outdatedSkills 与 skillUpdateCheck。channel、latestVersion、minCliVersion、summary 描述目标轨，clients 逐项记录 target、installedVersion 与 status，outdatedClients 列出可同步目标。总体状态为 current、update_available、requires_cli_update、installed_skill_incompatible 或 unavailable。
- 同轨远端检查合并并发，成功复用两小时，失败退避十五分钟。手动检查本地服务可强制刷新。`GET /v1/integrations/status?checkSkillUpdates=1` 与被动检查共用缓存。普通应用接入读取和关闭自动检查后的被动请求不联网。写入后重读本地副本，旧请求不得覆盖新参考，保留其他组件的检查结果。
- qbase skill update [--target <name> | --all] [--json] 默认检查所有目标。具有 integrations.skill_bundle.v1 HTTP 软能力的服务接受读写会话 POST /v1/integrations/skills/update-all，正文为空对象。共享一次包校验，逐目标独立事务，返回 results（target、updated / skipped / failed 状态及可选原因），HTTP 同时返回刷新后的 integrations。版本不满足时先更新本地服务。
- 验证两个受管客户端待更新时显示摘要和「全部更新」，其中一个本地改动时其余仍可更新，反馈逐项原因。检查安装、卸载后立即刷新提示，离线与冲突不显示已是最新。最低版本不满足时跳转设置更新区，旧服务隐藏批量操作。
- 连续验收顶栏跳转。先模拟本地服务或桌面端与 Skill 同时有更新，确认顶栏优先打开设置窗「关于」。完成服务和桌面端更新后刷新报告，确认概览页提示改为 Skill 更新，点击后只切换主窗页面。确认「应用接入」页内展示更新卡片或行内操作，顶栏不重复提示。同步完成后卡片收起，返回概览也不再显示更新提示。
- 模拟连接器抛错、超时或携带部分详情返回 `unknown`。即使远端参考有效，失败目标仍标记 `skillOwnership: "unavailable"` 和 `unavailable`。无其他待更新项时总体状态为 `unavailable`，批量操作按无法确认安装状态跳过，不能误报未安装。
