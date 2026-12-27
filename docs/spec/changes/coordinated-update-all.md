# Coordinated update all

Status: Implemented

Target Spec: [Desktop Shell](../desktop-shell.md) · [Distribution and Update](../distribution-and-update.md)

## Scope

Coordinate the local service and desktop shell update from Settings. Preserve update intent and the set of windows to reopen across a GUI replacement and rollback, bound to the GUI update transaction.

## Non-goals

- Change the GUI archive transaction or its commit and rollback rules.
- Write handoff state under the managed installation root or add a Tauri command.
- Combine update actions when only one component has an available update.

## ADDED

- `service_update_all` advertises the coordinated action to capable Settings windows. A `update_all` service action updates the local service first, then invokes `qbase gui update` through the newly installed CLI.
- `update-all-handoff.json` stores schema version 1, the GUI transaction ID, and the main and Settings reopen intents in the private runtime directory. The old shell writes it atomically before accepting the GUI transaction's `quit_for_update`. The candidate shell retains it while verifying. A rollback launch marked `QBASE_GUI_RESTORE=1` consumes it only when `QBASE_GUI_TRANSACTION` matches.
- A matching rollback restores the requested windows and reports `update_all_gui_failed` to Settings, which automatically checks component updates again. A rejected quit removes the handoff; an ordinary launch, different transaction, or invalid record clears stale state.

## MODIFIED

- When both components have updates and `service_update_all` is supported, Settings shows one primary 「全部更新」 button and suppresses both per-row update buttons. Version arrows, release notes, and command-line fallbacks remain available. Older shells and single-component updates retain per-row actions.
- Parked windows contribute to `had_window` only while their labels remain in the recovery parked set. Explicitly closed windows are excluded from both visible launch and rollback reopen decisions.
- GUI child environment is transaction-scoped: restore launches set `QBASE_GUI_RESTORE=1`; candidate launches delete any inherited value and set only their transaction ID.

## REMOVED

- No commands or host capability fields are added to `capabilities.rs`; `run_service_action` and the existing host capability map carry the action and capability.

## Verification Scenarios

- With both updates available and `service_update_all=true`, Settings renders exactly one 「全部更新」 primary update button, zero per-row 「立即更新」 buttons, both version arrows, and both release-note controls when notes exist. Older shells and either single-update case render only the applicable row button.
- The local service update runs before the GUI update. A still-parked window makes `quit_for_update` report `had_window=true`; a parked label removed by an explicit close does not.
- If GUI update fails before `quit_for_update`, the current shell reopens parked windows, reports `update_all_gui_failed`, and Settings performs one automatic update re-check.
- If GUI update fails after `quit_for_update` and rolls back, a matching restore launch consumes the private handoff, restores only requested windows, and delivers `update_all_gui_failed` to Settings for one automatic re-check. The candidate shell with the same transaction retains the record; ordinary, mismatched, corrupt, oversized, or unsupported-schema records do not trigger recovery and are removed.
- Handoff records are written atomically with private file permissions, validated for plain-file status, bounded size, schema version 1, and a non-empty transaction ID. No handoff file is created under the managed install root.
