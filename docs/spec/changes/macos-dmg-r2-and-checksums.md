# macOS DMG R2 publication and release checksums

## Status

Implemented; awaiting review.

## Target Spec

`docs/spec/distribution-and-update.md` §3 and §6

## ADDED

- macOS and Windows desktop installers use versioned filenames and immutable platform-specific R2 paths.
- macOS DMG and signed OTA ZIP publish atomically at the same GUI version. Historical ZIP-only plans remain valid.
- Installer metadata may include up to eight validated HTTPS mirrors. Serialized v2 channel manifests are limited to 1 MiB.
- macOS and Windows build artifacts include `SHA256SUMS.txt` with plain filenames for GitHub Release assembly.

## MODIFIED

- R2 installer validation reconstructs the exact path from platform, channel, and GUI version and refuses replacement with different bytes.
- macOS installer publication verifies the signed, notarized, stapled DMG before committing it with the matching GUI ZIP.

## Verification Scenarios

- A Darwin installer without a matching GUI ZIP, or a GUI-only update retaining a stale DMG, is rejected.
- Windows EXE and macOS DMG refs with incorrect platform, format, path, version, size, or digest are rejected.
- Valid mirrors are accepted; duplicate, malformed, overlong, unsafe, or more than eight mirrors are rejected.
- A serialized v2 manifest over 1 MiB is rejected before pointer publication.
- GC retains DMGs referenced by active and retained history plans, protects recent unreferenced DMGs, and deletes expired unreferenced DMGs.
- Both platform artifacts provide checksum files that can be merged into one GitHub Release checksum file.
