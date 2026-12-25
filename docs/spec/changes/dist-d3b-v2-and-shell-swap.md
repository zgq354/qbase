# Delta: Distribution D3b — `schema_version: 2`, Option B Internal Launcher, Atomic Shell Swap & Desktop-First Bootstrap

- **Status**: Verified & reconciled (merged into `main` via PR #20)
- **Date**: 2026-12-17
- **Target Spec**: `docs/spec/protocol-v0.md` (§8)

> 规范去向：原 `protocol-v0.md` §8 已按主体拆分，本变更对应现行权威规范见 [../distribution-and-update.md](../distribution-and-update.md) 与 [../desktop-shell.md](../desktop-shell.md)（注：本文中目标通道缺失 `gui` 组件归为 `unavailable` 的旧规则已被一等状态 `not_published_on_channel` 取代，以 [../distribution-and-update.md](../distribution-and-update.md) §6 为准）。

## Scope & Non-Goals

- **In Scope**:
  - `dl-qbase` `schema_version: 2` bucketed component distribution (`blobs/<module>/<aa>/<sha256>.<ext>` for `node`, `git`, `cli`, `ui`, `gui`, plus CLI-only `win32-x64-portable`), trusted `ui_manifest_sha256` binding, deterministic v2→v1 local receipt projection, durable migration marker, preserved `--update-capabilities` + new `--distribution-capabilities`, 2-hop migration (`D1d 48c5b86 → v1 bridge → v2 with UI`), and recoverable dual-manifest publishing across all release entrypoints (`publish-cli.mjs`, `build.mjs`, `stage.mjs`, `sign-macos-git.mjs`, `release.mjs`);
  - Cross-platform pure-Node streaming-bounded `.tar.gz` extraction for `ui` (`node:zlib` + strict POSIX ustar subset validator aligned with D3a `StaticUi` limits) and explicit per-component extraction bounds;
  - Option B internal canonical managed launcher (`<managedRoot>/bin/qbase` on Unix, `<managedRoot>\bin\qbase.cmd` on Windows) with exact script templates, 2-phase crash-recoverable launcher migration inside `update.lock.sqlite`, external `~/.local/bin/qbase` optional forwarder (refusing unmanaged collisions), and Desktop-first `--uninstall`;
  - Dedicated Shell private control IPC (`shell.sock` / Named Pipe + `shell.json`) implementing `status` and `quit_for_update`, updater-owned Daemon readiness for non-daemon scenarios, `gui-update-state.json` schema + 8-row disk-truth crash-recovery table, `qbase gui install / update / status`, macOS APFS `RENAME_SWAP` via signed helper inside the verified staging `.app`, Windows `ReplaceFileW` with bounded retry, and same-volume atomic first-install path;
  - macOS dynamic `ActivationPolicy::Regular` (window open) ↔ `Accessory` (0-window tray) + `RunEvent::Reopen` + `--background` cold-launch / single-instance distinction + running-process canonical bundle URL check;
  - Desktop-first engine bootstrap via a dedicated shell-lifecycle Tauri command restricted strictly to the `install` WebView + trusted local origin, cross-installer OS lock (`<managedRoot>/../preview.install.lock`) shared by `install.sh` / `install.ps1` / Node / Rust, live cached `gui_update` hint passed from Tauri shell to `packages/ui`, and Windows GUI CI artifact export + authorized `main`-only production GUI publish gate.
- **Non-Goals**:
  - No deletion of historical `objects/` from R2 (deferred until v2 has run cleanly in production for 1+ week and full cross-channel/history/bridge/portable/migration-test reference audit is completed);
  - No detached manifest cryptographic signature / anti-rollback transparency log in D3b (HTTPS origin + SHA-256 + hardcoded client publisher trust anchors for signed GUI; manifest signing deferred to a dedicated follow-up Delta);
  - No automatic tampering with macOS Dock plist or killing Dock, and no `sudo` or Windows UAC elevation prompts;
  - No business `tauri::command` handlers or `@qbase/core` Node/DOM/Tauri imports (G0 / G2 remain strict).

## ADDED

### 1. `schema_version: 2` Manifest, Trusted UI Digest Binding & 2-Hop Migration

- **Remote v2 manifest (`channels/v2/<channel>.json`, `Cache-Control: no-store`)**:
  ```ts
  {
    schema_version: 2;
    release_plan_id: string; // immutable plan ID shared by v1, v2, and history manifest
    channel: "stable" | "preview" | "canary";
    version: string;
    published_at: string;
    components: {
      ui: {
        path: string;               // "blobs/ui/<aa>/<sha256>.tar.gz"
        sha256: string;             // 64-char hex of ui.tar.gz archive
        size: number;               // exact archive byte size
        format: "tar.gz";
        ui_version: string;
        ui_manifest_sha256: string; // 64-char hex of exact ui/ui-manifest.json UTF-8 bytes
      };
      platforms: Record<
        "linux-x64" | "darwin-arm64" | "win32-x64",
        {
          node: ComponentRef;
          git: ComponentRef;
          cli: ComponentRef;
          portable?: ComponentRef;  // win32-x64 only; remains CLI-only
          gui?: GuiComponentRef;    // optional signed shell archive (.app.zip on macOS, .zip on Windows)
        }
      >;
    };
  }
  ```
  - Every `ComponentRef` has `{ path, sha256, size, format }` (`format: "tar.gz" | "zip"`).
  - `GuiComponentRef` extends `ComponentRef` with `{ gui_version: string; bundle_id?: string }` (on macOS, `.app.zip` is the CLI-consumable `blobs/gui/<aa>/<sha256>.zip` archive while `.dmg` remains the human-downloadable installer).
  - **Client-pinned publisher trust anchors**: Expected macOS `CFBundleIdentifier` (`me.zgq.qbase.tray`), Developer ID / Team ID, and Windows Authenticode publisher are pinned in client code / trusted build configuration (never trusted solely from the online manifest).
  - **Strict path reconstruction**: Clients reconstruct `blobs/<module>/<sha256.slice(0,2)>/<sha256>.<ext>` from module name, validated 64-char lowercase hex `sha256`, and allowed extension, requiring exact equality with `ref.path` on `https://dl-qbase.zgq.me` (`redirect: "error"`, exact byte size + SHA-256 verification).
- **Trusted UI digest binding & `testRelease()` verification**:
  - At publish time, the publisher computes `ui_manifest_sha256 = sha256(dist/ui-manifest.json)` and records it in v2 `components.ui`.
  - At install/update time, after extracting `ui.tar.gz` into `release.<id>/ui/`, the updater verifies `sha256(ui/ui-manifest.json) === expected.ui_manifest_sha256`, runs D3a `StaticUi` verification, and records `ui_manifest_sha256` in `release-v2.json`.
  - Both `qbase update check` and `qbase update` verify actual on-disk `sha256(ui/ui-manifest.json) === manifest.components.ui.ui_manifest_sha256` AND `StaticUi` integrity — catching simultaneous tampering of both JS assets and local `ui-manifest.json`.
  - `testRelease()` for v2 targets runs an offline self-check subcommand (reusing `StaticUi` without calling `daemon start` or contending on startup/instance locks) to assert `ui_mode === "full"` before launcher swap.
- **Deterministic local v1 receipt projection & durable migration state**:
  - **Preserve `--update-capabilities`** output byte-for-byte for historical D1d updaters; add `--distribution-capabilities` returning `{ schema_version: 1, manifest_versions: [1, 2], ui_bundle: true, internal_launcher: true, gui_swap: true }`.
  - Inside each v2 `release.<id>/`:
    - Project `preview.json` deterministically from the v2 manifest itself (never fetching a separate online v1 manifest during switch), writing exact `schema_version: 1`, `channel`, `version`, and flat `${platform}-node`, `${platform}-git`, `${platform}-cli` SHA-256 fields required by `install-identity.ts` and `distribution.ts` recovery;
    - Write `release-v2.json` (`schema_version: 2`, `channel`, `version`, `release_plan_id`, `ui_version`, `ui_manifest_sha256`, `ui_archive_sha256`, resolved `node`/`git`/`cli` hashes).
    - Keep `install.json` and `update-state.json` schemas unchanged.
  - **Durable v2 migration marker (`<managedRoot>/v2-migrated.json`)**: Written when an installation first commits a v2 release.
    - **Capability matrix**:
      - Historical D1d (`48c5b86`): `--update-capabilities` only, reads v1 `channels/<channel>.json`.
      - v1 bridge release: passes D1d `--update-capabilities`, adds `--distribution-capabilities`, understands Option B + v2 manifests (may have probe-only UI when installed via v1).
      - v2 release: full `--distribution-capabilities` + verified `ui/` (`ui_mode === "full"`).
    - **v2→v1 fallback rule**: Permitted **only** when `channels/v2/<channel>.json` returns explicit HTTP `404` AND `<managedRoot>/v2-migrated.json` does **not** exist AND the current release has no `release-v2.json`. Corrupt, missing-on-v2, or conflicting `release-v2.json` fails closed (never treated as "unmigrated"). Rolling back to a v1 bridge release preserves `v2-migrated.json` so subsequent updates do not silently downgrade back to v1; rollback refuses any target that cannot understand the current install state.
- **Cross-platform streaming-bounded extraction**:
  - `ui.tar.gz` is extracted in pure Node (`node:zlib` gunzip stream with running uncompressed byte counter — aborting mid-stream before buffering exceeds limit) + strict POSIX ustar parser (rejecting PAX/GNU extensions, malformed/truncated headers, absolute paths, `..`, duplicate entries, symlinks/hardlinks/special files, Windows reserved device names `CON/PRN/AUX/NUL/COM1-9/LPT1-9`, and case-insensitive collisions).
  - UI limits aligned with D3a `StaticUi`: max 256 entries, `ui-manifest.json` ≤ 64 KiB, single asset ≤ 8 MiB, total assets ≤ 16 MiB, total uncompressed archive ≤ 32 MiB; only `index.html`, `ui-manifest.json`, and single-level ASCII `assets/<name>.{js,css}` allowed.
  - Core components (`node`, `git`, `cli`) enforce per-component entry count, expanded size, and no cross-component overwrite checks; only known Unix `git` helper symlinks pointing to sibling `git` in the same directory are permitted (`cli` and `ui` allow zero symlinks).
  - **Windows portable policy**: Explicitly locked as **CLI-only** (`win32-x64-portable.zip` keeps existing `install_kind: "portable"`, self-reference exclusion, and no in-place update).

### 2. Recoverable Dual-Manifest Publishing (`scripts/preview/`)

- All preview publish entrypoints (`publish-cli.mjs`, `build.mjs`, `stage.mjs`, `sign-macos-git.mjs`, `release.mjs`) share one release-plan publisher with per-channel mutual exclusion:
  1. **Pre-flight recovery check** (executed before constructing any new plan):
     | Observed R2 pointers | Required action |
     |---|---|
     | `v1` valid legacy (no `release_plan_id`), `v2` HTTP `404` | Legacy-v1-only bootstrap: verify legacy `v1` integrity and record `previous_v1_sha256` as explicit predecessor of the first v2 plan |
     | `v1` valid legacy (no `release_plan_id`), `v2` points to first plan `A` | Verify `A` from immutable history has `previous_v1_sha256 === sha256(v1)` and objects match, then finish switching `v1` to `A` |
     | `v1` and `v2` both HTTP `404` | Refuse implicit publish; require explicit reviewed `--init-from` channel creation |
     | `v1` and `v2` both match prior committed plan | Proceed to build new plan |
     | `v2` points to plan `A`, `v1` still points to prior plan `P` (`A.previous_plan_id === P`) | Load immutable `channels/history/<channel>/<A>.json`, verify objects, finish switching `v1` to `A` before starting any new plan |
     | `v1` and `v2` both point to `A` | Idempotent verify & exit / proceed |
     | Either pointer references an unknown or conflicting plan | Halt immediately without overwriting; preserve state |
     | Explicit operator rollback from `B` to historical plan `R` | Mint a **new** `release_plan_id` recording `previous_plan_id: B` and `rollback_of: R`, reusing `R`'s verified component refs so any mid-rollback interruption reuses the normal forward recovery rule |
  2. Build `packages/ui/dist` and pack deterministic `ui.tar.gz` (recording `ui_manifest_sha256`); `sign-macos-git.mjs` preserves all non-Git module refs (`cli`, `ui`, `gui`, `node`) from the recovered active plan.
  3. Generate `v1`, `v2`, and immutable `channels/history/<channel>/<release_plan_id>.json` (containing full `v1`, `v2`, and `previous_plan_id`; refusing to overwrite an existing `release_plan_id` with different content).
  4. Upload and read-back verify all `objects/`, `blobs/`, and the immutable history manifest (`immutable` cache header) **before** touching any channel pointer.
  5. Switch and verify `channels/v2/<channel>.json` (`no-store`), then switch and verify `channels/<channel>.json` (`no-store`).
- **Authorized GUI publish chain**:
  - `desktop-v0` workflows only build, sign, and export CI/verification artifacts (never publishing production manifests).
  - Production `gui` entries enter the unified release plan exclusively through protected `main` release workflows sharing the channel write lock, verifying artifact source revision, SHA-256, signature identity, and `gui_version`.
  - Until Windows Authenticode signing is configured in protected `main` workflows, production v2 manifests omit `win32-x64.gui` (never publishing unsigned production GUI), while CI uploads Windows `qbase-tray.exe` as a workflow artifact for real-device testing.

### 3. Option B Internal Managed Launcher, 2-Phase Migration & Uninstall

- **Exact launcher templates** (no arbitrary relative paths):
  - Unix internal canonical launcher (`<managedRoot>/bin/qbase`, regular file `0755`, non-symlink): reuses exact existing managed template:
    ```sh
    #!/bin/sh
    # qbase-preview
    dir="$HOME/.local/share/qbase/preview/release.<id>"
    exec "$dir/bin/node" "$dir/cli.mjs" "$@"
    ```
    (also accepting the escaped canonical absolute `dir="..."` form).
  - Unix optional external forwarder (`~/.local/bin/qbase`, regular file `0755`, non-symlink):
    ```sh
    #!/bin/sh
    # qbase-preview-forwarder
    exec "$HOME/.local/share/qbase/preview/bin/qbase" "$@"
    ```
    (also accepting the escaped canonical absolute path form).
  - Windows internal canonical launcher (`<managedRoot>\bin\qbase.cmd`): unchanged exact single-line CRLF template `@"%~dp0..\release.<id>\node.exe" "%~dp0..\release.<id>\cli.mjs" %*\r\n`.
- **Fail-closed lookup rules**:
  - Rust `paths::launcher()` and Node `managed-launcher.ts` check `<managedRoot>/bin/qbase` first; if it **exists** but is a symlink, corrupt, or fails exact template validation, **fail closed** (never silently fall back to `~/.local/bin/qbase`).
  - Legacy fallback to `~/.local/bin/qbase` is permitted **only** when `<managedRoot>/bin/qbase` is strictly absent (`ENOENT`), and `~/.local/bin/qbase` passes full `# qbase-preview` ownership & template verification (never trusting marker alone).
- **2-phase crash-recoverable Option B migration (inside `update.lock.sqlite`)**:
  - **Phase 0 (Legacy transaction recovery)**: Recover any existing `update-state.json` first (recognizing both legacy `~/.local/bin/qbase` and new `<managedRoot>/bin/qbase` in `tx.launcher_path`, and preserving D1c startup gate exception compatibility).
  - **Phase 1 (Launcher convergence — runs even if `needsUpdate === false`)**: If `<managedRoot>/bin/qbase` does not yet exist (or `~/.local/bin/qbase` is still a legacy `# qbase-preview` script):
    1. Atomically write `<managedRoot>/bin/qbase` pointing to the **currently active old release**;
    2. If `~/.local/bin/qbase` exists and passes full legacy `# qbase-preview` validation, atomically replace it with `# qbase-preview-forwarder` pointing to `<managedRoot>/bin/qbase` (if unmanaged, leave untouched and report error);
    3. Verify both entrypoints resolve to the identical active release (if interrupted between steps 1 and 2, next run converges idempotently without CLI/Shell split-brain).
  - **Phase 2 (Standard single-pointer release update)**: Execute the existing atomic `update-state.json` transaction solely against `<managedRoot>/bin/qbase`.
- **Desktop-first & Option B `--uninstall` (`site/install.sh`, `site/install.ps1`)**:
  - Stops running Daemon via `<managedRoot>/bin/qbase` when `~/.local/bin/qbase` is absent;
  - Preserves all existing guards (nested `DATA_HOME` refusal, live PID refusal, symlink protection, orphan release blocking);
  - On Unix, removes `~/.local/bin/qbase` **only** if it passes exact `# qbase-preview` or `# qbase-preview-forwarder` template verification (leaving unmanaged files untouched);
  - On Windows, removes only the exact `<managedRoot>\bin` entry from user `PATH` if present, never altering other user `PATH` entries;
  - Preserves vaults, `<DATA_HOME>/backups/`, `registry.yaml`, Skills, and any installed `.app` / `qbase-tray.exe`.

### 4. Dedicated Shell Private Control IPC (`quit_for_update`), `gui-update-state.json` & Atomic Shell Swap

- **Dedicated Shell private control IPC**:
  - Tauri shell binds a per-user private control endpoint inside `<DATA_HOME>/runtime/` (`0700` dir): Unix UDS `shell.sock` (with 96-byte short-path fallback matching `daemon.sock`) / Windows Named Pipe with owner-only DACL, publishing `0600` metadata `<DATA_HOME>/runtime/shell.json`:
    ```ts
    {
      ipc_protocol_version: 1;
      token: string;
      ipc_path: string;
      shell_instance_id: string;
      pid: number;
      install_id: string;
      daemon_instance_id: string | null;
      canonical_path: string;
      gui_version: string;
    }
    ```
  - Authenticated newline-delimited JSON ops (`{ id, token, op, payload }`):
    - `status`: returns `{ shell_instance_id, pid, install_id, daemon_instance_id, canonical_path, gui_version, has_window: boolean }`;
    - `quit_for_update({ transaction_id, expected_shell_instance_id, expected_install_id })`: verifies identity match, cancels reconnects, synchronously revokes any active Web session via Daemon IPC `http.revoke_session` (reporting revocation status; never silently ignoring failure), destroys any open windows, replies `{ ok: true, data: { had_window: boolean, session_revoked: boolean } }`, and exits the shell process cleanly **without shutting down the Daemon**.
  - Updater independently confirms `old_pid` exited before swapping, and after launching the new shell queries `shell.json` + `status` to verify new `shell_instance_id`, `gui_version`, `canonical_path`, and `daemon_instance_id`.
  - If an older shell is running without `shell.json` / control IPC, `qbase gui update` refuses automatic swap and instructs the user to quit the app manually and re-run.
- **Non-daemon & Daemon-absent handling during `qbase gui install / update`**:
  - Follows existing 4-state daemon discovery (`absent | running | confirmedDead | unknown`, `protocol-v0.md §8`): while holding `update.lock.sqlite`, if discovery is strictly `absent` or `confirmedDead`, the updater starts and verifies the owned Daemon via its own lock-held `startDaemonBackground` helper (matching D1d updater-authorized startup) **before** launching the new shell — so the new shell always discovers a healthy running Daemon with zero lock contention and zero identity-check bypass. On any `unknown` state (corrupt metadata, health timeout, foreign identity, or `draining`), stop immediately without auto-starting.
- **Independent GUI swap transaction (`<managedRoot>/gui-update-state.json`)**:
  - Serialized under `<managedRoot>/update.lock.sqlite`. **Both core updates (`qbase update`) and GUI operations (`qbase gui install/update`) check BOTH `update-state.json` and `gui-update-state.json` immediately upon acquiring `update.lock.sqlite` before any network call or early return.**
  - Schema:
    ```ts
    {
      schema_version: 1;
      transaction_id: string;
      state: "staging" | "stopping_old" | "swapping" | "verifying_new" | "committed" | "rolled_back" | "recovery_required";
      swap_method: "atomic_install" | "rename_swap" | "replace_file_w";
      target_path: string;
      staging_path: string;
      backup_path: string;
      old_version: string | null;
      new_version: string;
      old_sha256: string | null;
      new_sha256: string;
      signer_identity: string;
      shell_was_running: boolean;
      had_window: boolean;
      old_pid?: number;
      new_pid?: number;
      daemon_instance_id?: string;
      started_at: string;
      finished_at?: string;
      error?: string;
    }
    ```
  - **Bundle/binary digest definition**: On Windows, `old_sha256` / `new_sha256` are SHA-256 of the `.exe` bytes; on macOS (`.app` directory), they are deterministic canonical bundle content digests (SHA-256 over sorted `<relpath>\0<file_sha256>\n` across `Contents/`, paired with `signer_identity` and `CFBundleShortVersionString`), never comparing `.app.zip` archive hashes against an unpacked `.app` directory.
  - **Pre-swap persistence & disk-truth recovery decision table**:
    - Persist `state: "swapping"` to `gui-update-state.json` **before** invoking native swap. On recovery, always inspect actual on-disk identity & digests of `target_path`, `staging_path`, and `backup_path` first to determine whether swap already occurred:
    | Observed state & disk truth on lock entry | Required recovery action |
    |---|---|
    | `staging` / `swapping` with disk still holding `old_sha256` at `target_path` (swap not yet executed) | Clean staging and safely cancel or resume |
    | `stopping_old` (old shell exited, `target_path` still `old_sha256`) | Restore previous running state or continue swap |
    | `swapping` or `verifying_new` with `target_path === new_sha256` (swap succeeded) and new shell passes `status` handshake | Mark `committed`, then remove backup |
    | `swapping` or `verifying_new` with `target_path === new_sha256` and no running new shell (pre-launch or `new_pid` not yet persisted) | After confirming no competing shell instance exists, launch & verify new shell; if verification fails and `new_pid` is confirmed exited, run rollback rule below |
    | `verifying_new` (`rename_swap` / `replace_file_w`), new shell failed AND `new_pid` confirmed exited | Reverse swap (`RENAME_SWAP` / `ReplaceFileW` back), verify old target, mark `rolled_back` |
    | `verifying_new` (`atomic_install`, first install with no prior target/backup), new shell failed AND `new_pid` confirmed exited | Remove only the newly placed `target_path` (verified `new_sha256`), mark `rolled_back` (never attempting a nonexistent reverse swap) |
    | `verifying_new`, `new_pid` still alive or exit/absence unconfirmable | **Forbid auto-rollback**; preserve both backup & target, mark `recovery_required` |
    | Target path, digest, signature, or process identity mismatch | Halt automatic mutation; mark `recovery_required` with manual recovery steps |
  - Mid-swap user launch competition: if the user clicks the Dock icon / exe while a GUI swap transaction is active in `update.lock.sqlite`, single-instance + lock/state check prevents spawning a competing half-swapped instance.
- **Native swap helper & first-install atomic placement**:
  - **macOS (`RENAME_SWAP` helper)**: Ship a tiny signed native helper `Contents/Helpers/qbase-swap-helper` inside the signed `.app` bundle (signed with the same Developer ID & Team ID, verified by `codesign --verify` + SHA-256 from the verified **staging** `.app` so even upgrades from older shells without a helper have a trusted helper). It validates both paths are on the same APFS volume (`statfs`), refuses cross-volume/non-APFS, and invokes `renameatx_np(AT_FDCWD, staging, AT_FDCWD, target, RENAME_SWAP)`.
  - **macOS target & duplicate-copy safety**: Before swapping `~/Applications/qbase.app` or writable `/Applications/qbase.app`, verify (a) running process `canonical_path` / `NSRunningApplication.bundleURL` matches `target_path` (refusing swap if running from a mounted DMG or alternate directory), (b) no duplicate copy with `me.zgq.qbase.tray` exists across `/Applications` and `~/Applications`, and (c) `codesign --verify --deep --strict`, pinned Team ID, `arm64` arch, and notarization ticket pass.
  - **Windows (`%LOCALAPPDATA%\qbase\gui\qbase-tray.exe`, `ReplaceFileW`)**: Verify Authenticode signature & pinned publisher on the staging `.exe` **before** calling `ReplaceFileW`, confirm `old_pid` exit, invoke `ReplaceFileW` via a dedicated short-lived PowerShell/native helper process with bounded backoff retry (handling transient AV / WebView2 locks), re-verify Authenticode + `new_sha256` on the final target `.exe`, relaunch, verify `status` handshake, then delete `.bak`.
  - **First-time `qbase gui install` (`swap_method: "atomic_install"`)**: When `target_path` does not exist, stage on the same volume and atomically `rename(staging, target)` (refusing to overwrite if `target_path` appeared concurrently).
- **macOS dynamic `ActivationPolicy::Regular/Accessory`, `RunEvent::Reopen` & `--background`**:
  - Window open → `Regular`; all windows closed → `Accessory`; `RunEvent::Reopen` → open/focus window + `Regular`.
  - Cold launch without `--background` (user clicking Dock / Finder / Spotlight) → immediately opens main window in `Regular`.
  - Launch with `--background` (auto-start or post-update when `had_window === false`) → stays 0-window `Accessory`.
  - Single-instance callback checks incoming argv: a second launch carrying `--background` **must not** unexpectedly pop open a window on an already-running 0-window tray instance; only explicit user launch without `--background` opens/focuses the window.

### 5. Desktop-First Bootstrap, Cross-Installer Lock & Live `gui_update` Hint

- **Trusted local bootstrap command (shell lifecycle, not business IPC)**:
  - Add a dedicated shell-lifecycle Tauri command `bootstrap_managed_core({ channel, enable_cli })` in `packages/shell-tauri` (does not violate zero business `tauri::command`):
    - Strictly gated inside the command handler: caller WebView label must be the dedicated `"install"` window AND current URL must be exact trusted local `install.html` (rejecting Loopback HTTP origins, main business WebView, other local pages, and subframes);
    - Parameters strictly limited to `{ channel: "preview" | "canary" | "stable", enable_cli: boolean }` — page can never pass URLs, paths, or shell commands;
    - Uses `ureq` with TLS enabled (`rustls`), `redirect: "error"`, strict byte/timeout limits, and verifies component SHA-256 + `ui_manifest_sha256` before committing `<managedRoot>/bin/qbase` (and optional `~/.local/bin/qbase` forwarder + `PATH` only when `enable_cli === true`).
- **Cross-installer OS mutual exclusion (`<managedRoot>/../preview.install.lock`)**:
  - Place the cross-installer lock in the **stable parent directory** `<managedRoot>/../preview.install.lock` (never inside `<managedRoot>` which `--uninstall` deletes, avoiding Unix unlink-inode races and Windows open-handle directory removal failures).
  - **Unified interoperable lock protocol**: All 4 parties (`site/install.sh`, `site/install.ps1`, Node updater, and Rust Desktop-first bootstrap) use the exact same OS lock primitive per platform — Unix `flock` (reusing existing system Perl `flock` in `install.sh` + native `flock` in Node/Rust) and Windows exclusive file open (`CreateFileW` / `FileShare.None`) — with zero Node/SQLite dependency so shell installers work before Node exists.
  - **Strict lock acquisition order**: Any operation needing both locks must always acquire `preview.install.lock` **before** `update.lock.sqlite` (never in reverse). `--uninstall` holds `preview.install.lock` until `<managedRoot>` removal and cleanup finish completely.
  - After downloading artifacts, Desktop-first bootstrap re-checks under lock for existing installations, orphan releases, or concurrent CLI install/uninstall before committing.
- **Live non-blocking `gui_update` hint data flow**:
  - Tauri shell knows its own `gui_version` (`CARGO_PKG_VERSION`) and runs a non-blocking, cached (6-hour TTL, exponential backoff on offline/error, never blocking boot) fetch of `channels/v2/<channel>.json` comparing `components.platforms.<current>.gui.gui_version` via strict semver (`major.minor.patch[-prerelease]`; uncomparable or absent → `{ state: "unavailable" }`).
  - Shell passes the latest cached `gui_update` inside `window.qbaseSession` at window creation (`{ token, scope, gui_update }` for D3a/D3b UI; omitted in legacy string injection; browser `qbase ui` stays `{ state: "unavailable" }`). If the first background check finishes after a window is already open, D3b explicitly accepts delivering the updated cache on the next window open (no extra Tauri command or mid-session injection required).
  - `packages/ui/src/{client.ts,main.tsx}` reads `gui_update` from `window.qbaseSession` (defaulting to `{ state: "unavailable" }`) and renders a non-intrusive update banner when `state === "available"`.

## MODIFIED

- `packages/runtime-node/src/{managed-launcher,install-identity,distribution,daemon,cli}.ts`: Option B exact templates + 2-phase migration, `schema_version: 2` updater + `ui_manifest_sha256` + streaming-bounded pure-Node `ui.tar.gz` extraction, `--distribution-capabilities`, `release-v2.json` + `v2-migrated.json`, deterministic `preview.json` projection, same-version UI repair, `qbase gui install / update / status`, `gui-update-state.json` recovery, and Shell control IPC client.
- `packages/shell-tauri/{Cargo.toml,src/{platform/paths,daemon/client,shell/mod,shell/lifecycle}.rs,pages/install.html}`: Option B internal launcher lookup + fail-closed rules, Shell private control IPC (`shell.sock` / Named Pipe + `shell.json`, `status`, `quit_for_update`), dynamic `ActivationPolicy::Regular/Accessory` + `RunEvent::Reopen` + `--background` single-instance guard, `bootstrap_managed_core` command with WebView/origin guard + `<managedRoot>/../preview.install.lock`, and cached `gui_update` hint injection.
- `packages/ui/src/{client.ts,main.tsx}`: read optional `gui_update` from `window.qbaseSession` (defaulting to `unavailable`) and render non-intrusive shell update banner.
- `scripts/preview/{release,publish-cli,build,stage,sign-macos-git}.mjs`: unified recoverable dual-manifest (`v1` + `v2` + immutable history) publisher, pre-flight recovery table, explicit rollback, `ui.tar.gz` + `ui_manifest_sha256`, `blobs/<module>/<aa>/<sha256>.<ext>`, and CLI-only `win32-x64-portable`.
- `site/{install.sh,install.ps1}`: `<managedRoot>/../preview.install.lock` mutual exclusion, Option B internal launcher + optional external forwarder, and Desktop-first `--uninstall` (including internal-launcher daemon stop and surgical Windows `PATH` cleanup).
- `scripts/preview/{migration.test.mjs,verify.mjs,sign-macos-git.test.mjs}`, `packages/runtime-node/src/distribution.test.ts`, `packages/shell-tauri/smoke.mjs`: preserve legacy fixtures while adding real D1d `48c5b86` 2-hop migration, `v2` fetch mocks, internal launcher + forwarder verification, dual-manifest `sign-macos-git` tests, and Option B smoke coverage.
- `.github/workflows/{ci,release-preview,release-macos-shell}.yml`: Windows `qbase-tray.exe` CI artifact export, macOS signed `qbase-swap-helper` packaging, dual-manifest checks, and `main`-only production GUI publish authorization.
- `docs/spec/protocol-v0.md §8`: reconcile D3b contracts after verification on `desktop-v0`.

## Verification Scenarios

1. **2-Hop Migration, Trusted UI Digest & Capability Matrix**:
   - Real historical D1d CLI (`48c5b86`) + historical installer → v1 bridge release (`--update-capabilities` byte-identical) → v2 full UI release;
   - Simultaneous tampering of both a JS asset and local `ui-manifest.json` is caught via `ui_manifest_sha256` mismatch and triggers `needsUpdate: true` + new immutable `release.<id>` (never mutating active dir);
   - Corrupt `release-v2.json` fails closed (never treated as unmigrated); rolling back to v1 bridge preserves `v2-migrated.json` so remote `404` on v2 does not silently downgrade to v1;
   - v2→v1 fallback occurs **only** on explicit `404` for unmigrated channels, never on `5xx`/timeout/parse error.
2. **Recoverable Dual-Manifest Publishing**:
   - First-time legacy-v1-only bootstrap interrupted after switching `v2` resumes cleanly via `previous_v1_sha256`; both pointers `404` refuses implicit publish without `--init-from`;
   - Plan A switches `v2` then crashes before switching `v1`; subsequent `sign-macos-git.mjs` or `publish-cli.mjs` recovers plan A from immutable history and finishes `v1` first without clobbering A's UI/CLI/GUI refs;
   - Explicit rollback mints a new `release_plan_id` (`previous_plan_id: B`, `rollback_of: R`) and recovers cleanly if interrupted between `v2` and `v1`; real `site/install.sh` & `site/install.ps1` compatibility tests pass.
3. **Option B 2-Phase Migration & Uninstall**:
   - Crash injection at every step of Phase 1 (before internal write, between internal write and forwarder conversion) converges cleanly on retry; existing legacy `update-state.json` recovers cleanly before Phase 1; `needsUpdate === false` still migrates launcher;
   - Corrupt internal launcher fails closed without falling back to `~/.local/bin/qbase`; unmanaged `~/.local/bin/qbase` is refused on install and untouched on `--uninstall`; Desktop-first install without external CLI uninstalls cleanly via internal launcher.
4. **Shell Control IPC, `gui-update-state.json` & Non-Daemon Scenarios**:
   - `quit_for_update` revokes session, destroys window, exits old shell while keeping Daemon alive; updater handles no-Daemon, no-old-shell, legacy shell without IPC (refuses auto-swap), and mid-swap Daemon exit without `update.lock.sqlite` deadlock;
   - Crash recovery covers every state in the disk-truth recovery table (including post-swap pre-`verifying_new`, pre-`new_pid` persistence, `atomic_install` failure without reverse swap, and refusing auto-rollback when `new_pid` is still alive/unconfirmed); mid-swap Dock click and concurrent `qbase update` serialize cleanly.
5. **Extraction Bounds, Desktop-First Bootstrap & `gui_update` Hint**:
   - Malformed tar, streaming gunzip overflow, case-insensitive collision, Windows reserved device names, and unauthorized symlinks are rejected; Git helper symlink allowlist passes;
   - Business Loopback WebView attempting to call `bootstrap_managed_core` is rejected; concurrent CLI install, `--uninstall`, updater, and Desktop-first bootstrap serialize cleanly on `preview.install.lock` (including crashed lock-holder recovery); `gui_update` handles offline, timeout, older, newer, and uncomparable versions without blocking startup.
6. **Real-Device macOS Dock & Windows Swap Gates**:
   - macOS arm64 signed & notarized builds (`~/Applications` & writable `/Applications`): pin to Dock → 0-window update → stays 0-window `--background` → Dock click opens window (`Reopen` → `Regular`) → open-window update → relaunched app binds to pinned Dock tile (single icon, `AXIsApplicationRunning = true`, no `?`, unique PID, expected bundle URL) → close (`Accessory`) → Quit → cold Dock click opens window (`Regular`) → duplicate Bundle ID / running-from-DMG refuses blind swap;
   - Windows 10 clean user environment: first-time `atomic_install`, `ReplaceFileW` swap + rollback under transient locks, WebView2 cold start & dark/light mode feel.
