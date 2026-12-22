# Delta: Sync S0 Compatibility & Data Contracts

- **Status**: Verified & reconciled (merged into `main`; `S0` only, no sync runtime or user-facing `qbase sync` CLI)
- **Date**: 2026-12-15
- **Target Spec**: `docs/spec/protocol-v0.md` (§6, §7, §8)

> 规范去向：§6–§7 仍保留在 [../protocol-v0.md](../protocol-v0.md)，原 §8 运行态与登记簿相关现行权威规范见 [../runtime-and-ipc.md](../runtime-and-ipc.md)。

## ADDED

1. **Optional `vault_id` in `.qbase/config.yaml`**:
   - New repositories initialized by `qbase init` generate a stable logical ID (`v_<24 base36 chars>`) stored as `vault_id`.
   - Existing repositories without `vault_id` remain valid; newer clients read them without requiring migration.
2. **Canonical ledger serialization & strict sync-input validation**:
   - `AssetRecord` adds optional `updatedAt` and `deletedAt` metadata fields; `serializeAssetIndexYaml` enforces canonical key ordering and deterministic representation sorting (`(createdAt, sha256, ext)`).
   - `parseAssetIndexYamlStrict` and `parseWorkspaceIndexYamlStrict` reject corrupted YAML or invalid record structures instead of silently returning empty indexes.
3. **Multi-device `WorkspaceRecord.devicePaths` & entity-ID decoupling**:
   - Newly created workspaces receive stable random entity IDs (`ws_<16 base36 chars>`) decoupled from `slug` to prevent cross-device primary-key collisions; legacy `ws_<slug>` records remain readable, updatable, and archivable.
   - `WorkspaceRecord` adds optional `devicePaths: Record<string, string>` while preserving legacy `devicePath`; re-initializing on one device preserves path entries for other devices.
4. **Core sync contract types & pure three-way ledger mergers (`@qbase/core/sync`)**:
   - Defines 6 local blob availability states (`present | deferred | pending | missing | corrupt | unknown`) and `AssetBlobKey ({ sha256, ext })`.
   - Implements zero-IO `mergeAssetIndexes` and `mergeWorkspaceIndexes` using Git common-ancestor field-level three-way merge.

## MODIFIED

1. **`docs/spec/protocol-v0.md §7` structured data merge rule**:
   - Replaces timestamp-only `(primary_key, updated_at)` LWW wording with **Git common-ancestor (`merge-base`) field-level three-way merge**: independent field changes merge cleanly; concurrent same-field edits and delete-vs-edit conflicts are preserved explicitly instead of silently overwritten; `updatedAt` is advisory metadata only.
2. **`on-demand` blob availability boundary**:
   - Clarifies that `on-demand` missing blobs must be tracked via `.qbase/local/` availability records rather than blanket-exempted in `check` or `backup`.

## Verification Scenarios

1. New `qbase init` writes `vault_id`; legacy `.qbase/config.yaml` without `vault_id` parses cleanly.
2. Reordering keys in `AssetRecord` produces byte-identical `serializeAssetIndexYaml` output; malformed YAML throws in `parseAssetIndexYamlStrict`.
3. `mergeAssetIndexes` satisfies commutativity & idempotence, merges independent fields, surfaces explicit conflicts on same-field edits and delete-vs-edit, preserves same-SHA different-extension representations, and flags invalid `head`.
4. `mergeWorkspaceIndexes` merges disjoint `devicePaths` keys cleanly, flags same-device path conflicts, and flags distinct active workspaces sharing the same `slug` without silently merging them.
5. `runWorkspaceInit` on a second device preserves the first device's entry in `devicePaths`.
6. `@qbase/core` remains 100% free of `node:` / DOM imports (`pnpm verify` passes).
