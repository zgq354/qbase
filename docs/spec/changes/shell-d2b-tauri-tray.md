# Delta: Shell D2b — Thin Tauri v2 Tray Shell (Form A) Minimal Vertical Slice

- **Status**: Verified & reconciled (merged into `main` via PR #20; user-facing GUI marked `(experimental)`)
- **Date**: 2026-12-17
- **Target Spec**: `docs/spec/protocol-v0.md` (§8)

> 规范去向：原 `protocol-v0.md` §8 已按主体拆分，本变更对应现行权威规范见 [../desktop-shell.md](../desktop-shell.md)、[../runtime-and-ipc.md](../runtime-and-ipc.md) 与 [../distribution-and-update.md](../distribution-and-update.md)（§7.1）。

## 验证范围

[PR #12](https://github.com/zgq354/qbase/pull/12) 经独立评审后同步至 §8。[三平台 CI](https://github.com/zgq354/qbase/actions/runs/50014076941) 验证了编译、单元测试、临时受管 CLI 联调及调试打包。联调覆盖真实 UDS / Named Pipe、会话注销后 401、外来安装隔离和退出确认。评审补充了会话失效后的重连与缺失安装时的退出场景。

以下 Verification Scenarios 仍是发布验收清单。签名公证工作流需受保护环境手动派发，LaunchServices、WebView2、实际更新、关窗内存回收、发布包体积与 Gatekeeper 须真机验证。

## Scope & Non-Goals

- **In Scope**:
  - Minimal Form-A thin Tauri v2 Rust shell in `packages/shell-tauri/` (~5–10 MB, no bundled Node 24, Git, or business SPA);
  - Zero business `tauri::command` handlers: all vault reads, writes, and live updates continue to flow strictly over D2a Loopback HTTP / SSE;
  - 0-window pure tray resident lifecycle (macOS `ActivationPolicy::Accessory`), single-instance lock, destroy-on-close WebView memory reclamation, and graceful daemon shutdown on tray Quit;
  - Deterministic managed CLI launcher discovery (no reliance on interactive shell `PATH`), UDS / Windows Named Pipe IPC client for `health` / `http.issue_session` / `shutdown`, private `initialization_script` injection of `window.qbaseSession`, and seamless window transition/recreation across daemon self-updates;
  - Decoupled CI build/check workflow and macOS signing & notarization workflow reuse (`macos-signing`).
- **Non-Goals**:
  - No `packages/ui` full SPA or `dl-qbase` `schema_version: 2` / `qbase gui install` distribution (deferred to D3);
  - No automatic runtime download when managed CLI is missing (D2b displays a clear local install guide; desktop-first bootstrap belongs to D3);
  - No auto-start / login-item OS registration in D2b unless explicitly opted in later;
  - No Rust toolchain requirement added to `pnpm verify`.

## ADDED

1. **Form-A Thin Shell Package (`packages/shell-tauri/`)**:
   - Contains only Rust shell lifecycle, tray icon/menu, minimal static fallback/transition HTML pages (CLI-missing guide and updating/reconnecting placeholder), and Tauri v2 bundle configuration.
   - Exposes **zero** business `tauri::command` APIs. WebView navigation is restricted to the daemon's verified loopback origin (`http://127.0.0.1:<port>/`) and built-in local fallback pages.

2. **Deterministic Managed Launcher, 4-State Discovery & Runtime Verification**:
   - Resolves `<DATA_HOME>/runtime/` identically to `@qbase/runtime-node` (honoring `QBASE_DATA_HOME`, `XDG_DATA_HOME`, macOS `~/Library/Application Support/qbase`, Windows `%LOCALAPPDATA%\qbase`).
   - Resolves and validates the managed CLI launcher deterministically without relying on GUI `PATH` (matching `managed-launcher.ts` `assertLauncher()`):
     - macOS / Linux: `$HOME/.local/bin/qbase` (regular file, non-symlink, full managed template validation supporting both canonical absolute path and `$HOME` forms);
     - Windows: `%LOCALAPPDATA%\qbase\preview\bin\qbase.cmd` (regular file, non-reparse-point, exact single-line managed launcher template).
   - Computes expected `install_id` from canonical managed `previewRoot` (`sha256(canonical(previewRoot)).slice(0, 12)`) so the shell only manages daemons belonging to the current managed installation and never hijacks foreign or source-checkout daemons.
   - Reuses 4-state discovery semantics (`absent | running | confirmedDead | unknown`): only `absent` and `confirmedDead` may trigger daemon startup; `unknown`, `draining`, or foreign-owned daemons (including a foreign daemon sharing the same `DATA_HOME`) must never be hijacked or stopped.
   - Independently derives and verifies `ipc_path` before sending any IPC `token` (reproducing Unix 96-byte short-path fallback, directory ownership/`0700`/non-symlink checks, and Windows Named Pipe / `daemon.json` ACL checks).
   - When no managed CLI is installed, displays a clear local installation guidance view instead of crashing or attempting network downloads.

3. **Private IPC Client, Session Injection & Update-Safe Window Transition**:
   - Speaks newline-delimited JSON IPC (`{ id, token, op, payload }`) directly over Unix Domain Socket or Windows Named Pipe using the protected `token` from `<DATA_HOME>/runtime/daemon.json` (`0600`), matching exact D2a wire contracts:
     - `health`: verifies `ipc_protocol_version === 1`, `pid`, `instance_id`, `install_id`, `release_id`, `channel`, and `daemon_version` against `daemon.json`, and strictly requires `draining === false`;
     - `http.issue_session` / `http.issue_ticket`: sends `payload: { instance_id, install_id, release_id, channel, scope: "read" }` (`read_write` reserved for D3 UI);
     - `shutdown`: sends `payload: { expectedInstanceId, drainTimeoutMs }` and reads `data.drained`.
   - On startup or window open: if discovery is `absent` or `confirmedDead`, starts the daemon via the verified managed launcher (`daemon start`, `windowsHide` / detached without terminal flash) and waits for IPC `health` readiness.
   - Creates the WebView window on demand and injects `window.qbaseSession = "<session_token>";` via Tauri v2 `initialization_script` before `probe.ts`'s nonce script executes:
     - Injection is strictly scoped to the verified loopback `origin` top-level `/` document; external navigation, cross-origin redirects, and new-window escapes are blocked;
     - Never re-injects an old token on reload/refresh or into local placeholder pages; local placeholder pages run in a separate credential-free WebView, and reopening destroys the old WebView context before issuing a fresh session;
     - Session tokens never appear in URLs, command-line arguments, logs, or disk files.
   - Rust holds the active session token in memory for revocation: `POST /v1/auth/logout` disables redirects and sends exact `Host: 127.0.0.1:<port>`, `Authorization: Bearer <token>`, `Content-Type: application/json`, and body `{}` (`Origin` omitted or exact same-origin).
   - **Daemon self-update window transition & cancellation**:
     - If the shell is in 0-window tray state during an update, no window is opened; the next "Open qbase" call transparently discovers the new `instance_id`, issues a fresh session, and opens the new `origin`.
     - If a window is currently open when the bound daemon enters `draining`, changes `instance_id`, loses its authenticated session, or its loopback `origin` becomes unreachable:
       1. Closes the old credentialed WebView (preserving window geometry) and shows a credential-free local "Updating & reconnecting..." placeholder instead of leaving a stale error page;
       2. Runs a bounded reconnect loop that rediscovers the owned daemon (`install_id` match, `draining === false`) and issues a fresh session;
       3. Destroys the placeholder and creates a fresh WebView at the preserved geometry against the new `origin`;
       4. On timeout or failure, displays an actionable retry/diagnostic state in the local fallback view.
     - Closing the window or invoking tray `Quit` immediately cancels any in-flight reconnect task so late completions can never recreate a window or respawn a daemon.

4. **Tray Lifecycle, Destroy-on-Close & Clean Quit**:
   - Launches in 0-window pure tray mode (macOS `ActivationPolicy::Accessory`); enforces single instance via `tauri-plugin-single-instance` (second launch focuses or creates the main window).
   - Intercepts window `CloseRequested` to cancel any pending reconnect, **destroy** the WebView window (reclaiming WebKit / WebView2 memory) while keeping the tray process resident at 0 windows, and revoke the closed window's session via `POST /v1/auth/logout` (best-effort).
   - Tray menu:
     - Production menu: `Open qbase`, read-only `Status` line, `Quit`.
     - Dev-only item (`#[cfg(debug_assertions)]` or explicit `QBASE_DEV=1`): `Open in Browser` (issues a single-use `#ticket` via IPC and opens the system browser). Never shown in production builds.
   - **Quit behavior**:
     1. Cancels any pending reconnect and revokes any active shell-held Web session (`POST /v1/auth/logout`, best-effort);
     2. Checks daemon ownership (`install_id` match): if an owned daemon is running, sends IPC `shutdown` with `{ expectedInstanceId, drainTimeoutMs }`;
     3. If `data.drained === true`, confirms the original daemon instance actually exited before exiting the tray (leaving 0 orphan daemon processes);
     4. If `data.drained === false` (in-flight write still running; daemon is already in irreversible drain and will exit once writes finish), refuses to force-kill or auto-restart, keeps the tray alive, and notifies the user to retry shortly; never stops daemons belonging to a different `install_id` (even within the same `DATA_HOME`).

5. **Decoupled CI & macOS Signing/Notarization Workflows**:
   - `pnpm verify` remains pure JS/TS and does not require Rust.
   - Add a dedicated CI job (path-filtered to `packages/shell-tauri/**` and workflow files) verifying `cargo check` / `cargo test` across macOS, Windows, and Linux.
   - Add a manual/protected macOS build, codesign (`--deep --strict`), and notarization workflow reusing the existing `macos-signing` environment for the thin `.app` / `.dmg` artifact.

## MODIFIED

- `.github/workflows/ci.yml`: add path-filtered `shell-tauri` check/test job (non-blocking for unrelated JS/docs PRs).
- `docs/spec/protocol-v0.md §8`: reconcile Form-A thin shell boundary after verification on `desktop-v0`.

## Verification Scenarios

1. **0-window resident & destroy-on-close memory reclamation**: Launch app via LaunchServices (macOS) / direct binary (Windows); verify 0 windows on boot, tray active, daemon healthy; open window (probe page displays registered vaults + live SSE), close window, verify WebView window count returns to 0 and WebKit/WebView2 helper process is reclaimed while tray & daemon remain alive for 30s+.
2. **Private session injection, navigation confinement & logout revocation**: Verify `window.qbaseSession` authenticates against D2a top-level `/` without `#ticket` in URL, is deleted immediately after read, never appears in logs/args/disk, blocks external navigation / cross-origin redirects / new-window escapes, never re-injects stale tokens into reloads or local placeholders, and closing the window while daemon stays online revokes the session (`401` on reuse; post-Quit connection close also accepted).
3. **Update transition & cancellation**: With window open, trigger daemon `draining`, `instance_id` switch, or `origin` loss on the same `install_id`; verify window transitions through the credential-free reconnecting placeholder and recreates on the new `origin` with a fresh session without restarting `.app`; verify closing the window or clicking `Quit` mid-reconnect cancels the task cleanly without late window recreation or daemon respawn.
4. **Clean Quit & same-`DATA_HOME` ownership isolation**: Tray Quit sends `{ expectedInstanceId, drainTimeoutMs }`, verifies actual daemon exit after `drained: true` leaving 0 orphan processes; when an in-flight write returns `drained: false`, Quit keeps tray alive without force-killing or auto-restarting; when a foreign daemon (`install_id` mismatch) runs under the **same `DATA_HOME`**, shell neither hijacks nor stops it.
5. **Single instance & missing-CLI fallback**: Second launch activates/opens window without spawning a second tray process; when managed launcher is absent, shell displays local install guidance without crashing.
6. **Production menu hygiene**: Production release build omits `Open in Browser`; debug / `QBASE_DEV=1` exposes it.
7. **macOS signing & notarization**: Thin `.app` / `.dmg` (without bundled Node/Git) passes `codesign --deep --strict` and notarization stapling on macOS arm64 and launches cleanly.
