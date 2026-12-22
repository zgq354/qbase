# Delta: 浏览器可写工作台、双层会话 TTL 与凭证隔离契约

- **Status**: Implemented (PR #45)
- **Target Spec**: `docs/spec/protocol-v0.md` (§8)

> 规范去向：原 `protocol-v0.md` §8 已按主体拆分，本变更对应现行权威规范见 [../runtime-and-ipc.md](../runtime-and-ipc.md)、[../desktop-shell.md](../desktop-shell.md) 与 [../distribution-and-update.md](../distribution-and-update.md)（§2）。

## ADDED

1. **浏览器工作台 CLI 只读降权参数（`qbase ui [--no-open] [--read-only]`）**：
   - `qbase ui` 默认以 `api_compat: 1` 请求 `read_write` 一次性票据；显式传入 `--read-only` 时强制降权为 `read`。
   - 拒绝未知参数、重复参数与多余位置参数，返回 `Usage: qbase ui [--no-open] [--read-only]`。
2. **浏览器会话服务端双层 TTL（单调时钟强制）**：
   - 仅作用于经 `http.issue_ticket` + `POST /v1/auth/exchange` 兑换的浏览器会话；桌面壳经 `http.issue_session` 获取的内存会话不启用该 TTL。
   - **滑动闲置 TTL（2 小时）**：服务端以单调时钟判定闲置超时，且仅在路由、HTTP 方法、权限 scope、参数校验与 SSE 准入全部放行后刷新 `lastActiveAt`；被 `400 / 403 / 404 / 405 / 413 / 415 / 429` 拒绝的请求与 SSE 心跳注释绝不续期。
   - **绝对上限 TTL（12 小时）**：自签发时刻起按单调时钟计时永不顺延，不受系统墙钟回拨影响。
   - `POST /v1/auth/exchange` 返回 `{ session_token, scope, expires_at }`（`expires_at` 为服务端基于墙钟计算的绝对过期毫秒时间戳，供客户端预检）。
   - 每次鉴权前与 5 秒定时巡检器均校验 TTL 与静态 UI 完整性（`checkUi()`）：超期或运行中 UI 清单/资产失效时立即撤销对应会话、返回 `401 UNAUTHORIZED` 并主动关闭全部关联 SSE 流（无需等待新请求触发）。
3. **浏览器端 `localStorage` 按端口隔离持久化与多标签页联动**：
   - 浏览器模式使用键 `qbase:browser-session:v1` 存储 `{ instanceId, token, scope, expiresAt }`，继续沿用 `Authorization: Bearer` 显式鉴权（不使用跨端口共享的 Cookie）。
   - 兑换 `/v1/auth/exchange` 时严格校验 `session_token`（64 位小写 hex）与 `expires_at`（有限正数且大于当前时间），写入真实 `scope` 与 `expires_at`；内存保留 `expiresAt` 并在每次鉴权请求前预检。
   - 刷新或同端口新开标签页（无 `#ticket`）时，必先匿名请求 `GET /v1/health` 核验 `instance_id === stored.instanceId`、`stored.expiresAt > Date.now()` 且 token 格式合法后才启用；任一不满足立即清理且绝不发出旧 `Bearer`。
   - 条件清理机制（`clearBrowserSession(expectedInstance, expectedToken)`）：会话失效或主动断开时仅删除与当前 `instanceId + token` 精确匹配的存储项，避免旧标签页延迟 `401` 误删其他标签页新建立的有效会话；所有 `localStorage` 访问（含 `typeof localStorage` 求值）均包入 `try/catch` 防严格隐私模式 `SecurityError`。
   - 浏览器 UI 暴露显式「断开会话」入口（桌面壳不展示）：`client.disconnect()` 立即完成本地停流与条件清理，随后先匿名核对 `GET /v1/health` 的 `instance_id` 一致后再发送 `POST /v1/auth/logout`（端口复用失配时绝不发送旧 `Bearer`）；同端口其他标签页通过 `window` `storage` 事件联动停流进入非破坏性只读断开态。

## MODIFIED

1. **浏览器票据可写权门禁（`protocol-v0.md` §8「浏览器引导、可写权门禁与会话生命周期」「静态 UI」）**：
   - 受管安装且完整受验 UI（`ui_mode === "full"`、`ui-manifest.json` 校验通过）下，`http.issue_ticket`（`api_compat: 1` 且请求 `read_write`）允许签发 `read_write` 票据；降级 `probe` 或运行中 UI 完整性失效时硬锁 `read` 并立刻撤销全部 `read_write` 会话及待兑换写票据。
   - 开发态 `QBASE_UI_DIR` 默认保持 `max_scope: "read"`，仅在非受管且显式声明 `QBASE_UI_ALLOW_WRITE=1` 时放开写；受管安装与更新器拉起子进程自动剔除 `QBASE_UI_ALLOW_WRITE`。
   - 系统级特权动作（安装、更新、换壳、卸载等）继续严格禁止进入 Loopback HTTP。
2. **按会话形态区分的单会话 SSE 并发上限**：
   - 鉴于 Node `http.createServer` 为 HTTP/1.1 且主流浏览器单 Origin 并发连接上限为 6，浏览器会话单 session SSE 上限保持为 **4**（预留 2 条连接保障业务 HTTP 请求不排队超时，第 5 个标签页立刻返回 `429 LIMIT` 触发前端优雅降级提示「实时刷新已达标签页上限（最多 4 个），可手动刷新」而不误判会话失效）；
   - 桌面壳会话（`http.issue_session`）单 session SSE 上限放宽至 **8**。
3. **桌面壳凭证隔离表述校准（`protocol-v0.md` §8「会话与窗口」）**：
   - 明确桌面壳绝不把**会话凭据**读写进 `localStorage`（也不挂接 `storage` 会话联动监听），不影响外观主题等非敏感 UI 偏好。

## REMOVED

无。向后兼容既有桌面壳 `http.issue_session` 响应字段、`/v1/auth/exchange` 消费方与 `qbase ui --no-open` 用法。

## Verification Scenarios

1. **后端门禁、TTL、单调时钟与巡检单测（`packages/runtime-node/src/loopback.test.ts`）**：
   - 受管完整 UI 下 `qbase ui --no-open` 获批 `read_write` 并返回 `expires_at`；`--read-only`、旧 `api_compat`、降级 `probe` 与默认开发态 `QBASE_UI_DIR` 均硬锁 `read`；非受管 `QBASE_UI_ALLOW_WRITE=1` 放开写。
   - 运行中篡改 `ui-manifest.json` 或静态资产后，即便无新请求，定时巡检在周期内自动撤销活跃 `read_write` 会话并关闭其 SSE 流。
   - 注入单调时钟与墙钟验证：2 小时滑动闲置过期、12 小时绝对上限过期、SSE 心跳与被拒请求（含第 5 路浏览器 SSE `429 LIMIT`）均不刷新闲置计时、系统墙钟回拨不延长 TTL、桌面壳 `http.issue_session` 豁免浏览器 TTL。
   - 浏览器会话第 1–4 路 SSE 成功、第 5 路返回 `429 LIMIT`；桌面壳会话第 1–8 路 SSE 成功、第 9 路返回 `429 LIMIT`。
2. **前端凭证隔离与多标签页联动单测（`packages/ui/test/browser-session.test.mjs`）**：
   - 票据兑换持久化真实 `scope` 与 `expires_at` 并抹除 `#ticket`；刷新/新标签页核验 `instance_id`、过期时间与 token 格式，失配/过期时清除存储且零发旧 `Bearer`。
   - `disconnect()` 在端口复用导致 `instance_id` 失配时绝不发出 `/v1/auth/logout` 的 `Bearer`，但完成本地断开与清理。
   - 旧标签页延迟 `401` 不误删新标签页写入的新会话；运行中超过 `expiresAt` 立即停用且不发请求；`storage` 事件跨标签页联动停流；SSE `429` 不误判失效；桌面壳零触碰 `localStorage`。
3. **全仓验证与站点同步**：
   - `pnpm site:sync && pnpm verify && (cd packages/ui && node bundle.mjs --verify)` 全绿且零站点漂移。
