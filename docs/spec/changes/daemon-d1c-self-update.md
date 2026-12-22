# Delta: Daemon D1c — Install Identity, Update Lock & 7-Step Self-Update Rollback State Machine

- **Status**: Verified & reconciled into `docs/spec/protocol-v0.md` (`D1c` only — no Loopback HTTP/SSE API, Web UI, or GUI shell)
- **Date**: 2026-12-15
- **Target Spec**: `docs/spec/protocol-v0.md` (§8)

> 规范去向：原 `protocol-v0.md` §8 已按主体拆分，本变更对应现行权威规范见 [../distribution-and-update.md](../distribution-and-update.md)。

## ADDED

1. **Explicit Install Type & Install Root Identity (`packages/runtime-node/src/install-identity.ts`)**:
   - Introduces optional `install.json` (`schema_version: 1`, `install_kind: "managed" | "portable"`, `install_root?: string`) written by managed installers (`site/install.sh`, `site/install.ps1`), `runSelfUpdate()`, and the Windows portable builder (`scripts/preview/build.mjs`).
   - Backward compatibility for pre-D1c releases (which carry `preview.json` without `install.json`):
     - No `install.json` and no `preview.json` → `source` checkout (self-update rejected with `git pull && pnpm build` guidance).
     - `preview.json` present alongside `qbase.cmd` in the same directory, OR directory basename does not match `^release\.[A-Za-z0-9_-]+$` → `portable` (fixes Windows portable ZIP misdetection where `qbase update` previously created `release.*` and `cache/` in the parent directory).
     - `preview.json` present inside `release.<id>` without co-located `qbase.cmd` → legacy `managed` install with `installRoot = dirname(installDir)`.
   - `qbase update` rejects `portable` installs explicitly with `PORTABLE_INSTALL_UNSUPPORTED` and re-download / managed-installer guidance without writing any files.
   - `daemon.json` `install_id` hashes the canonical `installRoot` (so consecutive `release.*` directories under the same managed preview root share one `install_id`); self-update also accepts legacy D1b `install_id` (`sha256(installDir)`) when checking ownership of an already-running pre-D1c daemon.

2. **Install-Level Update Lock (`<previewRoot>/update.lock.sqlite`)**:
   - Acquires an OS-released `node:sqlite` (`BEGIN IMMEDIATE`) lock at `<previewRoot>/update.lock.sqlite`, independent of per-vault write locks (`.qbase/local/write.lock.sqlite`) and runtime registry locks (`<DATA_HOME>/runtime/registry.lock.sqlite`).
   - Concurrent `qbase update` invocations against the same installation fail fast with `UPDATE_LOCK_BUSY`.

3. **Launcher Swap Bounded Retry (`EBUSY` / `EPERM` / `EACCES`)**:
   - Atomically replaces `launcherPath` via a temporary file in the same directory with bounded retry on transient `EBUSY`, `EPERM`, and `EACCES` errors (aligning `distribution.ts` and `site/install.ps1`).
   - Never unlinks the existing launcher before replacement; if retries are exhausted, removes the temporary file and preserves the previous launcher intact.

4. **7-Step Daemon-Aware Self-Update & Rollback State Machine (`packages/runtime-node/src/distribution.ts`)**:
   1. Resolve install identity, acquire install-level update lock, verify managed launcher ownership, and check preview manifest (short-circuit if already up to date).
   2. Download / verify SHA-256 / stage into immutable `release.<random>` with `preview.json` + `install.json` and pass offline `--version` + isolated `init` smoke self-test **before** touching any running daemon.
   3. Inspect `getDaemonStatus()` and verify whether a running daemon belongs to this installation (`install_id` matches canonical `installRoot` or legacy `installDir`); refuse to stop or hijack daemons owned by other installations.
   4. If an owned daemon is running, send `shutdown` (`stopDaemon`) to drain in-flight writes and wait for actual exit; if refused or drain times out (`stopped === false`), abort cleanly without swapping the launcher or force-killing processes.
   5. Persist minimal update transaction record (`<previewRoot>/update-state.json`) and back up previous launcher content, then swap `launcherPath` atomically with retry.
   6. If an owned daemon was running, start the new daemon from the staged release and verify its IPC `health` handshake (version + `install_id`). On failure, stop any partially started new daemon, restore the previous launcher, best-effort restart the old daemon, record `state: "rolled_back"` in `update-state.json`, clean up the failed stage directory, and throw `UPDATE_ROLLED_BACK`.
   7. Record `state: "committed"` in `update-state.json` and retain the previous known-good release directory untouched.

## MODIFIED

- `packages/runtime-node/src/daemon.ts`: Use `install-identity.ts` for `version` and `computeInstallId()` (eliminating circular imports with `distribution.ts`); extend `startDaemonBackground()` to accept explicit `{ nodePath, cliEntryPath, env, timeoutMs }` options.
- `scripts/preview/build.mjs`: Write `install.json` (`install_kind: "portable"`) into the Windows portable archive.
- `site/install.sh` & `site/install.ps1`: Write `install.json` (`install_kind: "managed"`, `install_root`) into staged releases; add bounded retry around Windows launcher replacement in `site/install.ps1`.
- `docs/spec/protocol-v0.md §8`: Reconcile managed vs portable install identity and daemon-aware self-update rollback boundary after verification.

## Verification Scenarios

1. Portable install detection (both explicit `install.json` with `install_kind: "portable"` and legacy portable layout with `preview.json` + `qbase.cmd` in the same directory) rejects `qbase update` with `PORTABLE_INSTALL_UNSUPPORTED` and creates no files.
2. Concurrent `runSelfUpdate` against the same `previewRoot` fails fast with `UPDATE_LOCK_BUSY` via real `node:sqlite` OS lock.
3. Transient `EBUSY` / `EPERM` / `EACCES` errors during launcher `rename()` succeed on retry; persistent lock errors clean up the temp file and keep the old launcher intact.
4. Running daemon owned by the same installation is drained before launcher swap and restarted on the new version after swap (verified both with real IPC daemon server and lifecycle hooks).
5. Running daemon owned by a different installation (`install_id` mismatch) is neither stopped nor hijacked during update.
6. Owned daemon that fails to drain (`stopped: false`) aborts update before launcher swap and cleans up the staged release.
7. Post-swap new daemon startup / health-check failure rolls back the launcher to the previous release, restarts the old daemon, records `rolled_back` in `update-state.json`, cleans up the failed stage directory, and throws `UPDATE_ROLLED_BACK`.
8. `@qbase/core` remains 100% free of `node:` imports (`pnpm verify` passes).
