import assert from "node:assert/strict";
import test from "node:test";
import {
  computeBlobRelativePath,
  computeRelativePath,
  formatBlobKey,
  normalizeExtension,
  parseAssetIndexYaml,
  parseAssetIndexYamlStrict,
  serializeAssetIndexYaml,
  upsertAssetBySha256,
  type AssetIndex,
  type AssetRecord,
} from "@qbase/core/asset-model";
import {
  createDefaultConfig,
  formatVaultIdFromBytes,
  parseConfigYaml,
  serializeConfigYaml,
} from "@qbase/core/config";
import { rewriteBrokenBlobLinks } from "@qbase/core/markdown-links";
import {
  formatWorkspaceIdFromBytes,
  mergeAssetIndexes,
  mergeWorkspaceIndexes,
  parseWorkspaceIndexYamlStrict,
  serializeWorkspaceIndexYaml,
  type WorkspaceIndex,
} from "@qbase/core/sync";

const SAMPLE_SHA = "a".repeat(64);

test("blobs_dir cannot overlap Git, local metadata or the backup mirror", () => {
  for (const blobs_dir of [".git", ".Git/objects", ".qbase/local", "repo.git", "REPO.GIT/refs"]) {
    assert.throws(() => parseConfigYaml(JSON.stringify({ protocol: "qbase/v0", assets: { blobs_dir } })), /reserved/);
  }
});

test("config YAML round-trips cleanly and rejects unsupported protocol", () => {
  const cfg = createDefaultConfig("demo");
  const yaml = serializeConfigYaml(cfg);
  const parsed = parseConfigYaml(yaml);
  assert.deepEqual(parsed, cfg);
  assert.throws(() => parseConfigYaml("protocol: unknown/v9\n"), /Unsupported qbase protocol/);
});

test("asset model normalizes extensions, computes relative paths, and deduplicates by sha256", () => {
  assert.equal(normalizeExtension("Photo.JPEG"), "jpg");
  assert.equal(normalizeExtension("no-ext"), "noext");
  const blobPath = computeBlobRelativePath("assets/blobs", SAMPLE_SHA, "PNG");
  assert.equal(blobPath, `assets/blobs/aa/${SAMPLE_SHA}.png`);
  assert.equal(
    computeRelativePath("projects/demo/notes/a.md", blobPath),
    `../../../assets/blobs/aa/${SAMPLE_SHA}.png`,
  );

  const first = upsertAssetBySha256(
    { assets: {} },
    {
      sha256: SAMPLE_SHA,
      ext: "png",
      sizeBytes: 123,
      originalName: "no.png",
      nowIso: "2026-12-13T00:00:00.000Z",
      newAssetId: "a_0123456789abcdefghijklmn",
    },
  );
  assert.equal(first.created, true);

  const second = upsertAssetBySha256(first.index, {
    sha256: SAMPLE_SHA,
    ext: "png",
    sizeBytes: 123,
    originalName: "duplicate.png",
    nowIso: "2026-12-13T00:01:00.000Z",
    newAssetId: "a_zzzzzzzzzzzzzzzzzzzzzzzz",
  });
  assert.equal(second.created, false);
  assert.equal(second.record.assetId, first.record.assetId);

  const reparsed = parseAssetIndexYaml(serializeAssetIndexYaml(first.index));
  assert.equal(reparsed.assets[first.record.assetId]?.originalName, "no.png");
});

test("rewriteBrokenBlobLinks deterministically fixes moved markdown depth", () => {
  const oldMd = `See ![diagram](../assets/blobs/aa/${SAMPLE_SHA}.png) and [web](https://example.com).`;
  const { updatedContent, rewrites } = rewriteBrokenBlobLinks(
    "domains/arch/deep/note.md",
    oldMd,
    "assets/blobs",
  );
  assert.equal(rewrites.length, 1);
  assert.equal(
    updatedContent,
    `See ![diagram](../../../assets/blobs/aa/${SAMPLE_SHA}.png) and [web](https://example.com).`,
  );
});

const SAMPLE_SHA_B = "b".repeat(64);
const SAMPLE_SHA_C = "c".repeat(64);

test("config vaultId round-trips while legacy config without vault_id remains valid", () => {
  const vaultId = formatVaultIdFromBytes(new Uint8Array(24).fill(7));
  assert.match(vaultId, /^v_[0-9a-z]{24}$/);

  const withId = createDefaultConfig("demo", vaultId);
  const parsedWithId = parseConfigYaml(serializeConfigYaml(withId));
  assert.equal(parsedWithId.vaultId, vaultId);

  const legacy = parseConfigYaml("protocol: qbase/v0\nname: legacy-vault\n");
  assert.equal(legacy.vaultId, undefined);
  assert.equal(legacy.name, "legacy-vault");
  assert.equal(serializeConfigYaml(legacy).includes("vault_id"), false);
});

test("asset index canonical serialization is byte-identical regardless of key order and strict parser rejects corruption", () => {
  const recOrderA: AssetRecord = {
    assetId: "a_000000000000000000000001",
    originalName: "arch.png",
    head: SAMPLE_SHA,
    status: "active",
    updatedAt: "2026-12-15T01:00:00.000Z",
    summary: "diagram",
    representations: [
      { sha256: SAMPLE_SHA_B, ext: "png", sizeBytes: 20, createdAt: "2026-12-15T01:00:00.000Z" },
      { sha256: SAMPLE_SHA, ext: "png", sizeBytes: 10, createdAt: "2026-12-15T00:00:00.000Z" },
    ],
  };
  // Different JS property insertion order and representation order
  const recOrderB = {
    representations: [
      { createdAt: "2026-12-15T00:00:00.000Z", sizeBytes: 10, ext: "PNG", sha256: SAMPLE_SHA.toUpperCase() },
      { createdAt: "2026-12-15T01:00:00.000Z", sizeBytes: 20, ext: "png", sha256: SAMPLE_SHA_B },
    ],
    summary: "diagram",
    status: "active",
    head: SAMPLE_SHA.toUpperCase(),
    originalName: "arch.png",
    updatedAt: "2026-12-15T01:00:00.000Z",
    assetId: "a_000000000000000000000001",
  } as unknown as AssetRecord;

  const yamlA = serializeAssetIndexYaml({ assets: { [recOrderA.assetId]: recOrderA } });
  const yamlB = serializeAssetIndexYaml({ assets: { [recOrderB.assetId]: recOrderB } });
  assert.equal(yamlA, yamlB);

  const strict = parseAssetIndexYamlStrict(yamlA);
  assert.equal(strict.assets[recOrderA.assetId]?.head, SAMPLE_SHA);

  assert.throws(() => parseAssetIndexYamlStrict("not_assets: {}\n"), /missing 'assets'/);
  assert.throws(
    () =>
      parseAssetIndexYamlStrict(
        `assets:\n  a_1:\n    assetId: a_1\n    originalName: x.png\n    head: ${SAMPLE_SHA}\n    status: active\n    representations:\n      - sha256: ${SAMPLE_SHA_B}\n        ext: png\n        sizeBytes: 1\n        createdAt: "2026-12-15T00:00:00.000Z"\n`,
      ),
    /not found in representations/,
  );
  assert.equal(formatBlobKey({ sha256: SAMPLE_SHA, ext: "JPEG" }), `${SAMPLE_SHA}.jpg`);
});

test("mergeAssetIndexes performs field-level three-way merge, detects delete-edit & same-field conflicts, and preserves same-SHA different-ext", () => {
  const baseRec: AssetRecord = {
    assetId: "a_1",
    originalName: "old.png",
    head: SAMPLE_SHA,
    status: "active",
    updatedAt: "2026-12-15T00:00:00.000Z",
    representations: [{ sha256: SAMPLE_SHA, ext: "png", sizeBytes: 100, createdAt: "2026-12-15T00:00:00.000Z" }],
  };
  const base: AssetIndex = { assets: { a_1: baseRec } };

  // 1. Disjoint field edits merge cleanly & commutatively
  const oursDisjoint: AssetIndex = {
    assets: { a_1: { ...baseRec, summary: "from A", updatedAt: "2026-12-15T01:00:00.000Z" } },
  };
  const theirsDisjoint: AssetIndex = {
    assets: { a_1: { ...baseRec, originalName: "renamed.png", updatedAt: "2026-12-15T00:30:00.000Z" } },
  };
  const mAB = mergeAssetIndexes(base, oursDisjoint, theirsDisjoint);
  const mBA = mergeAssetIndexes(base, theirsDisjoint, oursDisjoint);
  assert.equal(mAB.clean, true);
  assert.equal(mBA.clean, true);
  assert.equal(mAB.merged.assets.a_1?.summary, "from A");
  assert.equal(mAB.merged.assets.a_1?.originalName, "renamed.png");
  assert.equal(serializeAssetIndexYaml(mAB.merged), serializeAssetIndexYaml(mBA.merged));

  // Idempotence
  const mIdem = mergeAssetIndexes(base, mAB.merged, mAB.merged);
  assert.equal(mIdem.clean, true);
  assert.equal(serializeAssetIndexYaml(mIdem.merged), serializeAssetIndexYaml(mAB.merged));

  // 2. Soft-delete on one side + concurrent edit on the other -> explicit delete-edit-conflict
  const oursDeleted: AssetIndex = {
    assets: {
      a_1: {
        ...baseRec,
        status: "deleted",
        deletedAt: "2026-12-15T02:00:00.000Z",
        updatedAt: "2026-12-15T02:00:00.000Z",
      },
    },
  };
  const theirsEdited: AssetIndex = {
    assets: {
      a_1: {
        ...baseRec,
        head: SAMPLE_SHA_B,
        updatedAt: "2026-12-15T01:50:00.000Z",
        representations: [
          ...baseRec.representations,
          { sha256: SAMPLE_SHA_B, ext: "png", sizeBytes: 120, createdAt: "2026-12-15T01:50:00.000Z" },
        ],
      },
    },
  };
  const delEdit = mergeAssetIndexes(base, oursDeleted, theirsEdited);
  assert.equal(delEdit.clean, false);
  assert.ok(delEdit.conflicts.some((c) => c.kind === "delete-edit-conflict"));

  // 3. Soft-delete on one side + unmodified on the other -> clean tombstone
  const cleanDel = mergeAssetIndexes(base, oursDeleted, base);
  assert.equal(cleanDel.clean, true);
  assert.equal(cleanDel.merged.assets.a_1?.status, "deleted");
  assert.equal(cleanDel.merged.assets.a_1?.deletedAt, "2026-12-15T02:00:00.000Z");

  // 4. Same SHA with different extensions are both preserved
  const oursExt: AssetIndex = {
    assets: {
      a_1: {
        ...baseRec,
        representations: [
          ...baseRec.representations,
          { sha256: SAMPLE_SHA_C, ext: "bin", sizeBytes: 50, createdAt: "2026-12-15T03:00:00.000Z" },
        ],
      },
    },
  };
  const theirsExt: AssetIndex = {
    assets: {
      a_1: {
        ...baseRec,
        representations: [
          ...baseRec.representations,
          { sha256: SAMPLE_SHA_C, ext: "dat", sizeBytes: 50, createdAt: "2026-12-15T03:05:00.000Z" },
        ],
      },
    },
  };
  const mergedExt = mergeAssetIndexes(base, oursExt, theirsExt);
  assert.equal(mergedExt.clean, true);
  assert.equal(mergedExt.merged.assets.a_1?.representations.length, 3);
});

test("mergeWorkspaceIndexes merges disjoint devicePaths cleanly and flags duplicate active slugs", () => {
  const wsId1 = formatWorkspaceIdFromBytes(new Uint8Array(16).fill(1));
  const wsId2 = formatWorkspaceIdFromBytes(new Uint8Array(16).fill(2));
  assert.match(wsId1, /^ws_[0-9a-z]{16}$/);

  const base: WorkspaceIndex = {
    workspaces: {
      [wsId1]: {
        workspaceId: wsId1,
        slug: "app",
        status: "active",
        devicePath: "mba:~/workspaces/app",
        devicePaths: { mba: "~/workspaces/app" },
        createdAt: "2026-12-15T00:00:00.000Z",
        updatedAt: "2026-12-15T00:00:00.000Z",
      },
    },
  };
  const ours: WorkspaceIndex = {
    workspaces: {
      [wsId1]: {
        ...base.workspaces[wsId1]!,
        devicePath: "mba:~/dev/app",
        devicePaths: { mba: "~/dev/app" },
        updatedAt: "2026-12-15T01:00:00.000Z",
      },
    },
  };
  const theirs: WorkspaceIndex = {
    workspaces: {
      [wsId1]: {
        ...base.workspaces[wsId1]!,
        devicePath: "win:D:/workspaces/app",
        devicePaths: { mba: "~/workspaces/app", win: "D:/workspaces/app" },
        updatedAt: "2026-12-15T01:10:00.000Z",
      },
    },
  };

  const merged = mergeWorkspaceIndexes(base, ours, theirs);
  assert.equal(merged.clean, true);
  assert.deepEqual(merged.merged.workspaces[wsId1]?.devicePaths, {
    mba: "~/dev/app",
    win: "D:/workspaces/app",
  });

  // Strict YAML round-trip
  const reparsed = parseWorkspaceIndexYamlStrict(serializeWorkspaceIndexYaml(merged.merged));
  assert.deepEqual(reparsed.workspaces[wsId1]?.devicePaths, {
    mba: "~/dev/app",
    win: "D:/workspaces/app",
  });

  // Distinct active workspaces created independently with the same slug are NOT silently merged
  const oursDup: WorkspaceIndex = {
    workspaces: {
      [wsId1]: base.workspaces[wsId1]!,
    },
  };
  const theirsDup: WorkspaceIndex = {
    workspaces: {
      [wsId2]: {
        workspaceId: wsId2,
        slug: "app",
        status: "active",
        devicePath: "win:D:/workspaces/app",
        devicePaths: { win: "D:/workspaces/app" },
        createdAt: "2026-12-15T02:00:00.000Z",
        updatedAt: "2026-12-15T02:00:00.000Z",
      },
    },
  };
  const dupMerged = mergeWorkspaceIndexes({ workspaces: {} }, oursDup, theirsDup);
  assert.equal(dupMerged.clean, false);
  assert.equal(Object.keys(dupMerged.merged.workspaces).length, 2);
  assert.ok(dupMerged.conflicts.some((c) => c.kind === "duplicate-active-slug"));
});
