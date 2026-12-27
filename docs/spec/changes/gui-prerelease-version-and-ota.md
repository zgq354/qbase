# Desktop shell prerelease version and OTA alignment

## Status

Implemented; awaiting review.

## Target Spec

`docs/spec/distribution-and-update.md` §6

## MODIFIED

- Shell builds inject a strict SemVer through `QBASE_GUI_VERSION` and Tauri's external config without changing tracked Cargo files.
- Canary versions use `<base>-canary.<commitCount>.g<shortSha>`, preview versions use `<base>-beta.<N>`, and stable versions use `<base>`.
- OTA comparison protects against same-track downgrades and offers versions aligned to the selected channel across tracks.

## Verification Scenarios

- Canary build version changes with commit count and short SHA; shallow history fails closed.
- Preview and stable publishing reject versions outside their channel format.
- Rust and Node comparison implementations return matching states for upgrades, downgrades, channel alignment, and invalid build metadata.
- Tauri packaging preserves the injected version and leaves tracked files clean.
