# Delta: Daemon D1d — Multi-Channel Update Foundation, Instance Identity & Crash-Safe Rollback Hardening

- **Status**: Verified & reconciled
- **Date**: 2026-12-16
- **Target Spec**: `docs/spec/protocol-v0.md` (§8)

> 规范去向：原 `protocol-v0.md` §8 已按主体拆分，本变更对应现行权威规范见 [../distribution-and-update.md](../distribution-and-update.md) 与 [../runtime-and-ipc.md](../runtime-and-ipc.md)（§1–§2）。

## Scope & Non-Goals

- **In Scope**:
  - Three-track update channel routing (`stable | preview | canary`) on existing `schema_version: 1` manifests;
  - Four-generation smooth upgrade migration from previously installed `preview` / `portable` clients;
  - Immutable `release_id` & `channel` daemon identity, lock-aware 4-state daemon discovery, and deterministic 5-state in-lock crash recovery;
  - Branch/CI/publish isolation so Desktop v0 can iterate on `desktop-v0` without leaking unverified releases into `preview`;
  - Fixing the existing Windows portable archive validator mismatch (`stage.mjs` vs `install.json`).
- **Non-Goals**:
  - No Loopback HTTP/SSE API, file watcher, Web UI, or Tauri shell (deferred to D2a/D2b/D3 on `desktop-v0`);
  - No `schema_version: 2` manifest or R2 bucket path migration (`blobs/<module>/<aa>/<sha256>.<ext>` remains in D3);
  - No anonymous public release of `stable` / `canary` without separate distribution authorization.

## ADDED

1. **Three-Track Update Channels & Strict Channel Resolution (`install-identity.ts`, `distribution.ts`, `cli.ts`)**:
   - Allowlisted channels: `stable | preview | canary` (default `preview`). Reject any unknown or malformed channel name before network access.
   - Manifest endpoint: `https://dl-qbase.zgq.me/channels/<channel>.json`; enforce `manifest.schema_version === 1` and `manifest.channel === requestedChannel`.
   - Extend `InstallMetadata` (`release.<id>/install.json`, `schema_version: 1`) with optional `channel?: "stable" | "preview" | "canary"`. Keep `release.<id>/preview.json` as the per-release component receipt filename for backward compatibility (filename does not determine channel).
   - Strictly separate **`currentChannel`** and **`targetChannel`**:
     - `currentChannel` is resolved exclusively from the installed release:
       - `install.json.channel` valid and matches `receipt.channel` → use that channel;
       - legacy `install.json` without `channel` → fall back to `receipt.channel`;
       - both legacy and missing `channel` → default to `preview`;
       - invalid value or conflict between `install.json` and `receipt` → fail closed with metadata corruption error.
     - `targetChannel` precedence: CLI `--channel <name>` > `QBASE_CHANNEL` env var (CLI output explicitly notes the override source) > `currentChannel`.
   - CLI surface:
     - `qbase update check [--channel <name>] [--json]`: read-only check sharing the exact same channel resolution and update decision function as `qbase update` (Skill digest check reported independently and never blocks channel diagnostics).
     - `qbase update [--channel <name>] [--json]`: updates/switches atomically and records `targetChannel` in the new release's `install.json` + receipt.
   - Unified update decision (preserves same-version component updates such as macOS signed Git refreshes; never uses lexicographical or SemVer comparison on Git SHA version strings):
     ```ts
     const needsUpdate =
       targetChannel !== currentChannel ||
       installed.version !== manifest.version ||
       parts.some((part) => installed[`${platform}-${part}`] !== hashes[part]);
     ```

2. **Four-Generation Smooth Upgrade Migration Contract**:
   - **Pre-updater `preview` (e.g. `c889898`, `update check` only)**: retain controlled installer migration path.
   - **Pre-D1c / D1b updater (writes no `install.json`, holds no update lock, does not stop old daemon)**: require explicit daemon stop before upgrade (or verified migration entry); D1d explicitly accepts a D1d release staged by an older updater that carries `preview.json` without `install.json`.
   - **D1c managed updater (`install.json` without `channel`)**: seamlessly resolves `currentChannel` via `receipt.channel` (`preview`). Note that first-time upgrade from D1c still executes D1c's updater, so migration verification explicitly documents recovery guidance if a pre-upgrade `health` timeout causes D1c to skip draining.
   - **Legacy Windows `portable` (pre-D1c updater inside ZIP)**: cannot be protected retroactively by D1d code; docs, release notes, and Skill guidance explicitly instruct legacy portable users to re-download rather than run `qbase update`. New portable builds continue to fail fast with `PORTABLE_INSTALL_UNSUPPORTED`.

3. **Immutable `release_id` / `channel` Daemon Identity & Lock-Aware 4-State Discovery (`daemon.ts`, `distribution.ts`)**:
   - Preserve `install_id` semantics (canonical `installRoot` hash, backward compatible with D1b/D1c) and add immutable `release_id` (canonical release directory / platform component manifest digest) and `channel` to `DaemonInfo` and IPC `health` responses.
   - Replace boolean `running` discovery with explicit 4-state `Discovery`:
     - `absent`: no `daemon.json` **and** instance lock confirmed acquirable/unheld;
     - `running`: valid `daemon.json` and live IPC `health` matching expected identity (and `draining !== true`);
     - `confirmedDead`: `daemon.json` present, PID confirmed dead (`ESRCH`), **and** instance lock confirmed acquirable with metadata re-verified under lock (guards against a new daemon holding the instance lock before overwriting `daemon.json`);
     - `unknown`: corrupted/unreadable `daemon.json`, PID alive but IPC `health` timed out or reports `draining: true`, instance lock held without matching live metadata, or ambiguous ownership.
   - Self-update only treats `absent` and `confirmedDead` as no-daemon; `unknown` aborts cleanly before launcher swap.
   - Prevent concurrent ordinary `daemon start` (including `--foreground`) from racing with update swap via shared update-lock/exclusion coordination; define explicit updater-authorized target launch path.
   - Stopping the old daemon passes expected `instance_id` (abort and re-evaluate on mismatch); starting the new daemon never reuses an already-running old instance and cross-checks `health` against `instance_id`, `install_id`, `release_id`, and `channel`.
   - CLI write forwarding rejects same-version daemons whose `release_id` differs from the calling CLI.

4. **In-Lock Pre-Update Crash Recovery (5-State Decision Table) & All-Target Capability Gate**:
   - Persist update intent, `from_release`, `to_release`, and previous launcher content **before** stopping the old daemon.
   - Upon acquiring `<previewRoot>/update.lock.sqlite`—**before** any network call or `allSame` short-circuit—verify that the current launcher actually points to the calling release (reject updates invoked from a superseded release) and recover any unfinished transaction **as well as legacy D1c `rolled_back` records where `daemon_was_running === true` lacks confirmed restoration (`old_daemon_restored !== true`) or the old daemon is not actually running** (for legacy D1c `update-state.json` lacking persisted launcher bytes, only allow trusted launcher reconstruction if `from_release` directory and metadata are intact and verified; if old-daemon recovery fails, transition to `recovery_required` or halt with manual recovery guidance):

| Observed State Under Update Lock | Deterministic Recovery Action |
|---|---|
| `daemon_was_running = false`, old launcher active | Close unfinished transaction; keep current state |
| `daemon_was_running = false`, new launcher active | Finalize (`committed`) transaction |
| `daemon_was_running = true`, old launcher active, old daemon healthy (`draining !== true`) | Close unfinished transaction; keep current state |
| `daemon_was_running = true`, old launcher active, old daemon confirmed exited | Restart old daemon; only close transaction if restart succeeds (otherwise retain `recovery_required` state, never mark terminal `rolled_back`) |
| `daemon_was_running = true`, new launcher active, new daemon identity & health verified (`draining !== true`) | Finalize (`committed`) transaction |
| `daemon_was_running = true`, new launcher active, new daemon failed **and** confirmed exited | Restore old launcher & restart old daemon; record terminal `rolled_back` only when old daemon is confirmed restored (otherwise retain `recovery_required`) |
| Identity conflict, `unknown` / `draining` daemon, or new daemon not confirmed exited | **Never** immediately swap launcher back; preserve both releases, halt automatic mutation, print manual recovery guidance (updating legacy assertions in `distribution.test.ts:528,565`) |

   - **All-Target Channel Capability Gate**: every release reachable via channel switch, switch-back, or rollback—**including `preview`**—must pass offline staged self-test verifying D1d channel capability (beyond `--version` and `init`) so `canary → preview` or rollback cannot land on a pre-D1d CLI that breaks bidirectional switching. Only historical pre-D1d clients performing their first migration into D1d receive an explicit compatibility exception.

5. **CI Isolation, Unified Publish Authorization & Windows Portable Validator Fix**:
   - `.github/workflows/ci.yml`: add `desktop-v0` to `pull_request.branches`.
   - `.github/workflows/release-preview.yml`: gate publish job on `if: github.ref == 'refs/heads/main'` and invoke `node scripts/preview/publish-cli.mjs --publish --channel preview`.
   - Unified publish source authorization across **all** publish entrypoints (`scripts/preview/stage.mjs`, `scripts/preview/publish-cli.mjs`, `.github/workflows/release-macos-native.yml` and its publish scripts): reject unauthorized refs/sources before writing remote manifests; enforce single-writer per channel and upload-objects-then-verify-then-swap-manifest ordering.
   - `scripts/preview/publish-cli.mjs`: strict CLI argument parser (reject unknown, duplicate, or invalid flags); separate routine same-channel publish from explicit new-channel bootstrap (`--init-from <reviewed-base-manifest>`, requiring reviewed base manifest, rewriting `channel`, and validating all platform digests; never silently falls back to `preview` when target channel is missing).
   - `scripts/preview/stage.mjs` & `publish-cli.mjs`: add `install.json` to the Windows portable archive allowlist and validate `install_kind === "portable"` + `channel`; share portable metadata generation across `build.mjs` and `publish-cli.mjs`; omit self-referential `win32-x64-portable` digest from embedded portable receipt.

## MODIFIED

- `packages/runtime-node/src/install-identity.ts`: add optional `channel` to `InstallMetadata`, compute `release_id`, and enforce channel conflict/corruption checks.
- `packages/runtime-node/src/daemon.ts`: expose `release_id` & `channel` in `DaemonInfo` / `health`, implement lock-aware 4-state discovery, expected-`instance_id` stop, and `release_id`-aware CLI forwarding checks.
- `packages/runtime-node/src/distribution.ts`: implement multi-channel resolution, unified component-aware `needsUpdate`, pre-stop transaction persistence, in-lock 5-state crash recovery, and all-target capability self-test.
- `packages/runtime-node/src/cli.ts`: support `--channel <name>` on `qbase update` and `qbase update check`, and report `QBASE_CHANNEL` overrides explicitly.
- `site/install.sh` & `site/install.ps1`: detect existing managed installs (supporting `$HOME`, absolute Unix path, and Windows launcher formats) and direct users to managed `qbase update` instead of bypassing update lock/drain (retaining controlled migration only for pre-updater releases).
- `docs/spec/protocol-v0.md §8`: reconcile multi-channel identity, 4-state discovery, and 5-state crash recovery after full verification.

## Verification Scenarios

1. **Unified update decision matrix**: same channel/version/digests → no-op; same channel/version + changed component SHA-256 (e.g. `darwin-arm64-git`) → updates; different channel + same version/digests → switches and persists `channel`; invalid channel or conflicting `install.json`/`receipt` → fails closed.
2. **Historical CLI migration regression**: drive upgrades using actual historical CLI artifacts (pre-D1c `preview` without `install.json`, D1c `preview` without `channel`, legacy Windows portable ZIP) rather than static fixtures alone; confirm D1d accepts old-updater-staged `preview.json`-only releases and rejects new portable installs with zero parent-directory writes.
3. **4-state discovery & concurrency**: instance lock held without `daemon.json`, old PID dead (`ESRCH`) while a new daemon holds the instance lock before writing `daemon.json`, concurrent `daemon start` / `--foreground` racing after discovery, corrupted `daemon.json`, and alive PID with timed-out or `draining: true` IPC `health` all classify as `unknown` (or blocked) and abort update cleanly; `stopDaemon` rejects mismatched `instance_id`; same-version differing-`release_id` daemon blocks write forwarding.
4. **In-lock crash recovery**: simulate crash with `daemon_was_running = false` (before and after swap), crash after launcher swap before `committed`, old daemon `draining: true`, rollback with old daemon restart failure (`recovery_required`, not terminal `rolled_back`), legacy D1c `rolled_back` transaction with `daemon_was_running = true` where the old daemon was not restored (must be re-verified under lock and recovered or marked `recovery_required`, never skipped as terminal), unconfirmed new daemon exit (must not swap launcher back), and legacy D1c `update-state.json` lacking launcher bytes (verified reconstruction vs manual halt); verify next `qbase update` executes recovery under lock before network access.
5. **Bidirectional channel switch & rollback**: `preview → canary → preview` with real managed daemon; verify all-target capability gate rejects targets lacking D1d channel support (including `preview` during switch-back/rollback).
6. **CI, unified publish authorization & real Windows portable ZIP**: verify `ci.yml` covers `desktop-v0`, `release-preview.yml` / `release-macos-native.yml` / `stage.mjs` / `publish-cli.mjs` refuse unauthorized refs/sources before writing remote manifests, `publish-cli.mjs` rejects bad flags and missing-channel fallback, and `stage.mjs` validates real portable ZIPs built by both `build.mjs` and `publish-cli.mjs` (plus real Windows managed upgrade coverage, not skipped on Windows).
7. **Core boundary**: `@qbase/core` remains 100% free of `node:` imports (`pnpm verify` + `pnpm site:sync` pass).
