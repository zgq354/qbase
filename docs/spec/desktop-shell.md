# qbase 薄桌面托盘壳、窗口会话与自启保活（Spec）

- **Status**: Active（2026-12-22 拆出独立维护）
- **Applies To**: `packages/shell-tauri/**`、`packages/ui/**`（宿主能力注入与窗口表面边界）
- **Related**: [能力协商与跨版本兼容](capability-and-compatibility.md)（跨层演进规则）、[protocol-v0.md](protocol-v0.md)（协议总览）、[runtime-and-ipc.md](runtime-and-ipc.md)（本地运行态与 IPC/HTTP）、[distribution-and-update.md](distribution-and-update.md)（分发、换壳与自更新）、[ui-principles.md](ui-principles.md)（UI 原则）

本规范定义 `qbase` 薄 Tauri v2 桌面托盘壳（`qbase gui (experimental)`）的职责边界、窄 OS 宿主胶水 ACL、窗口与纯内存会话管理、安全退出、跨平台开机自启、后台礼让保活及壳侧偏斜兼容契约。

---

## 1. 薄托盘壳边界与窄 OS 宿主 ACL

- Tauri v2 托盘壳不打包 Node、Git 或业务前端，不提供任何仓库业务 `tauri::command`。
- 所有 OS 宿主胶水命令必须同时受显式 Tauri v2 Capability ACL 与 Rust 侧运行时窗口信任门禁约束，且绝不暴露至 Loopback HTTP：

| 窗口槽位 | Capability Identifier / 门禁 | 允许命令 | 作用域与撤销条件 |
|---|---|---|---|
| `settings-*` | `settings-lifecycle` + `SettingsTrust` | `get_cli_launcher_status`、`ensure_cli_launcher`、`run_service_action` | 仅限活跃设置窗的精确回环地址，入队与执行前均复核授权 |
| `settings-*` | `settings-autostart` + Rust 活跃设置窗门禁 | `get_autostart_status`、`set_autostart_enabled` | 仅限 `http://127.0.0.1:*/*`，精确匹配活跃会话 origin 与请求体字段；会话过期或排空时立即撤销 |
| `main-*` | `main-directory-picker` + `MainTrust` 代次门禁 | `pick_vault_directory` | 打开对话框前后双重校验活跃代次、标签、会话 origin 与空请求体 `{}`；仅返回规范化目录路径或取消，不执行仓库业务逻辑，经 `host_capabilities.directory_picker` 先扩后收暴露 |
| `install` | `install-bootstrap`（仅本地安装页） | `bootstrap_managed_core` | 仅接受 `channel`；安装页清晰标注各通道差异，校验 v2 组件与 UI 后提交内部入口并自动配置命令行，外部冲突不阻断内部安装 |
| `install`、`aux` | 独立本地 `aux-window-sizing` | `set_window_content_size` | 仅调整调用窗口自身的内容尺寸。安装页权限不向其他辅助页传递。 |

### 1.1 窗口内容尺寸

- 唯一参数为 `request: { width?: number, height?: number }`，至少提供一个有限正数，拒绝未知字段。返回 `{ width, height, clamped }`，尺寸均为逻辑像素的窗口内尺寸。任一请求值受限或被忽略而与目标值不同，`clamped` 为真。调用方不能指定窗口、位置、路径或 URL。
- `WindowSizingPolicy` 按标签和当前页面精确匹配。只认 `tauri://localhost` 与 `http://tauri.localhost`，拒绝查询及片段。`install` 只认 `/install.html`，`aux` 只认 `/wait.html`、`/retry.html`、`/upgrade.html`。标签复用时按独立实例序号过滤旧窗口事件。
- 两项策略均只允许高度，范围为 200–760。当前逻辑内宽按窗口缩放因子从物理内宽换算，忽略请求宽度。外高不能超过当前显示器逻辑工作区高度的 85%，可获取窗口位置时还需限制在窗口顶边至工作区底边的剩余空间内。扣除窗框高度后得到内高上限，小屏上限优先。窗口管理器应用尺寸时保留原位置。
- 新增宿主窗口须显式声明能力、精确页面信任条件、允许维度及上下限。主窗、设置页和生产 `HostBridge` 未接入此命令。

### 1.2 设置窗口维护

- 仅为现代设置窗注入 `host_capabilities.cli_launcher` 和 `host_capabilities.service_lifecycle`。浏览器、旧版授权和未声明能力的宿主隐藏相应控件，直接提供更新命令复制。支持更新时将命令折叠。
- 查询与补齐只接受 `{}`，均返回 `{ supported: true, state, path, in_path?, reason? }`。状态为 `enabled`、`disabled` 或 `conflict`。窗口重新获焦时刷新，仅缺失时可补齐，冲突时显示路径并保留外部文件。入口归属见[分发规范 §8.3](distribution-and-update.md#83-首装守卫与显式卸载)。
- 鉴权知识库列表可返回登记路径 `path`，异常库同样展示。鉴权应用接入状态可返回 `cliLauncherState`，桌面主窗仅在缺失或冲突时提示跳转设置。两项缺省均不显示，主窗不增加维护权限。运行状态只展示进程、宿主模式和 Release ID，关于按组件展示版本和更新结果，通道只标一次。命令行折叠区独立置于主行下方。
- 服务操作只接受 `{ request: { action } }`。各层拒绝未知字段、显式空值、数组和类型错误。路径、参数和通道由宿主或已安装程序确定。所有维护命令均不提供仓库业务能力。
- 变更入队时绑定设置窗标签、来源与签发实例，执行前复核活跃槽位和当前服务会话。工作线程串行处理请求。`restart`、`repair`、`uninstall` 拒绝外来或无法确认的服务，撤销窗口授权和会话后按实例请求排空，确认进程退出。重启使用已验证的内部入口，按最新代次恢复仍在屏的窗口。显式关闭的窗口保持关闭，无法恢复会话的窗口销毁。重启只刷新服务状态，不发起更新检查。修复和卸载须先确认，关闭业务窗后仅打开本地 `install.html`，由原安装流程负责校验、发布、重试与重新连接。
- `update_core` 通过内部入口执行固定参数 `update`，完成后重连活跃窗口。重建的设置窗可从一次性内存授权的 `service_result` 得知 `restart`、`update_core` 或 `failed`。`update_gui` 经用户确认后独立启动 `gui update`，保留工作线程响应 `quit_for_update`。两者均先检查更新互斥，再释放预检锁交由原更新器取锁并执行事务。后台线程等待子进程并将完成事件送回工作线程。等待期间拒绝并发维护，继续处理关窗和退出。回滚更换实例时，失败提示保留至新设置窗取得授权并显示。

---

## 2. 受管服务定位与进程归属

- 桌面壳通过固定路径、完整入口模板与非软链检查定位受管本地服务入口，按「当前用户 + 规范化数据根」独立推导 IPC 端点。
- 通信前校验私有运行态目录、元数据文件及 Windows 命名管道 ACL，并以规范化安装根的 SHA-256 前 **12** 位十六进制值核对 `install_id`（安装身份定义见 [distribution-and-update.md](distribution-and-update.md) §1）。
- 仅在实例锁内确认本地服务缺失或已死亡后才允许启动；身份不明、排空中或归属其他安装的实例不得接管。

---

## 3. 单实例托盘、声明式快捷菜单、命名业务窗与纯内存会话

- **托盘与双窗口拓扑**：单实例托盘在零窗口时常驻，常规最多管理 `main` 与 `settings` 两扇命名业务窗（外加低频 `aux` 引导/等待窗）；macOS 仅在全部窗口关闭时切回 `Accessory`。
- **声明式托盘菜单与壳侧零业务逻辑**：
  - 托盘壳不解析 `registry.yaml`，不感知外部应用或仓库路径；仅在本地服务 `health.capabilities` 同时声明 `tray.menu` 与 `tray.action` 时，经私有 IPC（0 TCP 端口，不提前触发 `http.ensure`）异步拉取声明式菜单树，并在点击动态项时将不透明 `action_id` 盲透传回本地服务执行；
  - 纵深护栏强制限制最大嵌套深度 **3**、总节点上限 **256**（与本地服务整仓预算对齐）、单标签最长 **120** 字符（剔除 ASCII 控制字符 `\x00-\x1f` 与 `\x7f`，空标签跳过，`enabled` 仅接受布尔或缺失），折叠首尾与连续分隔线，并在 Windows/Linux 渲染层将 `&` 转义为 `&&` 防助记键误解析；
  - 常规模式下，托盘壳固定首项为 `打开 qbase`。动态知识库区非空时紧随其后，区块前后各放一条分隔线。动态区为空或旧版服务不支持时省略整个区块和两条分隔线。底部依次为 `设置…`、仅开发态的 `在浏览器中打开`、`服务 · <status>`、`退出`。固定项由壳独占，动态动作按单调渲染代次分配独立壳内前缀 `dyn:<gen>:<idx>` 并保留最近 2 代映射表隔离，免疫内置 ID 碰撞与晚到旧点击误路由；
  - 后台异步差量刷新与无锁安全：在启动确认运行、开窗呈现后、关窗、快捷动作执行完成及约 15 秒低频巡检时按 `revision` 差量重建菜单。主窗口失焦、指针进入或点击托盘时也通过私有 IPC 请求刷新，距上次刷新不足 1 秒或处于升级指引模式时跳过。这些刷新不触发 `http.ensure`（绝不持互斥锁调用同步 Tauri API，且仅在主线程 `set_menu` 成功且未被更新序号覆盖时提交 `installed_revision`），严格遵守 §6 两类强制礼让（更新中不探测、用户显式停服后永不复活）；除版本不兼容外，动作失败仅更新托盘状态提示，不强行弹主窗口；连接旧版服务或服务停止/排空时静默回退纯底座菜单，零报错。
- **会话协商与单次注入**：打开窗口前校验 v1 健康响应与运行记录，向未排空的本安装实例按 `api_compat: 1` 和 `max_scope` 为每扇窗口协商独立内存会话。凭证连同只读 `surface`（`"main"` / `"settings"`）、`gui_update` 与可选 `host_capabilities`（遵循先扩后收契约，新 UI 探测能力后再调用壳侧命令以兼容旧壳）只在已验证的 `http://127.0.0.1:<port>/` 顶层文档初始化时交给已核验页面，禁止二次导航。
- **新建窗口拦截**：`main` 窗口的 `on_new_window` 仅精确拦截同源 `/#surface=settings` 以打开独立设置窗，并始终拒绝新建 WebView。
- **纯内存凭据隔离（权威边界）**：桌面壳严格维持纯内存会话，绝不将会话凭据读写进 `localStorage`（也不挂接浏览器 `storage` 会话联动监听），不影响外观主题等非敏感 UI 偏好。
- **关窗注销与重连取消**：
  - 关窗立即销毁对应 WebView；注销前桌面壳额外复核绑定实例的健康与归属，确认后经私有 IPC `http.revoke_session` 注销该窗会话（IPC 侧校验见 [runtime-and-ipc.md](runtime-and-ipc.md) §2），无法确认归属时仅丢弃本地凭据、不向未核验端点发送注销请求；
  - 会话失效、实例变化、排空或原地址失联时，页面侧原地进入非破坏性只读提示态（前端表现见 [ui-principles.md](ui-principles.md) §5），桌面壳按有界重连机制恢复新会话与窗口几何；
  - 任意关窗与退出立即取消待完成的重连，且不丢弃已入队的其他窗口关闭事件。

### 版本不兼容终态 `UpgradeRequired`

- 仅现代授权的主窗口（`main`）可将 `http.issue_session` 返回的 `shell_hint` 注入 `window.qbaseSession`。仅接受 `welcome`（预载引导模块）和 `workspace`（预载当前路由模块）。缺失、未知值、设置窗口和旧版字符串授权均省略该字段。实际界面由认证读取结果决定。
- 先核验 `daemon.json` 的端点和安装归属。若 `ipc_protocol_version` 超出支持区间，立即停止，不发送 `health`。健康检查发现版本不符，或 `health`、`http.issue_session`、`http.issue_ticket`、`tray.menu`、`tray.action` 返回 `UPGRADE_REQUIRED` 时也进入此终态。失败帧同时携带 `code` 与非空字符串 `error`，接收方按错误码判断。
- 工作线程立即取消连接尝试，清除保活重试时限，撤销窗口授权并销毁 `main` 和 `settings`。业务请求遭拒时，后台复核会话签发实例，仅在核验通过后发送注销请求。发现阶段协议不兼容时不向对端发送会话凭据。终态暂停业务 IPC、监视重连与自动拉起。仅在用户主动选择「重新连接」时退出终态并重新核验。
- 清空两代动态动作，使尚未提交的菜单刷新失效。菜单按模式和修订号共同去重。升级菜单仅含禁用状态行「版本不兼容，需升级」、「查看升级指引」和「仅退出桌面端」。
- 前台打开或已有窗口时，辅助窗直接加载随包的 `pages/upgrade.html`，替换 `wait.html`。页面无需网络或 HTTP 会话，说明本地文件不受影响，并提供重新安装、官网下载与主动重连，命令行更新说明默认折叠。后台静默启动维持零窗口，已排队的前台打开请求仍显示指引。连接尝试结束时清除残留的等待窗。
- 控制通道保持可用。`status` 使用已核验的缓存实例信息，终态下返回空实例。`quit_for_update` 取消当前尝试。任何已退场会话的注销尚未确认时，返回 `session_revoked: false` 并保留桌面端。控制请求超时后工作线程继续处理事件。

---

## 4. 安全退出（托盘 Quit）

- 若协议不兼容导致无法安全协商停服，或已进入 `UpgradeRequired`，允许立即仅退出桌面端，保留本地服务，严禁强杀未核验进程。
- 常规模式执行 Quit 时先注销全部活跃窗口会话，再重新确认本地服务归属，并以 `expectedInstanceId` 请求排空。
- 收到 `drained: true` 后仍须确认对应进程已真实退出。
- 未能完成排空时保留托盘并提示稍后重试，**不强杀、不自动重启**；归属其他安装的本地服务保持运行不受影响。

---

## 5. 跨平台开机自启

| 平台 | 实现机制 | 静默启动与旧版清理 |
|---|---|---|
| macOS | 原生 `ServiceManagement.framework` `SMAppService.mainApp`（macOS 13+）登记、查询与注销，状态查询可如实返回已启用或待批准（`pending_approval`）的既有登录项 | 登录项拉起时在主线程经 `NSAppleEventManager` 检测 `kAEOpenApplication` + `keyAELaunchedAsLogInItem`（`'lgit'`）进入 0 窗口静默托盘模式；保留只读校验的旧版 `~/Library/LaunchAgents/me.zgq.qbase.tray.plist` 探测以保证升级可见与可关闭；开启时先确认 `SMAppService` 生效后再清理旧 plist，全程使用 `openat(O_DIRECTORY \| O_NOFOLLOW)`、`fstatat(AT_SYMLINK_NOFOLLOW)` 与 `unlinkat` 防 TOCTOU 竞态 |
| Windows | 写入 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`（携带 `--background`，关闭时彻底移除） | 校验完整命令行 ≤ **260** UTF-16 字符且参数间须有空白分隔符，无需 UAC |
| Linux | 暂不支持，返回 `{ supported: false, enabled: false }` | — |

- **路径资格守卫**：开启与状态核验前均拒绝位于废纸篓、macOS AppTranslocation、**全部 `/Volumes/` 路径**以及包含任何控制字符的可执行路径。

---

## 6. 后台静默启动与礼让保活

- **0 端口冷启动**：经 `--background` 或 macOS 登录项静默启动时，若受管本地服务已就绪则以 0 TCP 端口拉起本地服务（不提前触发 `http.ensure`）；若未安装则静默驻留托盘不弹出安装窗；若启动时正遇更新则记录待启动意图（`pending_boot`），待更新结束后自动补拉。
- **指数退避与熔断**：后台保活采用低频巡检与指数退避重试，3 次重试间隔依次为 **5s → 15s → 45s**，全部失败后触发熔断；仅在连续稳定运行满 **30s** 或用户显式点击打开/重连后重置失败计数。
- **两类强制礼让**：
  1. **更新与排空礼让**：在调用 `daemon::probe()` 前，先检查 `update.lock.sqlite` 占用及 `update-state.json` / `gui-update-state.json` 非终态，命中即静默退避且不计失败；在 `daemon::probe()` 返回后识别到 `draining: true` 时同样静默退避且不计失败；
  2. **显式停服礼让**：检测到 `Running → Absent`（用户显式执行 `qbase daemon stop`）时，无论是后台保活还是已开窗口的自动重连均**永不复活**，直至用户显式打开或外部再次拉起并被观测为 `Running` 后重新布防崩溃保活。

---

## 7. 壳侧偏斜兼容与 `gui_update` 缓存失效

- **协议区间与 UI 能力字段组合核验**：桌面壳在发现记录或 `health` 返回的 `ipc_protocol_version` 超出支持区间时 Fail-Closed 并给出明确升级指引，不依据通道名或 `semver` 猜测功能；壳侧对 `ui_mode`、`ui_version`、`api_compat`、`max_scope` 等 UI 能力字段执行组合核验，全部缺失时平滑回退兼容旧版只读注入。
- **`gui_update` 缓存绑定与失效**：壳侧后台刷新缓存的 `gui_update` 提示必须匹配当前本地服务的 `(channel, release_id)`；发生 `(channel, release_id)` 失配、冷启动尚未刷新、缺少受管启动器，或网络、超时、清单与版本解析失败时统一归为 `unavailable`。
- **通道未发布与切轨兼容**：目标通道 v2 清单未发布本平台桌面壳时的 `not_published_on_channel` 判定与切轨保留桌面壳策略由 [distribution-and-update.md](distribution-and-update.md) §6 持有；设置界面据此以中性信息横幅展示兼容模式说明。
- **桌面端安装与修复**：无受管本地服务时拉起本地 `install` 窗口。首装与修复共用 §1 的 `install-bootstrap` ACL，默认选择 preview，自动配置命令行，跳过外部占用路径。按分发规范先取 `preview.install.lock` 再取 SQLite 更新锁，避让未结束的更新。新版本独立落盘并通过 UI 校验后才发布。缺失的内部入口可补建，已有入口须完整匹配受管模板，迁移标记须符合既有格式。内部入口拒绝链接及不明文件。逐文件原子替换，失败在锁内回滚，保留旧版本，不清理知识库、备份、注册表或 Skill。安装不强停旧进程。
- **本地辅助窗口**：安装、等待、重试、升级窗口首帧内尺寸分别为 520×332、520×252、520×398、520×441。四边固定留白 20px，卡片最大宽度 520px，水平居中、顶部锚定。`ResizeObserver` 首次加载及内容变化时将卡片高度与上下留白相加并向上取整，按 §1.1 请求调整高度，相同高度不重复请求。高度受限或宿主不可用时允许页面滚动。页面跟随系统配色，尊重减少动态效果设置。默认拒绝资源、嵌套、对象、基础 URL 与表单提交，只允许本地样式、本地脚本和必要的本地 IPC 连接。
- **恢复动作**：仅通过当前辅助窗口的导航拦截分发，精确匹配 `tauri://localhost` 或 `http://tauri.localhost` 与固定路径，拒绝查询和片段。重试、升级页可请求 `/install.html`，由宿主另建授权安装窗口。仅升级页可请求 `/website.html`，由系统浏览器打开固定的 `https://qbase.zgq.me/`。重试、升级页和安装完成页可请求 `/wait.html`，走主窗口的完整探测流程与等待延迟。切换到安装页不会解除版本不兼容终态，点击「打开 qbase」属于主动重连。恢复动作不依赖尺寸命令，外部目标由宿主固定。
