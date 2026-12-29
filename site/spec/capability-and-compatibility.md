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

`canary` 供主动选择的开发者和尝鲜用户自测。临时构建之间允许覆盖安装，必要时可清理程序后重装，无需为每个短期构建长期保留迁移逻辑。不得清理用户仓库。官网安装脚本在 beta 清单上线前仍须兼容现网 `preview` 版本。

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
2. **宽容读取（Tolerant Reader）**。先校验外层对象、数组和必填字段。`capabilities[]` 各项、`DaemonEvent.type`、`connector.kind`、`connector.state` 和 `cloudSyncWarning.provider` 均须匹配 `^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$`。健康响应和每个连接器的能力列表分别最多 256 项。发送端仅编码已知事件类型。未知值可保留，消费方忽略未知事件和能力，对陌生应用状态或同步来源显示通用提示。类型错误、空串或超长值须拒绝。
3. **双轨过渡**。仍有受支持的 `preview` 客户端按封闭枚举解码时，发送端保留旧集合。连接器能力限于 `open_vault`、`install_skill`、`copy_launch_command`、`copy_starter_prompt`。可用 `supportsNewChat`、`supportsUninstallSkill` 等可选布尔字段承载增量，或仅向明确支持新格式的客户端返回扩展值。旧基线退出后再结束双轨。

## 5. 三条通信面的能力交换点

- **桌面壳与本地服务（IPC）**。通过 `daemon.json` 发现实例，再用 IPC `health` 核验身份、`ipc_protocol_version` 与 `capabilities[]`。实例变化时重新协商。
- **Web UI 与桌面壳（Injected Grant）**。读取 `window.qbaseSession.host_capabilities`，缺失时按无宿主扩展处理。预留可选的 `shell_hint`，仅传递非敏感提示，不参与授权和能力判断。
- **Web UI 与本地服务（Loopback HTTP）**。携带有效会话的 `GET /v1/health` 返回与 IPC 同源的 `capabilities[]`。匿名探测仅返回 `instance_id`。旧服务省略能力列表时保留基础操作，新增能力视为不可用。新可选端点返回 `404` 时静默降级，不吞掉鉴权失败、写入结果不明等错误。

### HTTP 修订与执行前拒收

主窗和设置窗均须在进入业务路由前完成认证健康握手。UI 与内置页的认证请求携带 `X-Qbase-Api-Rev: 1`，认证 `GET /v1/health` 公布 `api_rev` 与 `min_ui_rev`，两者当前均为 1。匿名健康数据仅含 `instance_id`。HTTP 修订独立于 IPC 与 `api_compat`，不投影到 Rust。

- `X-Qbase-Api-Rev` 只声明客户端修订，不授予权限。仅接受单个无前导零的十进制正整数，最大 4294967295。重复或非法头返回 `400 BAD_REQUEST`。
- 默认最低修订为 1，允许 preview 省略该头。认证通过后，`GET /v1/events` 和全部业务读写要求客户端修订（省略按 1）至少达到 `min_ui_rev`，允许高于 `api_rev`。静态页面与资源、匿名和认证健康检查、票据交换、注销及原会话回执查询豁免最低修订检查。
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
| `vaults.unregister` | daemon | ui | — |
| `http.bootstrap.v1` | daemon | ui | — |
| `obsidian.register` | http | ui | — |
| `diagnostics.open_logs` | http | ui | — |
| `diagnostics.client_error` | http | ui | — |
| `http.preferences.v1` | http | ui | — |
| `update.passive_check` | http | ui | — |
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

## 6. 机械兼容门禁

`packages/runtime-node/src/tests/compat-contract.test.ts` 随 `pnpm verify` 运行。真实本地服务返回的健康、仓库列表、摘要、状态、历史、备份、快照写入和应用接入响应须同时通过冻结的 `preview` v1 解码器与当前解码器。安装和卸载 Skill 后分别检查结果。

合成用例覆盖未知事件、扩展枚举、额外字段和非法结构。冻结规则独立于生产解码逻辑，只有在明确结束对应基线支持并评审兼容影响后才能替换。

### 分发通道断代

当前活跃通道能力集合为 `stable`、`beta`、`canary`。旧分发 `preview` 客户端持有旧能力数组，不能借别名或宽松解析跨越通道断代；迁移采用卸载旧本地服务后安装 `beta`。受控卸载路径继续只读接受旧 `preview` 收据，Pages 安装入口在 R2 beta 清单上线前继续指向现网 preview 清单。
