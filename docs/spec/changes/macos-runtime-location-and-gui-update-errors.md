# Spec Delta: macOS Runtime Location Guidance, Structured GUI Update Errors & Stable CLI Labels

- **Status**: Verified & reconciled
- **Target Spec**:
  - `docs/spec/desktop-shell.md` (§1.2, §4.1)
  - `docs/spec/distribution-and-update.md` (§6)
  - `docs/spec/runtime-and-ipc.md` (§1.2, §3.1)
  - `docs/spec/protocol-v0.md` (§8)

## Motivation

1. Launching `qbase.app` directly from a mounted DMG (`/Volumes/...`) or macOS Gatekeeper translocation (`/AppTranslocation/`) causes `qbase gui update` to fail with a generic shell toast because the desktop shell previously discarded `qbase gui update` stdout/stderr.
2. Users running from a mounted volume or translocation directory should see a restrained, non-blocking warning before attempting autostart or in-app desktop updates.
3. The local workbench (`qbase ui`) and desktop shell management command (`qbase gui`) are now standard parts of `qbase`, so their CLI `--help` and specification labels should drop `(experimental)` while preserving the rule that CLI + Skill remain self-contained without requiring the desktop shell.

## ADDED

- **Structured CLI GUI update guard payload (`packages/runtime-node`)**:
  - `qbase gui update` classifies pre-swap blocking reasons into `GuiUpdateGuardError` with four stable codes: `target_missing`, `alternate_or_mounted_running`, `version_mismatch`, `duplicate_app`.
  - When invoked with `--json`, `qbase gui update --json` emits `{ "ok": false, "code": "<guard_code>", "error": "<message>" }` on stdout and exits with status `1`.
  - `qbase gui install` retains its existing running-shell and competitor guards.
- **Desktop shell structured failure mapping & reconnect handoff (`packages/shell-tauri`, `packages/ui`)**:
  - Both `update_gui` and `update_all` invoke `qbase gui update --json` via `paths::launch_piped_stdout`, read stdout bounded to 16 KiB, ignore payloads when exit status is 0 or `ok === true`, and map the four stable codes to actionable Chinese guidance.
  - When `update_all` succeeds on core update and fails during the GUI phase across a Settings window reconnect, `service_result` carries `update_all_gui_alternate_or_mounted_running`, `update_all_gui_target_missing`, `update_all_gui_version_mismatch`, or `update_all_gui_duplicate_app` (falling back to `update_all_gui_failed` for older CLIs without JSON output, non-JSON stdout, oversized output, or unknown future codes).
  - No changes to `docs/spec/capabilities.json` or `packages/shell-tauri/src/capabilities.rs`.
- **macOS runtime location detection (`packages/shell-tauri`, `packages/ui`)**:
  - Pure path-component classifier `classify_runtime_location` identifies exact `AppTranslocation` components (`"app_translocation"`) and root `/Volumes` paths (`"mounted_volume"`), returning `None` for `/Applications`, `~/Applications`, normal directories, non-macOS platforms, or substring decoys.
  - Session bootstrap injects optional read-only `runtime_location` (`"app_translocation" | "mounted_volume"`), exposed via `HostBridge.runtimeLocation` to render a restrained non-blocking `status-banner banner-warn` notice in Overview and Settings → About without blocking startup or changing autostart eligibility checks.

## MODIFIED

- Removed `(experimental)` from `qbase ui` and `qbase gui` in CLI `--help`, `AGENTS.md`, `docs/spec/protocol-v0.md`, `docs/spec/runtime-and-ipc.md`, `docs/spec/desktop-shell.md`, and `docs/spec/distribution-and-update.md` while retaining CLI + Skill self-containment.

## Verification Scenarios

1. `classifyGuiUpdateGuard` returns exact stable codes for missing target, alternate/mounted path, missing path on running shell, version mismatch, and duplicate apps, and returns `undefined` for valid update states; `gui install` still rejects running/competitor shells.
2. `parse_gui_update_error_code` parses all four codes, rejects `ok: true`, unknown future codes, plain-text legacy CLI output, and >16 KiB output, falling back cleanly to generic Chinese failure notices and `update_all_gui_failed`.
3. `classify_runtime_location` matches `/Volumes/...` and `.../AppTranslocation/...` by exact path components and rejects `/Applications`, `~/Applications`, `/tmp/notVolumes/...`, and `/tmp/AppTranslocation-copy/...`.
4. UI tests verify Settings/Overview render the non-blocking `status-banner banner-warn` notice when `runtimeLocation` is set, handle all four `update_all_gui_*` reconnect results, and keep zero runtime `<style>` tags.
5. `qbase --help` lists `qbase ui` and `qbase gui` without `(experimental)`.
