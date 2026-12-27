# Delta: 分发下载的有界瞬时重试与脱敏失败分类

- **Status**: Proposed
- **Target Spec**: [../distribution-and-update.md](../distribution-and-update.md)（§4 更新检查、切轨与两阶段清单迁移）、[../diagnostics.md](../diagnostics.md)（§3 级别与事件格式）

## ADDED

1. **有界瞬时重试（`packages/runtime-node/src/distribution/distribution-io.ts`）**：
   - `download(url, maxBytes = 2 ** 20, timeoutMs = 15000, retryDelaysMs = [300, 900])` 在保持既有调用点默认参数不变的前提下，对幂等 GET 的瞬时失败最多重试 2 次（共 3 次尝试）。
   - 可重试范围：HTTP `429`、`502`、`503`、`504`；`TimeoutError` / `AbortError`；`TypeError("fetch failed")` 及 `cause.code` 属于连接重置、DNS 抖动、socket 中断等瞬时码。
   - 不可重试范围：`404`、其他 `4xx`、`500`、`redirect: "error"` 或 `cause.message` 含 `redirect` 的重定向拒绝、`Unexpected download size` 体积超限、`SHA-256` 校验失败。
   - 每次重试前写入脱敏诊断事件 `daemon.update` 的 `download_retry`（`WARN`，字段仅 `attempt` 与固定失败码）。
   - 新增 `DownloadHttpError`（`readonly status`），`MissingManifest` 改为其 `status = 404` 的导出子类，`instanceof MissingManifest` 与既有错误消息格式保持不变。
2. **固定失败码枚举（`packages/runtime-node/src/vault/diagnostics-log.ts` 的 `failureCode`）**：
   - 新增 `TIMEOUT`（`TimeoutError` / `AbortError` / 超时类 `code` 与 `cause.code` / 消息形态）、`NETWORK_ERROR`（`fetch failed` 或 socket 类 `code` / `cause.code`）、`HTTP_404`、`HTTP_429`、`HTTP_4XX`、`HTTP_5XX`（依据 `status` 数值）、`REDIRECT_BLOCKED`、`SIZE_LIMIT`。
   - 顶层 `error.code === "ETIMEDOUT"` 仍返回历史专用码 `ETIMEDOUT`；既有 `NOT_REGISTERED`、`NOT_INSTALLED`、`LOCK_TIMEOUT`、`CHECKSUM_FAILED`、`LAUNCHER_FAILED`、`VERIFY_FAILED` 与系统错误码白名单的判定顺序与返回值不变。
   - `failureCode` 与 `diagnostic()` 只产出上述固定码，`vault/` 层不反向依赖 `distribution/`。

## MODIFIED

1. **`docs/spec/distribution-and-update.md` §4**：补充有界瞬时重试的通道、次数、退避与不重试集合，以及 `download_retry` 事件口径。
2. **`docs/spec/diagnostics.md` §3**：补充网络与 HTTP 失败码的固定枚举，并声明不记录原始 URL、路径与异常文本。

## REMOVED

无。`download` 的既有三参数调用点、`MissingManifest` 捕获逻辑与全部既有失败码保持向后兼容。

## Verification Scenarios

- 首次瞬时 `ECONNRESET`、`429`、`502`、`503`、`504` 在第二次尝试成功返回字节，调用计数为 2。
- `404`（仍满足 `instanceof MissingManifest`）、`403`、`500`、重定向拒绝与 `Unexpected download size` 各只调用一次 `fetch`。
- 持续性网络失败在 3 次尝试后抛出最后一次错误，并写入两条 `download_retry`（`attempt=1`、`attempt=2`），记录中不含 URL、消息与 socket 码。
- `failureCode` 覆盖 `TIMEOUT`、`ETIMEDOUT`、`NETWORK_ERROR`、`HTTP_404`、`HTTP_429`、`HTTP_4XX`、`HTTP_5XX`、`REDIRECT_BLOCKED`、`SIZE_LIMIT` 且无原始 URL 泄漏。
- `pnpm --filter @qbase/runtime-node build`、`pnpm typecheck` 与架构边界测试通过（`distribution -> vault`，`vault -> 无上层`）。
