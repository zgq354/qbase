# qbase 本地诊断与可观测性规范（Spec）

## 1. 本地排障与零遥测

日志仅供本机排障，绝不进入知识库或备份，绝不自动上传。目录不可写、磁盘已满或安全校验失败时静默跳过，不阻断启动、安装、快照、备份或更新。锁竞争时放弃本次写入。便携版拒绝更新时严格零落盘，连日志目录和锁文件也不得创建。

## 2. 通道与轮转

日志位于 `<DATA_HOME>/runtime/logs/{shell,daemon,cli,ui}.log`。每个通道仅保留当前文件与上一份 `.1`，单份 ≤ 2 MiB，全机合计 ≤ 16 MiB。追加前计入本条字节数，若将超限，先校验目标，再将当前文件原子重命名为对应的 `.1`，替换上一份，随后新建文件写入。卸载本地服务时可保留日志。

| 通道 | 记录范围 |
| --- | --- |
| `shell.log` | 桌面端启停、安装、修复、卸载、后台保活、连接、窗口、托盘与更新 |
| `daemon.log` | 本地服务启停与请求排空、监听降级、HTTP 服务错误、备份与应用接入故障、更新阶段及回滚结果 |
| `cli.log` | 命令行关键失败，包括结果未知、权限或锁超时及更新事务异常 |
| `ui.log` | 界面脚本错误摘要，包括错误类型、界面位置、模块、资产文件名与行列号 |

## 3. 级别与事件格式

日志仅分三档。回滚相关事件按触发原因和处理结果分级。

- `INFO` 记录关键生命周期与状态机里程碑，包括更新事务崩溃恢复后的结果（`daemon.update` 的 `recovered` 或 `rolled_back`）。
- `WARN` 记录可恢复的降级、超时、边界拦截，以及安装失败后成功回滚（`install` 的 `rolled_back`）。
- `ERROR` 记录主流程硬失败与 HTTP 状态码 ≥ 500 的错误，包括运行时更新失败触发回滚（`daemon.update` 的 `rollback`）及安装回滚失败（`install` 的 `rollback_failed`）。

不设常开 `DEBUG`，不记录高频正常请求或常规命令成功事件。

失败原因只记录固定枚举，不写入原始 URL、路径、异常消息或堆栈。网络与 HTTP 失败收敛为 `TIMEOUT`、`ETIMEDOUT`、`NETWORK_ERROR`、`HTTP_404`、`HTTP_429`、`HTTP_4XX`、`HTTP_5XX`、`REDIRECT_BLOCKED` 与 `SIZE_LIMIT`，其余沿用既有 `NOT_REGISTERED`、`NOT_INSTALLED`、`LOCK_TIMEOUT`、`CHECKSUM_FAILED`、`LAUNCHER_FAILED`、`VERIFY_FAILED` 与系统错误码白名单。分发下载的瞬时失败重试前写入 `daemon.update` 的 `download_retry`（`WARN`），字段仅 `attempt` 与 `code`。

每条记录独占一行，包含 UTC 时间、级别、组件、事件与有限的结构化字段（如版本、阶段、错误码）。按 UTF-8 字节数截断，含换行 ≤ 2 KiB。

## 4. 隐私与文件安全

桌面端仅保留生命周期事件、错误分类与进度摘要，不记录原始错误文本。

禁止记录认证信息、原始异常及堆栈、笔记内容或标题、文件名、私人路径、自定义备份目标名、剪贴板内容与环境变量。

写入前剥离 7-bit 与 C1 形式的 CSI，以及以 BEL 或 ST 终结的 OSC。未闭合 OSC 保留后续文本，扫描不得引入回溯风险。归一化换行及其他控制字符，脱敏 Bearer 凭据、Token、Ticket 与 64 位十六进制摘要。

Unix 目录权限为 `0700`，文件为 `0600`。拒绝数据根、运行目录、日志目录与日志文件（含轮转副本）的软链。Windows 上 Node 使用原生 `fs` 的 `lstat` 与打开后的句柄身份校验，识别范围受系统和 libuv 限制。Rust 检查重解析属性并使用 `FILE_FLAG_OPEN_REPARSE_POINT`。

## 5. 离线读取与排障入口

`qbase logs [--source shell|daemon|cli|ui|all] [--lines <n>] [--path] [--json]` 无需启动本地服务。默认合并四路，可跨 `.1` 按时间取最近 100 行，范围 1–1000。无记录时显示提示，JSON 模式返回空数组。`--path` 只返回目录路径。

浏览器和桌面设置页仅在认证健康响应声明 `diagnostics.open_logs` 且会话可写时显示「打开日志目录」。`POST /v1/diagnostics/open-logs` 要求 `read_write`，仅接收 `{}`，只读返回 403，多余字段返回 400。仅在准入后刷新浏览器会话。校验或创建固定私有目录后交给系统文件管理器打开，成功返回 `data: null`。

本地服务未就绪时，桌面端安装失败页 `/install.html` 和连接重试页 `/retry.html` 通过受限恢复导航 `/open-logs` 请求宿主校验或创建并打开同一目录。不接受自定义路径，不新增业务 `tauri::command`。

界面脚本错误经 `POST /v1/diagnostics/client-error` 写入 `ui.log`。该路由接受任意有效会话（`read` 或 `read_write`），且不刷新浏览器会话空闲计时，避免后台上报延长会话寿命。请求体仅接受 `kind`（`react_boundary`、`window_error`、`unhandled_rejection`）、`surface`（`main`、`settings`、`browser`）、`module`、`name`、`location`（资产文件名与行列号）与 `message` 六个字段；未知字段、越界取值或非法格式返回 400，请求体上限沿用 16,384 字节。

写入前剥离文件系统路径、URL 查询与片段、笔记文件名，并沿用 §4 的脱敏与字节上限。单个本地服务实例每 60 秒最多接受 30 条，超出返回 `{ accepted: false }` 且不落盘。界面仅在认证健康响应声明 `diagnostics.client_error` 时上报；渲染异常以中性恢复卡呈现，不展示原始堆栈或内部错误码。
