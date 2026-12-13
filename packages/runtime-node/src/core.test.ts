import assert from "node:assert/strict";
import test from "node:test";
import {
  computeBlobRelativePath,
  computeRelativePath,
  normalizeExtension,
  parseAssetIndexYaml,
  serializeAssetIndexYaml,
  upsertAssetBySha256,
} from "@qbase/core/asset-model";
import { createDefaultConfig, parseConfigYaml, serializeConfigYaml } from "@qbase/core/config";
import { rewriteBrokenBlobLinks } from "@qbase/core/markdown-links";

const SAMPLE_SHA = "a".repeat(64);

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
