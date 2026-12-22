# Delta: 桌面壳开机自启、礼让保活与跨通道/跨版本偏斜兼容契约

- **Status**: Proposed
- **Target Spec**: `docs/spec/protocol-v0.md` (§8)

> 规范去向：原 `protocol-v0.md` §8 已按主体拆分，本变更对应现行权威规范见 [../desktop-shell.md](../desktop-shell.md)、[../runtime-and-ipc.md](../runtime-and-ipc.md) 与 [../distribution-and-update.md](../distribution-and-update.md)。

## ADDED

1. **窄 OS 宿主偏好命令与设置窗信任门禁（桌面壳开机自启）**：
   - 保持零仓库业务 `tauri::command` 与零 Loopback HTTP 暴露边界，通过 `build.rs` 显式应用命令清单与 `capabilities/`（`install.json` 仅授予本地 `install` 窗 `allow-bootstrap-managed-core`；`settings-autostart.json` 仅授予 `settings-*` 在 `http://127.0.0.1:*/*` 下 `allow-get-autostart-status` 与 `allow-set-autostart-enabled`），叠加 Rust 侧 `SettingsTrust` 窗口信任门禁（精确匹配活跃设置窗 `label`、活跃会话 `<origin>/` 与请求体键集合，会话过期或排空时立即撤销授权）。
   - 平台实现与路径资格守卫：
     - **macOS**：通过 `ServiceManagement.framework` 的原生 `SMAppService.mainApp`（macOS 13+）登记、查询与注销登录项，实时映射系统设置中的 `enabled` / `requiresApproval`（返回可选 `pending_approval: true` 并提示在「系统设置 → 登录项与扩展」中允许，UI 展示中性提示、允许取消并在窗口 `focus` 时刷新同步）/ `notRegistered` / `notFound` 状态；登录项拉起时由桌面壳在 `.setup()` 主线程通过 `NSAppleEventManager.sharedAppleEventManager.currentAppleEvent` 检测 `kAEOpenApplication` (`'oapp'`) + `keyAEPropData` (`'prdt'`) == `keyAELaunchedAsLogInItem` (`'lgit'`)，进入与 `--background` 等价的 0 窗口静默托盘模式；保留只读校验的旧版 `~/Library/LaunchAgents/me.zgq.qbase.tray.plist` 探测（`SMAppService` 未注册或 macOS < 13 时仍可见并可直接关闭），开启时先完成 `SMAppService.register()` 生效后再清理旧版 plist，关闭时同时注销 `SMAppService` 并清理旧版 plist；目录遍历与删除全程使用 `openat(O_DIRECTORY | O_NOFOLLOW)`、属主与权限校验、`fstatat(AT_SYMLINK_NOFOLLOW)` 与 `unlinkat` 防 TOCTOU 竞态。
     - **Windows**：写入当前用户 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 下 `qbase = "<canonical_exe>" --background`（校验完整命令行 ≤ 260 UTF-16 字符且参数间须有空白分隔符，0 UAC，兼容原地替换）。
     - **Linux**：返回 `{ supported: false, enabled: false }`。
     - 关闭时在 macOS 注销 `SMAppService.mainApp` 并清理旧版 LaunchAgent plist、在 Windows 彻底移除注册表值；开启与状态核验时拒绝废纸篓（`/.Trash/`、`/Trash/`、`$Recycle.Bin`）、macOS AppTranslocation（`/AppTranslocation/`）、只读挂载卷（`/Volumes/`）与任何 Unicode 控制字符。
   - 设置界面（`SettingsModule`）仅在 `desktop === true` 且壳侧声明 `host_capabilities.autostart === true` 并返回 `supported: true` 时渲染「开机自动启动」开关，并在会话非活跃（`!active`）时禁用，浏览器模式与旧版桌面壳优雅省略。
2. **Daemon 0 端口冷启动与礼让保活策略**：
   - 桌面壳经 `--background` 或 macOS 登录项静默启动（`keyAELaunchedAsLogInItem`）时，若受管核心已就绪，主动以 0 TCP 端口拉起 Daemon（`qbase daemon start`，不提前触发 `http.ensure`）；若受管核心未安装，仅静默驻留托盘不弹出安装窗；若启动时正遇更新，记录 `pending_boot` 待更新结束后自动补拉。
   - 后台保活采用低频巡检 + 精确退避唤醒（3 次重试间隔 5s → 15s → 45s，全部失败后触发熔断；仅连续稳定运行满 30s 或用户点击 Open / Reconnect 时重置失败计数）+ 干净回收子进程（`reap_starting`）。
   - **强制礼让 #1（更新与排空礼让）**：在任何自动 `daemon::probe()`、spawn 或计入失败前，先检查 `update.lock.sqlite`（非阻塞 `BEGIN IMMEDIATE; ROLLBACK;`）、`update-state.json` / `gui-update-state.json` 非终态及 Daemon `draining: true`，命中即静默退避，绝不与 `qbase update` 抢占 `daemon.lock.sqlite` 或消耗熔断次数。
   - **强制礼让 #2（显式停服礼让）**：区分用户显式停服（`Running → Absent`）与进程崩溃（`ConfirmedDead`），无论是后台保活还是已开窗口的自动重连均绝不复活用户主动停止的 Daemon；待用户显式打开或 Daemon 再次被观测为 `Running` 时重新布防崩溃保活。
3. **跨通道与跨版本偏斜兼容契约**：
   - **能力协商取代版本与通道猜测**：Daemon IPC 与 HTTP `/v1/health` 暴露 `ipc_protocol_version` 与可选 `capabilities: string[]`；桌面壳仅在 `ipc_protocol_version` 超出支持区间（`[1..=1]`）时 Fail-Closed 并给出明确升级指引，功能可用性依据 `capabilities` 与特性字段判定，不依赖通道名或 `semver` 猜测。
   - **先扩后收（Expand-and-Contract）**：`window.qbaseSession` 增加可选 `host_capabilities`（如 `{ autostart: true }`），新 UI 探测后再调用壳侧命令，兼容旧版桌面壳。
   - **一等状态 `not_published_on_channel`**：`@qbase/core/daemon-protocol` 的 `GuiUpdate` 扩展为 `"unavailable" | "up_to_date" | "available" | "not_published_on_channel"`（附可选 `channel`）；当通道 v2 清单合法但当前平台缺失或 `null` 的 `gui` 组件时，桌面壳后台刷新与 `qbase gui status` / `install` / `update` 统一报告 `not_published_on_channel`（将 `unavailable` 严格留给网络、超时、清单校验或版本解析失败）；设置界面以中性信息横幅展示兼容模式说明。
   - **切轨与冷启动护栏**：`qbase update` 切换或更新至不含本平台 `gui` 组件的通道且本机已安装桌面壳时，绝不卸载或改动桌面壳，并在结果与终端输出明确给出兼容模式提示；桌面壳冷启动安装页明确标注各通道的核心与桌面壳发布差异。

## MODIFIED

1. **`docs/spec/protocol-v0.md` §8「形态 A 桌面托盘壳」「会话与窗口」「Shell 更新与 Desktop-first」**：
   - 明确窄 OS 宿主偏好命令的窗口信任门禁与零仓库业务命令边界；
   - 补充 `--background` 0 端口冷启动、指数退避熔断与两类强制礼让规则；
   - 明确能力协商、`not_published_on_channel` 一等状态、Expand-and-Contract 注入契约以及切轨保留桌面壳护栏。

## REMOVED

无。旧版 Daemon 缺失 `capabilities` 字段或旧版桌面壳缺失 `host_capabilities` 字段时均保持向后兼容。

## Verification Scenarios

1. **桌面壳自启、信任门禁与保活单测（`packages/shell-tauri` `cargo test`）**：
   - `autostart`: 覆盖设置窗精确 label/origin 信任校验、废纸篓/AppTranslocation/`/Volumes/` 路径拒绝、macOS `SMAppServiceStatus` 与旧版 plist 回退状态映射（含 `pending_approval`）、`register()` 错误过滤、`keyAELaunchedAsLogInItem` (`'lgit'`) Apple Event 判定、旧版 LaunchAgent plist 严格校验与 `openat`/`fstatat`/`unlinkat` 防 TOCTOU 安全清理（含软链与宽松目录权限拒绝），以及 Windows `Run` 命令行引用生成与大小写无关匹配。
   - `keepalive`: 覆盖崩溃复活指数退避（5s → 15s → 45s）与 3 次熔断及重置、显式停服（`Running → Absent`）礼让与重布防、更新锁与非终态 `update-state.json` / `gui-update-state.json` / `draining` 静默礼让不触发熔断。
   - `daemon` / `bootstrap` / `lifecycle`: 覆盖 `ipc_protocol_version` 区间协商、`capabilities` 可选解析、`evaluate_gui_hint` 四态（`available` / `up_to_date` / `not_published_on_channel` / `unavailable`）与 `host_capabilities` 注入。
2. **核心与分发单测（`packages/runtime-node`）**：
   - `gui.test.ts`: 验证 `classifyGuiManifestAvailability` 四态判定与 `GuiNotPublishedOnChannelError`。
   - `distribution.test.ts`: 验证目标通道 v2 清单无 `gui` 组件且本机已装桌面壳时，不卸载桌面壳并返回 `guiCompatibilityNotice`。
3. **UI 构建与安全边界校验（`packages/ui`）**：
   - `pnpm verify` 与 `node bundle.mjs --verify` 全量通过（入口 gzip ≤ 180 KB、`dist/` ≤ 4 MB、严格 CSP）。
