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

  // Across DST transition dates (spring forward / fall back calendar boundaries stay exact)
  assert.equal(
    computeAccumulationDays(new Date(2026, 2, 7, 12, 0, 0).toISOString(), new Date(2026, 2, 9, 12, 0, 0)),
    3,
  );
  assert.equal(
    computeAccumulationDays(new Date(2026, 9, 31, 12, 0, 0).toISOString(), new Date(2026, 10, 2, 12, 0, 0)),
    3,
  );

  // Explicit timezone offset ISO string converts to local calendar date before diffing
  const offsetFirst = "2026-06-10T12:00:00+08:00";
  const offsetNow = new Date(Date.parse(offsetFirst) + 2 * 86_400_000);
  assert.equal(computeAccumulationDays(offsetFirst, offsetNow), 3);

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
  const withTrunc = decodeVaultSummary({
    ...valid,
    firstSnapshotAt: null,
    noteCount: null,
    truncated: true,
    notesTruncated: true,
    blobsTruncated: false,
  });
  assert.equal(withTrunc.truncated, true);
  assert.equal(withTrunc.notesTruncated, true);
  assert.equal(withTrunc.blobsTruncated, false);

  assert.throws(() => decodeVaultSummary(null));
  assert.throws(() => decodeVaultSummary({ ...valid, snapshotCount: -1 }));
  assert.throws(() => decodeVaultSummary({ ...valid, notesTruncated: "yes" }));
  assert.throws(() => decodeVaultSummary({ ...valid, blobsTruncated: 1 }));
  assert.throws(() => decodeVaultSummary({ ...valid, platform: "freebsd" }));
  assert.throws(() => decodeVaultSummary({ ...valid, obsidian: { state: "unknown" } }));
  assert.throws(() => decodeVaultSummary({ ...valid, skills: { installedCount: 1, installedClients: [123] } }));
});

test("OverviewHealthModule respects copy redlines, deduplicated top actions, AI split button, and controlled open boundaries", () => {
  const src = readFileSync(resolve(uiRoot, "src/modules/overview/overview.tsx"), "utf8");

  assert.match(src, /已持续沉淀/);
  assert.match(src, /尚未保存首个版本/);
  assert.doesNotMatch(src, /handoff-bar/);
  assert.match(src, /打开文件夹/);
  assert.match(src, /在访达中打开：/);
  assert.match(src, /在资源管理器中打开：/);
  assert.match(src, /前往应用接入/);
  assert.match(src, /viewBox="3 5\.5 18 14"/);
  assert.match(src, /useIntegrationsStatusQuery/);
  assert.match(src, /className="split-btn"/);
  assert.match(src, /className="action-menu"/);
  const checklist = readFileSync(resolve(uiRoot, "src/modules/overview/starter-checklist.tsx"), "utf8");
  assert.match(src, /<ObsidianRegisterButton[^>]+label="Obsidian 打开"/);
  assert.match(checklist, /<ObsidianRegisterButton[^>]+label="添加并打开"/);
  assert.doesNotMatch(src + checklist, /obsidianStep|showObsidianGuide|<ObsidianGuide|starter-manual/);
  assert.match(src, /\{primaryAi\.label\} 打开/);
  assert.match(src, /hasDetectedAiAgent/);
  assert.match(src, /AI 助手打开/);
  assert.match(src, /正在检测本机 AI 助手…/);
  assert.match(src, /连接 AI 助手/);
  assert.match(src, /复制目录路径/);
  assert.match(src, /AI 协作/);
  assert.match(src, /复制 Codex 终端命令/);
  assert.match(src, /aria-controls=/);
  assert.match(src, /ArrowDown/);
  assert.match(src, /ArrowUp/);
  assert.match(src, /integrationsError/);
  assert.match(src, /setPreferredAiLauncher/);

  // Top .accumulation-actions must not duplicate the folder-open button (vault-loc-link owns it).
  const actionsBlockMatch = /<div className="accumulation-actions">([\s\S]*?)<\/div>\s*\)\}\s*<\/div>/.exec(src);
  assert.ok(actionsBlockMatch, "expected .accumulation-actions block");
  assert.doesNotMatch(actionsBlockMatch[1], /handleOpenVault\(\s*["']folder["']\s*\)/);
  assert.match(src, /className="vault-loc-link"[\s\S]*?handleOpenVault\(\s*["']folder["']\s*\)/);

  // Forbidden copy and unsafe direct URI opening must never appear.
  assert.doesNotMatch(src, /守护/);
  assert.doesNotMatch(src, /青出于蓝/);
  assert.doesNotMatch(src, /obsidian:\/\//);
  assert.doesNotMatch(src, /workbuddy:\/\//);
  assert.doesNotMatch(src, /window\.open/);
  assert.doesNotMatch(src, /\bD[1-4][a-d]?\b|Option B|形态 A/);

  // Integrations and placeholder pages must also remain free of internal milestone codes.
  const integrationsSrc = readFileSync(resolve(uiRoot, "src/modules/integrations/integrations.tsx"), "utf8");
  const assetsSrc = readFileSync(resolve(uiRoot, "src/modules/assets/assets.tsx"), "utf8");
  assert.doesNotMatch(integrationsSrc, /\bD[1-4][a-d]?\b/);
  assert.match(integrationsSrc, /qbase-vault/);
  assert.doesNotMatch(assetsSrc, /\bD[1-4][a-d]?\b/);
});

test("StableCopyLabel enforces zero-layout-shift grid stack and aria-hidden semantics across all inline copy buttons", () => {
  const css = readFileSync(resolve(uiRoot, "src/style.css"), "utf8");
  assert.match(css, /\.copy-label-stack\s*\{[^}]*display:\s*inline-grid;[^}]*place-items:\s*center;/s);
  assert.match(css, /\.copy-label\s*\{[^}]*grid-area:\s*1\s*\/\s*1;[^}]*white-space:\s*nowrap;/s);
  assert.match(css, /\.copy-label\.is-hidden\s*\{[^}]*visibility:\s*hidden;[^}]*pointer-events:\s*none;/s);

  const labelSrc = readFileSync(resolve(uiRoot, "src/components/StableCopyLabel.tsx"), "utf8");
  assert.match(labelSrc, /className="copy-label-stack"/);
  assert.match(labelSrc, /aria-hidden=\{copied \|\| undefined\}/);
  assert.match(labelSrc, /aria-hidden=\{!copied \|\| undefined\}/);

  const overviewSrc = readFileSync(resolve(uiRoot, "src/modules/overview/overview.tsx"), "utf8");
  const snapshotsSrc = readFileSync(resolve(uiRoot, "src/modules/snapshots/snapshots.tsx"), "utf8");
  const settingsSrc = readFileSync(resolve(uiRoot, "src/modules/settings/settings.tsx"), "utf8");

  assert.equal((overviewSrc.match(/<StableCopyLabel\b/g) ?? []).length, 1);
  assert.match(readFileSync(resolve(uiRoot, "src/components/CopyTextButton.tsx"), "utf8"), /<StableCopyLabel\b/);
  assert.equal((snapshotsSrc.match(/<StableCopyLabel\b/g) ?? []).length, 1);
  assert.equal((settingsSrc.match(/<StableCopyLabel\b/g) ?? []).length, 2);
  for (const key of ["core", "gui"]) assert.ok(settingsSrc.includes(`updateActions("${key}")`));
  assert.doesNotMatch(overviewSrc, /\?\s*"已复制/);
  assert.doesNotMatch(snapshotsSrc, /\?\s*"已复制/);
  assert.doesNotMatch(settingsSrc, /\?\s*"已复制/);
});
