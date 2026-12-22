# Delta: Daemon D1a — Unified Command Context & Per-Vault Write Lock

- **Status**: Verified & reconciled into `docs/spec/protocol-v0.md` (`D1a` only; no daemon IPC server, HTTP API, or GUI)
- **Date**: 2026-12-15
- **Target Spec**: `docs/spec/protocol-v0.md` (§8)

> 规范去向：原 `protocol-v0.md` §8 已按主体拆分，本变更对应现行权威规范见 [../runtime-and-ipc.md](../runtime-and-ipc.md)。

## ADDED

1. **OS-released per-vault write lock (`<vault>/.qbase/local/write.lock.sqlite`)**:
   - Uses Node 24 built-in `node:sqlite` (`DatabaseSync`) with an exclusive `BEGIN IMMEDIATE` write transaction on a dedicated lock database under `.qbase/local/` (carries no business data; `@qbase/core` remains 100% zero-dependency).
   - Process crash or `SIGKILL` automatically releases the lock at the OS/SQLite layer, eliminating stale `O_EXCL` lock-file deletion races.
   - Bounded retry wait with explicit `VaultLockBusyError` (`code: "LOCK_BUSY"`) on timeout; diagnostic holder info (`holder`, `pid`, `command`, `requestId`, `acquiredAt`) is written to `.qbase/local/write.lock.info.json` for diagnostics only and never used to force-break a live lock.
2. **Unified command execution context (`CommandExecutionContext`)**:
   - Captures `requestId`, canonical `repoRoot` (`realpath`-normalized when available), caller `cwd`, `holder` (`"cli" | "daemon"`), and active lock ownership.
   - Outer write-command entry points acquire the per-vault write lock **once**; nested internal write calls (e.g., `snapshot save --auto-ingest` invoking `asset ingest` and `backup sync`) reuse the active context without self-deadlock.
   - Explicit caller `cwd` propagation removes implicit `process.cwd()` reliance in path-resolving commands (`workspace init`, `eject`, `asset add`).
3. **Complete write-command coverage & Git staging guard**:
   - Covers `init`, `snapshot save / restore`, `asset add / ingest / checkout / commit`, `check --fix / --clean-junk`, `backup add / remove / sync`, and `workspace init / archive`.
   - `snapshot save` excludes `.qbase/local/` from staging even if an existing repository's `.gitignore` omitted `.qbase/local/`.

## MODIFIED

- None to existing CLI flags, output format, or exit codes (preserves partial-success exit code `1` when snapshot succeeds but backup fails).

## Verification Scenarios

1. Two independent OS processes concurrently run `snapshot save --auto-ingest` on the same vault → serialized safely without corruption or self-deadlock.
2. While Process A holds the vault write lock, Process B times out with `LOCK_BUSY` and reports holder diagnostics.
3. While Vault A holds its write lock, Vault B acquires its own lock and executes `snapshot save` immediately without blocking.
4. When Process A holding the lock is terminated via `SIGKILL`, two competing processes attempt to acquire the lock → exactly one acquires first, the other waits or receives `LOCK_BUSY`, with zero double-write or deadlock.
5. `snapshot save` on a repository whose `.gitignore` lacks `.qbase/local/` never stages or commits `.qbase/local/write.lock.sqlite` or `.qbase/local/write.lock.info.json`.
6. `@qbase/core` remains 100% free of `node:` imports (`pnpm verify` passes).
