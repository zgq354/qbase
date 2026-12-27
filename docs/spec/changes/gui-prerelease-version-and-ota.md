# Desktop shell prerelease version and OTA alignment

## Status

Implemented; awaiting review.

## Target Spec

`docs/spec/distribution-and-update.md` §6

## MODIFIED

- Shell builds inject a strict SemVer through `QBASE_GUI_VERSION` and Tauri's external config without changing tracked Cargo files.
- CLI and desktop shell canary versions use `<base>-canary.<commitCount>` from full Git history; shallow history fails closed.
- Historical shell versions with `.g<shortSha>` remain comparable for smooth OTA upgrades.
- Preview versions use `<base>-beta.<N>`, and stable versions use `<base>`.
- OTA comparison protects against same-track downgrades and offers versions aligned to the selected channel across tracks.

## Verification Scenarios

- CLI and desktop shell canary build versions use the full-history commit count; shallow history fails closed unless the CLI operation is a rollback.
- OTA comparison smoothly upgrades from `0.1.0-canary.190.gc93eb47` to `0.1.0-canary.191` and treats the reverse as up to date.
- Preview and stable publishing reject versions outside their channel format.
- Rust and Node comparison implementations return matching states for upgrades, downgrades, channel alignment, and invalid build metadata.
- Tauri packaging preserves the injected version and leaves tracked files clean.
