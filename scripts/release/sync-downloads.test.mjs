import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deriveDownloads, parseSyncDownloadsArgs, renderChecksums, syncDownloads } from "./sync-downloads.mjs";
import { renderHomeTemplate } from "./home-template.mjs";

const sha = char => char.repeat(64);
function manifest() {
  const version = "0.1.0-beta.3";
  const installer = (platform, format, filename, digest, size) => ({
    gui_version: version, format, path: `installers/beta/${platform}/${filename}`,
    url: `https://dl-qbase.zgq.me/installers/beta/${platform}/${filename}`,
    sha256: digest, size,
  });
  return {
    schema_version: 2, channel: "beta", version, published_at: "2026-12-27T23:30:00-02:00",
    components: { platforms: {
      "darwin-arm64": {
        gui: { gui_version: version, path: `blobs/gui/${sha("a")}.zip` },
        gui_installer: installer("darwin-arm64", "dmg", `qbase-${version}-arm64.dmg`, sha("b"), 5_222_568),
      },
      "win32-x64": {
        gui_installer: installer("win32-x64", "exe", `qbase-setup-${version}.exe`, sha("c"), 4_195_827),
      },
    } },
  };
}

test("offline beta manifest deterministically generates downloads and sorted checksums", async t => {
  const dir = mkdtempSync(join(tmpdir(), "qbase-sync-downloads-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifestPath = join(dir, "beta.json");
  const downloadsPath = join(dir, "downloads.json");
  const checksumsPath = join(dir, "SHA256SUMS.txt");
  writeFileSync(manifestPath, JSON.stringify(manifest()));
  const options = parseSyncDownloadsArgs(["--manifest", manifestPath, "--out-downloads", downloadsPath, "--out-checksums", checksumsPath]);
  const first = await syncDownloads(options);
  const downloadsBytes = readFileSync(downloadsPath);
  const checksumsBytes = readFileSync(checksumsPath);
  assert.equal(first.downloads.published_at, "2026-12-28");
  assert.equal(first.downloads.channel, "beta");
  assert.deepEqual(first.downloads.platforms.map(p => p.id), ["darwin-arm64", "win32-x64"]);
  assert.match(checksumsBytes.toString(), /^\w{64}  qbase-0\.1\.0-beta\.3-arm64\.dmg\n\w{64}  qbase-setup-0\.1\.0-beta\.3\.exe\n$/);
  await syncDownloads(options);
  assert.deepEqual(readFileSync(downloadsPath), downloadsBytes);
  assert.deepEqual(readFileSync(checksumsPath), checksumsBytes);
});

test("--check accepts matching bytes and rejects drift without writing", async t => {
  const dir = mkdtempSync(join(tmpdir(), "qbase-sync-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifestPath = join(dir, "beta.json");
  const downloadsPath = join(dir, "downloads.json");
  const checksumsPath = join(dir, "SHA256SUMS.txt");
  writeFileSync(manifestPath, JSON.stringify(manifest()));
  const base = ["--manifest", manifestPath, "--out-downloads", downloadsPath, "--out-checksums", checksumsPath];
  await syncDownloads(parseSyncDownloadsArgs(["--manifest", manifestPath, "--out-downloads", downloadsPath]));
  await assert.rejects(syncDownloads(parseSyncDownloadsArgs([...base, "--check"])), /missing or unreadable/);
  await syncDownloads(parseSyncDownloadsArgs(base));
  await syncDownloads(parseSyncDownloadsArgs([...base, "--check"]));
  const badChecksums = Buffer.from("0000000000000000000000000000000000000000000000000000000000000000  wrong.dmg\n");
  writeFileSync(checksumsPath, badChecksums);
  await assert.rejects(syncDownloads(parseSyncDownloadsArgs([...base, "--check"])), /out of sync/);
  assert.deepEqual(readFileSync(checksumsPath), badChecksums);
  await syncDownloads(parseSyncDownloadsArgs(base));
  const drifted = Buffer.from(`${readFileSync(downloadsPath, "utf8")} `);
  writeFileSync(downloadsPath, drifted);
  await assert.rejects(syncDownloads(parseSyncDownloadsArgs([...base, "--check"])), /out of sync/);
  assert.deepEqual(readFileSync(downloadsPath), drifted);
});

test("partial releases, version skew, bad URL, checksum conflict and invalid dates fail closed", () => {
  const source = manifest();
  assert.throws(() => deriveDownloads({ ...source, components: { platforms: { ...source.components.platforms, "win32-x64": {} } } }), /must be published/);
  const noMacGui = structuredClone(source); delete noMacGui.components.platforms["darwin-arm64"].gui;
  assert.throws(() => deriveDownloads(noMacGui), /must be published/);
  const skew = structuredClone(source); skew.components.platforms["win32-x64"].gui_installer.gui_version = "0.1.0-beta.2";
  assert.throws(() => deriveDownloads(skew), /must match/);
  const badUrl = structuredClone(source); badUrl.components.platforms["darwin-arm64"].gui_installer.url = "http://example.invalid/file.dmg";
  assert.throws(() => deriveDownloads(badUrl), /GUI installer metadata/);
  const conflict = structuredClone(source);
  conflict.components.platforms["win32-x64"].gui_installer.path = `installers/beta/win32-x64/${conflict.components.platforms["darwin-arm64"].gui_installer.path.split("/").at(-1)}`;
  conflict.components.platforms["win32-x64"].gui_installer.sha256 = sha("d");
  assert.throws(() => renderChecksums(conflict, source.version), /conflicting SHA-256/);
  assert.throws(() => deriveDownloads(source, { publishedAt: "2026-13-40" }), /valid YYYY-MM-DD/);
  assert.throws(() => deriveDownloads(source, { version: "0.1.0-beta.0" }), /numeric beta version/);
});

test("home template renders all four values and fails closed for missing or unknown placeholders", () => {
  const template = readFileSync("docs/index.template.html", "utf8");
  const rendered = renderHomeTemplate(template, { version: "0.1.0-beta.3", channel: "beta", cssVersion: "css12345", jsVersion: "js123456" });
  assert.match(rendered, /<span class="brand-tag">0\.1\.0-beta\.3<\/span>/);
  assert.match(rendered, /style\.css\?v=css12345/);
  assert.match(rendered, /theme\.js\?v=js123456/);
  assert.doesNotMatch(rendered, /\{\{/);
  assert.throws(() => renderHomeTemplate("{{VERSION}}", { version: "1", channel: "beta", cssVersion: "a", jsVersion: "b" }), /missing/);
  assert.throws(() => renderHomeTemplate(`${template}\n{{UNKNOWN}}`, { version: "1", channel: "beta", cssVersion: "a", jsVersion: "b" }), /unresolved/);
});
