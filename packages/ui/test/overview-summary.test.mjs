import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeVaultSummary } from "@qbase/core/daemon-protocol";
import { computeAccumulationDays } from "../src/format.ts";

const uiRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("computeAccumulationDays calculates inclusive local calendar days and clamps edge cases", () => {
  // Same local day -> 1 day
  const sameDayStart = new Date(2026, 5, 10, 8, 15, 0);
  const sameDayEnd = new Date(2026, 5, 10, 23, 59, 59);
  assert.equal(computeAccumulationDays(sameDayStart.toISOString(), sameDayEnd), 1);

  // Across midnight -> 2 days
  const beforeMidnight = new Date(2026, 5, 10, 23, 59, 0);
  const afterMidnight = new Date(2026, 5, 11, 0, 1, 0);
  assert.equal(computeAccumulationDays(beforeMidnight.toISOString(), afterMidnight), 2);

  // Across month boundary (Jan 31 -> Feb 2 = 3 days inclusive)
  assert.equal(
    computeAccumulationDays(new Date(2026, 0, 31, 12, 0, 0).toISOString(), new Date(2026, 1, 2, 9, 0, 0)),
    3,
  );

  // Across year boundary (Dec 30 2025 -> Jan 2 2026 = 4 days inclusive)
  assert.equal(
    computeAccumulationDays(new Date(2025, 11, 30, 18, 0, 0).toISOString(), new Date(2026, 0, 2, 10, 0, 0)),
    4,
  );

  // Future clock skew clamps to 1
  assert.equal(
    computeAccumulationDays(new Date(2026, 5, 15, 10, 0, 0).toISOString(), new Date(2026, 5, 10, 10, 0, 0)),
    1,
  );

  // Null / undefined / invalid degrades to null
  assert.equal(computeAccumulationDays(null), null);
  assert.equal(computeAccumulationDays(undefined), null);
  assert.equal(computeAccumulationDays("not-a-date"), null);
});

test("decodeVaultSummary validates valid and malformed payloads strictly", () => {
  const valid = {
    folderName: "my-qbase",
    displayPath: "~/my-qbase",
    firstSnapshotAt: "2026-01-01T00:00:00Z",
    snapshotCount: 12,
    noteCount: 42,
    blobCount: 18,
    platform: "darwin",
    obsidian: { state: "registered" },
    skills: { installedCount: 1, installedClients: ["codex"] },
  };
  assert.deepEqual(decodeVaultSummary(valid), valid);
  assert.deepEqual(decodeVaultSummary({ ...valid, firstSnapshotAt: null, noteCount: null, truncated: true }).truncated, true);

  assert.throws(() => decodeVaultSummary(null));
  assert.throws(() => decodeVaultSummary({ ...valid, snapshotCount: -1 }));
  assert.throws(() => decodeVaultSummary({ ...valid, platform: "freebsd" }));
  assert.throws(() => decodeVaultSummary({ ...valid, obsidian: { state: "unknown" } }));
  assert.throws(() => decodeVaultSummary({ ...valid, skills: { installedCount: 1, installedClients: [123] } }));
});

test("OverviewHealthModule respects copy redlines and controlled open boundaries", () => {
  const src = readFileSync(resolve(uiRoot, "src/modules/OverviewHealthModule.tsx"), "utf8");

  assert.match(src, /已持续沉淀/);
  assert.match(src, /尚未保存首个版本/);
  assert.match(src, /访达打开/);
  assert.match(src, /打开文件夹/);
  assert.match(src, /前往应用接入/);
  assert.match(src, /viewBox="3 5\.5 18 14"/);

  // Forbidden copy and unsafe direct URI opening must never appear.
  assert.doesNotMatch(src, /守护/);
  assert.doesNotMatch(src, /青出于蓝/);
  assert.doesNotMatch(src, /obsidian:\/\//);
  assert.doesNotMatch(src, /window\.open/);
  assert.doesNotMatch(src, /\bD[1-4][a-d]?\b|Option B|形态 A/);
});
