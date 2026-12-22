# Delta: Daemon D1b — User-Level Runtime Registry, Private IPC & CLI Forwarding

- **Status**: Verified & reconciled into `docs/spec/protocol-v0.md` (`D1b` only; no Loopback HTTP/SSE API, Web UI, or GUI shell)
- **Date**: 2026-12-15
- **Target Spec**: `docs/spec/protocol-v0.md` (§8)

> 规范去向：原 `protocol-v0.md` §8 已按主体拆分，本变更对应现行权威规范见 [../runtime-and-ipc.md](../runtime-and-ipc.md)。

## ADDED

1. **User-level `<DATA_HOME>/runtime/` directory & instance scoping**:
   - Reuses `resolveLocalDataHome()` (`QBASE_DATA_HOME` overridable) and isolates all rebuildable daemon discovery & runtime state inside `<DATA_HOME>/runtime/` (separate from `<DATA_HOME>/backups/` and install roots).
   - Instance scope is defined by **current OS user + canonical `DATA_HOME`**: Unix Domain Socket (with short-path fallback when path exceeds OS socket limits), Windows Named Pipe (`\\.\pipe\qbase-daemon-<scope-hash>`), and `runtime/daemon.json` (`0600`) share the exact same scope so isolated test/dev instances never collide with a user's live daemon.
2. **Concurrent-safe multi-vault discovery registry (`<DATA_HOME>/runtime/registry.yaml`)**:
   - Protected by a short-lived OS-released `node:sqlite` lock (`runtime/registry.lock.sqlite`) + atomic `tmp + rename` write; never runs Git, vault scans, or backup while holding the registry lock.
   - Tracks physical `vaultKey`, logical `vault_id`, canonical `path`, `name`, `last_seen_at`, and explicit `unregistered` opt-out markers (so ordinary CLI commands do not immediately re-register an explicitly unregistered vault).
   - Detects duplicate logical `vault_id` across distinct existing physical vaults and shared `backup.yaml` target paths across distinct vaults, surfacing structured warnings without silently rebinding backups.
   - Registry failures degrade to diagnostics and never block autonomous single-vault CLI operations.
3. **Private IPC Daemon Server & CLI transparent forwarding (`packages/runtime-node/src/daemon.ts`)**:
   - Control commands (`qbase daemon start [--foreground] / stop / status`, `qbase vault list / register / unregister`, `qbase update`, `qbase skill install`) execute locally in CLI without forwarding.
   - `daemon.json` (`0600`) carries `pid`, `instance_id`, `install_id`, `daemon_version`, `ipc_protocol_version`, `capabilities`, `ipc_path`, `token`, and `started_at`.
   - NDJSON IPC over UDS / Named Pipe authenticates with constant-time `token` verification and supports `health`, `shutdown` (drains in-flight write requests before exit), and `exec` (carries `request_id`, `vault_root`, caller `cwd`, `command`, `args`, `cli_version`; preserves partial-success exit codes and structured results; binds relative paths to caller `cwd` without `process.chdir()`; keeps bounded recent results by `request_id`).
   - Forwarding matrix:
     - No daemon → execute locally (with per-vault write lock);
     - Compatible handshake → forward to daemon;
     - Incompatible protocol/version → reject explicitly with upgrade/restart guidance;
     - Confirmed unsent + dead daemon → clean stale `daemon.json` and fall back locally;
     - Sent write request whose connection drops / times out → throw `OUTCOME_UNKNOWN`, **never** replay locally;
     - Draining / shutting-down daemon → return explicit `DAEMON_UNAVAILABLE`.

## MODIFIED

- `docs/spec/protocol-v0.md §8`: Clarify `<DATA_HOME>/runtime/` isolation (only `runtime/` is rebuildable cache, never `<DATA_HOME>/backups/`), instance scoping, and CLI forwarding / `OUTCOME_UNKNOWN` rules (folded back in this PR after verification).

## Verification Scenarios

1. Two isolated `QBASE_DATA_HOME` instances run concurrently without cross-talk or socket/pipe collision.
2. Two independent CLI processes concurrently register two distinct vaults → both entries survive in `registry.yaml`.
3. Explicitly unregistered vault is not silently re-added by ordinary CLI commands; duplicate `vault_id` and shared backup target across copied vaults are surfaced as warnings.
4. Running daemon handles forwarded `snapshot save` (including partial-success exit code `1` when backup fails) while resolving relative paths against caller `cwd` (never daemon `cwd`).
5. Disconnecting IPC mid-write returns `OUTCOME_UNKNOWN` and does NOT replay the write locally.
6. `qbase daemon stop` drains in-flight requests and exits cleanly, removing `daemon.json` and UDS socket.
7. `@qbase/core` remains 100% free of `node:` imports (`pnpm verify` passes).
8. 客户端半关闭写端仍可收到异步响应。大响应中途断连、非法请求均不影响后续健康检查。
9. 仅在持有作用域锁并重读确认旧实例已退出后清理。归属变化时，未发送的请求重新检查新实例兼容性，无法确认归属则明确报错。停止旧实例不得误停新实例。
10. 排空超时后仍持锁至在途执行结束，空闲连接不阻塞退出。写入后响应损坏或请求标识不匹配均返回 `OUTCOME_UNKNOWN`。
