# qbase 薄桌面壳、窗口会话与自启保活（Spec）

- **Status**: Active（2026-12-22 拆出独立维护）
- **Applies To**: `packages/shell-tauri/**`、`packages/ui/**`（宿主能力注入与窗口表面边界）
- **Related**: [能力协商与跨版本兼容](capability-and-compatibility.md)（跨层演进规则）、[protocol-v0.md](protocol-v0.md)（协议总览）、[runtime-and-ipc.md](runtime-and-ipc.md)（本地运行态与 IPC/HTTP）、[distribution-and-update.md](distribution-and-update.md)（分发、换壳与自更新）、[ui-principles.md](ui-principles.md)（UI 原则）

本规范定义 `qbase` 薄 Tauri v2 桌面壳（`qbase gui`）的职责边界、窄 OS 宿主胶水 ACL、窗口与纯内存会话管理、安全退出、跨平台开机自启、后台礼让保活及壳侧偏斜兼容契约。

桌面应用标识统一为 `me.zgq.app.qbase`，Rust 包与可执行文件名为 `qbase`。Windows NSIS 默认安装到 `%LOCALAPPDATA%\Programs\qbase\`，受管 CLI 位于其 `managed\` 子目录；运行数据仍位于 `%LOCALAPPDATA%\qbase\`。macOS 包标识为 `me.zgq.app.qbase`，可执行文件为 `Contents/MacOS/qbase`。历史 LaunchAgent `me.zgq.qbase.tray` 仅用于旧登录项迁移探测，见 §6。

---

## 1. 薄桌面壳边界与窄 OS 宿主 ACL

- Tauri v2 桌面壳不打包 Node、Git 或业务前端，不提供任何仓库业务 `tauri::command`。
- 所有 OS 宿主胶水命令必须同时受显式 Tauri v2 Capability ACL 与 Rust 侧运行时窗口信任门禁约束，且绝不暴露至 Loopback HTTP：

| 窗口槽位 | Capability Identifier / 门禁 | 允许命令 | 作用域与撤销条件 |
|---|---|---|---|
| `settings-*` | `settings-lifecycle` + `SettingsTrust` | `get_cli_launcher_status`、`ensure_cli_launcher`、`run_service_action` | 仅限活跃设置窗的精确回环地址，入队与执行前均复核授权 |
| `settings-*` | `settings-autostart` + Rust 活跃设置窗门禁 | `get_autostart_status`、`set_autostart_enabled` | 仅限 `http://127.0.0.1:*/*`，精确匹配活跃会话 origin 与请求体字段；会话过期或排空时立即撤销 |
| `main-*` | `main-directory-picker` + `MainTrust` 代次门禁 | `pick_vault_directory` | 打开对话框前后双重校验活跃代次、标签、会话 origin 与空请求体 `{}`；仅返回规范化目录路径或取消，不执行仓库业务逻辑，经 `host_capabilities.directory_picker` 先扩后收暴露 |
| `main-*`、`settings-*` | `window-theme` + 活跃窗口信任门禁 | `set_window_theme` | 仅接受 `{ "theme": "system" | "light" | "dark" }`，同步原生应用与所有窗口外观，不提供业务能力 |
| `main-*`、`settings-*` | `window-foreground` + 活跃窗口信任门禁 | `yield_foreground` | 仅接受空对象 `{}` 且仅在窗口处于焦点态时交出前台锁，不承载业务能力；兼容规范 owner：[runtime-and-ipc.md §9.2](runtime-and-ipc.md#92-windows-外部-gui-拉起与前台锁交接) |
| `install` | `install-bootstrap`（仅本地安装页） | `bootstrap_managed_core` | 仅接受 `channel` 与可选的单次回调 `progress`，安装页按 GUI 版本名称展示，校验 v2 组件与 UI 后提交内部入口并自动配置命令行，外部冲突不阻断内部安装 |
| `install`、`aux` | 独立本地 `aux-window-sizing` | `set_window_content_size` | 仅调整调用窗口自身的内容尺寸。安装页权限不向其他辅助页传递。 |

### 1.1 窗口内容尺寸

- 唯一参数为 `request: { width?: number, height?: number }`，至少提供一个有限正数，拒绝未知字段。返回 `{ width, height, clamped }`，尺寸均为逻辑像素的窗口内尺寸。任一请求值受限或被忽略而与目标值不同，`clamped` 为真。调用方不能指定窗口、位置、路径或 URL。
- `WindowSizingPolicy` 按标签和当前页面精确匹配。只认 `tauri://localhost` 与 `http://tauri.localhost`，拒绝查询及片段。`install` 只认 `/install.html`，`aux` 只认 `/wait.html`、`/retry.html`、`/upgrade.html`。标签复用时按独立实例序号过滤旧窗口事件。
- 两项策略均只允许高度，范围为 200–760。当前逻辑内宽按窗口缩放因子从物理内宽换算，忽略请求宽度。外高不能超过当前显示器逻辑工作区高度的 85%，可获取窗口位置时还需限制在窗口顶边至工作区底边的剩余空间内。扣除窗框高度后得到内高上限，小屏上限优先。窗口管理器应用尺寸时保留原位置。
- macOS 仅在窗口启用 `FullSizeContentView` 时，从主线程读取 `NSWindow.frame` 与 `contentLayoutRect` 的高度差作为标题栏 inset。透明标题栏会关闭该样式，此时内尺寸已不含标题栏，直接返回 0，避免策略与原生尺寸重复叠加标题栏高度。策略按可见内容高度计算，原生窗口调整目标加回 inset；返回值仍是可见内容高度。其他平台 inset 为 0。
- 新增宿主窗口须显式声明能力、精确页面信任条件、允许维度及上下限。主窗、设置页和生产 `HostBridge` 未接入此命令。

### 1.2 设置窗口维护

- 仅为现代设置窗注入 `host_capabilities.cli_launcher` 和 `host_capabilities.service_lifecycle`。浏览器、旧版授权和未声明能力的宿主隐藏相应控件，直接提供更新命令复制。支持更新时将命令折叠。
- 查询与补齐只接受 `{}`，均返回 `{ supported: true, state, path, in_path?, reason? }`。状态为 `enabled`、`disabled` 或 `conflict`。窗口重新获焦时刷新，仅缺失时可补齐，冲突时显示路径并保留外部文件。入口归属见[分发规范 §8.3](distribution-and-update.md#83-首装守卫与显式卸载)。
- 鉴权知识库列表可返回登记路径 `path`，异常库同样展示。鉴权应用接入状态可返回 `cliLauncherState`，桌面主窗仅在缺失或冲突时提示跳转设置。两项缺省均不显示，主窗不增加维护权限。「本地服务」卡片以「运行状态」行展示服务状态与 Release ID，操作按钮为「重启服务」「修复服务」「卸载服务…」，确认弹窗保留「重启本地服务」「修复本地服务」「卸载本地服务」全名防误操作。仅浏览器模式另列「打开方式」为「浏览器」。关于按组件展示版本和更新结果，通道只标一次。命令行折叠区独立置于主行下方。
- 服务操作只接受 `{ request: { action } }`。各层拒绝未知字段、显式空值、数组和类型错误。路径、参数和通道由宿主或已安装程序确定。所有维护命令均不提供仓库业务能力。
- 变更入队时绑定设置窗标签、来源与签发实例，执行前复核活跃槽位和当前服务会话。工作线程串行处理请求。`restart`、`repair`、`uninstall` 拒绝外来或无法确认的服务；预检通过后先保存几何并关闭仍在屏的业务窗，再撤销会话、按实例请求排空并确认进程退出，避免停服期间出现断连横幅。重启使用已验证的内部入口，服务就绪后按保存几何恢复仍在屏的窗口。显式关闭的窗口保持关闭，无法恢复会话的窗口销毁。重启只刷新服务状态，不发起更新检查。重启、修复和卸载均须先经确认弹窗；修复和卸载关闭业务窗后仅打开本地 `install.html`，由原安装流程负责校验、发布、重试与重新连接。卸载确认框在既有只读应用接入状态可用时附加默认不勾选的「同时卸载已安装的 qbase-vault Skill」：仅当服务声明 `connectors`、对应连接器声明 `supportsUninstallSkill` 且未链接外部目录时列出。确认后先进入执行态，再按序逐个调用既有 `integrations/skill/uninstall` 接口；任一失败即刷新接入状态、提示并中止，不再关闭开机自启或停服。全部成功后依次关闭开机自启、调用服务卸载。
- `update_core` 通过内部入口执行固定参数 `update`；更新器进入停止与换版阶段前先关闭仍在屏的业务窗，避免断连横幅，并在新服务就绪后按保存几何恢复这些窗口。重建的设置窗可从一次性内存授权的 `service_result` 得知 `restart`、`update_core`、`update_all_gui_failed`、四类结构化失败结果（`update_all_gui_alternate_or_mounted_running`、`update_all_gui_target_missing`、`update_all_gui_version_mismatch`、`update_all_gui_duplicate_app`）或 `failed`。`update_gui` 经用户确认后通过受限管道启动 `gui update --json`，保留工作线程响应 `quit_for_update`；若失败退出则有界解析（上限 16 KiB）标准输出中的结构化错误码并映射为可操作中文提示，旧 CLI 无 JSON 输出或未知错误码均回退通用中文提示。
- 两端均可检查更新、单独升级本地服务。macOS 桌面端支持应用内自动更新，Windows 桌面端需下载新版安装包覆盖安装。支持 `service_update_all` 的设置窗在本地服务与桌面端均有更新且桌面端支持自动交付时才显示「全部更新」。该动作先执行核心 `qbase update`，在 4/7 换版阶段停放业务窗；核心成功后通过新安装的 CLI 管道执行 `qbase gui update --json`。停放窗口计入 `quit_for_update` 的 `had_window`，使替换后的桌面端可见启动。若 GUI 更新失败而核心已成功，恢复停放窗口并按解析到的错误码以对应 `update_all_gui_*`（或兜底 `update_all_gui_failed`）告知设置页；设置页自动重新检查，使桌面端更新仍可重试。核心未成功则两组件维持原版本并恢复窗口。
- 核心更新成功后进入 GUI 阶段时，桌面端在接受携带 GUI `transaction_id` 的 `quit_for_update` 前，将恢复意图原子写入私有 runtime 目录的 `update-all-handoff.json`，不触碰受管安装目录。新壳验证启动保留该记录；若 GUI 更新回滚，带相同事务 ID 的恢复启动消费并删除记录，按原存活窗口恢复主窗和设置窗，并向设置窗交付 `update_all_gui_failed`。事务不匹配、普通启动或损坏记录均清理为旧记录。
- macOS 桌面端在会话注入时可附带可选只读字段 `runtime_location`（严格按路径组件匹配：`AppTranslocation` → `"app_translocation"`，根目录 `/Volumes/...` → `"mounted_volume"`；正常安装目录、非 macOS 或路径不可用时不注入）。前端在概览与设置「关于」区展示温和非阻断提示条，引导将应用移至「应用程序」后重新打开，不阻断启动，亦不改变开机自启资格校验。
- 更新动作均先检查更新互斥，再释放预检锁交由原更新器取锁并执行事务。后台线程等待子进程并将完成事件送回工作线程。等待期间拒绝并发维护，继续处理关窗和退出。回滚更换实例时，失败提示保留至新设置窗取得授权并显示。

---

## 2. 受管服务定位与进程归属

- 桌面壳通过固定路径、完整入口模板与非软链检查定位受管本地服务入口，按「当前用户 + 规范化数据根」独立推导 IPC 端点。
- 通信前校验私有运行态目录、元数据文件及 Windows 命名管道 ACL，并以规范化安装根的 SHA-256 前 **12** 位十六进制值核对 `install_id`（安装身份定义见 [distribution-and-update.md](distribution-and-update.md) §1）。
- 仅在实例锁内确认本地服务缺失或已死亡后才允许启动；身份不明、排空中或归属其他安装的实例不得接管。

### 2.1 桌面壳原生 IPC 与常驻进程模型

- 桌面壳常驻热路径中的 keepalive 探活、私有运行态记录读取、Named Pipe / Unix Socket IPC，以及控制目录 ACL 固化，统一由壳进程内原生 OS 系统调用完成。Unix 使用 POSIX 能力与 `UnixStream`；Windows 使用 Win32 API 与 `windows-sys`。
- 常驻热路径不得为上述操作派生 `powershell.exe` 或其他脚本子进程，避免周期探活和状态读取引入额外进程启动开销。平台适配封装在 `platform/`，由 `daemon/` 通过窄接口调用。

---

## 3. 单实例托盘、声明式快捷菜单、命名业务窗与纯内存会话

- **托盘与双窗口拓扑**：单实例托盘在零窗口时常驻，常规最多管理 `main` 与 `settings` 两扇命名业务窗（外加低频 `aux` 引导/等待窗）；Windows 左键单击直接打开或激活主窗口，进入 `UpgradeRequired` 时打开升级指引，右键单击打开托盘菜单；macOS 及其他非 Windows 平台左键与右键均展开或切换托盘菜单，悬停或点击时按既有节流策略请求动态项刷新；macOS 仅在全部窗口关闭时切回 `Accessory`。
- **声明式托盘菜单与壳侧零业务逻辑**：
  - 桌面壳不解析 `registry.yaml`，不感知外部应用或仓库路径；仅在本地服务 `health.capabilities` 同时声明 `tray.menu` 与 `tray.action` 时，经私有 IPC（0 TCP 端口，不提前触发 `http.ensure`）异步拉取声明式菜单树，并在点击动态项时将不透明 `action_id` 盲透传回本地服务执行；
  - 纵深护栏强制限制最大嵌套深度 **3**、总节点上限 **256**（与本地服务整仓预算对齐）、单标签最长 **120** 字符（剔除 ASCII 控制字符 `\x00-\x1f` 与 `\x7f`，空标签跳过，`enabled` 仅接受布尔或缺失），折叠首尾与连续分隔线，并在 Windows/Linux 渲染层将 `&` 转义为 `&&` 防助记键误解析；
  - 常规模式下，桌面壳固定首项为 `打开 qbase`。动态知识库区非空时紧随其后，区块前后各放一条分隔线。动态区为空或旧版服务不支持时省略整个区块和两条分隔线。底部依次为 `设置…`、仅开发态的 `在浏览器中打开`、`服务 · <status>`、`退出`。固定项由壳独占，动态动作按单调渲染代次分配独立壳内前缀 `dyn:<gen>:<idx>` 并保留最近 2 代映射表隔离，免疫内置 ID 碰撞与晚到旧点击误路由；
  - 后台异步差量刷新与无锁安全：在启动确认运行、开窗呈现后、关窗、快捷动作执行完成及约 15 秒低频巡检时按 `revision` 差量重建菜单。主窗口失焦、指针进入或点击托盘时也通过私有 IPC 请求刷新，距上次刷新不足 1 秒或处于升级指引模式时跳过。这些刷新不触发 `http.ensure`（绝不持互斥锁调用同步 Tauri API，且仅在主线程 `set_menu` 成功且未被更新序号覆盖时提交 `installed_revision`），严格遵守 §6 两类强制礼让（更新中不探测、用户显式停服后永不复活）；除版本不兼容外，动作失败仅更新托盘状态提示，不强行弹主窗口；连接旧版服务或服务停止/排空时静默回退纯底座菜单，零报错。
- **会话协商与单次注入**：打开窗口前校验 v1 健康响应与运行记录，向未排空的本安装实例按 `api_compat: 1` 和 `max_scope` 为每扇窗口协商独立内存会话。凭证连同只读 `surface`（`"main"` / `"settings"`）、`gui_update` 与可选 `host_capabilities`（遵循先扩后收契约，新 UI 探测能力后再调用壳侧命令以兼容旧壳）只在已验证的 `http://127.0.0.1:<port>/` 顶层文档初始化时交给已核验页面，禁止二次导航。
- **新建窗口拦截**：`main` 窗口的 `on_new_window` 仅精确拦截同源 `/#surface=settings` 以打开独立设置窗，并始终拒绝新建 WebView。仅设置窗口可将符合 [更新说明链接规则](runtime-and-ipc.md#43-关键只读聚合契约) 的新窗口请求交给系统浏览器，仍拒绝新建 WebView。
- **设置区段锚点**：主窗可声明 `host_capabilities.settings_section_anchor`。支持该能力的 UI 仅可请求 `/#surface=settings&section=about` 或 `/#surface=settings&section=cli`；壳按精确 URL 白名单拦截，设置窗初次授权仅注入对应受控区段。既有设置窗通过固定事件定位区段，未声明能力的旧壳继续使用 `/#surface=settings`。
- **纯内存凭据隔离（权威边界）**：桌面壳严格维持纯内存会话，绝不将会话凭据读写进 `localStorage`（也不挂接浏览器 `storage` 会话联动监听），不影响外观主题等非敏感 UI 偏好。
- **关窗注销与重连取消**：
  - 关窗立即销毁对应 WebView；注销前桌面壳额外复核绑定实例的健康与归属，确认后经私有 IPC `http.revoke_session` 注销该窗会话（IPC 侧校验见 [runtime-and-ipc.md](runtime-and-ipc.md) §2），无法确认归属时仅丢弃本地凭据、不向未核验端点发送注销请求；
  - 会话失效、实例变化、排空或原地址失联时，页面侧原地进入非破坏性只读提示态（前端表现见 [ui-principles.md](ui-principles.md) §5），桌面壳按有界重连机制恢复新会话与窗口几何；
  - 关窗取消对应窗口的重连，维护期间其他窗口的恢复保护持续到显示回调完成。退出取消全部待完成的重连。已入队的关窗事件不得丢弃。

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

### 4.1 双进程独立模型与生命周期连带矩阵

桌面端与本地服务是两个独立进程，互不寄生。桌面端负责托盘、窗口和保活，本地服务负责知识库操作与本机通信。任一进程退出都不会由操作系统自动终止另一进程。需要同时退出时，由桌面端按 §4 显式协商停服。系统级开机自启仅注册桌面端一个入口（§5），不得为本地服务另装系统服务或第二个自启项。

#### 启动入口与单实例互斥

以下四类入口复用同一套本地服务启动机制。按当前系统用户和规范化数据根隔离，已有可用实例时复用。新实例必须取得并在运行期间持有 `<DATA_HOME>/runtime/daemon.lock.sqlite`，并发启动不得产生第二个常驻实例。桌面端自身的单实例约束见 §3。

1. 用户启动桌面端，或系统登录时静默自启桌面端。
2. 用户从托盘打开窗口、选择恢复重试，或桌面端确认崩溃后按 §6 保活拉起。
3. 用户执行 `qbase daemon start` 或 `qbase ui`。
4. 重启本地服务、核心更新切换版本或回滚时，按操作意图拉起目标版本。

普通 CLI 仓库写命令不强制启动常驻进程。优先复用已核验的活跃实例；服务未启动，或确认请求尚未发出且旧进程已退出时，才可获取单仓写锁就地执行。结果不明时不得重复写入，详见 [运行态与 IPC 规范](runtime-and-ipc.md) §1。

#### 停服与崩溃判定

正常停服先排空请求，核对实例身份后删除自己的 `runtime/daemon.json`，再释放实例锁并退出。桌面端观察到 `Running → Absent` 后持续礼让，计时器和窗口自动重连均不得复活服务。异常退出可能留下运行记录，只有核验归属并确认记录中的 PID 已死亡，才能判为 `ConfirmedDead`。外来实例、排空中或身份无法核实均归入 `Unknown`，不得强杀、抢锁或另起实例。协议不兼容按 §3 处理。

| 动作或事件 | 桌面端 | 本地服务及后续行为 |
|---|---|---|
| 点击窗口 × | 销毁该窗口并按 §3 注销其会话，托盘及其他窗口保留 | 继续运行，即使最后一个窗口关闭也不停服 |
| 托盘正常退出 | 关闭窗口、注销会话，确认本安装实例退出后再退出托盘 | 按实例排空并退出。无法安全完成时保留托盘提示重试，外来实例不受影响 |
| 版本不兼容时选择「仅退出桌面端」 | 关闭窗口并退出托盘 | 保持原状，不向不兼容实例发送停服请求 |
| 执行 `qbase daemon stop` | 托盘保留，已开窗口失去连接，停止自动拉起 | 正常停服。直到用户显式打开或外部重新启动并被观测为 `Running`，才恢复保活 |
| 本地服务意外崩溃 | 桌面端继续运行，确认死亡后尝试恢复，成功后为仍打开的窗口重新签发会话 | 首次恢复失败后按 5s → 15s → 45s 重试，三次重试均失败后熔断，重置条件见 §6 |
| 桌面端换壳更新 | 按 `quit_for_update` 撤销会话、关闭窗口并退出，更新器替换并重新启动桌面端 | 换壳本身不请求停服，新桌面端重新核验并连接已有实例 |
| 桌面端被强杀或崩溃 | 窗口、托盘和保活一同消失，无法保证主动注销会话 | 继续独立运行，后续桌面端或 CLI 可重新连接 |

更新进行中，桌面端退出不得与更新器争用停服或启动流程。后续凡变更进程启动、退出、更新或保活行为，须同步更新本节矩阵及对应回归测试。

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

Windows 未签名过渡期使用独立 `gui_installer` 清单字段。桌面壳只在设置窗的新窗口拦截中允许官方安装包直链由系统浏览器打开；主窗拒绝外链。此路径不增加 Tauri IPC，也不改变未签名 GUI 自动替换的 Authenticode 要求。

- **协议区间与 UI 能力字段组合核验**：桌面壳在发现记录或 `health` 返回的 `ipc_protocol_version` 超出支持区间时 Fail-Closed 并给出明确升级指引，不依据通道名或 `semver` 猜测功能；壳侧对 `ui_mode`、`ui_version`、`api_compat`、`max_scope` 等 UI 能力字段执行组合核验，全部缺失时平滑回退兼容旧版只读注入。
- **桌面端更新说明** 仅在 `gui_update.state` 为 `available` 时附带远端版本 `available`，并从当前平台的 `gui.release_notes` 按 [本地服务相同规则](runtime-and-ipc.md#43-关键只读聚合契约) 清洗可选的 `release_notes`。旧版缺少目标版本时保留原有展示。设置页检查更新后按组件显示说明入口，只读会话也可查看；正文只渲染纯文本，链接再次校验。原始 URL 和规范序列化结果均不得含 ASCII 控制字符或超过 512 个 UTF-8 字节。提示、弹窗与系统浏览器使用同一规范序列化地址。弹窗跟随对应组件的目标通道和当前检查结果；说明失效时关闭，原入口消失时焦点返回「检查更新」。沿用现有注入与窗口回调，无新增命令或权限。
- **`gui_update` 缓存绑定与失效**：壳侧后台刷新缓存的 `gui_update` 提示必须匹配当前本地服务的 `(channel, release_id)`；发生 `(channel, release_id)` 失配、冷启动尚未刷新、缺少受管启动器，或网络、超时、清单与版本解析失败时统一归为 `unavailable`。
- **通道未发布与切轨兼容**：目标通道 v2 清单未发布本平台桌面壳时的 `not_published_on_channel` 判定与切轨保留桌面壳策略由 [distribution-and-update.md](distribution-and-update.md) §6 持有；设置界面据此以中性信息横幅展示兼容模式说明。
- **桌面端安装与修复**：无受管本地服务时拉起本地 `install` 窗口。首装与修复共用 §1 的 `install-bootstrap` ACL，默认选择 beta，自动配置命令行，跳过外部占用路径。按分发规范先取 `managed.install.lock` 再取 SQLite 更新锁，避让未结束的更新。新版本独立落盘并通过 UI 校验后才发布。缺失的内部入口可补建，已有入口须完整匹配受管模板，迁移标记须符合既有格式。内部入口拒绝链接及不明文件。逐文件原子替换，失败在锁内回滚，保留旧版本，不清理知识库、备份、注册表或 Skill。安装不强停旧进程。
- **旧目录退役**。目标 CLI 在暂存目录完成分发能力探测和 `--verify-ui` 验活后，若新根尚无有效安装（含空目录或未完成首装的残留），由独立适配器在旧根安装锁与 SQLite 写事务内复用卸载白名单，核实启动器、收据和更新记录后按旧安装身份请求本地服务退出。无法确认归属、停服失败或发现未知文件时中止。复查后删除旧程序与已确认的命令行入口，再安装到新根。第三方入口、用户偏好、注册表、备份、知识库与 Skill 保留。旧程序退役后若新安装失败，可重试安装。
- **安装进度**：仅精确匹配安装窗口标签与本地安装页 URL 后，才可将可选的 Tauri Channel 标识绑定至调用 WebView。拒绝未知参数与无效标识，不增加命令、全局事件或权限。静态脚本按消息序号接收快照，调用结束释放回调。回调失效不影响安装。
  1. `manifest` 获取版本信息。校验清单并汇总当前平台所有待下载归档的 `size`。
  2. `download` 下载本地服务。按写入累计 `downloaded_bytes`，以 `total_bytes` 计算百分比和 MB（十进制）。下载中，页面根据最近 1.5 秒的快照估算速率（KB/s 或 MB/s），采样不足 250 毫秒、停滞、完成或失败时隐藏速率。总量未知时使用不定长进度，不放宽清单校验。每增加 128 KiB 或距上次发送达 80 ms 时随写入推送，末字节、换步与失败立即推送。
  3. `unpack` 解压安装文件。全部归档通过长度与摘要校验后才解压。
  4. `verify` 校验安装完整性。校验界面清单，并在双锁保护下运行新版本自检。
  5. `publish` 配置本地服务入口。自检通过后才切换入口，调用成功后显示「打开 qbase」。

  快照仅含 `stage`、两项字节计数与 `failed`。安装失败时命令直接返回同一份脱敏失败快照，不透传底层错误文本。页面优先采用拒绝快照，缺少有效快照时沿用最近进度，忽略乱序、已结束或先前尝试的回调。失败保留当前步骤、错误说明与键盘重试焦点。进度面板展开和完成时从固定顶边平滑调整高度，减少动态效果时直接调整。
- **本地辅助窗口**：安装、等待、重试、升级窗口首帧内尺寸分别为 520×332、520×252、520×441、520×441。四边固定留白 20px，卡片最大宽度 520px，水平居中、顶部锚定。`ResizeObserver` 首次加载及内容变化时将卡片高度与上下留白相加并向上取整，按 §1.1 请求调整高度，相同高度不重复请求。高度受限或宿主不可用时允许页面滚动。页面跟随系统配色，尊重减少动态效果设置。默认拒绝资源、嵌套、对象、基础 URL 与表单提交，只允许本地样式、本地脚本和必要的本地 IPC 连接。
- **本地诊断**见 [diagnostics.md](diagnostics.md)。
- **恢复动作**：仅通过当前辅助窗口的导航拦截分发，精确匹配 `tauri://localhost` 或 `http://tauri.localhost` 与固定路径，拒绝查询和片段。仅安装页与重试页可请求 `/open-logs`。重试、升级页可请求 `/install.html`，由宿主另建授权安装窗口。仅升级页可请求 `/website.html`，由系统浏览器打开固定的 `https://qbase.zgq.me/`。重试、升级页和安装完成页可请求 `/wait.html`，走主窗口的完整探测流程与等待延迟。切换到安装页不会解除版本不兼容终态，点击「打开 qbase」属于主动重连。恢复动作不依赖尺寸命令，外部目标由宿主固定。

### 初始主题与卸载确认

桌面端创建主窗口、设置窗和辅助窗时只读用户偏好，检查数据目录和文件无软链、普通文件不超过 64 KiB 且版本为 1。`system`、`light`、`dark` 映射到系统、浅色和深色原生窗口主题；主题变化经 `set_window_theme` 同步应用与全部现有 WebView 窗口。深色底为 RGB(16, 20, 25)，浅色底为 RGB(245, 247, 250)，跟随系统或读取异常时沿用系统主题。macOS 全部窗口使用透明标题栏，原生标题栏直接透出同一窗口背景色，跟随系统切换深浅色时按 `ThemeChanged` 通过窗口标签就地重设背景色；其他平台保持系统标题栏。

开机自启以系统登录项为唯一依据。仅在支持且已开启或待批准时，卸载本地服务的确认框提供默认不勾选的关闭选项。勾选后先关闭并更新状态。关闭失败或仍启用、待批准时提示并中止卸载。取消、按 Esc、关闭自启失败或 Skill 卸载失败后，焦点返回仍在窗口中的卸载按钮。

### 分发通道断代

桌面壳活跃通道统一为 `stable`、`beta`、`canary`；`preview` 通道不再作为别名。受控卸载继续识别历史 `preview` 收据，官网安装入口已切换至 `channels/v2/beta.json`。旧客户端与新三轨能力集合不兼容时应卸载旧本地服务后重装。
