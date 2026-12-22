# Delta: Daemon D2a — Protected Loopback HTTP/SSE, Tracked Command Execution & Budgeted Vault Watching

- **Status**: Verified & reconciled (merged into `main` via PR #20)
- **Date**: 2026-12-17
- **Target Spec**: `docs/spec/protocol-v0.md` (§8)

> 规范去向：原 `protocol-v0.md` §8 已按主体拆分，本变更对应现行权威规范见 [../runtime-and-ipc.md](../runtime-and-ipc.md)（注：本文中浏览器会话不持久化与无硬超时的旧规则已被后续浏览器可写工作台演进取代，以 [../runtime-and-ipc.md](../runtime-and-ipc.md) §3 为准）。

## Scope & Non-Goals

- **In Scope**:
  - Shared runtime-agnostic protocol types, versioned JSON response/event envelopes, error code allowlist, and codecs in `@qbase/core` (zero `node:` / DOM dependencies);
  - Unified `executeTrackedCommand()` in `@qbase/runtime-node` shared by IPC and HTTP so draining, `inFlight` tracking, bounded `requestId` results, `OUTCOME_UNKNOWN` protection, and business invalidation events apply uniformly;
  - On-demand Loopback HTTP/SSE (`127.0.0.1:0`, default 0 TCP ports on daemon start) via FWA-style `(request: Request, context: DaemonRequestContext) => Promise<Response>` application handler;
  - Strict credential separation (IPC token vs short-TTL single-use `#ticket` vs daemon-lifetime memory Web session with `read` / `read_write` scopes) and full `Host` / `Origin` / Bearer authorization matrix verified at raw Node HTTP header level;
  - Thin-invalidation SSE (`/v1/events`) with `maxWatchedVaults = 2` shared per-vault watcher state machine, write-echo `dirtyPending` coalescing, semantic `vaults.changed` notifications, and strict `resolveRegisteredVaultStrict(vaultKey)`;
  - Minimal zero-dependency built-in read-only probe page at `GET /` (strict CSP, `no-store`, `no-referrer`, `textContent`-only rendering) plus `qbase ui` browser bootstrap command.
- **Non-Goals**:
  - No Tauri v2 desktop tray shell (deferred to D2b);
  - No full `packages/ui` SPA or `dl-qbase` `schema_version: 2` / R2 bucket migration (deferred to D3);
  - No persistent event log or historical event replay;
  - No HTTP-over-UDS adapter implementation yet (seam is preserved by the transport-agnostic `(Request, RequestContext) => Promise<Response>` boundary).

## ADDED

1. **Shared Protocol & Codec Layer (`packages/core/src/daemon-protocol.ts`)**:
   - Exported via `@qbase/core/daemon-protocol` while preserving strict zero `node:` / DOM imports.
   - Defines versioned JSON envelopes:
     - HTTP/API success & partial-success envelope: `{ ok: true, exitCode: 0 | 1, data }` (explicitly preserving partial-success semantics for `snapshot.save`, `backup.sync`, and `check`);
     - Error envelope: `{ ok: false, code, error }` restricted to an allowlisted error code union (never leaks raw stack traces or sensitive filesystem paths to browsers);
     - Stream event envelope: `{ v: 1, type, ts, vaultKey?, payload }` covering `ready`, `vault.dirty`, `vault.mutated`, `vaults.changed`, `watch.degraded`, and `daemon.draining` (framed as `event: <type>\ndata: <json>\n\n` over SSE, reusable as-is for JSONL or WebSocket later).
   - Provides pure encode/decode and runtime payload validation helpers.

2. **Unified Tracked Execution & On-Demand HTTP Lifecycle (`daemon.ts`, `loopback-http.ts`)**:
   - Extract `executeTrackedCommand(command, context)` used by both IPC `exec` and HTTP write/read handlers: enforces `draining` rejection, increments/decrements `inFlight`, determines write semantics server-side, acquires per-vault OS write lock, records bounded `requestId` outcomes, emits `vault.mutated` (including partial-success and post-mutation failure paths), and notifies drain waiters in `finally`.
   - HTTP write requests carry caller-generated `requestId`; once a write enters an irreversible phase, client disconnect does not abort locked execution, and callers must never auto-replay on disconnect (may verify via `GET /v1/requests/:requestId` bound to the originating session or re-fetch authoritative state).
   - Daemon starts with **0 TCP ports**. HTTP sub-state machine: `off → starting → listening → draining → closed` (startup failure reverts to `off`).
   - New private IPC ops (all subject to existing IPC authentication, 4-state discovery, and `instance_id` / `install_id` / `release_id` / `channel` identity checks; `unknown` / `draining` daemons refuse issuance; `read_write` issuance enforces same-`release_id` compatibility):
     - `http.ensure`: coalesces concurrent callers onto a single startup Promise, binds `127.0.0.1:0`, atomically publishes read-only `http_origin` to `daemon.json` (`0600 + wx + rename` from in-memory `DaemonInfo`) before returning; if metadata publication fails, closes the listener and reverts to `off`; refuses stale publication if racing with `draining`; `http_origin` is a discovery hint only and never bypasses IPC identity verification for `qbase ui` or credential issuance;
     - `http.issue_ticket`: calls `http.ensure` and mints a 32-byte random single-use ticket (30–60s TTL, bounded table size, TTL cleanup, issue rate limit, explicit `scope: "read" | "read_write"`, defaulting to `"read"` for the probe page);
     - `http.issue_session`: calls `http.ensure` and mints a 32-byte random memory session (`scope: "read" | "read_write"`) for controlled desktop shells or local CLI debugging.
   - `ticket` and Web `session` tokens are **never** written to `daemon.json`, logs, error messages, URL query strings, or persistent browser storage (IPC `token` remains protected in `0600` `daemon.json`).
   - IPC transport & metadata hardening (cross-platform):
     - Unix: verify fallback socket directory ownership, non-symlink status, and `0700` permissions; verify discovered IPC endpoint matches expected scope;
     - Windows: verify effective ACLs on both Named Pipe and `daemon.json`, and validate cross-user isolation under standard Windows user accounts.
   - Phased bounded shutdown sequence (preserving existing `daemon.test.ts:512-546` drain contract):
     1. Enter `draining` (reject new HTTP business requests, SSE subscriptions, ticket/session issuance, `http.ensure`, and new IPC `exec` calls);
     2. Stop accepting new TCP HTTP connections while keeping the IPC control plane open until business drain completes;
     3. Best-effort broadcast `daemon.draining` to active SSE streams without waiting for peer ack;
     4. Close SSE streams, watchers, timers, and idle HTTP keep-alive connections;
     5. Wait for accepted `inFlight` business commands up to the business drain timeout (separate from transport cleanup timeout); if drain times out, return `drained: false`, **keep holding the instance lock** until in-flight writes finish, and the updater must abort without swapping the launcher;
     6. Only after `inFlight === 0`, perform bounded cleanup of remaining sockets;
     7. Remove instance metadata and release instance lock.
   - Request cancellation in Node 24: never bind SSE teardown to `req.on("close")` alone (which fires with `complete === true` on normal `GET` completion); derive the request `AbortSignal` from `req.signal` (with capability guard for `< 24.16`) combined with `res.close && !res.writableFinished`, bridge Web `ReadableStream` via `Readable.fromWeb()` / `pipeline()` with backpressure, set `duplex: "half"` for streaming POST `Request` construction, and share one idempotent SSE teardown across `cancel()`, `res.close`, `logout`, FIFO eviction, and `drain`.

3. **Full HTTP Authorization Matrix, Parameter Isolation & Built-In Probe Page**:
   - Inspect `Host` and `Origin` uniqueness on raw Node HTTP headers (`rawHeaders` / `headersDistinct`) **before** constructing Web `Request`: reject duplicate headers, `Origin: null`, cross-origin, `localhost`, or invalid values; ignore `Forwarded` / `X-Forwarded-Host`; disallow wildcard CORS; enforce header, body, concurrency, and connection limits.

| Endpoint | `Host` | `Origin` | Auth / Scope | Notes |
|---|---|---|---|---|
| `GET /` | Exact `127.0.0.1:<port>` | If present, exact same origin | None | Read-only probe page; strict CSP, `no-store`, `no-referrer` |
| `GET /v1/health` | Exact | If present, exact same origin | Anonymous returns minimal liveness only; Bearer returns full daemon status | Never exposes vault paths anonymously |
| `POST /v1/auth/exchange` | Exact | **Required exact same origin** | Valid single-use `ticket` | Atomic single-step verify & consume; replay returns `401` |
| `POST /v1/auth/logout` | Exact | If present, exact same origin | Any valid Bearer | Revokes session & immediately closes its SSE streams |
| `GET /v1/vaults`, `GET /v1/vaults/:vaultKey/{status,check,snapshots,backups}`, `GET /v1/events` | Exact | If present, exact same origin | Valid Bearer (`read` or `read_write`) | Local scripts without `Origin` + valid Bearer allowed; `check` strictly read-only |
| `POST /v1/vaults/:vaultKey/{snapshot,backup/sync}` | Exact | If present, exact same origin | Valid Bearer (**`read_write` required**) | Explicit JSON `Content-Type`, bounded body, caller `requestId` |
| `GET /v1/requests/:requestId` | Exact | If present, exact same origin | Valid Bearer bound to originating session | Returns bounded outcome for requests created by this session only |

   - Sessions live for the daemon lifetime (no hard timeout), capped at 32 with FIFO eviction (eviction immediately closes that session's SSE streams), plus per-session and global SSE connection caps.
   - HTTP routes reject caller-supplied `cwd`, `vaultRoot`, `isWrite`, raw command names, and unknown fields; `GET /v1/vaults/:vaultKey/check` forbids `fix` and `cleanJunk`.
   - Built-in probe page (`GET /`, ~50–80 lines zero-dependency HTML): reads `#ticket` and immediately clears URL via `history.replaceState()`; served with `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, strict CSP (`script-src` fixed hash/nonce, `connect-src 'self'`, `frame-ancestors 'none'`, `base-uri 'none'`, no external resources); renders vault names/paths/warnings/errors strictly via `textContent`; supports both `#ticket` bootstrap and controlled WebView private session injection; defaults to `read` scope.
   - On daemon restart (0 TCP ports), D2b shells rediscover via IPC and re-issue a session; plain browsers enter a disconnected state instructing the user to re-run `qbase ui` (never blindly retry old random ports with stale Bearer tokens).

4. **Strict Vault Resolution, Thin-Invalidation SSE & Budgeted Cross-Platform Watching**:
   - **`resolveRegisteredVaultStrict(vaultKey)` & end-to-end root pinning (`runtime-registry.ts`, `commands.ts`, `backup.ts`)**: validates `/^vk_[0-9a-f]{16}$/`, confirms unique active registry entry (not unregistered), requires `realpath()` success (fail closed, no fallback), verifies `computeVaultKey(realpath) === vaultKey`, parses `.qbase/config.yaml` directly at that root, verifies registered `vaultId` consistency if present, and re-verifies identity under lock before writes. HTTP execution pins the resolved `vaultRoot` through the entire call chain (`commands.ts`, `backup.ts`, etc.) with **no parent-directory `findQbaseRoot()` fallback**, and enforces normalization & boundary checks on derived vault paths and backup targets. Auto `tryTouchVaultRegistry()` must not silently rebind an existing path whose `vaultId` changed; it preserves a conflict marker until explicit re-registration.
   - **Thin-invalidation `/v1/events[?vaultKey=<vk>]`**:
     - Signals are **never** a source of truth; clients always re-fetch authoritative `GET` endpoints on initial `ready`, reconnect, window focus, and before critical mutations.
     - Emits immediate `ready` event carrying `instance_id`, watch state, and any degradation reason; sends lightweight heartbeats; before reconnecting with an existing Bearer token, clients must re-verify target instance identity (avoiding sending stale Bearer tokens to a foreign/restarted port) and handle `401`, `daemon.draining`, and `instance_id` changes distinctly.
   - **Budgeted watcher state machine (`maxWatchedVaults = 2`)**:
     - Watchers are owned per physical vault and shared across multiple SSE subscribers of the same vault; total live OS watchers never exceed budget.
     - When a new vault needs a watcher at capacity: evict vaults currently in the 5-second zero-subscriber grace period first; if still full, evict LRU active vault (LRU updated only by subscription activation / user activity, never by file events). Preempted connections stay open for global and `vault.mutated` events and receive `watch.degraded` (`reason: "preempted" | "os_limit"`).
   - **Write-echo coalescing without dropping external edits**:
     - On write completion, emit `vault.mutated` immediately; during the 300–500ms echo window, record `dirtyPending = true` on watcher activity instead of dropping events, emitting one trailing `vault.dirty` when the window ends; per-vault debounce (250–300ms) enforces a max-wait cap.
   - **Semantic `vaults.changed` notifications**:
     - CLI `vault register` / `unregister` and auto-registration notify a live daemon via lightweight IPC (or semantic snapshot diff), broadcasting `vaults.changed` only on real membership/identity/name/path/`watchEnabled` changes (excluding standalone `lastSeenAt` touches); HTTP read endpoints avoid unnecessary `lastSeenAt` writes; `unregister` tears down that vault's watcher and notifies subscribers.
   - **Cross-platform `fs.watch` safeguards**:
     - Linux uses Node 24 `recursive: true` with a **path-segment `ignore` function** pruning `.git`, `.qbase/local`, `.obsidian`, `.workbuddy`, and `node_modules` (both directory and descendants), plus safeguards so large-vault initialization does not block the main event loop or 1500ms IPC `health`;
     - Unified degradation, conservative invalidation, and **vault identity re-verification** on watcher errors, empty filenames, sleep/wake, directory replacement, external drive remount, symlink-outside-vault, and Windows `ReadDirectoryChangesW` overflow/handle contention.

## MODIFIED

- `packages/core/package.json`: export `./daemon-protocol`.
- `packages/runtime-node/src/daemon.ts`: extract `executeTrackedCommand()`, add `http.ensure` / `http.issue_ticket` / `http.issue_session` / `registry.changed` IPC ops (preserving 4-state discovery and `release_id` compatibility), expose optional `http_origin` in `DaemonInfo` and `health`, harden Unix fallback socket dir checks and Windows Named Pipe / `daemon.json` ACL checks, and implement phased HTTP+IPC shutdown preserving `drained: false` lock retention.
- `packages/runtime-node/src/runtime-registry.ts`, `commands.ts`, `backup.ts`: add `resolveRegisteredVaultStrict(vaultKey)`, pin exact `vaultRoot` across the HTTP execution chain without `findQbaseRoot()` parent fallback, add derived/backup path boundary checks, and preserve conflict markers on `vaultId` change in `tryTouchVaultRegistry()`.
- `packages/runtime-node/src/cli.ts`: add `qbase ui` (issues ticket via IPC and opens `http://127.0.0.1:<port>/#ticket=<t>` or prints URL with `--no-open`) and display optional `http_origin` in `qbase daemon status`.
- `docs/spec/protocol-v0.md §8`: reconcile after verification on `desktop-v0`.

## Verification Scenarios

1. **Tracked execution, identity & draining**: concurrent `http.ensure` coalesces to one listener and closes the listener on metadata publication failure; `qbase ui` and credential issuance enforce IPC identity (`instance_id`/`install_id`/`release_id`/`channel`) and reject `unknown`/`draining` or mismatched `release_id` for `read_write`; HTTP write in progress during `qbase update` / `shutdown` keeps IPC control plane responsive, returns `drained: false` on timeout while holding the instance lock (updater aborts without swapping launcher), and completes locked writes even after client disconnect (outcome verifiable via session-bound `GET /v1/requests/:requestId`); `daemon.draining` closes slow SSE consumers cleanly within bounded shutdown.
2. **Authorization & credential security matrix**: `Host` / `Origin` (including duplicate raw headers, `Origin: null`, `localhost`, cross-origin) rejected across all endpoints; `POST /v1/auth/exchange` rejects missing `Origin` and single-use ticket replay (`401`); `read` scope session rejected on write `POST` routes (`403`); `logout` and FIFO eviction (33rd session) immediately close associated SSE streams; `daemon.json`, logs, and errors never contain `ticket` or `session_token`; Unix fallback dir ownership/non-symlink/`0700` checks and Windows Named Pipe + `daemon.json` ACL cross-user isolation verified; `GET /v1/vaults/:vaultKey/check` rejects `fix`/`cleanJunk` and unknown body/query fields.
3. **Strict vault resolution & end-to-end root pinning**: Chinese directory names, spaces, symlinks, parent/child nested vaults (verifying `commands.ts`/`backup.ts` never fall back to parent vault via `findQbaseRoot()`), derived/backup path traversal attempts, unregistered vaults, offline/missing paths, and swapped `vaultId` on same path (preserving conflict marker until explicit re-register) all behave deterministically.
4. **SSE & watcher state machine**: `ready` event + reconnect instance-identity verification + authoritative refresh; shared watcher across multi-tab same-vault subscribers; 3rd vault evicts grace-period vault before active LRU; external edit during 300–500ms post-write echo window produces trailing `vault.dirty` (never silently lost); watcher error/directory replacement/remount re-verifies vault identity; `lastSeenAt`-only touch does not trigger `vaults.changed` feedback loop; `unregister` stops active watcher.
5. **Built-in probe page & `qbase ui`**: `GET /` serves strict CSP / `no-store` / `no-referrer`, clears `#ticket` via `history.replaceState()`, exchanges for `read` session, fetches `/v1/vaults`, and consumes `fetch()` SSE live events.
6. **Cross-platform resource baseline**: 5-vault 10k-file benchmark verifying Linux `/proc/self/fdinfo` inotify watch count pruning, RSS/CPU/event-loop latency without starving IPC `health`, and clean degradation on simulated `ENOSPC`/`EMFILE`.
7. **Core boundary**: `@qbase/core` remains 100% free of `node:` / DOM imports (`pnpm verify` passes).

## 验证与见证

- [PR #11 独立评审](https://github.com/zgq354/qbase/pull/11#discussion_r4958778320) 指出 Git 对象库和裸备份仓内部链接可越界。修复前真实 HTTP 快照回归失败，修复后覆盖外置对象目录与裸仓嵌套引用链接。实现与回归见 `e2a92c0`，同步至 §8。
- `pnpm verify` 覆盖共享协议边界、IPC 与 HTTP 并发、认证、断连查结果、持锁写入期间更新中止、严格仓根和 SSE 生命周期。`loopback.test.ts` 注入 `ENOSPC` / `EMFILE`。Windows CI 在一次性 runner 上用两个标准用户验证管道和元数据拒绝跨用户访问。
- `pnpm build && node scripts/daemon-baseline.mjs` 用五仓各一万文件和五路 SSE 检查延迟与监听预算。Linux 基线每仓 100 个生成目录和 500 个应剪枝子目录，观察到 115、230、230、230、230 个 inotify watch。CI 同时运行 macOS、Windows 基线。资源数与时延依赖平台和文件布局。
- Chromium 走查覆盖票据兑换、清空 fragment、只读清单、登记变化、纯文本渲染和停服提示。监听异常采用保守失效和身份复验，物理设备休眠、拔插及系统真实配额耗尽未逐一制造。
