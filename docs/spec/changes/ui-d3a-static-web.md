# Delta: UI D3a — Pure Static Web UI, Trusted Static Hosting & Write-Scope Negotiation

- **Status**: Verified & reconciled (merged into `main` via PR #20; user-facing UI marked `(experimental)`)
- **Date**: 2026-12-17
- **Target Spec**: `docs/spec/protocol-v0.md` (§8)

> 规范去向：原 `protocol-v0.md` §8 已按主体拆分，本变更对应现行权威规范见 [../distribution-and-update.md](../distribution-and-update.md)、[../runtime-and-ipc.md](../runtime-and-ipc.md)、[../desktop-shell.md](../desktop-shell.md) 与 [../ui-principles.md](../ui-principles.md)（注：本文中浏览器工作台固定只读的旧规则已被后续浏览器可写工作台演进取代，以 [../runtime-and-ipc.md](../runtime-and-ipc.md) §3 为准）。

## Scope & Non-Goals

- **In Scope**:
  - Pure static Web UI package (`packages/ui/`, Vite + React 19 + TypeScript, `base: "./"`, zero runtime dependency on `@qbase/runtime-node`, reusing `@qbase/core/daemon-protocol`) producing `dist/` with `index.html`, hashed `assets/*`, and strict `ui-manifest.json`;
  - Parser-visible Document Shell in `packages/ui/index.html` aligned with the Tauri window background and local placeholder palette (light/dark), plus strict CSP without `unsafe-inline` (`form-action 'none'`, `worker-src 'none'`);
  - Closed trusted static asset hosting in `packages/runtime-node/src/loopback-http.ts`: strict raw URL whitelist before `new Request()`, full directory-chain + manifest-verified serving of `/` (`Cache-Control: no-store`) and `/assets/<file>` (`200` only `Cache-Control: public, max-age=31536000, immutable`, `X-Content-Type-Options: nosniff`, all error responses `no-store`), production stripping/ignoring of `QBASE_UI_DIR`, and safe fallback to the read-only D2a probe page when UI is absent or corrupt;
  - Startup-initialized UI capability negotiation (`ui_mode`, `ui_version`, `api_compat`, `max_scope`) in private IPC `health` and `http.issue_session` (gated by explicit `api_compat: 1` negotiation marker), fixed response schema, atomic check-and-pin semantics (never allowing a `read_write` window to silently downgrade to probe), and instance-bound IPC `http.revoke_session`;
  - Independent active `release_id` (full 64-char lowercase hex SHA-256 matching `install-identity.ts`) & `channel` (matching `preview.json` / `install.json` rules) verification in `packages/shell-tauri/src/platform/paths.rs`, 3-way identity match + post-issuance re-verification before WebView injection, scope-aware `window.qbaseSession` injection (preserving legacy string compatibility), and IPC-first session revocation without sending Bearer to unverified or reused ports;
  - Structured business DTOs, decoders, and sanitized actionable error codes in `@qbase/core/daemon-protocol` (`LOCK_BUSY`, `BINARY_GUARD_BLOCKED`, `VAULT_IDENTITY_MISMATCH`, `VAULT_IDENTITY_UNAVAILABLE`, `BACKUP_TARGET_NOT_FOUND`), session-negotiated error-code compatibility for legacy `decodeReply()`, `GET /snapshots?limit=...`, deterministic `vaultFingerprint` preconditions (`409` on mismatch/unavailable), and strict zero-retry `requestId` write outcome handling;
  - Self-contained managed release fixture verification (staging `packages/ui/dist` into a temporary `release.<id>/ui/`) and migration of existing D2a/D2b regression tests without weakening security assertions;
  - CI coverage updates in `.github/workflows/ci.yml` (`packages/ui/**`, `packages/core/src/daemon-protocol.ts`, and related loopback HTTP paths).
- **Non-Goals**:
  - No `dl-qbase` `schema_version: 2`, R2 bucket/manifest publishing, 2-hop v1→v2 updater migration, or `qbase update` UI repair (deferred to D3b);
  - No `qbase gui install / update`, macOS `RENAME_SWAP` / Dock binding changes, or Desktop-first `.dmg` engine bootstrap (deferred to D3b);
  - No internal managed launcher path migration (Option B lives in D3b);
  - No business `tauri::command` handlers or `@qbase/core` Node/DOM/Tauri imports (G0 / G2 remain strict).

## ADDED

### 1. Shared Protocol DTOs, Error Codes & Deterministic `vaultFingerprint` (`packages/core/src/daemon-protocol.ts`)

- **Error codes & backward compatibility with legacy `decodeReply()`**:
  - Extend `errorStatus` and `ErrorCode` with:
    - `LOCK_BUSY: 409` (mapped from typed lock-busy errors);
    - `BINARY_GUARD_BLOCKED: 422` (mapped via a dedicated typed error thrown by binary guard instead of generic `Error`);
    - `VAULT_IDENTITY_MISMATCH: 409`;
    - `VAULT_IDENTITY_UNAVAILABLE: 409`;
    - `BACKUP_TARGET_NOT_FOUND: 404`;
    - while retaining all existing v1 codes (`BAD_REQUEST`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `METHOD`, `CONFLICT`, `OUTCOME_UNKNOWN`, `TOO_LARGE`, `CONTENT_TYPE`, `LIMIT`, `EXEC_FAILED`, `DRAINING`).
  - **Compatibility rule**: `decodeReply()` keeps its strict `Object.hasOwn(errorStatus, r.code)` whitelist (never accepting arbitrary strings). Because older clients' `decodeReply()` only accepts v1 codes, the server tracks `negotiatedApiCompat` per session:
    - Sessions negotiated with `api_compat: 1` receive the extended error codes above;
    - Legacy / unnegotiated sessions (including D2a/D2b clients and `http.issue_ticket` without `api_compat: 1`) receive legacy v1 codes (`LOCK_BUSY` / `VAULT_IDENTITY_MISMATCH` / `VAULT_IDENTITY_UNAVAILABLE` → `CONFLICT`, `BINARY_GUARD_BLOCKED` → `EXEC_FAILED`, `BACKUP_TARGET_NOT_FOUND` → `NOT_FOUND`).
  - Direct HTTP write responses and `GET /v1/requests/:requestId` inner failure results share the same sanitized error mapping (never exposing raw Git stderr, stack traces, or host absolute paths).
- **Business DTOs & endpoint contracts**:
  - `GET /v1/vaults`: each vault item includes `vaultKey`, `name`, `status` (`"ready" | "missing" | "conflict" | "unavailable"`), `writable: boolean`, `warnings: Array<{ code: string; message: string }>`, and `vaultFingerprint: string | null` (`null` when the vault root cannot be reliably identified).
  - `GET /v1/vaults/:vaultKey/status`: returns working tree changes, staged/untracked counts, current `vaultFingerprint`, and clean/dirty summary.
  - `POST /v1/vaults/:vaultKey/snapshot`: request body accepts `{ requestId, expectedVaultFingerprint, message? }` and **strictly rejects** unknown/privileged flags (such as `allowBinary`). Response DTO exposes `created: boolean`, `commit: string | null`, `changedFiles: number`, `backups: BackupTargetSyncResult[]`, and structured warnings (supporting `exitCode: 0 | 1`).
  - `GET /v1/vaults/:vaultKey/snapshots`: accepts optional query parameter `limit` — strictly a single integer string in `1..100` (default `10`). Duplicate `limit` params, non-integers, out-of-range values, or unknown query parameters return `400 BAD_REQUEST`.
  - `GET /v1/vaults/:vaultKey/check`: read-only only (rejects any write/fix flags such as `fix` or `cleanJunk` with `400 BAD_REQUEST`); preserves the full structured check report for both `exitCode: 0` and `exitCode: 1`.
  - `GET /v1/vaults/:vaultKey/backups` & `POST /v1/vaults/:vaultKey/backup/sync`: request body accepts `{ requestId, expectedVaultFingerprint, targetName? }`. Omitting `targetName` syncs all configured targets (returning `targets: []` when none are configured). Explicitly specifying a `targetName` that does not exist in vault config returns `404 BACKUP_TARGET_NOT_FOUND` (never an empty success array). Each target result explicitly distinguishes `status: "synced" | "offline" | "no-commits" | "failed"` with sanitized detail.
  - `GET /v1/requests/:requestId`: maps inner/outer outcomes into a deterministic client DTO (`outcome: "succeeded" | "partial_success" | "failed" | "unknown"`), explicitly reading inner `data.ok` and `data.exitCode` (since `success(outcome)` wraps outer `exitCode` as `0`):
    - HTTP `200` + `data.ok === true` + `data.exitCode === 0` → `"succeeded"` (delivering `data.data`);
    - HTTP `200` + `data.ok === true` + `data.exitCode === 1` → `"partial_success"` (completed with partial failures, including clean-tree `created: false` + auto-backup failure or `backup.sync` partial failure; render `data.data` details according to `created`, `commit`, and per-target results);
    - HTTP `200` + `data.ok === false` → `"failed"` (render sanitized error and reload authoritative `GET`; note `500` / `EXEC_FAILED` still cannot prove disk was untouched);
    - HTTP `409 OUTCOME_UNKNOWN`, `404` on `/v1/requests/:requestId`, transport disconnect, session change, or malformed/undecodable inner structure → `"unknown"` (never infer success; never replay).
    - Direct write responses returning `404 BACKUP_TARGET_NOT_FOUND` are terminal business errors (`"failed"`), distinct from `404` on `/v1/requests/:requestId` (`"unknown"`).
  - Optional `gui_update` hint descriptor (`{ state: "unavailable" } | { state: "up_to_date" | "available", ... }`), defaulting to `{ state: "unavailable" }` in D3a.
- **Deterministic `vaultFingerprint` specification**:
  - Format: `"vfp1_" + sha256(JSON.stringify({ v: 1, canonicalPath, vaultId: vaultId ?? null, dev: String(stat.dev), ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) }))` (64-char lowercase hex after `vfp1_`), computed from `fs.stat(canonicalRoot, { bigint: true })` and the vault's actual on-disk `vaultId` (if present, else `null`).
  - Covers all three swap cases: (a) vaults with `vaultId`, (b) legacy vaults without `vaultId` replaced at the same path (different `dev/ino/birthtimeNs`), and (c) same-`vaultId` vault replaced by a new directory at the same path.
  - Validation rules on `POST /snapshot` and `POST /backup/sync`:
    - Missing or malformed `expectedVaultFingerprint` (not matching `/^vfp1_[0-9a-f]{64}$/`) → `400 BAD_REQUEST`;
    - Vault root missing or physical identity / `vaultId` cannot be reliably determined → `409 VAULT_IDENTITY_UNAVAILABLE` (writes refused);
    - Computed fingerprint differs from `expectedVaultFingerprint` (checked both at HTTP admission before lock acquisition and re-checked inside the vault execution lock before any business mutation) → `409 VAULT_IDENTITY_MISMATCH`.
  - Mutation guarantee: on any `400`/`409` rejection, Daemon **must not mutate vault content, Git index, commit history, or backup targets** (normal SQLite lock / diagnostic file management in `vault-lock.ts` is permitted).
  - UI captures `vaultFingerprint` at the moment the user initiates/confirms a write action; background `/v1/vaults` refreshes must never silently overwrite an in-flight or confirmed write intent's `expectedVaultFingerprint`.
- **Read-only Git side-effect hygiene (`packages/runtime-node/src/git.ts`)**:
  - Because `git.ts` constructs an explicit sanitized environment for Git child processes (not inheriting arbitrary `process.env`), pass `GIT_OPTIONAL_LOCKS: "0"` explicitly into the Git subprocess env builder for read-only HTTP vault queries (`status`, `snapshots`, `check` without fix, `backups`).

### 2. Closed Trusted Static UI Hosting & UI Capability Negotiation (`packages/runtime-node`)

- **Trust model note**: Local `ui-manifest.json` SHA-256 verification proves internal consistency of the static bundle against its manifest inside the managed immutable `release.<id>/ui/` directory; formal publisher/artifact trust chain across downloads belongs to D3b.
- **Build manifest (`ui-manifest.json`)**:
  - Emitted by `packages/ui` at `dist/ui-manifest.json`:
    ```ts
    {
      schema_version: 1;
      ui_version: string;
      api_compat: 1;
      entry: "index.html";
      csp_style_hashes: string[]; // exact "sha256-<base64>" entries
      files: Array<{
        path: string;             // "index.html" or "assets/<ascii-name>.<ext>"
        sha256: string;           // 64-char lowercase hex
        size: number;             // exact byte length
        mime: "text/html; charset=utf-8" | "text/javascript; charset=utf-8" | "text/css; charset=utf-8";
      }>;
    }
    ```
  - Strict manifest validation rejects duplicate `path` entries, missing `index.html`, invalid SHA-256 format, mismatched extension↔MIME pairs (only `.html`, `.js`, `.css` allowed; no `.map`), or files exceeding size limits.
  - **Filesystem chain verification**: Before enabling full UI, verify the UI root directory, `ui-manifest.json`, every intermediate directory (`assets/`), and every declared file using `lstat` / `realpath` — rejecting symlinks, Windows reparse points, special files, path escapes, or byte-length / SHA-256 mismatches — and pin verified bytes in memory.
- **Strict raw URL whitelist & cache headers (`loopback-http.ts`)**:
  - Before calling `new Request(this.origin + req.url, init)`, validate raw `req.url` against a strict whitelist:
    - Must start with `/`, contain no `#` fragment, no `\\`, no NUL/control characters, no `//`, no invalid `%` escape sequences, and no path segment equal to `.` or `..` (either literal or percent-encoded such as `%2e`, `%2f`, `%5c`);
    - For static routes: only exact `/` (no query string) and `/assets/<name>` where `<name>` matches `^[A-Za-z0-9._-]+$` (no query string) are permitted; any malformed or unauthorized static URL is rejected with `400` / `403` / `404` before `new Request()` runs.
  - Only manifest-whitelisted files are served (`X-Content-Type-Options: nosniff`; no directory listing, no SPA fallback, no sourcemaps).
  - **Cache-Control split**: `loopback-http.ts` must no longer unconditionally overwrite `Cache-Control: no-store`. Keep `Cache-Control: no-store` as the default for all API responses, `GET /`, and **every error response (`4xx`/`5xx`)**; set `Cache-Control: public, max-age=31536000, immutable` **only** on `200` responses for manifest-verified content-hashed `/assets/*`.
  - **CSP without `unsafe-inline`**:
    - `packages/ui` prefers external hashed CSS; any minimal inline `<style>` skeleton in `index.html` has its exact UTF-8 element text hashed as `sha256-<base64>` into `ui-manifest.json`'s `csp_style_hashes` (runtime validates exact 32-byte canonical Base64 decoding and recomputed digest match against `<style>` elements in the verified `index.html`);
    - Full UI `GET /` response sets: `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self' '<hash1>' ...; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'` and `Referrer-Policy: no-referrer`;
    - Fallback D2a probe page continues using its independent per-response nonce CSP.
- **Development override isolation (`QBASE_UI_DIR`)**:
  - Managed daemon launches (via managed launcher / release runtime) strip and ignore `QBASE_UI_DIR` completely;
  - Source/unmanaged dev runs may honor `QBASE_UI_DIR` (using an isolated dev `DATA_HOME` while keeping full Host/Origin/CORS protections) and cap `max_scope` to `"read"` by default;
  - Automated tests that verify full `read_write` behavior must stage a verified `ui-manifest.json` + bundle inside a temporary release fixture (never by globally relaxing dev-mode write permissions).
- **UI capability initialization, IPC negotiation & atomic write-scope enforcement (`daemon.ts` + `loopback-http.ts`)**:
  - **Initialization timing**: Daemon evaluates, verifies, and pins UI capability (`ui_mode`, `ui_version`, `api_compat: 1`, `max_scope`) **during daemon startup before accepting IPC `health`** (not lazily on first `http.ensure`), ensuring the very first `health` + `http.issue_session` exchange sees the verified full UI immediately.
  - Private IPC `health` returns existing fields plus `{ ui_mode: "full" | "probe", ui_version: string | null, api_compat: 1, max_scope: "read" | "read_write" }`.
  - **IPC `http.issue_session` negotiation contract**:
    - Request payload adds optional `api_compat?: number`. Callers omitting `api_compat` (legacy D2a/D2b shells/scripts) or sending `api_compat !== 1` are strictly capped at `scope: "read"` even if they request `"read_write"`.
    - When `requested_scope === "read_write"` cannot be granted (because `api_compat !== 1`, `ui_mode !== "full"`, or `max_scope !== "read_write"`), **the server deterministically downgrades and returns `scope: "read"`** in the success response (never silently granting `read_write` and never forcing an extra round-trip error); the shell inspects the returned `scope` and only treats the session as writable when `scope === "read_write"`.
    - Fixed `http.issue_session` success response schema:
      ```ts
      {
        origin: string;
        instance_id: string;
        session_token: string;
        scope: "read" | "read_write";
        ui_mode: "full" | "probe";
        ui_version: string | null;
        api_compat: 1;
        max_scope: "read" | "read_write";
      }
      ```
    - `http.issue_ticket` (browser / `qbase ui`) remains strictly capped at `scope: "read"`.
  - **No live downgrade with write token**: If UI integrity is invalidated after startup/issuance, Daemon immediately flips `ui_mode = "probe"`, `max_scope = "read"`, and revokes all active `read_write` sessions (subsequent API calls return `401`) so the shell destroys the window and transitions cleanly; a window holding a `read_write` token can never silently render the fallback probe page.
  - **Private IPC `http.revoke_session`**:
    - Envelope uses the protected daemon IPC `token`; payload is `{ expectedInstanceId: string, session_token: string }`;
    - Response: `{ ok: true, data: { revoked: boolean } }` (idempotent: revoking an already-revoked or unknown `session_token` on the matching `instance_id` returns `revoked: false` without error; mismatched `expectedInstanceId` returns an error without mutating the other instance).

### 3. Tauri Shell Independent `release_id` Verification, Session Injection & IPC Revocation (`packages/shell-tauri`)

- **`paths::launcher()` active release & channel derivation (exact Node parity)**:
  - Extend `paths::launcher()` to return `{ launcher_path, release_dir, install_id, release_id, channel }` matching `packages/runtime-node/src/install-identity.ts` byte-for-byte:
    - `install_id`: first **12** lowercase hex chars of `sha256(canonical(previewRoot))`;
    - `release_id`: **full 64** lowercase hex chars of `sha256(canonical(releaseDir))`;
    - `channel`: read from `preview.json` (defaulting to `"preview"` when absent) and cross-checked against any explicit `channel` in `install.json` (matching Node `install-identity.ts` comparison against raw `receiptChannel` before default fallback; Rust parity tests cover missing receipt channel + explicit `install.json.channel = "preview"`, treating metadata conflict as an identity verification failure).
- **3-way identity match + post-issuance re-verification**:
  - **Pre-issuance**: Verify 3-way equality of `(install_id, release_id, channel)` across `launcher`, IPC `health`, and `daemon.json`, verify `health.draining === false`, and preserve `pid` / `instance_id` discovery-vs-health matching.
  - **Distinguish identity mismatch vs capability insufficiency**:
    - If 3-way identity verification fails (stale release, channel mismatch, or foreign daemon), **do not** fall back to a read-only session — enter the waiting/reconnecting or diagnostic state;
    - Only when 3-way identity is verified: request `http.issue_session` with `api_compat: 1` and `scope: if health.ui_mode == "full" && health.api_compat == 1 && health.max_scope == "read_write" { "read_write" } else { "read" }`.
  - **Post-issuance, pre-injection re-verification**: After `http.issue_session` succeeds and **before** injecting credentials or navigating the WebView, re-read the active launcher identity and confirm `(install_id, release_id, channel)` and `instance_id` have not changed. If a switch occurred mid-flight, revoke the just-issued `session_token` via IPC `http.revoke_session` and transition to the wait/reconnect flow.
- **Negotiated `window.qbaseSession` injection & legacy Daemon compatibility**:
  - Tauri `Session` stores both `token` and server-confirmed `scope` (`"read" | "read_write"`).
  - Legacy D2a/D2b daemons omit the 4 new capability fields (`ui_mode`, `ui_version`, `api_compat`, `max_scope`) in `health` and `http.issue_session`; when identity is verified on a legacy daemon, the shell accepts those omitted fields as read-only legacy mode.
  - Injection format is selected strictly by verified daemon capability (scoped to top-level `/` of the verified loopback origin; never re-injecting on reload or into local placeholder pages):
    - **D3a-capable daemon** (negotiated `api_compat == 1`): inject `window.qbaseSession = { token: "<session_token>", scope: "<scope>" };`;
    - **Legacy daemon** (no UI capability fields): inject raw string `window.qbaseSession = "<session_token>";` and enforce `scope: "read"` so legacy `probe.ts` (`Authorization: "Bearer " + token`) authenticates cleanly instead of sending `Bearer [object Object]`;
    - **Identity verification failure**: refuse session issuance and injection.
  - Both `packages/ui` and D3a `probe.ts` accept either `{ token, scope }` (new shell) or a raw `string` (legacy D2b shell, treated as `scope: "read"`), and immediately `delete window.qbaseSession` on first read.
  - Set native window/WebView background color at creation time matching the Document Shell palette (light/dark) to prevent cold-start white flash.
- **IPC-first `logout()` & port-reuse protection**:
  - When revoking a session (on window close, reconnect, or Quit), D3a shell sends instance-bound IPC `http.revoke_session({ expectedInstanceId, session_token })` over the verified UDS / Named Pipe instead of issuing an HTTP `POST /v1/auth/logout` to a potentially reused loopback port.
  - If the daemon IPC is unreachable or identity is unverified, drop the local in-memory token without sending any HTTP Bearer request.
  - If talking to an older D2a/D2b daemon that rejects `http.revoke_session` as unknown op, only fall back to local token discard (or confirmed same-process teardown on Quit), never probing an unverified port with a Bearer header.

### 4. Pure Static Web UI (`packages/ui/`)

- **Build & Packaging**:
  - Vite + React 19 + TypeScript package in `packages/ui/` with `base: "./"`, emitting `dist/index.html`, `dist/assets/<hash>.{js,css}`, and `dist/ui-manifest.json`.
  - Automated build verification script asserts: zero external URLs (`http://`, `https://`, `//`), zero `.map` sourcemaps, zero `@qbase/runtime-node` imports, valid `csp_style_hashes`, and 100% manifest hash integrity.
- **Credential Bootstrap, Reconnect & Browser vs Shell Split**:
  - Bootstrap script reads and immediately `delete`s `window.qbaseSession` (accepting `{ token, scope }` or legacy `string` → `"read"`), or exchanges `#ticket` in browser mode (stripping hash via `history.replaceState` and setting `scope = "read"`).
  - All authenticated `fetch` calls enforce `redirect: "error"`.
  - **Reconnect split**:
    - On `401`, `daemon.draining`, or `instance_id` change in **browser mode**: stop using the old Bearer immediately and show an actionable prompt to re-run `qbase ui`;
    - In **desktop shell mode**: the shell owns window teardown + IPC rediscovery + fresh session issuance; SSE reconnect inside the page verifies `instance_id` continuity before re-subscribing and distinguishes `401` / `draining` from transient disconnect.
- **5-Area Minimal Vertical Product Loop & Write-Outcome Discipline**:
  1. **Vault Sidebar**: `GET /v1/vaults` + `vaults.changed` SSE live updates, showing status/warning codes and writability; switching vaults aborts read requests and the previous SSE stream via `AbortController` (never interpreting an already-accepted write as cancelled).
  2. **Working Changes & Snapshot**: `GET /status` + `POST /snapshot` (unique `requestId`, user-confirmed `expectedVaultFingerprint`, no `allowBinary`), disabling re-submission while pending (preventing double-click duplicates), rendering `created: false`, `commit`, `changedFiles`, per-target backup outcomes, and structured errors (`LOCK_BUSY`, `BINARY_GUARD_BLOCKED`, `VAULT_IDENTITY_MISMATCH`, `VAULT_IDENTITY_UNAVAILABLE`).
  3. **Snapshot History**: `GET /snapshots?limit=20` with clean empty/loading/error states.
  4. **On-Demand Check & Backup Sync**: Explicit-only `GET /check` (full report on `exitCode: 1`) + `GET /backups` & `POST /backup/sync` rendering per-target `synced` / `offline` / `no-commits` / `failed` and `BACKUP_TARGET_NOT_FOUND`.
  5. **Connection & Degradation Banner**: `ready` / reconnect / window-focus authoritative re-fetch, coalesced per-vault `vault.dirty` / `vault.mutated` refresh, `watch.degraded` indicator with manual refresh & explicit SSE re-subscribe, read-only badge when `scope === "read"`, and optional `gui_update` hint slot (hidden / `unavailable` in D3a).
  - **Zero-retry write outcome rule**: Never auto-retry or replay a write `requestId` on timeout, disconnect, or `500`. Bounded `GET /v1/requests/:requestId` polling is permitted **only within the original session**; on session change, `OUTCOME_UNKNOWN`, `404`, `500`, or inner `EXEC_FAILED`, display explicit unknown/failed status (never claiming disk was unmodified) and reload authoritative `GET` state.

## MODIFIED

- `packages/core/src/daemon-protocol.ts`: add DTOs, decoders, and extended `ErrorCode`s with strict whitelist decoding.
- `packages/runtime-node/src/loopback-http.ts`, `daemon.ts`, `commands.ts`, `backup.ts`, `git.ts`: add raw URL whitelist, closed manifest-backed static hosting, `Cache-Control` split, startup UI verification/pinning, IPC capability negotiation & `http.revoke_session`, session-scoped error code compatibility, `vaultFingerprint` admission + in-lock verification, `GET /snapshots?limit=`, explicit `BACKUP_TARGET_NOT_FOUND` on missing `targetName`, typed binary-guard error, and `GIT_OPTIONAL_LOCKS=0` in `git.ts` read-only env.
- `packages/shell-tauri/src/{platform/paths,daemon/client,shell/mod,shell/lifecycle}.rs`: add 64-char `release_id` & `channel` derivation matching `install-identity.ts`, 3-way identity check + post-issuance re-verification, negotiated `read_write`/`read` scope, `{ token, scope }` injection, native window background color, and IPC-first `http.revoke_session`.
- `.github/workflows/ci.yml`: run `packages/ui` build/tests in JS CI and add `packages/ui/**`, `packages/core/src/daemon-protocol.ts`, and loopback HTTP contract paths to `shell-tauri` CI triggers.
- `docs/spec/protocol-v0.md §8`: reconcile D3a UI hosting, capability negotiation, and write-scope matrix after verification on `desktop-v0`.

## Existing Test Migration Notes (Preserve Security Assertions)

The following existing tests intentionally exercise D2a/D2b defaults and must be migrated cleanly in D3a **without weakening security assertions** (never by relaxing dev-mode write permissions globally):

1. `packages/runtime-node/src/loopback.test.ts` (session issuance, disconnect outcome, vault-swap `500 → 409`, plus drain / backup-symlink / git-store-symlink security tests at lines `200`, `250`, `392`): stage a verified UI release fixture for `read_write` tests, pass `api_compat: 1` + `expectedVaultFingerprint`, update the vault-swap assertion from `500` to `409 VAULT_IDENTITY_MISMATCH`, and verify that `!snapshot.ok` security assertions fail for the intended security reason (not prematurely due to missing fingerprint or read-only scope) while keeping legacy unnegotiated compatibility assertions.
2. `packages/runtime-node/src/distribution.test.ts` (update drain write test): migrate to negotiated `read_write` fixture + `expectedVaultFingerprint`.
3. `packages/shell-tauri/src/daemon/client.rs` (logout unit test): migrate to verify IPC `http.revoke_session` and assert zero HTTP Bearer requests are sent when IPC is unreachable / port may be reused.
4. `packages/shell-tauri/src/shell/lifecycle.rs` (credential injection test): verify both D3a `{ token, scope }` injection and legacy daemon raw-string injection, and ensure reload / local placeholders never receive credentials.
5. `packages/shell-tauri/smoke.mjs`: stage `packages/ui/dist` into the temporary managed release fixture and exercise the full `shell-tauri` ↔ Daemon ↔ `packages/ui` capability negotiation and `read_write` / fallback paths.

## Verification Scenarios

1. **Permission & Cross-Version Compatibility Matrix**:
   - New shell + verified full UI + 3-way `install_id/release_id/channel` match + `api_compat: 1` → `read_write` (snapshot & backup sync succeed);
   - New shell + old Daemon (no `ui_mode` / no `http.revoke_session`, serving the real D2a `probe.ts` script) → shell injects raw token string (`scope: "read"`), real D2a probe successfully fetches `/v1/vaults` (no `Bearer [object Object]`), and logout discards token without leaking Bearer;
   - Old shell / legacy `http.issue_session` without `api_compat: 1` requesting `read_write` → server caps at `read` and emits legacy v1 error codes compatible with old `decodeReply()`;
   - Missing UI / tampered `ui-manifest.json` or asset hash → fallback probe + `max_scope: "read"` (`403` on any write);
   - Runtime UI integrity invalidation between issuance and navigation → write sessions revoked (`401`), shell recreates window without downgrading a write-token window to probe;
   - `QBASE_UI_DIR` dev override → capped at `read`, stripped/ignored in managed production mode;
   - Browser `qbase ui` `#ticket` → `read` only (`403` on write), stops using Bearer on instance change;
   - Stale `release_id` or `channel` mismatch (pre-issuance or post-issuance before injection) → shell refuses `read_write` and does not fall back to `read` on identity mismatch (revoking any just-issued session via IPC).
2. **Closed Static Asset Boundary, Caching & CSP**:
   - Raw traversal & malformed URL probes (`/assets/../v1/health`, `/assets/%2e%2e/v1/health`, `/assets/./ok.js`, `/assets/missing.js`, `/assets/app.js.map`, `/assets/a.js?x=1`, symlinks/reparse points in `ui/` or `ui/assets/`) are rejected before `new Request()` reaches API routing;
   - `GET /` returns `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, and CSP without `unsafe-inline` (`style-src 'self' 'sha256-...'`, `form-action 'none'`, `worker-src 'none'`);
   - `200 GET /assets/<hashed>` returns `Cache-Control: public, max-age=31536000, immutable` and `X-Content-Type-Options: nosniff`; all `4xx`/`5xx` responses return `Cache-Control: no-store`.
3. **Write-Loop Safety, `vaultFingerprint` & `OUTCOME_UNKNOWN`**:
   - Vault swapped at the same path (both with `vaultId` and legacy without `vaultId`, tested both pre-admission and while queued for vault lock) returns `409 VAULT_IDENTITY_MISMATCH` without mutating vault content, Git index, history, or backups;
   - Unidentifiable vault root returns `409 VAULT_IDENTITY_UNAVAILABLE`; missing/malformed fingerprint returns `400`;
   - Duplicate `requestId` within the same session (in-flight or within the 128-entry retention window) returns `OUTCOME_UNKNOWN`; disconnect after commit-succeeded + backup-failed recovers inner `exitCode: 1` partial-success details via same-session `GET /v1/requests/:requestId`; disconnect / `500` / session-change / malformed inner outcome triggers explicit `OUTCOME_UNKNOWN` UI + authoritative `GET` reload with zero auto-retry;
   - `LOCK_BUSY`, `BINARY_GUARD_BLOCKED`, `BACKUP_TARGET_NOT_FOUND`, `check` `exitCode: 1`, and `backup/sync` `offline` / `no-commits` render structured UI states cleanly;
   - Port-reuse logout test proves shell never sends Bearer to a reused TCP port when daemon IPC is down.
4. **End-to-End Managed Release Fixture & Real-Device Smoke**:
   - Stage `packages/ui/dist` into a temporary `release.<id>/ui/` fixture and verify full `shell-tauri` ↔ Daemon ↔ `packages/ui` loop (multi-vault switch, coalesced SSE refresh, snapshot write, `limit` history, on-demand check, backup sync, destroy-on-close IPC revocation, and clean Quit).
   - Verify on macOS arm64 (`qbase.app`) that cold start shows the Document Shell skeleton without white flash, WKWebView SSE works cleanly, and `packages/ui` operates end-to-end.
