# Delta: 界面错误摘要、`ui.log` 通道与 `POST /v1/diagnostics/client-error`

- **Status**: Proposed
- **Target Spec**: [../diagnostics.md](../diagnostics.md)（§2 通道与轮转、§5 离线读取与排障入口）、[../runtime-and-ipc.md](../runtime-and-ipc.md)（§4.2 路由与授权矩阵）、[../capability-and-compatibility.md](../capability-and-compatibility.md)

## ADDED

1. **第四个本地诊断通道 `ui.log`（`packages/runtime-node/src/vault/diagnostics-log.ts`、`packages/runtime-node/src/cli.ts`）**：
   - `sources` 扩展为 `["daemon", "cli", "shell", "ui"]`，`diagnosticDirectory()` 与 `readDiagnosticLogs({ source })` 对 `ui` 复用同一条轮转链路：单份 ≤ 2 MiB、保留当前文件与 `.1`、`0700`/`0600` 权限、拒绝软链、写入前剥离 CSI/OSC 并脱敏 Bearer 凭据、Token、Ticket 与 64 位十六进制摘要。
   - 四通道全机合计上限随之从 12 MiB 调整为 16 MiB。
   - `diagnostic()` 的 `component` 类型增加 `ui.${string}`，`ui.*` 记录写入 `ui.log`，`daemon.*` 与 `cli.*` 的落盘目标不变。
   - `qbase logs --source` 接受 `ui`，`--help` 同步为 `shell|daemon|cli|ui|all`；默认合并四路后按时间取最近若干行。
2. **界面错误上报路由 `POST /v1/diagnostics/client-error`（`packages/runtime-node/src/http/loopback-http.ts`、`packages/runtime-node/src/http/client-error-reports.ts`）**：
   - 新增能力标识 `diagnostics.client_error`（`scope: http`、`consumers: ["ui"]`）。Rust 侧不生成符号，`packages/shell-tauri/src/capabilities.rs` 字节不变；`@qbase/core` 的 `HTTP_CAPABILITIES` 与认证健康响应自动携带该标识。
   - 鉴权：任意有效会话（`read` 或 `read_write`）。读取请求体后复验会话，但**不得**调用 `credentials.touch()`，因此后台上报不会延长浏览器会话的空闲 TTL。
   - 字段白名单：`kind`（`react_boundary` / `window_error` / `unhandled_rejection`）、`surface`（`main` / `settings` / `browser`）、
     `module`（`^[a-z0-9_-]{1,32}$`）、`name`（`^[A-Za-z0-9_.$:-]{1,64}$`）、
     `location`（资产文件名 + 行列号，`^[A-Za-z0-9._-]{1,80}\.(?:js|mjs|ts|tsx|css):\d{1,6}:\d{1,6}$`）、`message`（≤ 240 字符）。
   - 拒绝语义：未知字段、越界取值、非 JSON 或非法格式返回 `400 BAD_REQUEST`；请求体超过 16,384 字节返回 `413 TOO_LARGE`；非 `POST` 返回 `405 METHOD`；排空期返回 `503 DRAINING`。
   - 写入前剥离文件系统路径（`/Users`、`/home`、`/tmp`、`/var` 等前缀、Windows 盘符路径、`file://`）、URL 查询与片段，以及笔记与附件文件名（含中文等 Unicode 名称）；随后交给 `diagnostic()` 的统一脱敏与单行 2 KiB 上限。
   - 速率限制：单个回环服务实例每 60 秒最多接受 30 条，超出返回 `success({ accepted: false })` 且不落盘；被接受的记录以 `ERROR [ui.<kind>] error` 单行写入 `ui.log` 并返回 `success({ accepted: true })`。
3. **前端全局错误捕获与渲染兜底（`packages/ui/src/platform/error-reporting.ts`、`packages/ui/src/components/ErrorBoundary.tsx`）**：
   - `buildClientErrorPayload(surface, input)` 为纯函数：清洗 `name`、把私密路径 / 笔记文件名 / URL 查询与片段替换为占位词、把 `message` 收口到 240 字符，并从 `filename`/`lineno`/`colno` 或栈顶帧提取 `资产文件名:行:列`；非法 `module`、`name`、`location` 直接省略而不猜测。
   - `createClientErrorReporter()` 对 `kind|surface|module|name|location` 指纹做 10 秒去重，并对单次页面加载设 20 条上限；任何异常都被吞掉，不制造二次错误。
   - `installGlobalErrorReporting({ surface, getModule, report })` 注册 `window` 的 `error` 与 `unhandledrejection` 监听并返回解绑函数；无浏览器 `window` 时为纯 no-op。
   - `ErrorBoundary` 在 `componentDidCatch` 以 `kind: "react_boundary"` 上报一次，并以中性中文恢复卡（`页面显示遇到异常`）替代崩溃子树，提供「重新加载」与可选的「打开日志目录」，不暴露原始堆栈或内部错误码。
   - `Client.reportClientError()` 仅在认证健康响应声明 `diagnostics.client_error` 时以 5 秒超时 fire-and-forget 上报，吞掉全部失败；预览 Mock 声明同一能力并把上报记录在内存中。
   - `AppRoot` 统一装配：桌面主窗为 `main`、桌面设置窗为 `settings`、浏览器工作台为 `browser`，`module` 取当前路由分区。
   - 路由内层边界：根路由的 `errorComponent` 复用同一恢复卡，`onCatch` 经 `setRouteErrorReporter` 登记的上报器写入同一条 `react_boundary` 记录。TanStack Router 自带的边界先于最外层 `ErrorBoundary` 捕获路由渲染错误，故内层边界是主窗与设置窗的第一道收口，最外层 `ErrorBoundary` 只兜底路由之外的部分，其中命令式窗口槽位 `WindowSlot` 必须在边界之内（否则窗口渲染抛错会连根卸载整个应用，连恢复卡都渲染不出来）。上报器在每个页面的应用根 render 阶段幂等登记，因为内层边界可能在任何 effect 之前触发。
   - 文件名脱敏使用 Unicode 感知的匹配：裸中文文件名（如 `私人日记.md`）同样替换为 `[文件]`，不再只识别 ASCII 名称。
   - 路径脱敏按**结构形态**识别，不依赖 `/Users`、`/home` 这类根目录枚举：`file://` URI、Windows 盘符路径、Windows UNC 网络共享（`\\host\share\...`）与任意多段 Unix 绝对路径（`/media/...`、`/data/vaults/work/a.md`）一律替换为 `[路径]`；判定时跳过 URL 尾部（`://host` 之后的段）与单词内片段，并保留 qbase 自身的短 API 路由（`/v1/...`）。含空格的三类形态（Unix 多段、盘符、UNC）在带引号与不带引号时都整体脱敏。

## MODIFIED

1. **`docs/spec/diagnostics.md` §2 与 §5**：通道集合加入 `ui.log`，全机合计上限改为 16 MiB；`qbase logs --source` 增加 `ui`；补充 `POST /v1/diagnostics/client-error` 的鉴权、字段白名单、脱敏、限流与「不刷新会话空闲计时」语义。
2. **`docs/spec/runtime-and-ipc.md` §4.2**：路由矩阵新增 `POST /v1/diagnostics/client-error` 一行。
3. **`docs/spec/capability-and-compatibility.md` 能力表**：由 `pnpm spec:sync` 生成新增 `diagnostics.client_error` 行。

## Non-Goals

- 不记录原始错误对象、完整堆栈、笔记内容或标题、私人路径或任何凭据；不做跨设备聚合与自动上传，零遥测边界不变。
- 不新增业务 `tauri::command`，不改动 `packages/shell-tauri/**` 与 `pnpm-lock.yaml`。
- 不为旧版本地服务发明降级字段：能力缺失时前端完全不上报。
- 不改动 `diagnostics.open_logs` 的会话刷新语义与桌面恢复入口。

## Verification Scenarios

1. **通道与轮转（`packages/runtime-node/src/vault/diagnostics-log.test.ts`）**：`ui.*` 记录写入 `ui.log`，`source: "ui"` 与 `source: "all"` 均可读出，写满 2 MiB 后轮转为 `.1` 且仍按时间取最近行，文件权限为 `0600`。
2. **CLI 读取（`packages/runtime-node/src/cli.test.ts`）**：`qbase logs --source ui` 返回 `ui.log` 内容，合并模式包含 `ui.log`，非法来源仍被拒绝。
3. **路由契约（`packages/runtime-node/src/http/loopback.test.ts`）**：
   - 未认证返回 401；`GET` 返回 405；非 JSON 返回 415；未知字段、非法 `kind`/`surface`/`module`/`name`/`location`、超长 `message` 返回 400；超大请求体返回 413；排空期返回 503。
   - 被接受的记录写为单行并已剥离路径、文件名、URL 查询与片段及 64 位摘要。
   - `read` 会话上报后不在空闲 TTL 内被续期，而 `GET /v1/health` 仍会续期。
   - 同一实例超过 30 条后返回 `{ accepted: false }` 且不再落盘；认证健康响应包含 `diagnostics.client_error`。
4. **结构路径脱敏（`packages/runtime-node/src/http/client-error-reports.test.ts`、`packages/ui/test/error-reporting.test.mjs`）**：`/media/alice/PrivateVault/Secret.md`、`\\fileserver\PrivateShare\My Vault\Secret.md`、盘符与含空格变体（含引号包裹）均整体替换为 `[路径]` / `[path]` 且不残留任何段名；`POST /v1/diagnostics/client-error`、`/v1/vaults`、`/v1/health`、URL 尾部与协议相对 URL 保持可读。
5. **前端契约（`packages/ui/test/error-reporting.test.mjs`）**：路径 / 文件名（含裸中文文件名）/ 查询片段清洗、`资产文件名:行:列` 提取、非法字段省略、10 秒指纹去重、单页 20 条上限、全局 `error` 与 `unhandledrejection` 监听与解绑、`ErrorBoundary` 恢复卡文案与按钮、「重新加载」重置后可正常渲染。
6. **路由内层边界（`packages/ui/test/route-error-boundary.test.mjs`）**：设置窗渲染抛错时内层边界渲染中文恢复卡（而非路由默认错误界面）、经 `client.reportClientError` 上报一条 `react_boundary` 且路径已脱敏、恢复卡「打开日志目录」来自应用根的恢复上下文；无最外层边界时路由边界仍能上报并重置。
7. **命令式窗口兜底（`packages/ui/test/route-error-boundary.test.mjs`）**：经 `WindowSlot` 打开的窗口在渲染阶段抛错时，最外层 `ErrorBoundary` 渲染中文恢复卡并上报一条已脱敏的 `react_boundary`，「重新加载」复位后仍由同一边界接住；槽位被移出边界时该用例超时失败。
8. **服务端 Unicode 脱敏（`packages/runtime-node/src/http/client-error-reports.test.ts`）**：裸中文 / 繁体 / 全角扩展名与大小写扩展名一律替换为 `[file]`，脚本资产与未知扩展名保持原样；限流按滑动窗口计数。
9. **规范与站点洁净（`packages/runtime-node/src/tests/spec-hygiene.test.ts`、`pnpm site:sync`）**：`site/spec/` 与 `site/manifest.json` 与 `docs/spec/` 逐字节同步，单行 ≤ 600 字符，零内部代号。
