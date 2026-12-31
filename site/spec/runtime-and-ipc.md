# qbase 本地运行态、私有 IPC、Loopback HTTP/SSE 与外部应用 Connector（Spec）

- **Status**: Active（2026-12-22 拆出独立维护）
- **Applies To**: `packages/core/src/daemon-protocol.ts`、`packages/runtime-node/**`
- **Related**: [能力协商与跨版本兼容](capability-and-compatibility.md)（跨层演进规则）、[protocol-v0.md](protocol-v0.md)（协议总览与仓库数据面）、[desktop-shell.md](desktop-shell.md)（桌面托盘壳）、[distribution-and-update.md](distribution-and-update.md)（分发、目录所有权与自更新）、[ui-principles.md](ui-principles.md)（UI 原则）

本规范定义 `qbase` 本机运行态（无常驻 CLI 与单实例多仓本地服务）、私有 IPC、按需 Loopback HTTP/SSE、浏览器工作台会话安全、知识库零命令行引导及可插拔外部应用 `AppConnector` 的权威契约。

---

## 1. 两档运行态与本机目录隔离

### 1.1 全局运行态目录（`<DATA_HOME>/runtime/`，不进 Git）

- 程序安装根 `managed/` 与运行态目录独立。旧安装退役时仅在维护操作内按旧根和活动版本核验服务身份，再通过现有 IPC 请求排空退出。常规连接仍以当前安装身份为准，保留 `runtime/registry.yaml` 和 `preferences.json`。
- 本机全局运行态目录位于 OS 标准本地应用数据目录，不进 Git，且与 `<DATA_HOME>/backups/` 严格分离：
  - macOS：`~/Library/Application Support/qbase/runtime/`
  - Windows：`%LOCALAPPDATA%\qbase\runtime\`
  - Linux：`$XDG_DATA_HOME/qbase/runtime/`
- 实例作用域按「当前 OS 用户 + 规范化数据根」隔离，该目录包含本地服务运行元数据与控制面文件（`daemon.json`、`daemon.sock`、`daemon.lock.sqlite`、启动门锁）、桌面壳控制面文件（`shell.json`、`shell.sock`）以及并发安全的多仓发现登记簿 `registry.yaml`（短期 `registry.lock.sqlite` + 原子写，支持显式 `unregister` 退订以及重复 `vault_id` / 共享备份目标检测）。
- `daemon.json` 采用 `0600` 权限，记录 `pid`、`instance_id`、`install_id`、`release_id`、`channel`、`daemon_version`、`ipc_protocol_version`、`capabilities`、`ipc_path`、`token`，以及按需启动 HTTP 后的可选 `http_origin`；Windows 下 IPC 端点为命名管道 `\\.\pipe\qbase-daemon-<scope-hash>`。
- 本地日志与排障入口见 [diagnostics.md](diagnostics.md)。
- 本机目录所有权分层与清理边界统一由 [distribution-and-update.md](distribution-and-update.md) §8.1 持有（`registry.yaml` 属用户资产永不自动清理；`daemon.{json,sock,lock.sqlite}`、启动门锁与 `shell.{json,sock}` 属运行态与锁）。
- 业务真源、配置与 OS 释放型单仓写锁（`<vault>/.qbase/local/write.lock.sqlite`，配套只读诊断 `<vault>/.qbase/local/write.lock.info.json`）始终按单仓自治保留。

### 1.2 无常驻 CLI 与转发语义

- CLI 命令集包含 `init`、`snapshot`、`backup`、`asset`、`workspace`、`check`、`eject`、`daemon`、`vault`、`skill`、`update`，以及内置工作台与桌面壳入口 `ui`、`gui`（不强绑桌面端，CLI 与 Skill 保持独立完整可用）。
- 控制类命令（`daemon`、`vault`、`update`、`skill install`、`skill update`、`skill uninstall`）与 `init` 固定走本地入口。
- 仓库命令按读写分离：读命令不获取仓写锁；写命令在最外层统一命令边界获取一次单仓互斥权（内部嵌套写调用经执行上下文复用锁防自死锁，超时返回 `LOCK_BUSY`）。
- CLI 转发发现经 `readDaemonInfo()` 探测用户级 `<DATA_HOME>/runtime/daemon.json`（区别于更新器严格四态探测 [distribution-and-update.md](distribution-and-update.md) §7.1 与桌面壳归属确认 [desktop-shell.md](desktop-shell.md) §2）：
  - 本地服务存活且兼容时，通过 `DaemonExecRequest` 携带 `requestId`、`vaultRoot` 与调用者 `cwd`（禁止在共享本地服务进程内调用 `process.chdir()`）转发执行，并保留部分成功退出码（`0 | 1`）；
  - 写转发严格要求本地服务与 CLI 的版本和 `release_id` 均相同；读转发核验 IPC 协议版本与目标命令 capability；
  - 未启动，或确认尚未发送请求且旧进程已退出时，清理陈旧元数据并回退单仓 `.qbase/local/write.lock.sqlite` 就地执行；
  - **写请求已发出但连接断开或超时时返回 `OUTCOME_UNKNOWN`，严禁自动回退本地重放**；
  - 版本或协议不兼容时显式拒绝并提示重启。

### 1.3 单实例多仓本地服务

- 单进程按「用户 + 数据根」统一托管本机已登记的多个知识库，内部按单仓队列与 `.qbase/local/write.lock.sqlite` 隔离并发写入，不跨仓阻塞。
- 默认仅监听 `0600` 权限 UDS / Named Pipe（0 TCP 端口），服务 CLI 与薄桌面壳，支持 `shutdown` 排空在途写请求后优雅退出。
- 按需开启带凭证与 `Origin` 白名单校验的 Loopback HTTP API，服务本地工作台与外部插件。

---

## 2. 私有 IPC 与按需 Loopback HTTP

- **两类私有 IPC 校验契约**：
  - `http.issue_session` 可附带 `shell_hint`。仅按登记簿是否为空返回 `welcome` 或 `workspace`，不读取仓库内容，不传名称、路径、数量或集成状态。浏览器票据与匿名响应均不含该提示。
  - `http.ensure`、`http.issue_ticket`、`http.issue_session`、`registry.changed`、`tray.menu` 与 `tray.action` 均校验 IPC `token` 及完整四元组身份（`instance_id`、`install_id`、`release_id`、`channel`）；处于 `unknown` 或 `draining` 的实例拒绝响应；
  - `http.revoke_session` 校验 IPC `token`、`expectedInstanceId` 与 `session_token`（桌面壳侧的额外实例健康复核见 [desktop-shell.md](desktop-shell.md) §3）。
- **声明式托盘快捷菜单（`tray.menu` 与 `tray.action`）**：
  - `health.capabilities` 声明 `"tray.menu"` 与 `"tray.action"`，全程走私有 IPC（0 TCP 端口，不触发 `http.ensure`）；
  - `tray.menu` 返回 `{ version: 1, revision, items, instance_id }`：最多 20 仓、按整仓预算受统一 **256 节点**上限约束（绝不半途截断单个仓子菜单）；仓候选经有界批次非软链与配置校验；批量 Obsidian 探测单次读取 `obsidian.json`（两侧均具非零 `dev`/`ino` 时严格按同身份判定），外部应用整合探测另有 30 秒内存缓存（在 `skill/install`、`skill/uninstall` 或 `registry.changed` 时失效）；0 仓返回空列表，1 仓顶层平铺，2+ 仓顶层平铺活跃仓并将余仓收拢进「其他知识库」子菜单（最大嵌套深度 3）；
  - 菜单节点中的可执行项以 `id` 字段携带不透明标识（`act_<16hex>`，基于 `[instanceId, vaultKey, vaultId, target, mode ?? "default"]` 的 SHA-256 前 16 位），真实映射仅保存在本地服务内存动作表（按 generation 原子发布，保留当前与上一版共 2 份快照映射以容忍刷新竞态，每版上限 256 项），不向客户端暴露仓路径或 `vaultId`；
  - `tray.action` 接收请求载荷字段 `action_id`（非空且 ≤ 64 UTF-8 字节、无控制字符）并纳入 `inFlight` 排空追踪；查内存动作表后经 `resolveRegisteredVaultStrict` 复核 `vaultId` 一致性并在 `pinnedRoot.run` 隔离上下文中调用 `runVaultOpen`；成功后晋升该仓为顶层活跃仓并失效菜单缓存，未命中返回 `NOT_FOUND` 且禁止泄漏绝对路径或原始堆栈；Loopback HTTP 单仓请求（`/v1/vaults/:vk/...`）同步更新内存活跃仓，使工作台与托盘自然对齐。
- **按需单次监听与原子发布**：首次并发调用 `http.ensure` 共享一次 `127.0.0.1:0` 监听启动，原子发布可选 `http_origin` 至 `daemon.json` 后才允许签发凭证；发布失败时立即关闭监听器并回退未启动态，进入排空后禁止迟到发布。
- **IPC 优先原则**：客户端必须先经私有 IPC 确认运行态，`http_origin` 仅作发现提示，不得绕过 IPC 身份核验。
- **跨平台 IPC 与元数据 ACL**：
  - Unix 长路径回退 socket 目录须为当前用户所有的非软链 `0700` 目录；
  - Windows 限制并检查命名管道与 `daemon.json` 元数据 ACL，确保跨标准用户隔离。
- **凭据不落盘**：一次性 `ticket` 与 Web `session_token` 绝不写入 `daemon.json`、日志、报错文本或 URL 查询参数。

---

## 3. 浏览器引导、可写权门禁与会话生命周期

### 3.1 `qbase ui` 与可写权门禁

- `qbase ui [--no-open] [--read-only]` 启动或发现兼容本地服务，打开或输出带一次性 `#ticket` 的地址；默认以 `api_compat: 1` 请求 `read_write`，传入 `--read-only` 时强制降权为 `read`。
- 受管安装且完整受验 UI（`ui_mode === "full"`、`ui-manifest.json` 校验通过）下，`http.issue_ticket` 允许签发 `read_write` 票据。
- 完整 UI 在启动期全量校验，并将静态资源锁入内存作为不可变字节；运行期完整性复核仅发生在入口与授权建立关键路径：根页面 `GET /`、浏览器票据兑换 `POST /v1/auth/exchange`、以及 `http.issue_session` / `http.issue_ticket` 签发会话或票据。
- 普通读写 API、静态资源、SSE、IPC `health` 保活与 5 秒凭据过期清理定时器均不重复读取磁盘或重算 UI 哈希，因此闲置期间没有 UI 完整性检查磁盘 I/O。入口复核发现失效后，UI 永久降级为只读探针（`probe`），撤销全部活跃 `read_write` 会话与待兑换写票据并关闭关联 SSE；只读票据兑换和只读访问仍可用。
- 开发态 `QBASE_UI_DIR` 默认维持 `max_scope: "read"`，仅在非受管且显式声明 `QBASE_UI_ALLOW_WRITE=1` 时放开写权限（受管安装与更新器拉起子进程时自动剔除该环境变量）。
- 系统级特权动作（安装、更新、换壳、卸载等）绝不暴露至 Loopback HTTP。

### 3.2 票据兑换与双层单调时钟 TTL

- 一次性 `#ticket` 有效 **45 秒**；页面加载后立即经 `history.replaceState` 抹去 `#ticket` 并同源调用 `POST /v1/auth/exchange` 兑换会话（原子校验并消费，重放返回 `401`），返回 `{ session_token, scope, expires_at }`。
- 仅对经 `http.issue_ticket` 兑换的浏览器会话启用基于单调时钟（免疫系统墙钟回拨）的服务端双层 TTL；桌面壳经 `http.issue_session` 获取的会话豁免浏览器 TTL：
  - **滑动闲置 2 小时**：仅在路由、HTTP 方法、权限与准入均放行的业务执行与建立 `/v1/events` SSE 连接时刷新活跃计时（已通过准入的业务执行即便后续返回业务错误如 `404 BACKUP_TARGET_NOT_FOUND` 仍刷新计时）；准入前拒绝（`403/404/405/429`）与 SSE 心跳注释绝不续期；
  - **绝对上限 12 小时**：自签发时刻起算永不顺延；
  - 超时立即撤销会话、返回 `401 UNAUTHORIZED` 并主动关闭全部关联 SSE 流（每次鉴权前与 5 秒纯内存凭据清理器共同强制）。

### 3.3 服务端并发硬上限与浏览器端凭据隔离

- **服务端硬上限**：
  - 全局活跃会话上限：**32**（注销、FIFO 淘汰、TTL 过期及排空均立即关闭关联 SSE 流）；
  - 全局 SSE 连接上限：**32**；
  - 待兑换票据上限：**32**；票据签发频率上限：**64 次 / 分钟**；
  - HTTP 请求体上限：**16,384 字节**；
  - 单会话 SSE 并发上限：浏览器会话为 **4**（适配 HTTP/1.1 浏览器同源 6 连接上限，预留 2 条保障业务请求；第 5 个标签页返回 `429 LIMIT`，前端降级为手动刷新提示而不误判会话失效）；桌面壳会话放宽至 **8**。
- **浏览器工作台 `localStorage` 隔离**：仅完整浏览器工作台按完整 Origin（含端口）在 `localStorage` 键 `qbase:browser-session:v1` 持久化 `{ instanceId, token, scope, expiresAt }`；内置只读 `probe` 页面仍保持纯内存凭据，桌面壳纯内存隔离见 [desktop-shell.md](desktop-shell.md) §3：
  - 刷新或同端口新开标签页时，必先匿名请求 `GET /v1/health` 核验 `instance_id` 一致、未过期且 token 格式合法后才启用，任一不满足立即清除且绝不发出旧 `Bearer`；
  - 前端内存保留 `expiresAt` 并在每次请求前预检；清理存储时仅条件删除匹配当前 `instanceId + token` 的条目，防止旧标签页误清同端口新会话；
  - 浏览器 UI 提供显式「断开会话」入口：先本地断开与条件清理，再匿名核验 `instance_id` 一致后调用 `POST /v1/auth/logout`（端口复用失配时绝不外泄旧 `Bearer`）；
  - 同端口其他标签页监听 `storage` 事件联动停流并进入非破坏性只读断开态。

---

## 4. HTTP 请求校验与业务路由安全矩阵

### 4.1 通用请求校验护栏

- **Host 与 Origin 精确校验**：原始 `Host` 头必须唯一且精确匹配 `127.0.0.1:<port>`；`Origin` 出现时须唯一同源（拒绝 `Origin: null`、重复头、`localhost` 及跨源），`/v1/auth/exchange` 必填 `Origin`；忽略 `Forwarded` / `X-Forwarded-Host`，禁止通配 CORS。
- **HTTP 修订**：认证健康响应声明 `1 <= min_ui_rev <= api_rev <= 4294967295`，当前均为 1。使用 `headersDistinct` 检查 `X-Qbase-Api-Rev`，若提供则必须唯一、匹配 `^[1-9]\d{0,9}$` 且不超过 4294967295，否则返回 `400 BAD_REQUEST`。该头不改变会话权限。
- **最低修订检查**：`GET /`、`GET /assets/*`、匿名与认证 `GET /v1/health`、`POST /v1/auth/exchange`、`POST /v1/auth/logout` 和原会话 `GET /v1/requests/:requestId` 豁免。对 `GET /v1/events` 和所有认证业务读写（包括仓库、集成与更新检查），先认证，凭据无效返回 `401 UNAUTHORIZED`。省略修订头按 1 处理，默认兼容 preview。达到最低修订即可继续，允许超过服务修订。
- **执行前拒收**：低于最低修订时，在订阅 SSE、登记写请求或执行操作前返回 `409 Conflict`，设置 `Cache-Control: no-store` 和 `Content-Type: application/json`。响应中的 `min_ui_rev` 为实际最低修订，例如 `{"ok":false,"code":"UPGRADE_REQUIRED","error":"Client API revision is too old","target":"ui","min_ui_rev":2}`。
- **匿名边界**：仅静态根页面、清单白名单资源与最小健康信息允许匿名读取。
- **POST 载荷与字段白名单**：所有 `POST` 请求均强制限长 JSON（`Content-Type: application/json`，上限 **16,384 字节**），具体字段严格遵守各路由白名单；所有路由均拒绝调用方传入 `cwd`、`vaultRoot`、`isWrite`、原始命令名或未知字段；`check` 严格只读（禁止 `fix` 与 `cleanJunk`）。

### 4.2 路由与授权矩阵

| 路由 | 能力标识 | 认证 / Scope | 仓写锁 | 排空追踪 | 结果查询（`/v1/requests/:id`） | 核心约束与语义 |
|---|---|---|---|---|---|---|
| `GET /`、`/assets/<file>` | — | 匿名 | 否 | 否 | 否 | 仅允许清单白名单资源；根页面与错误响应 `no-store` |
| `GET /v1/bootstrap[?vaultKey=<vk>]` | `http.bootstrap.v1` | `read` / `read_write` | 否 | 否 | 否 | 首屏预注，要求 Bearer 会话并执行最低修订检查 |
| `POST /v1/diagnostics/open-logs` | `diagnostics.open_logs` | `read_write` | 否 | 是 | 否 | 仅接收 `{}`，只读返回 403，多余字段返回 400。校验或创建固定日志目录后用系统文件管理器打开，成功返回 `data: null` |
| `POST /v1/diagnostics/client-error` | `diagnostics.client_error` | `read` / `read_write` | 否 | 否 | 否 | 仅接受 `kind`、`surface`、`module`、`name`、`location`、`message` 六个字段，未知字段或越界取值返 400；写入前剥离路径、URL 查询与片段及笔记文件名；单实例每 60 秒最多接受 30 条；不刷新浏览器会话空闲计时 |
| `GET /v1/preferences` | `http.preferences.v1` | `read` / `read_write` | 否 | 否 | 否 | Bearer 会话与最低修订检查，返回主题、首选助手和 `autoCheckUpdates` |
| `POST /v1/preferences` | `http.preferences.v1` | `read_write` | 否 | 是 | 否 | 同上，仅接收非空局部修改，返回完整偏好 |
| `GET /v1/health` | — | 匿名最小 / Bearer 完整 | 否 | 否 | 否 | 匿名数据仅含 `instance_id`，认证数据另含 `api_rev` 与 `min_ui_rev` |
| `POST /v1/auth/exchange` | — | 一次性 `ticket` + 必填同源 `Origin` | 否 | 否 | 否 | 原子核销票据，返回 `{ session_token, scope, expires_at }` |
| `POST /v1/auth/logout` | — | 任意有效 Bearer | 否 | 否 | 否 | 注销当前会话并立即关闭其全部 SSE 流 |
| `POST /v1/update/version-notice` | `update.version_notice` | `read_write` | 否 | 是 | 否 | 消费版本变化，匿名返回 401，只读返回 403 |
| `GET /v1/update/check` | 被动模式需 `update.passive_check` | `read` / `read_write` | 否 | 否 | 否 | 无 query 强制实时手动检查；精确 `?mode=passive` 使用统一活跃期缓存，不刷新浏览器闲置 TTL |
| `GET /v1/events[?vaultKey=<vk>]` | — | `read` / `read_write` | 否 | 否 | 否 | 薄失效 SSE 流，以 `ready` 起始，受单会话与全局并发上限约束 |
| `GET /v1/vaults` | — | `read` / `read_write` | 否 | 否 | 否 | 返回已登记仓库列表 |
| `GET /v1/vaults/:vk/summary` | `vault.summary` | `read` / `read_write` | 否 | 否 | 否 | 返回 `VaultSummary`（有界扫描、Obsidian 三态、Skill 摘要） |
| `GET /v1/vaults/:vk/{status,check,snapshots,backups}` | — | `read` / `read_write` | 否 | 否 | 否 | 只读查询；`check` 禁止修改；`backups` 附带 `displayPath` 与有界 `stats` |
| `POST /v1/vaults/:vk/{snapshot,backup/sync}` | — | `read_write` | 是 | 是 | 是 | 须携带 `WriteIntent`（`requestId` + `expectedVaultFingerprint`）；锁内二次复验指纹，失配返 `VAULT_IDENTITY_MISMATCH` / `VAULT_IDENTITY_UNAVAILABLE`（旧客户端映射标准兼容码）；断连不中止持锁写入 |
| `POST /v1/vaults/:vk/backup/open` | — | `read_write` | 否 | 否 | 否 | 仅接受 `{ targetName }`（不接受 `requestId`），服务端从本仓 `backup.yaml` 解析并校验非软链后打开 |
| `POST /v1/vaults/:vk/open` | `vault.open` | `read_write` | 否 | 否 | 否 | 仅接受 `{}` 或 `{ target: "folder" \| "obsidian" \| "codex" \| "workbuddy", mode?: "default" \| "new" }`（仅 `codex` 与 `workbuddy` 允许 `mode`，不接受 `requestId`），走 `AppConnector` |
| `POST /v1/vaults/:vk/obsidian/register` | `obsidian.register` | `read_write` | 否 | 是 | 否 | 可省略请求体，或仅传 `{ open?: boolean }`（默认打开）。严格核验已登记的仓根，仅返回 `{ status, opened }` |
| `GET /v1/onboarding/context` | `vault.onboarding` | `read` / `read_write` | 否 | 否 | 否 | 返回默认非云盘根目录、`sessionKind` 与只读 Obsidian 列表（无 `vaultId`） |
| `POST /v1/vaults/probe` | `vault.onboarding` | `read` / `read_write` | 否 | 否 | 否 | 探测路径四态分类与云盘风险；浏览器会话受路径白名单约束 |
| `POST /v1/vaults/:vk/unregister` | `vaults.unregister` | `read_write` | 否 | 是 | 否 | 仅接受 `{}`，按登记键取消本机跟踪，无需访问知识库 |
| `POST /v1/vaults/{create,attach}` | `vault.onboarding` | `read_write` | 否 | 是 | 否 | 纳入排空追踪但不接受 `requestId`；桌面端受信；浏览器严禁任意路径初始化，越界前置于目录枚举返 `403` |
| `GET /v1/integrations/status[?checkSkillUpdates=1]` | `integrations.manage`；显式校验另需 `integrations.skill_update_check` | `read` / `read_write` | 否 | 否 | 否 | 默认零网络只读探测，先扩后收返回旧字段与可选 `connectors`；显式检查与被动检查共享分轨缓存，接入状态可含 `skillUpdateCheck` 和 `skillUpdate` |
| `POST /v1/integrations/skill/install` | `integrations.manage` | `read_write` | 否 | 是 | 否 | 纳入排空追踪但不接受 `requestId`；仅允许枚举白名单客户端 |
| `POST /v1/integrations/skills/update-all` | `integrations.skill_bundle.v1` | `read_write` | 否 | 是 | 否 | 仅接受空对象 `{}`，逐客户端返回结果及最新接入状态，见 §8.2 |
| `POST /v1/integrations/skill/uninstall` | `integrations.manage` | `read_write` | 否 | 是 | 否 | 仅接受单字段 `{ target }`，纳入排空追踪 |
| `GET /v1/requests/:requestId` | — | 原会话 Bearer | 否 | 否 | — | 查询本会话最近 128 个写请求结果；无法确认返回 `OUTCOME_UNKNOWN` |

### 4.3 关键只读聚合契约

- **`POST /v1/update/version-notice`** 仅接收 JSON 对象 `{}` 或 `{ guiVersion?: string | null }`。字符串去首尾空白后限 1–64 字符，拒绝控制字符、换行和多余字段（400）。服务版本与通道取自运行实例。省略或传 null 保留桌面历史，首次补录该维度不计变化。
  - `<DATA_HOME>/runtime/seen-versions.json` 仅含 `schema_version: 1` 和可选的 `service_version`、`gui_version`、`channel`、`gui_channel`，独立于偏好与被动检查。服务和桌面端分别按上次观察各自版本时的通道比较，旧记录缺少 `gui_channel` 时沿用原 `channel`。浏览器切轨保留桌面端通道。进程内串行读改写，读取、临时写入及替换前检查 `runtime` 为真实目录，拒绝链接、非普通文件及超过 4 KiB 的文件。缺失或内容损坏时静默建种，同目录临时文件原子替换成功后才返回提示。
  - 首次及无变化返回 `{ notice: null }`。写入完成时请求仍未中止才标记服务版本提示已发出。同一实例已有此标记时，空结果附带 `X-Qbase-Service-Notice: delivered`，供恢复中的设置窗去重。变化时 `notice` 含 `scope`（`service`、`gui` 或 `all`）、`kind`、`serviceVersion`、`guiVersion`、`previousServiceVersion`、`previousGuiVersion`、`channel`，未知版本用 null。同通道且所有变化项严格按 SemVer 递增才为 `upgraded`，其余为 `switched`。
- **`GET /v1/update/check`** 将 v2 顶层 `release_notes` 映射到可选的 `releaseNotes`。旧清单、字段缺失或全部无效时省略。消费端容错针对合法 JSON 文档中的可选字段异常。各字段独立清洗，异常说明不改变安装、更新判定或升级结果。
  - `summary` 去除首尾空白后为 1–280 个 Unicode 码点。`items` 含 1–20 条，每条去除首尾空白后为 1–240 个码点，任一条非法即忽略整个列表。原文和链接均禁用 ASCII 控制字符与未配对的 UTF-16 代理项。
  - `url` 原始输入与规范序列化结果均不得超过 512 个 UTF-8 字节，发布和读取均输出规范序列化后的 ASCII 地址（包括路径的百分号编码），仅接受无凭据、无非默认端口的 HTTPS 地址。主机须为 `qbase.zgq.me` 或 `github.com`，后者的规范化路径须以 `/zgq354/qbase/` 开头。
  - 发布脚本可通过 `--notes-file` 读取 UTF-8 JSON，至少提供一个有效字段，拒绝未知或非法字段。单独发布桌面端时保留本地服务说明，回滚时恢复对应历史计划的两份说明。

- **`GET /v1/vaults/:vk/backups`**：可附带可选 `displayPath` 与有界只读 `stats`。Git 树与素材树各自独立执行 **50,000** 条遍历上限，统计前校验祖先软链与 `blobsDir`；任一树触达上限时显式标记 `truncated: true` 并将被截断合计置为 `null`。`lastBackupAt` 优先采用安全读取的 `backup-manifest.json` 中的 `last_backup_at`，扫描截断时仍返回该时间。旧备份仅在扫描完整时从文件修改时间推算。`noteFileCount` 排除隐藏元数据与 `assets/blobs/`。
- **`GET /v1/vaults/:vk/summary`**（能力 `vault.summary`）：返回 `VaultSummary`，包含目录名 `folderName`、缩写展示路径 `displayPath`、可选规范路径 `canonicalPath`、首条快照时间 `firstSnapshotAt`、累计版本数 `snapshotCount`、流式有界扫描的 `.md` 笔记数 `noteCount` 与 `assets/blobs` 素材数 `blobCount`（独立标记 `notesTruncated` / `blobsTruncated` 与汇总 `truncated`，扫描 `blobsDir` 前校验路径派生与非软链边界，遇到非 `ENOENT` 读取错误对应计数置 `null`）、`platform`、只读 Obsidian 三态 `obsidian.state`（`registered` / `installed_unregistered` / `not_installed`，绝不暴露内部 `vaultId`）以及本机已安装 Skill 摘要 `skills`。

---

## 5. 仓库执行边界、结果追踪与优雅排空

- **严格仓根固定**：按 `vaultKey` 唯一匹配有效登记，复核真实路径、根配置和仓身份，将固定仓根（`pinnedRoot`）贯穿至嵌套备份链路（不回退父目录查找），拒绝派生路径越界及 Git 存储外链。
- **身份冲突保留**：自动登记发现同路径更换 `vault_id` 时保留冲突标记，等待显式重新登记，不静默覆盖。
- **统一在途追踪与无重放**：IPC 与 HTTP 共用在途计数（`inFlight`）和服务端写判定，写入拿锁后二次复验仓身份与指纹。客户端断连不取消已接纳的持锁写入，调用方严禁自动重放。
- **有界结果缓存**：最近 **128** 个写结果按来源隔离保存；HTTP 仅允许经原会话查询 `GET /v1/requests/:requestId`，无法确认时返回 `OUTCOME_UNKNOWN`。
- **分阶段排空**：排空先停止 HTTP 接入、广播 `daemon.draining` 并关闭 SSE 流与监听，同时保留 IPC 控制面直至在途业务完成。在途业务超时返回 `drained: false`（保持实例锁）并中止更新；所有写操作完成后才清理剩余连接、移除元数据并释放实例锁。

---

## 6. 响应契约、薄失效 SSE 与监听预算

- **协议层与错误收敛**：`@qbase/core/daemon-protocol` 定义 v1 响应、错误码与事件（保持零宿主依赖）。成功响应保留 `exitCode: 0 | 1`；业务异常仅返回白名单错误码，底层安装失败诊断信息应持续收敛，避免向前端透传本机绝对路径或原始堆栈。
- **界面偏好**：认证健康检查声明 `http.preferences.v1` 时，首屏并行读取可选 `preferences`，失败独立省略。缺项回退 GET。POST 仅接受 `theme`（system、light、dark）、`preferredAiLauncher`（匹配 `^[a-z0-9][a-z0-9_-]{0,31}$` 或 null 清除）与布尔值 `autoCheckUpdates`（默认 true），非法输入返回 400，权限不足返回 403。
- 串行合并并落盘后广播全局 `preferences.changed`，无 vaultKey，payload 为空对象。各窗口重新读取并更新同源缓存，写入失败回滚。旧服务使用同源缓存并通过存储事件同步主题。支持偏好的窗口在聚焦时补读，即使事件流已达连接上限。写入队列清空前，读取结果不得覆盖乐观修改。
- **被动更新检查**：健康响应声明 `update.passive_check` 时支持精确 `GET /v1/update/check?mode=passive`。请求不刷新浏览器会话的闲置计时。为兼容 `v0.1.0-beta.3`，成功响应的 `data` 严格只有 `status`、`checkedAt`、`report` 三个键。状态为 `checked`、`cached`、`disabled`、`backoff` 或 `error`。没有成功记录时检查时间和报告可为 `null`。关闭自动检查时返回 `disabled` 和空报告，不访问外网。
- **报告扩展**：被动检查只在非空的 `report` 内增加可选 `skillUpdate`。手动 `GET /v1/update/check` 直接返回报告，保留 `needsUpdate`、`outdatedSkills`、可选 `gui` 与 `releaseNotes` 等字段，按相同结构提供 `skillUpdate`。仅 Skill 有更新不改变本地服务的 `needsUpdate`。接入状态与报告的共享字段见 §8.2。
- **分轨缓存**：被动检查与显式 Skill 检查按目标通道复用进程内远端清单参考。同轨并发请求共用一次在途检查。成功有效期 2 小时，失败退避 15 分钟。网络失败时被动检查返回 `error`，退避期内返回 `backoff`，可保留上次成功报告。仅 Skill 参考不可用时保留其他组件结果，15 分钟后允许重试。无查询参数的手动更新检查忽略有效期和退避，仍合并在途请求，成功后回填缓存。
- **写后重算**：安装、卸载或批量更新后立即重探本地副本，重新生成 `outdatedSkills` 与 `skillUpdate`，保留仍有效的本地服务、界面与桌面端远端信息。安装采用实际写入的参考。远端检查按代际校验，较早的检查不得覆盖写入采用的新参考。本地探测期间若参考或副本修订变化，须重新探测再返回。
- **首屏预注**：仅在认证健康检查声明 `http.bootstrap.v1` 后请求。仅接受一个可选的 `vaultKey`（`^vk_[a-f0-9]{16}$`），非法、重复或未知参数返回 `400 BAD_REQUEST`。返回 `bootstrap_version: 1` 及按会话权限生成的 `vaults`。并行读取 `integrations`，空列表另读 `onboardingContext`。非空时选请求命中的仓库或列表首项，仅就绪时返回 `activeVaultKey` 与 `activeVault`，其 `summary`、`status`、`snapshots`（最近 10 条）、`backups` 沿用逐项接口的身份校验和固定根目录执行。可选项失败时独立省略。客户端只填充已验证的缓存项，缺项、旧服务或未知版本回退逐项读取，升级拒绝仍立即终止。首页和静态资源始终与用户数据无关，匿名健康响应只返回实例标识。
- **唤醒与重连**：服务每 15 秒发送一次心跳注释。收到任意字节即刷新连接活跃时间。窗口聚焦或页面恢复可见时，立即结束重试等待，仅在流静默超过 35 秒时主动断开并立即重连。后台静默超过 45 秒也触发重连。连接上限响应 429 保持停止自动重试，重连收到 `ready` 后补读权威数据。
- **薄失效事件流**：`GET /v1/events[?vaultKey=<vk>]` 以 `ready` 事件起始并靠心跳保活，仅发送失效与生命周期通知，不提供历史重放。客户端重连前须匿名核对 `instance_id`，首次连接可复用同次启动的首屏预注，未预注时及重连、窗口聚焦、关键写操作前须重新查询权威状态；实例变化后须重新认证。
- **语义变更过滤**：`vaults.changed` 仅在真实成员、身份、名称、路径或监听状态变更时广播，排除单独的 `lastSeenAt` 更新。
- **跨平台监听预算**：按物理仓库共享最多 **2** 个递归监听器（`maxWatchedVaults = 2`）。容量满时先回收处于 **5 秒**无订阅宽限期的仓库，再抢占最久未激活的仓库；被抢占或降级（`watch.degraded`）的连接仍保持打开以接收全局与业务通知。
- **写回声合并**：写入完成后立即发送 `vault.mutated`；若 **400 ms** 回声窗内观测到文件系统变动，则补发一次 `vault.dirty`，避免吞掉并发外部编辑。

---

## 7. 零命令行知识库引导（`vault.onboarding`）

- **`GET /v1/onboarding/context`**（只读）：返回默认非云盘根目录（macOS / Linux 为 `~/qbase`，Windows 为 `%USERPROFILE%\qbase`）、会话来源 `sessionKind` 与经 `obsidian.json` 非软链校验后的只读本地 Obsidian 仓库列表，绝不暴露内部 `vaultId`。
- **`POST /v1/vaults/probe`**（只读）：拒绝相对路径、UNC/设备命名空间、根目录与软链越界；浏览器会话仅允许探测默认根目录（及直接子目录）、已登记仓库与经核验的 Obsidian 候选目录；返回四态分类（`empty_new`、`existing_qbase`、`plain_or_obsidian`、`code_repo_warning`）与云盘同步风险提示。
- **`POST /v1/vaults/:vk/unregister`** 与 `qbase vault unregister` 语义一致。仅凭登记键（`^vk_[a-f0-9]{16}$`）操作登记簿，跳过知识库身份复验，支持 `ready`、`missing`、`conflict` 和 `unavailable`。
  - UI 仅在已认证的 `GET /v1/health` 声明 `vaults.unregister` 且会话可写时显示取消跟踪入口。旧服务未声明该能力时，仍可使用原有的新建和接入操作。
  - 仅限读写会话，正文必须是空 JSON 对象。读取后复验会话，写入纳入排空追踪。方法错误返回 `METHOD`，会话无效返回 `UNAUTHORIZED`，只读返回 `FORBIDDEN`，非法 JSON、非对象或额外字段返回 `BAD_REQUEST`，请求中止或服务排空返回 `DRAINING`，未登记或重复取消返回 `NOT_FOUND`，登记写入失败返回 `EXEC_FAILED`。
  - 成功响应的 `data` 仅含 `{ vaultKey, removed: true }`，不返回主机路径。刷新托盘并通过 SSE 广播 `vaults.changed`。仅移除 `registry.yaml` 中的登记并将路径记入 `unregistered_paths`，普通 CLI 访问不会自动恢复登记，显式接入或注册会清除此记录。保留本地目录、`.qbase/`、笔记、Git 历史与所有备份。
- **`POST /v1/vaults/create` 与 `POST /v1/vaults/attach`**（`read_write`，纳入在途排空追踪）：
  - `create` 支持 `layout: "standard" | "minimal"`；`attach` 支持可选确认标志 `confirmCodeRepo`；
  - 桌面端会话受信任执行本地目录新建或接入；
  - 浏览器会话严禁对任意路径初始化：新建限定在默认根目录内，接入限定已有 `.qbase`（须实际可读 `.qbase/config.yaml`）或本机已验证的 Obsidian 仓库，越界请求在枚举目录前即返回 `403 FORBIDDEN`；
  - 接入代码仓特征目录未显式传入 `confirmCodeRepo: true` 时返回 `409 CODE_REPO_CONFIRM_REQUIRED`（旧兼容模式下映射至 `CONFLICT`）；
  - 非 `.qbase` 目录仅无损写入极简内核并守住 Binary Guard（不把既有二进制附件静默提交进 Git）。

---

## 8. 可插拔外部应用 Connector 与应用接入

### 8.1 共享安全原语与 `POST /v1/vaults/:vk/open`

- `POST /v1/vaults/:vk/open`（能力 `vault.open`，不计入仓写锁）仅接受 `{}` 或 `{ target: "folder" | "obsidian" | "codex" | "workbuddy", mode?: "default" | "new" }`（仅 `codex` 与 `workbuddy` 允许携带 `mode`，`folder` 与 `obsidian` 拒绝 `mode`），拒绝任意未知键、路径、`vaultId` 参数与空字节（`400 BAD_REQUEST`）。
- 底层由可插拔 `AppConnector` 注册表统一路由，并共享以下安全原语：
  - `resolveRegisteredVaultStrict`、固定仓根 `pinnedRoot`、`rejectLinks`、`lstat` 与 `realpath`；
  - 启动前执行 `reverifyVaultDirectory` 校验 `dev`/`ino` 一致性，防 TOCTOU 目录替换；
  - 零 `shell` 参数数组与固定绝对系统可执行路径：macOS 固定 `/usr/bin/open`、`/usr/bin/plutil` 与 `/usr/bin/codesign`；Windows 严格校验 `SystemRoot` 后固定 `%SystemRoot%\explorer.exe` 与 `%SystemRoot%\System32\rundll32.exe`；Linux 固定 `/usr/bin/xdg-open`。

### 8.2 各内置 Connector 规则

- **`folder`**：macOS 用 `open -R <dir>`，Windows 用 `explorer.exe` 的单个参数 `/select,<dir>`，在父目录选中库。Windows 盘符根目录或路径含逗号时直接打开目录。Linux 维持 `xdg-open <dir>`。
- **`obsidian`**：对本机 `obsidian.json`（上限 2 MiB、512 条记录）执行 `rejectLinks` + `lstat` 校验，对候选目录统一拒绝 UNC、相对路径与软链；实时匹配当前规范仓根的合法 `vaultId`（`/^[A-Za-z0-9_-]{1,128}$/`，绝不向前端暴露）后经平台启动器打开 `obsidian://open?vault=<id>`；未登记时返回 `409 CONFLICT`。
  - Windows 安装路径先按 `%LOCALAPPDATA%\Programs\Obsidian\Obsidian.exe`、`%LOCALAPPDATA%\Obsidian\Obsidian.exe`、安全校验后的 `%ProgramFiles%\Obsidian\Obsidian.exe` 验证普通 `.exe` 文件，并直接把 URI 作为单个参数传给已验证的 `Obsidian.exe`。只有找不到这些标准位置的可执行文件时，才回退到 `rundll32.exe url.dll,FileProtocolHandler`，兼容自定义安装位置；拒绝 UNC、控制字符、相对路径与 `..` 段。这样覆盖 Windows 10 上 Obsidian 1.16.2 首次启动前尚未注册 URL 协议的安装状态，并避免已验证应用存在时由系统 URL handler 劫持。
  - 探测和打开默认只读。仅用户显式调用 `POST /v1/vaults/:vk/obsidian/register` 时可登记。已有登记返回 `already_registered`，不重写配置。未登记且进程运行中返回 `obsidian_running` 与 `opened: false`，不结束进程。进程探测超时或失败时拒绝写入。
  - 仅在确认应用已安装且未运行时，串行核验配置路径和父目录，拒绝链接、格式错误、超出上限或并发修改的文件。配置缺失时可新建。保留未知字段和原有条目，以随机 16 位十六进制标识添加 `{ path, ts }`，在同目录通过临时文件原子替换后返回 `registered`。成功登记或已有登记均使托盘缓存失效，除非指定 `open: false`，否则尝试打开。启动失败保留登记并返回 `opened: false`。响应不得包含配置路径或内部标识。
- **`codex`**（macOS 与 Windows 声明 `open_vault` 与可选 `supportsNewChat: true`，不改 `capabilities` 枚举以保持旧客户端兼容）：
  - 零联网安装探测：macOS 按顺序扫描 `["/Applications/Codex.app", "~/Applications/Codex.app", "/Applications/ChatGPT.app", "~/Applications/ChatGPT.app"]`；对 `.app`、`Contents/Info.plist` 与 `Contents/MacOS` 全链执行 `rejectLinks` + `lstat`，经 `/usr/bin/plutil -extract <key> raw -- <plist>`（仅剥离末尾换行、不 trim，兼容 XML 与二进制 `bplist00`）核对精确 `CFBundleIdentifier === "com.openai.codex"`（拒绝 `com.openai.chat`）并验证 `Contents/MacOS/<CFBundleExecutable>` 为普通可执行文件；非 `/Applications/` 路径唤起前追加离线 `/usr/bin/codesign -dv` 元数据校验。Windows 仅检查固定 MSIX alias `%LOCALAPPDATA%\Microsoft\WindowsApps\OpenAI.Codex_2p2nqsd0c76g0\chatgpt-desktop.exe`。
  - 只读续聊匹配：遵循 `CODEX_HOME` 环境变量（默认 `~/.codex/`），扫描匹配 `/^state_(\d+)\.sqlite$/` 的普通非软链文件取最大版本号 `N`（主库 ≤ 256 MiB，且前置校验 `.sqlite` 及若存在的 `-wal` / `-shm` 均非软链普通文件）；经 Node 24 `node:sqlite` `{ readOnly: true }` 查询 `threads` 表中 `archived = 0` 的最近 200 条（无应用层写入，WAL 模式下 SQLite 仍可能打开或创建 `-wal`/`-shm` 边车，不可写或锁库时优雅降级为新开对话）；按 `updated_at DESC` 逐字符快路径匹配，其余在 50 次 `lstat` 预算内按 `dev`/`ino` 判定，满 200 条再以精确 `cwd = ? LIMIT 10` 跳过非法 ID 兜底。
  - 续聊与新建 URI 规则：合法 `threadId`（`/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/`，绝不暴露至前端 DTO）命中且 `mode !== "new"` 时构造 `codex://threads/<id>`；`mode === "new"` 构造空白新建 `codex://new?path=<vaultRoot>`（不塞默认文案）；首次无历史对话构造 `codex://new?path=<vaultRoot>&prompt=<starterPrompt>`（超 4096 字符自动省略 `prompt`）。
  - 防劫持、TOCTOU 收口与回退：经 `new URL(uri)` 严格校验 `codex://` URI（≤ 4096 字符，禁控制字符、双引号、`#` fragment、凭据/端口、未知或重复键，仅允许 `threads/<validId>` 或带唯一非空 `path` 的 `new`）；查库完成后、紧邻启动器调用前同时复验 `reverifyVaultDirectory` 与应用本体（macOS `inspectMacOsAppBundle` + 非 `/Applications/` 离线 `codesign -dv`，Windows `inspectWindowsCodexExe`）；macOS 经 `/usr/bin/open -a <verifiedBundle> <uri>` 唤起，Windows 以 `<verifiedAlias> --single-argument <uri>` 唤起；若最终 URI 仍超 4096 字符，macOS 回退内置 CLI 或 `open -a <verifiedBundle> <vaultPath>`，Windows 回退直接启动已复验 alias 并传入 `<vaultPath>`；未安装或不支持平台返回 `409 CONFLICT`。
  - Windows 安装探测只检查 `%LOCALAPPDATA%\Microsoft\WindowsApps\OpenAI.Codex_2p2nqsd0c76g0\chatgpt-desktop.exe`。父目录必须为非软链目录；App Execution Alias 只通过 `lstat` + `readlink` 检查，目标必须精确匹配受保护的 `WindowsApps\OpenAI.Codex_<version>__2p2nqsd0c76g0\app\ChatGPT.exe`，绝不对 alias 调用 `stat` 或 `realpath`。启动时将 URI 作为 `--single-argument <uri>` 直接传给已核验 alias，不隐藏 GUI 窗口；超长 URI 回退直接启动已复验的 alias 并传入仓路径。
  - Windows SQLite `cwd` 比对前仅剥离严格匹配本地盘符路径的 `\\?\<drive>:\` 扩展前缀；UNC、设备与 Volume 路径不剥离。满 200 条时精确查询同时匹配普通与扩展前缀仓路径。
- **`workbuddy`**（macOS 与 Windows 探测到应用时声明 `open_vault`、`copy_starter_prompt` 与可选 `supportsNewChat: true`，保持 `capabilities` 枚举向后兼容）：
  - 零联网安装探测：macOS 扫描 `["/Applications/WorkBuddy.app", "~/Applications/WorkBuddy.app"]` 并经 `inspectMacOsAppBundle` 核对精确 `CFBundleIdentifier === "com.tencent.workbuddy.mac"`（非 `/Applications/` 路径唤起前追加离线 `/usr/bin/codesign -dv` 元数据校验）；Windows 扫描 `%LOCALAPPDATA%\Programs\WorkBuddy\WorkBuddy.exe`、`%LOCALAPPDATA%\WorkBuddy\WorkBuddy.exe` 与安全校验后的 `%ProgramFiles%\WorkBuddy\WorkBuddy.exe`（经 `rejectLinks` + `lstat` 普通文件校验，零 `PATH`）；Linux 返回未安装。Windows `cwd` 安全剥离本地 `\\?\<drive>:\` 前缀，并接受正斜杠分隔。
  - 只读续聊匹配：遵循 `WORKBUDDY_HOME` 环境变量（默认 `~/.workbuddy/`），通过 Node 24 `node:sqlite` `{ readOnly: true }` 查询 `workbuddy.db`（主库 ≤ 256 MiB，前置校验 `.db` 及若存在的 `-wal` / `-shm` 非软链普通文件；无应用层写入，WAL 模式下 SQLite 仍可能打开或创建 `-wal`/`-shm` 边车，不可写或锁库时优雅降级）；先按 `updated_at DESC` 有界扫描最近 200 条未删除会话（逐字符原始字节快路径 + 50 次 `lstat` 预算内严格 `(dev, ino)` 判定），满 200 条未命中时以普通盘符、扩展前缀和正斜杠三种精确 `cwd` 值查询 `LIMIT 10` 跳过非法 ID 兜底。
  - 续聊与新建 URI 规则：合法 `sessionId`（`/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/`，绝不暴露至前端 DTO）命中且 `mode !== "new"` 时唤起 `workbuddy://chat/<id>`。未命中时用 `workbuddy://task?action=start`，携带编码的 `cwd`、`prompt=WORKBUDDY_STARTER_PROMPT` 和 `promptAnimation=none`。超过 4096 字符时与显式新建一样，以 `promptContentBlocks=[{"type":"text","text":""}]` 取代 `prompt`。显式新建跳过会话查询。打开时不探测 Skill，不传 `skills` 或技能块。
  - 防劫持与 TOCTOU 收口：经 `new URL(uri)` 严格校验 `workbuddy://` URI（≤ 4096 字符，禁控制字符、双引号、`#` fragment、凭据/端口、未知或重复键，`task` 须含 `action=start`、非空 `cwd` 及非空 `prompt`/`promptContentBlocks`）；查库完成后、紧邻启动器调用前同时复验 `reverifyVaultDirectory` 与应用本体（macOS 复验 bundle 与非 `/Applications/` 离线 `codesign -dv`，Windows 复验可执行文件非软链普通文件）；macOS 经 `/usr/bin/open -a <verifiedBundle> <uri>`、Windows 经 `<verifiedExe> <uri>`（`shell: false`）唤起；未安装或不支持平台返 `409 CONFLICT`。
- **`skill-clients` 与应用接入管理（`integrations.manage`）**：
  - Antigravity 使用一个 `agy` 条目，覆盖独立 Antigravity App 2.0、Gemini.app 内嵌的 Antigravity、Antigravity IDE 与 Antigravity CLI。设置 `AGY_HOME` 时仅使用该目录；否则以官方共享目录 `~/.gemini/config` 为主目录，并把 `~/.gemini/antigravity`、`~/.gemini/antigravity-cli`、`~/.gemini/antigravity-ide` 作为历史目录。任一候选目录存在即检出；主目录或任一历史目录存在合法 `skills/qbase-vault/SKILL.md` 即记为已装。主目录缺少 Skill（例如仅装在历史目录中）或任一已装副本摘要不符时标记 `outdated`，未装过副本的历史目录不参与判定，全部缺失时界面仍提示安装。任一路径含链接时按 `linked_external` 处理，禁止写入和卸载。
  - 安装和更新始终写入主目录（尚不存在时安全创建），历史目录仅在其已存在 `skills/qbase-vault` 时一并同步，绝不向未装过副本的旧目录平白写入，各目标保存独立收据。没有候选目录时，显式指定 `--target agy` 同样写入主目录（有覆盖值时使用覆盖目录）。卸载覆盖主目录与所有已装历史副本，先检查全部目标与收据再逐项复验并移除，仅清理空的 `qbase-vault` 目录。
  - `GET /v1/integrations/status`（零网络只读）遵循先扩后收契约：保留既有 `clients`、`codexApp`、`obsidian` 字段 100% 向后兼容，增量提供可选 `connectors?: ExternalAppConnectorStatus[]`（含 `id`、`kind`、`label`、`detected`、`state`、`capabilities` 及可选 `supportsNewChat` / `supportsUninstallSkill` / `guidance` / `detail`）；仅当客户端已检测到或已安装 Skill 且未命中外部软链时声明 `install_skill`；
  - 健康响应声明 `integrations.skill_update_check` 后可请求 `GET /v1/integrations/status?checkSkillUpdates=1`，也接受值 `true`，其他查询值返回 `400 BAD_REQUEST`。显式检查遵循 §6 的缓存规则，自动检查关闭时仍可由用户发起。按目标轨读取 v2 清单中的 `components.skill`，仅 beta 旧清单缺少该字段时允许校验官网单文件清单。无效引用不得触发回退。
  - 接入状态保留可选 `skillUpdateCheck: { checkedAt, latestVersion, latestSha256 }`，表示上次成功获取的远端参考。普通读取不因缓存到期而联网或退回内置版本。显式请求遇到整份清单获取失败或退避时返回 `500 EXEC_FAILED`，保留上次成功参考。未能确定远端版本时不得据此宣称已是最新。
  - 接入状态顶层与更新报告中的可选 `skillUpdate` 包含目标轨 `channel`、可为空的 `latestVersion`、可选 `minCliVersion` 与 `summary`、总体 `status`、可更新目标名列表 `outdatedClients` 和 `clients`。每个客户端分别给出 `target`、可选 `installedVersion` 和 `status`。不汇总为单个已装版本。旧字段 `outdatedSkills` 保留原有内容差异语义，不能据此判断可写目标。
  - 总体状态依次判断已装 Skill 不兼容 `installed_skill_incompatible`、目标版本需要先更新本地服务 `requires_cli_update`、远端不可用 `unavailable`、有可同步目标 `update_available`。其余情况下，有探测失败、本地改动或无安装记录的副本时为 `unavailable`，否则为 `current`。客户端状态另可为 `not_installed`、`linked`、`local_changes` 或 `unmanaged`。
  - `probeAllDetailed()` 独立隔离连接器异常与超时（默认 3000 ms）。`state: "unknown"` 时，即使缺少客户端详情，也须标记 `skillOwnership: "unavailable"`，客户端更新状态为 `unavailable`。旧字段 `skillInstalled: false` 在此情况下不能证明未安装。其他客户端继续独立探测与更新。
  - `POST /v1/integrations/skills/update-all` 仅供具备 `integrations.skill_bundle.v1` 能力的界面调用。要求已认证的 `read_write` 会话和 JSON 空对象，拒绝额外字段（包括 `target`、`requestId`）。校验会话和排空状态后纳入 `trackWrite`，成功返回前调用 `onIntegrationsChanged()`。响应数据为 `{ results, integrations }`，其中 `integrations` 是重探后的接入状态。
  - `qbase skill update [--target <name> | --all] [--json]` 默认与 `--all` 相同，指定目标时仅处理该助手。与 HTTP 共用版本门禁和更新逻辑。版本不兼容时下载归档前拦截，HTTP 返回 `409 CONFLICT`，CLI 提示先运行 `qbase update`。存在可更新目标时只下载并校验一次 Skill 包，每个助手独立事务，同一助手的多个副本一起提交或回滚。
  - `results` 每项含 `target`、`status`（`updated`、`skipped` 或 `failed`）及可选 `reason`。跳过未安装、已同步、链接、无安装记录、本地改动或无法确认状态的目标，并区分原因。单个客户端冲突或写入失败不阻断其他目标。CLI 的 `--json` 输出 `{ results }`。
  - `POST /v1/integrations/skill/install`（`read_write`，纳入排空追踪）采用严格枚举白名单（仅允许 `codex | claude | agy | pi | dsh | workbuddy`），按三阶段守卫执行：安装前校验目标路径链无软链逃逸 → 写入事务内复验路径、收据及受管文件→ 安装完成后重探最新状态返回。
  - 为兼容已发布的客户端，`api_compat: 1` 响应中的 `capabilities` 仅发送 `open_vault`、`install_skill`、`copy_launch_command`、`copy_starter_prompt`。新版解码器按[能力协商规范](capability-and-compatibility.md)校验扩展标识与列表长度。
  - 连接器通过可选字段 `supportsUninstallSkill?: boolean` 声明卸载支持。仅已安装 Skill 且路径无软链时返回 `true`，其他情况省略。字段缺失或为 `false` 时隐藏卸载按钮。`POST /v1/integrations/skill/uninstall` 使用安装接口相同的目标白名单，成功后刷新托盘缓存并返回最新接入状态。遇到软链返回 `400 BAD_REQUEST`。缺少安装凭据或文件内容已变更时，`SkillLocalChangesError` 映射为 `409 CONFLICT`（按会话兼容级别降级）。
  - `qbase skill uninstall [--target codex|claude|agy|pi|dsh|workbuddy | --dir <skills-dir>] [--force]` 按安装记录删除指定目录下的受管 Skill 文件和安装凭据，保留用户文件，仅清理空目录。文件不存在时仍清理残留凭据。仅 CLI 允许通过 `--force` 跳过内容校验，仍拒绝软链。

### 8.3 外部应用私有行为依赖与降级契约（Vendor-Private Assumptions）

本节记录各外部应用集成对厂商私有文件结构与私有 URL Scheme 的只读假设（最近实机核验日期：**2026-12-26**）。私有适配隔离在各 App connector 内；Codex、WorkBuddy 与 Obsidian 分别由同名模块负责应用编排，平台实现分别隔离在 `*-darwin.ts`、`*-win32.ts` 与 `obsidian-linux.ts`。内部存储路径、表结构或会话 ID 不得泄漏到 `@qbase/core` 或前端 DTO。

| 应用与核验版本 | 依赖的本地文件 / SQLite 字段 | 私有 URL Scheme 与参数 | 厂商改动时的可观测失效信号 | 自动降级路径 | 代码隔离位置 |
|---|---|---|---|---|---|
| **Obsidian**（跨平台通用稳定版，2026-12-22 核验；Windows 10 `1.16.2`，2026-12-26 实机核验） | `obsidian.json`（上限 2 MiB、512 条），读取 `vaults.<id>.path` 匹配规范仓根（绝不向前端暴露 `vaultId`） | `obsidian://open?vault=<vaultId>`（`vaultId` 仅允许 `/^[A-Za-z0-9_-]{1,128}$/`） | 配置缺失、格式变更或仓未登记时，状态为 `installed_unregistered` / `not_installed`；新装尚未首次启动时系统尚未注册 URL 协议 | 默认只读。仅显式 POST `/v1/vaults/:vk/obsidian/register` 且 Obsidian 未运行时可原子更新配置。Windows 标准路径存在已验证 `Obsidian.exe` 时直接启动并传 URI；否则回退 `rundll32.exe` URL handler | `packages/runtime-node/src/integrations/connectors/obsidian.ts`、`packages/runtime-node/src/integrations/connectors/obsidian-darwin.ts`、`packages/runtime-node/src/integrations/connectors/obsidian-linux.ts`、`packages/runtime-node/src/integrations/connectors/obsidian-win32.ts` |
| **Codex Desktop**（ChatGPT.app `26.1215.61830` build `46709`，2026-12-22 macOS 实机核验；Windows 10 `OpenAI.Codex` `26.1215.9514.0`，2026-12-26 实机核验） | `$CODEX_HOME/state_<N>.sqlite`（默认 `~/.codex/`，取最大版本号 `N`，主库 ≤ 256 MiB；`node:sqlite { readOnly: true }` 无应用层写入，但 WAL 模式下仍可能打开/创建 `-wal`/`-shm` 边车，故前置拒绝软链/非普通边车）；只读查 `threads(id, cwd, archived, updated_at)` 中 `archived = 0` 行，Windows `cwd` 安全剥离本地盘符 `\\?\` 前缀，拉起前同时复验仓目录 `dev`/`ino` 与应用本体 | 续聊：`codex://threads/<id>`；空白新建：`codex://new?path=<vaultRoot>`；首次引导：`codex://new?path=<vaultRoot>&prompt=<starter>`（上限 4096 字符，禁 `#`/重复键；macOS 经 `open -a <verifiedBundle>`，Windows MSIX alias 经 `--single-argument <uri>` 防劫持） | `state_<N>.sqlite` 缺表/改列/加锁、URI 超长或应用调整 scheme 路由时，查库返回 `null` 或应用打开空白新窗而非目标线程 | 查库失败或不可写 WAL 目录自动降级为 `codex://new?path=...`；首次带文案超 4096 字符自动省略 `prompt`；最终 URI 仍超 4096 字符回退内置 CLI / 应用启动器传入仓路径 | `packages/runtime-node/src/integrations/connectors/codex.ts`、`codex-darwin.ts`、`codex-win32.ts` |
| **WorkBuddy Desktop**（macOS `5.13.2`，2026-12-22 实机核验；Windows 10 `5.13.1`，2026-12-26 实机核验） | `$WORKBUDDY_HOME/workbuddy.db`（≤256 MiB，`node:sqlite { readOnly: true }`，前置拒软链/非普通 `-wal`/`-shm`）；查未删除 `sessions(id,cwd,updated_at,deleted_at)`，最近 200 条逐字符快路径与 `dev`/`ino` 校验；Windows `cwd` 兼容正斜杠，超出窗口后精确查询普通盘符、扩展前缀与正斜杠三种路径 | 续聊 `workbuddy://chat/<id>`，首次仅预填引导词，新建用空文本块绑定目录 | 查库失败时视为无匹配会话，应用可能忽略目录 | 超过 4096 字符改用空文本块，仍超限则拒绝启动。保留复制提示词入口 | `packages/runtime-node/src/integrations/connectors/workbuddy.ts`、`packages/runtime-node/src/integrations/connectors/workbuddy-darwin.ts`、`packages/runtime-node/src/integrations/connectors/workbuddy-win32.ts` |

### 8.4 Skill 安装与恢复

归档、引用与官网快照遵循[分发规范](distribution-and-update.md) §3。CLI 与 HTTP 共用以下规则。

- 客户端按安装收据所在通道读取合法 v2 清单。仅 beta 缺少 Skill 字段时可用官网单文件。其他通道缺失、网络错误、清单或引用非法均不可用。共享投影隔离引用错误，本地服务和桌面更新仍可独立检查。
- 切轨预览不授权安装。以正式安装收据中的同轨严格版本核对最低版本，源码构建无正式版本，仅可使用兼容的官网入口。暂不确认任何必需能力。未满足条件报告 requires_cli_update，已安装包因本地服务回滚不兼容时报告 installed_skill_incompatible。同轨拒绝降级及同版本换包，切轨完成后可重新对齐。
- `archive.ts` 的 skill 策略流式解压至临时目录，执行分发规范 §3.2 的路径、类型、权限与大小限制。核对归档、原始清单、入口及逐文件摘要与大小，文件集合必须完全匹配。内部清单不安装。
- 每目录沿用 `<DATA_HOME>/skills/` 下以 `SKILL.md` 完整路径 SHA-256 命名的收据。旧纯摘要只证明匹配的入口。升级后仅写 schema_version 为 2 的 JSON，记录 name、channel、skill_version、manifest_sha256、entry_sha256、files 及最低版本。官网单文件使用合成清单。损坏收据拒写，降级到 beta.3 时应先用新客户端卸载。缺失文件可修复，入口缺失仍按清单清理。CLI 强制卸载仅允许处理已有收据登记的普通文件。
- 下载校验后按去重排序的目标取得跨进程锁，预检全部副本才写入。事务日志保存新旧收据、文件备份与预期摘要。失败逆序回滚，中断后下次操作先恢复。仅删除旧收据登记且新版不含的文件。恢复遇到未知内容或链接时保留日志并停止。
- 旧收据中的普通文件可以升级为目录，受管子树也可收为普通文件。收为文件前逐层核对目录项，遇到未登记内容或链接即停止。日志区分文件、目录和缺失状态，正向执行和恢复都先从深到浅移除旧项，再从浅到深建立目标。只移除空目录。暂存文件放在副本根目录，恢复时按日志身份与内容摘要核对。

## 9. 子进程派发节制与 Windows 兼容性边界

Windows 未签名桌面常驻进程若高频派生隐藏 `git.exe`，会放大 `CreateProcessW` 与 MinGW 启动延迟，也可能触发 Defender 实时扫描尖峰及安全软件启发式敏感。节制派生不得削弱仓库安全检查、Git 配置白名单或数据新鲜度。

- 所有 Git 子进程继续使用隐藏窗口启动；配置校验仍由真实 `git config --file ... --no-includes --null --name-only --list` 完成，不以手写解析器替代。
- Windows 子进程按界面类型区分：CUI 控制台工具（如 `git.exe`、`node.exe`、`powershell.exe`、`tasklist.exe`）必须使用 `windowsHide: true`（对应 `CREATE_NO_WINDOW`）；GUI 应用启动器（如 `explorer.exe`、`rundll32.exe`、`qbase.exe` 与外部桌面应用）禁止传 `windowsHide: true`（对应 `SW_HIDE`，会隐藏 GUI 窗口）。`architecture-boundaries.test.ts` 双向检查 CUI 必隐藏、GUI 豁免必不隐藏，并将豁免文件限制在 GUI 启动白名单。
- Windows 面向用户的展示路径保留原生盘符路径（例如 `C:\Users\...`），不使用 POSIX `~` 缩写；Unix 展示路径可将用户主目录折叠为 `~`。
- `.git/config` 先经 `lstat` 确认普通文件。不超过 64 KiB 时按原始字节 SHA-256 命中进程内有界白名单缓存；更大的合法普通文件跳过缓存并照常交给真实 Git 校验。未命中执行 Git 校验；仅当校验后再次读取的字节哈希未变且校验通过时缓存。仓库每次仍检查目录、存储树、禁用元数据文件及 config 文件类型。
- HEAD、loose ref 与 `packed-refs` 可由只读 Node 解析器在有界读取及拒绝软链条件下解析。无法确定时回退 Git 命令；空仓、reftable、超限和不支持的布局不得复用陈旧结果。
- Summary、快照列表和 bare mirror 统计按规范 Git 目录、当前 commit SHA 与 `objects/` 分桶存储指纹复用只读 DAG 结果。指纹记录 loose object 分桶目录 inode、mtime、ctime 与文件数，记录 `pack/`、`info/` 下有限数量文件的路径与 inode、大小、mtime、ctime，并单独记录 HEAD 对象元数据；这样避免逐个检查所有 loose object，同时让对象删除及 HEAD 对象覆写使缓存失效。遍历拒绝软链及特殊文件并受条目数限制；未知布局或超限时跳过缓存并运行真实 Git。存在 `.git/shallow`、`info/grafts`、非空或异常的 `refs/replace/`，或 `packed-refs` 含 replace ref / 超过读取上限时，也跳过 DAG 缓存。查缓存前必须先完成仓库安全检查，缓存有界且结果不得由调用方修改。
- 首次 SSE `ready` 仍执行后台全量对账，以覆盖 bootstrap 到建连期间的外部变更；只读 DAG 按 commit SHA 复用后，HEAD 未变时该轮至多派生一次 `git status`。窗口 `focus` 全量刷新以四秒冷却窗合并，SSE 唤醒活跃度检查不受影响。
- 受管更新离线自检优先通过单进程 `--self-test --probe-vault <dir>` 执行，将 Windows 增量更新中 `testRelease()` 串行派生的 `node.exe` 从 5 次收敛为 1 次；旧版 CLI 保留原 5 步探针回退，单项探针参数继续兼容。
- 受管 Node 与 Git 按 SHA-256 存入不可变共享运行时，跨 release 复用已核验目录，避免 Windows 更新反复解压和 Defender 重扫大体积归档。运行时目录通过原子 staging 发布，生命周期由 release 收据引用约束。

### 9.1 Windows 子进程 CUI / GUI 兼容矩阵

| 类型 | 目标进程 | Windows 启动要求 | 归属位置 | 说明 |
|---|---|---|---|---|
| CUI（控制台/后台） | `git.exe` | `windowsHide: true` / `CREATE_NO_WINDOW` | `runtime-node/src/vault/git.ts`、`shell-tauri/src/bootstrap/mod.rs` | 仓库读取、提交、镜像与受管运行时探针 |
| CUI（控制台/后台） | `node.exe` | `windowsHide: true` / `CREATE_NO_WINDOW` | `runtime-node/src/runtime/daemon.ts`、`distribution/distribution.ts`、`shell-tauri/src/bootstrap/mod.rs` | 后台 Daemon、发布验证与受管探针 |
| CUI（控制台/后台） | `qbase.cmd` | `CREATE_NO_WINDOW` | `shell-tauri/src/platform/paths.rs` | 桌面壳经受管入口启动本地服务 |
| CUI（控制台/后台） | `powershell.exe` | `windowsHide: true` / `CREATE_NO_WINDOW` | `runtime-node` 冷路径（`ipc-security.ts`、`install-lock.ts`、`managed-launcher.ts`、`windows-archive.ts`、`gui-native.ts`）与 `shell-tauri/src/bootstrap/user_path.rs` | 仅限启动或安装/更新/卸载冷路径；桌面壳常驻热路径禁派脚本（见 `desktop-shell.md` §2.1） |
| CUI（控制台/后台） | `tasklist.exe` | `windowsHide: true` | `runtime-node/src/integrations/connectors/obsidian-win32.ts` | 显式一键登记前探测 Obsidian 进程状态 |
| GUI（图形应用启动器） | `explorer.exe` | 禁 `windowsHide: true`（`windows-hide-exempt`）；`/select,"<path>"` 走 `windowsVerbatimArguments: true` | `runtime-node/src/integrations/connectors/primitives.ts`、`vault/backup.ts` | 打开或选中知识库、备份与日志目录 |
| GUI（图形应用启动器） | `rundll32.exe` | 禁 `windowsHide: true`（`windows-hide-exempt`） | `runtime-node/src/cli.ts`、`integrations/connectors/primitives.ts`、`integrations/connectors/obsidian-win32.ts` | `url.dll,FileProtocolHandler` 打开浏览器或在无标准 Obsidian 安装路径时回退打开 URI |
| GUI（图形应用启动器） | `qbase.exe` | 禁 `windowsHide: true`（`windows-hide-exempt`） | `runtime-node/src/distribution/gui.ts` | 升级或恢复后拉起桌面客户端 |
| GUI（图形应用启动器） | 外部桌面应用本体 | 禁 `windowsHide: true`（`windows-hide-exempt`） | `runtime-node/src/integrations/connectors/primitives.ts`、`integrations/connectors/workbuddy-win32.ts`、`integrations/connectors/obsidian-win32.ts` | 拉起 WorkBuddy、Obsidian、Codex 等桌面客户端；Codex MSIX alias 直接接收 `--single-argument <uri>` |
| GUI（图形应用启动器） | 默认浏览器 | OS `ShellExecuteW`（`open::that_detached`） | `shell-tauri/src/shell/windows.rs` | 从桌面壳打开浏览器工作台 |

新增任何 Windows 子进程，必须先按目标子系统归类为 CUI 或 GUI，并更新本矩阵与 `architecture-boundaries.test.ts` 双向守卫。

### 9.2 Windows 外部 GUI 拉起与前台锁交接

前台桌面壳通过 HTTP 或 IPC 请求后台本地服务拉起外部 GUI 时，Windows Foreground Lock 可能阻止后台进程启动的窗口取得前台焦点。窗口原语 `yield_foreground` 用于由受信任且当前聚焦的桌面窗口，将后续前台切换许可交给外部进程。

- `yield_foreground` 只接收空对象 `{}`，经主窗口或设置窗口信任门禁及 `window.is_focused()` 校验。窗口未聚焦时返回成功且不调用系统 API。
- Windows 上调用 Win32 `AllowSetForegroundWindow(ASFW_ANY)`；非 Windows 平台为空操作。
- 托盘快捷动作 `tray.action` 在发往本地服务前，也须由桌面壳在 Windows 上交出前台锁。
- UI 在以下外部 GUI HTTP 请求前以 best-effort 方式调用 `yield_foreground({})`：`openVault`、`openBackupDir`、`openLogs`，以及 `registerObsidianVault` 中 `options.open !== false` 的调用。旧版桌面壳不支持该命令或拒绝调用时静默降级，外部打开请求继续执行；`options.open === false` 时不调用。
