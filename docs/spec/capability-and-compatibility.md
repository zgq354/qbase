# 能力协商与跨版本兼容

本规范定义 [qbase 协议](protocol-v0.md) 各层如何判断能否通信、哪些功能可以使用，以及新版本如何保留旧客户端的行为。

## 1. 四层独立演进与真实偏斜矩阵

桌面壳（Rust/Tauri）、本地服务与 CLI（`runtime-node`）、静态 Web UI（`packages/ui`）和 Agent Skill（`qbase-vault/SKILL.md`）各有更新时机。下表中的新旧指相对发布顺序。

| 实际组合 | 形成原因 | 预期行为 |
|---|---|---|
| 旧壳与新服务 | 本地服务先更新 | 旧壳继续使用已知命令，忽略新增能力 |
| 新壳与旧服务 | 单独更新桌面应用或回滚服务 | 缺少托盘命令时保留基础菜单 |
| 新 UI 与旧壳 | 静态资源随服务更新 | 未注入目录选择能力时允许手动输入路径 |
| 旧 UI 与新壳 | 壳先更新 | 旧页面忽略新增注入字段 |
| 旧 UI 与新服务 | 页面仍在内存中 | 实例变化时先停止写入，重新建立会话后再读取数据 |
| 新 UI 与旧服务 | 服务回滚或新页面访问旧接口 | 缺少可选接口时隐藏相应操作 |
| 新 Skill 与旧 CLI | 单独安装 Skill | 先查本机命令帮助，仅使用已支持的参数 |
| 旧 Skill 与新 CLI | 本地安装的 Skill 尚未刷新 | 保留已发布的命令、参数和退出语义 |

兼容范围不包括任意拼装不同发行包、跨实例复用凭据、绕过静态资源校验或要求各层同时提供全部新功能。

## 2. 通道兼容边界

正式向后兼容承诺从 **`beta`** 起生效，未来的 `stable` 也遵循该承诺。发布前须验证仍在支持期的旧客户端能读取新服务响应，新客户端能在旧服务上使用已有功能。

`canary` 供主动选择的开发者和尝鲜用户自测。临时构建之间允许覆盖安装，必要时可清理程序后重装，无需为每个短期构建长期保留迁移逻辑。不得清理用户仓库。官网安装脚本须保持向后兼容当前线上 `beta` 版本。

## 3. 两级演进机制

**硬门禁**使用整数主版本。接收方先检查对应版本，缺失必填版本、格式错误或超出支持范围时禁止执行依赖该版本的操作。恢复方式如下。

| 字段 | 拒绝范围与恢复方式 |
|---|---|
| `ipc_protocol_version` | 停止发送不兼容的 IPC 命令，升级桌面壳或本地服务后重连 |
| `api_compat` | 仅数值 1 可协商写入，仍须满足授权与完整 UI 条件。更新本地服务并重新加载配套页面后重试 |
| `manifest.schema_version` | 停止解析和应用更新，先升级安装器或更新程序 |
| `bootstrap_version` | 当前为 `1`。认证健康检查声明 `http.bootstrap.v1` 时可读取首屏数据，未知版本回退逐项查询 |

`http.issue_session` 和 `http.issue_ticket` 兼容旧调用方。省略 `api_compat` 或提供不支持的正安全整数（如 2）时仅签发只读凭据。显式传入 `null`、字符串、非整数或非正数等非法值时返回 `BAD_REQUEST`，不签发凭据。

**软能力**在门禁通过后逐项判断。新增标识使用 `<domain>.<feature>[.vN]`，如 `tray.menu`、`tray.action`、`integrations.skill_uninstall`、`integrations.skill_update_check`、`http.bootstrap.v1`、`host.autostart` 和 `host.directory_picker`。按完整字符串匹配，不从 SemVer、通道或构建日期推断。能力仅描述功能可用性，权限和写入条件仍须逐次校验。

## 4. 三条在线演进红线

1. **先扩展再收缩（Expand-and-Contract）**。同一 `api_compat` 内只增加可选字段，保留原字段、类型、含义和错误语义。删除或改型须等旧基线退出并切换主版本。
2. **读宽容、写严格**。跨版本读取 HTTP 响应、SSE 事件及其载荷、R2 频道清单、宿主注入对象和站点 `manifest.json` 时，忽略未知附加字段。严禁用 `Object.keys(x).length === N`、`deny_unknown_fields` 或等价规则拒收扩展。未知字段不授予权限。入站写请求（POST/PATCH body）、发布端校验器和单机私有控制面继续使用严格白名单。

   先校验外层对象、数组和必填字段。`capabilities[]` 各项、`DaemonEvent.type`、`connector.kind`、`connector.state` 和 `cloudSyncWarning.provider` 均须匹配 `^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$`。健康响应和每个连接器的能力列表分别最多 256 项。发送端仅编码已知事件类型。未知值可保留，消费方忽略未知事件和能力，对陌生应用状态或同步来源显示通用提示。类型错误、空串或超长值须拒绝。
3. **双轨过渡**。活跃基线仍按封闭枚举解码时，发送端保留旧集合。连接器能力限于 `open_vault`、`install_skill`、`copy_launch_command`、`copy_starter_prompt`。可用 `supportsNewChat`、`supportsUninstallSkill` 等可选布尔字段承载增量，或仅向明确支持新格式的客户端返回扩展值。旧基线退出后再结束双轨。

## 5. 三条通信面的能力交换点

- **桌面壳与本地服务（IPC）**。通过 `daemon.json` 发现实例，再用 IPC `health` 核验身份、`ipc_protocol_version` 与 `capabilities[]`。实例变化时重新协商。
- **Web UI 与桌面壳（Injected Grant）**。读取 `window.qbaseSession.host_capabilities`，缺失时按无宿主扩展处理。预留可选的 `shell_hint`，仅传递非敏感提示，不参与授权和能力判断。
- **Web UI 与本地服务（Loopback HTTP）**。携带有效会话的 `GET /v1/health` 返回与 IPC 同源的 `capabilities[]`。匿名探测仅返回 `instance_id`。旧服务省略能力列表时保留基础操作，新增能力视为不可用。新可选端点返回 `404` 时静默降级，不吞掉鉴权失败、写入结果不明等错误。

### HTTP 修订与执行前拒收

主窗和设置窗均须在进入业务路由前完成认证健康握手。UI 与内置页的认证请求携带 `X-Qbase-Api-Rev: 1`，认证 `GET /v1/health` 公布 `api_rev` 与 `min_ui_rev`，两者当前均为 1。匿名健康数据仅含 `instance_id`。HTTP 修订独立于 IPC 与 `api_compat`，不投影到 Rust。

- `X-Qbase-Api-Rev` 只声明客户端修订，不授予权限。仅接受单个无前导零的十进制正整数，最大 4294967295。重复或非法头返回 `400 BAD_REQUEST`。
- 默认最低修订为 1，允许旧客户端省略该头。认证通过后，`GET /v1/events` 和全部业务读写要求客户端修订（省略按 1）至少达到 `min_ui_rev`，允许高于 `api_rev`。静态页面与资源、匿名和认证健康检查、票据交换、注销及原会话回执查询豁免最低修订检查。
- 低于最低修订时，在订阅或执行前返回 `409 Conflict`。例如最低修订为 2 时返回 `{"ok":false,"code":"UPGRADE_REQUIRED","error":"Client API revision is too old","target":"ui","min_ui_rev":2}`。详见[请求校验](runtime-and-ipc.md#41-通用请求校验护栏)。
- 缺失或失败的握手为 `unverified`。合法旧响应省略的 `api_rev` 和 `min_ui_rev` 分别按 1 处理，不据此推断可选能力。显式修订须为 1 至 4294967295 的整数，同时提供时须满足 `min_ui_rev <= api_rev`。
- 先比较服务要求的最低页面修订与当前 UI 修订，再比较服务修订与 UI 要求的最低服务修订。前者过高时更新页面，后者不足时更新本地服务。两项通过才可继续。
- HTTP `409 Conflict` 配合失败码 `UPGRADE_REQUIRED` 表示执行前拒收。可选 `target` 仅允许 `ui`、`service`、`shell`，可选 `min_ui_rev` 沿用上述范围。明确拒写直接返回失败，不查询回执。丢失写入响应仍只查原会话回执，无法确认时保留结果未知。

### 窗口宿主能力

桌面壳仅在主窗声明可用的 `directory_picker`，仅在设置窗声明可用的 `autostart`、`cli_launcher` 和 `service_lifecycle`，其他窗口的对应能力为假。浏览器和辅助页无宿主扩展。Tauri ACL 与 Rust 窗口、来源校验继续独立执行。

### 跨层能力符号

下表由 `docs/spec/capabilities.json` 生成。窗口列记录宿主能力的目标窗口，实际可用性以运行时授权和声明为准。执行 `pnpm spec:sync` 更新投影，执行 `pnpm spec:check` 只读检查。

<!-- AUTO-GENERATED:CAPABILITIES:START -->

| 能力 | 作用域 | 消费端 | 窗口 |
|---|---|---|---|
| `tray.menu` | daemon | shell | — |
| `tray.action` | daemon | shell | — |
| `integrations.skill_uninstall` | daemon | ui | — |
| `integrations.skill_update_check` | http | ui | — |
| `integrations.skill_bundle.v1` | http | ui | — |
| `vaults.unregister` | daemon | ui | — |
| `http.bootstrap.v1` | daemon | ui | — |
| `obsidian.register` | http | ui | — |
| `diagnostics.open_logs` | http | ui | — |
| `diagnostics.client_error` | http | ui | — |
| `http.preferences.v1` | http | ui | — |
| `update.passive_check` | http | ui | — |
| `update.version_notice` | http | ui | — |
| `host.autostart` | host | ui | settings |
| `host.cli_launcher` | host | ui | settings |
| `host.service_lifecycle` | host | ui | settings |
| `host.directory_picker` | host | ui | main |
| `host.service_update_all` | host | ui | settings |
| `host.settings_section_anchor` | host | ui | main |
| `open_vault` | connector | ui | — |
| `install_skill` | connector | ui | — |
| `copy_launch_command` | connector | ui | — |
| `copy_starter_prompt` | connector | ui | — |

<!-- AUTO-GENERATED:CAPABILITIES:END -->

## 6. 兼容基线台账与生命周期治理

维护和测试资源有限，活跃基线数量必须有界。每次发布前核对旧读端的硬约束，按通信面登记版本、回归用例和退役条件。共享同一组约束的版本可合并维护。新版读端放宽校验后，发送端仍须满足所有活跃基线。退役时同步更新台账，移除仅服务于该基线的分支和冻结断言，保留其他基线仍依赖的约束。

### 6.1 通道支持窗口

- `canary` 不承诺长期跨版本兼容。允许覆盖安装或卸载程序后重装，绝不清理用户知识库。
- `beta` 原则上持续维护到对应 `stable` 上线并完成迁移引导。对应 `stable` 上线时，仍在支持期内的 `beta` 安装须能直接原地迁移至该版本，例如切换通道后更新。上线前仅在有明确、低冲击的迁移窗口且提供安全卸载重装路径时，才可经评审和事先公告有控断代。公告须说明受影响版本、迁移步骤和数据保留方式，禁止静默破坏用户数据。
- `stable` 开放后采用相邻两代滚动窗口，上一代 `stable` 基线须能直接原地迁移至最新 `stable`。跨越多代的超窗旧版不保证单跳直达，可经过渡版本或安全卸载重装迁移。超窗基线须经显式评审并公告后摘除，同时回收专属兼容层。

上述两条原地迁移路径均无需卸载重装，须完整保留知识库、备份、跟踪列表、偏好与 Skill。

### 6.2 活跃兼容基线台账

`beta` 轨同时保留 `v0.1.0-beta.3`（`670b7b9`）与 `v0.1.0-beta.4`（`d2750cf`）两条活跃基线。以下各行共同适用 §6.1 的退役条件，即对应正式版上线且完成迁移引导，或完成已公告的受控断代。测试路径相对于 `packages/runtime-node/src/`。

| 基线 | 通信面 | 已知历史硬约束与发送端责任 | 机械回归真源 |
|---|---|---|---|
| `v0.1.0-beta.4 → HEAD` | `beta` 原地升级 | CLI 与运行中的本地服务同步换代，保留知识库、快照、v1 备份目标与备份、偏好和 `runtime/seen-versions.json`。批量更新兼容 v1 与 v2 Skill 收据，两代均跳过本地改动 | 仓库根目录 `scripts/release/migration.test.mjs` 从冻结提交安装，执行 `qbase update` 和 `qbase skill update --all`。搭配当前 UI 验证版本偏斜，未冻结历史 UI 构建 |
| `v0.1.0-beta.3 → HEAD` | `beta` 原地升级 | 本地服务排空请求并完成换代，复用 Node 与 Git，保留知识库、笔记、快照、默认备份和偏好。被动检查外层保持三键，`report.skillUpdate` 提示更新。批量更新将未修改的 Skill 收据从 v1 迁至 v2，跳过本地改动 | 仓库根目录 `scripts/release/migration.test.mjs` 从冻结提交安装并执行 `qbase update` 和 `qbase skill update --all` |
| `v0.1.0-beta.3` | 本地服务 → UI，`GET /v1/update/check?mode=passive` | 旧 `decodePassiveUpdateCheck` 要求 `data` 外层恰含 `status`、`checkedAt`、`report` 三键，不得追加第四键 | `http/loopback.test.ts` 检查真实响应的键集合 |
| `v0.1.0-beta.3` | 本地服务 → UI，SSE | `preferences.changed` 的 `payload` 必须为 `{}`。事件不带 `vaultKey`，此作用域限制在退役后仍有效 | `http/loopback.test.ts` 检查偏好变更事件 |
| `v0.1.0-beta.3` | 通道 → CLI，独立 Skill 发布 | 新增可选 `components.skill` 和更换计划 ID 不触发本地服务更新。通道、版本、Node、Git、CLI 与 UI 均不变时 `needsUpdate` 为 false | 仓库根目录 `scripts/release/migration.test.mjs` 从固定提交构建旧 CLI，检查更新并从官网快照安装单文件 |
| `v0.1.0-beta.3` | 站点 → CLI，Skill 安装与更新 | 旧 `skill-files.ts` 仅读 `qbase.zgq.me/manifest.json` 中的单文件 `SKILL.md` 入口，不检查 `min_cli_version`。保留原地址、版本与摘要，不得依赖该字段阻止旧 CLI 获取不兼容内容 | `tests/compat-contract.test.ts` 校验站点清单与单文件摘要 |

### 6.3 机械兼容门禁

`pnpm verify` 同时检查两个方向。`packages/core/test/daemon-protocol.test.mjs` 给当前响应对象、列表元素、SSE 事件和载荷注入未知字段，并检查必填字段和事件作用域。新增解码器须补充相应用例。发送端按台账独立检查原始输出，不能只用新版解码器验证。

`tests/compat-contract.test.ts` 复用 `tests/preview-v1.fixture.ts` 中独立冻结的公共协议样本，与当前解码器共同检查真实健康、仓库列表、摘要、状态、历史、备份、快照写入及应用接入响应，包括 Skill 安装与卸载。该样本只覆盖共享行为，不能代替台账中的专属检查。

### 6.4 已退役的 preview 与退场路径

旧 `preview` 分发已断代，不计入活跃基线。旧客户端持有旧能力数组，禁止以通道别名或宽松解析跨代升级。仅在受控卸载时只读接受旧收据。用户保留知识库，卸载旧本地服务后通过官网安装 `beta`，安装入口读取 R2 的 `beta` 清单。

### 6.5 降级与高版本落盘数据止步原则

不承诺跨大格式变更的无损降级回写。旧版遇到不支持的 `backup-manifest.json` 的 `schema_version`、`.qbase/config.yaml` 的 `protocol` 或 Skill 收据格式时，必须停止对相应目标的写入，保留原文件并提示升级。切换通道或重装程序不能解除数据格式限制。

任何不可逆落盘升级（含 `canary`）须在合入前于变更说明和发版检查中声明单向边界，列明受影响数据、最低可读写版本、升级前备份和退回步骤。冻结版 `v0.1.0-beta.3` 无法完整拒写未知收据。入口与官网摘要相同时，它会将不同的非空收据改写为纯摘要。退回 beta.3 前，记录原路径并保存本地修改，用新版逐个卸载所有使用 v2 收据的副本，具名助手用 `qbase skill uninstall --target <name>`，自定义目录用 `qbase skill uninstall --dir <skills-dir>`。归属不明、收据损坏或卸载遭拒时停止。核实已退回 beta.3 后，按原路径逐个运行 `qbase skill install --target <name>` 或 `qbase skill install --dir <skills-dir>` 重装。

## 7. 核心 User Story 集成验证集

### 7.1 P0 自动化集成故事

发版前按下表核对 CI 结果。路径相对仓库根目录，分别在 `pnpm verify`、三端迁移测试和桌面壳 Rust 测试中执行。任一故事失败即停止发布。

| 故事 | 验收行为 | 回归入口 |
|---|---|---|
| S1 首装冷启动与首条快照备份 | 隔离首装后执行 `qbase init`，写入笔记、收录素材，执行 `qbase snapshot save`，核对本地镜像与 `qbase check` | `scripts/release/migration.test.mjs`、`packages/runtime-node/src/cli.test.ts` |
| S2 活跃基线原地升级 | `v0.1.0-beta.3 → HEAD` 带运行中的本地服务执行更新，按 §6.2 核对运行时复用、数据与偏好、三键响应和 v1 → v2 收据迁移 | `scripts/release/migration.test.mjs` |
| S3 跨层版本偏斜与不兼容止步 | 旧读端保留已知能力，缺失可选能力时降级。核对 §6.5 写入边界，遇高版本备份停止同步 | `packages/core/test/daemon-protocol.test.mjs`、`packages/runtime-node/src/tests/compat-contract.test.ts`、`packages/runtime-node/src/vault/backup.test.ts` |
| S4 Skill 独立发布与多助手批量更新 | 核对分轨最低 CLI 版本、多文件包摘要、中断恢复和批量更新结果。跳过本地修改，其他助手可继续 | `scripts/release/publish-skill.test.mjs`、`packages/runtime-node/src/tests/skill-install.test.ts`、`packages/ui/test/integrations-skill-check.test.mjs` |
| S5 桌面壳修复复用与安全卸载 | 复用健康运行时和有效缓存，损坏时原子替换，失败可回滚。遇外来文件停止，卸载本地服务保留知识库与备份 | `packages/shell-tauri/src/bootstrap/repair_tests.rs`、`packages/shell-tauri/src/bootstrap/mod.rs`、`scripts/release/migration.test.mjs` |
| S6 本地服务鉴权与只读边界 | 匿名请求不泄露路径，只读会话拒写，静态 UI 被篡改后写凭据失效，实例变化时浏览器不复用旧会话 | `packages/runtime-node/src/http/loopback.test.ts`、`packages/ui/test/browser-session.test.mjs` |

### 7.2 P1 公共真机冒烟故事

在现网 beta 上准备笔记、快照、备份和非默认偏好。升级后逐项比对，记录系统、升级前后版本与结果。首次安装另用干净环境验证。

- **M1 macOS**。从应用内更新，换壳重启后验证托盘、自启动、Obsidian 直开和访达定位。用浏览器下载带 `com.apple.quarantine` 的 `.dmg`，拖入应用程序目录并首次启动，确认系统签名和公证检查通过。
- **M2 Windows**。以标准用户执行 NSIS 首装和覆盖升级。确认程序在 `%LOCALAPPDATA%\Programs\qbase`，数据在 `%LOCALAPPDATA%\qbase`，后台操作无黑窗闪烁。在设置页执行「修复服务」，核对健康运行时免重下。
