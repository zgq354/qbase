import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { decodeReply, decodeVaultSummary } from "@qbase/core/daemon-protocol";
import { runInit, runSnapshotSave } from "./commands.js";
import { requestHttp, startDaemonServer } from "./daemon.js";
import { registerVault } from "./runtime-registry.js";
import { stageUi } from "./ui-fixture.js";
import {
  ObsidianVaultNotRegisteredError,
  detectInstalledSkills,
  detectObsidianVault,
  runVaultOpen,
  runVaultSummary,
  setVaultOpenHooksForTest,
} from "./vault-summary.js";

const testHome = await mkdtemp(join(tmpdir(), "qbase-vault-summary-"));
process.env.QBASE_DATA_HOME = testHome;
test.after(() => rm(testHome, { recursive: true, force: true }));

async function createVault(name: string): Promise<{ root: string; canonical: string; vaultKey: string }> {
  const root = join(testHome, name);
  await runInit(root, { skipBackup: true });
  const { entry } = await registerVault(root, { explicit: true });
  return { root, canonical: await realpath(root), vaultKey: entry!.vaultKey };
}

test("runVaultSummary handles empty vault (no HEAD), snapshots, ignored directories, and truncation", async () => {
  // 1. Truly empty vault with git init + .qbase/config.yaml but zero commits.
  const noHeadRoot = join(testHome, "empty-no-head-vault");
  await mkdir(join(noHeadRoot, ".qbase"), { recursive: true });
  await writeFile(
    join(noHeadRoot, ".qbase", "config.yaml"),
    "protocol: qbase/v0\nvault_name: empty-no-head\nassets:\n  blobs_dir: assets/blobs\n",
    "utf8",
  );
  const { git } = await import("./git.js");
  await git(noHeadRoot, ["init", "-b", "main"]);

  const noHeadSummary = await runVaultSummary(noHeadRoot, {
    obsidian: { configPath: join(testHome, "no-obsidian.json"), appPaths: [] },
    skills: { clientHomes: {}, sharedSkillsDir: join(testHome, "no-skills") },
  });
  assert.equal(noHeadSummary.folderName, "empty-no-head-vault");
  assert.equal(noHeadSummary.firstSnapshotAt, null);
  assert.equal(noHeadSummary.snapshotCount, 0);
  assert.equal(noHeadSummary.noteCount, 0);
  assert.equal(noHeadSummary.blobCount, 0);
  assert.equal(noHeadSummary.obsidian.state, "not_installed");
  assert.deepEqual(noHeadSummary.skills, { installedCount: 0, installedClients: [] });

  // 2. Initialized vault with initial commit, then additional notes, ignored dirs, blobs, and snapshots.
  const { root, canonical } = await createVault("summary-vault");
  const initialSummary = await runVaultSummary(root, {
    obsidian: { configPath: join(testHome, "no-obsidian.json"), appPaths: [] },
    skills: { clientHomes: {}, sharedSkillsDir: join(testHome, "no-skills") },
  });
  assert.equal(initialSummary.folderName, "summary-vault");
  assert.ok(initialSummary.firstSnapshotAt);
  assert.equal(initialSummary.snapshotCount, 1);

  // Populate notes, ignored directories, and blobs (including hidden/temp files).
  await mkdir(join(root, "notes"), { recursive: true });
  await mkdir(join(root, ".obsidian"), { recursive: true });
  await mkdir(join(root, ".workbuddy"), { recursive: true });
  await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
  await mkdir(join(root, "assets", "blobs", "ab"), { recursive: true });

  await writeFile(join(root, "notes", "a.md"), "# Note A\n", "utf8");
  await writeFile(join(root, "notes", "b.MD"), "# Note B\n", "utf8");
  await writeFile(join(root, ".obsidian", "ignored.md"), "ignored", "utf8");
  await writeFile(join(root, ".workbuddy", "ignored.md"), "ignored", "utf8");
  await writeFile(join(root, "node_modules", "pkg", "README.md"), "ignored", "utf8");
  await writeFile(join(root, "assets", "blobs", "ab", "blob1.png"), "pngdata", "utf8");
  await writeFile(join(root, "assets", "blobs", "ab", "ignored.md"), "md inside blobs", "utf8");
  await writeFile(join(root, "assets", "blobs", "ab", ".hidden"), "hidden", "utf8");
  await writeFile(join(root, "assets", "blobs", "ab", "part.tmp-123"), "temp", "utf8");

  await runSnapshotSave(root, { message: "second snapshot", skipBackup: true });
  const afterSecond = await runVaultSummary(root, {
    obsidian: { configPath: join(testHome, "no-obsidian.json"), appPaths: [] },
    skills: { clientHomes: {}, sharedSkillsDir: join(testHome, "no-skills") },
  });
  assert.equal(afterSecond.firstSnapshotAt, initialSummary.firstSnapshotAt);
  assert.equal(afterSecond.snapshotCount, 2);
  // Vault init creates root markdown files (e.g. AGENTS.md) plus our 2 notes; ignored dirs & blobs are excluded.
  const expectedBaseNotes = initialSummary.noteCount! + 2;
  assert.equal(afterSecond.noteCount, expectedBaseNotes);
  assert.equal(afterSecond.blobCount, 2); // blob1.png + ignored.md inside assets/blobs; hidden & .tmp- excluded
  assert.equal(afterSecond.truncated, undefined);

  // Third snapshot keeps the same firstSnapshotAt and increments snapshotCount.
  await writeFile(join(root, "notes", "c.md"), "# Note C\n", "utf8");
  await runSnapshotSave(root, { message: "third snapshot", skipBackup: true });
  const afterThird = await runVaultSummary(root, {
    obsidian: { configPath: join(testHome, "no-obsidian.json"), appPaths: [] },
    skills: { clientHomes: {}, sharedSkillsDir: join(testHome, "no-skills") },
  });
  assert.equal(afterThird.firstSnapshotAt, initialSummary.firstSnapshotAt);
  assert.equal(afterThird.snapshotCount, 3);
  assert.equal(afterThird.noteCount, expectedBaseNotes + 1);

  // Truncation boundary when maxEntries is small.
  const truncated = await runVaultSummary(root, {
    maxEntries: 2,
    obsidian: { configPath: join(testHome, "no-obsidian.json"), appPaths: [] },
    skills: { clientHomes: {}, sharedSkillsDir: join(testHome, "no-skills") },
  });
  assert.equal(truncated.truncated, true);
  assert.equal(typeof truncated.noteCount, "number");
  assert.ok(canonical.endsWith("summary-vault"));
});

test("detectObsidianVault handles registered, installed_unregistered, not_installed, and corrupt JSON", async () => {
  const { canonical } = await createVault("obsidian-detect-vault");
  const cfgDir = join(testHome, "obsidian-cfg");
  await mkdir(cfgDir, { recursive: true });
  const cfgPath = join(cfgDir, "obsidian.json");
  const fakeApp = join(cfgDir, "Obsidian.app");

  // 1. Not installed (no config, no app).
  const notInstalled = await detectObsidianVault(canonical, {
    platform: "linux",
    configPath: join(cfgDir, "missing.json"),
    appPaths: [join(cfgDir, "missing-app")],
  });
  assert.deepEqual(notInstalled, { state: "not_installed" });

  // 2. Installed via app binary only, no obsidian.json.
  await writeFile(fakeApp, "", "utf8");
  const appOnly = await detectObsidianVault(canonical, {
    platform: "darwin",
    configPath: join(cfgDir, "missing.json"),
    appPaths: [fakeApp],
  });
  assert.deepEqual(appOnly, { state: "installed_unregistered" });

  // 3. Corrupt JSON degrades cleanly to installed_unregistered without throwing.
  await writeFile(cfgPath, "{not valid json", "utf8");
  const corrupt = await detectObsidianVault(canonical, {
    platform: "linux",
    configPath: cfgPath,
    appPaths: [],
  });
  assert.deepEqual(corrupt, { state: "installed_unregistered" });

  // 4. Valid JSON with unsafe vaultId is ignored (treated as unregistered).
  await writeFile(
    cfgPath,
    JSON.stringify({ vaults: { "../evil&cmd=1": { path: canonical } } }),
    "utf8",
  );
  const unsafeId = await detectObsidianVault(canonical, {
    platform: "linux",
    configPath: cfgPath,
    appPaths: [],
  });
  assert.deepEqual(unsafeId, { state: "installed_unregistered" });

  // 5. Valid JSON with matching vault path returns registered + vaultId.
  await writeFile(
    cfgPath,
    JSON.stringify({ vaults: { abc123_def: { path: canonical } } }),
    "utf8",
  );
  const registered = await detectObsidianVault(canonical, {
    platform: "linux",
    configPath: cfgPath,
    appPaths: [],
  });
  assert.deepEqual(registered, { state: "registered", vaultId: "abc123_def" });
});

test("detectInstalledSkills scans client homes and shared ~/.agents/skills directory", async () => {
  const skillRoot = join(testHome, "skill-probe");
  const codexHome = join(skillRoot, "codex");
  const claudeHome = join(skillRoot, "claude");
  const sharedDir = join(skillRoot, "shared-agents-skills");

  const none = await detectInstalledSkills({
    clientHomes: { codex: codexHome, claude: claudeHome },
    sharedSkillsDir: sharedDir,
  });
  assert.deepEqual(none, { installedCount: 0, installedClients: [] });

  await mkdir(join(codexHome, "skills", "qbase-vault"), { recursive: true });
  await writeFile(join(codexHome, "skills", "qbase-vault", "SKILL.md"), "# skill\n", "utf8");
  await mkdir(join(sharedDir, "qbase-vault"), { recursive: true });
  await writeFile(join(sharedDir, "qbase-vault", "SKILL.md"), "# shared skill\n", "utf8");

  const found = await detectInstalledSkills({
    clientHomes: { codex: codexHome, claude: claudeHome },
    sharedSkillsDir: sharedDir,
  });
  assert.equal(found.installedCount, 2);
  assert.deepEqual(found.installedClients, ["agents", "codex"]);
});

test("runVaultOpen rejects symlink root and launches folder or obsidian safely", async () => {
  const { root, canonical } = await createVault("open-unit-vault");
  const linkPath = join(testHome, "open-unit-vault-link");
  await symlink(root, linkPath);

  await assert.rejects(
    runVaultOpen(linkPath, "folder", { launchDirectory: async () => {} }),
    /unavailable or invalid|symlink/i,
  );

  let openedDir = "";
  const folderRes = await runVaultOpen(root, "folder", {
    launchDirectory: async (dir) => {
      openedDir = dir;
    },
  });
  assert.deepEqual(folderRes, { opened: true, target: "folder" });
  assert.equal(openedDir, canonical);

  const cfgPath = join(testHome, "open-unit-obsidian.json");
  await writeFile(cfgPath, JSON.stringify({ vaults: {} }), "utf8");
  await assert.rejects(
    runVaultOpen(root, "obsidian", {
      obsidian: { configPath: cfgPath, appPaths: [] },
      launchUri: async () => {},
    }),
    ObsidianVaultNotRegisteredError,
  );

  await writeFile(cfgPath, JSON.stringify({ vaults: { vault_ok_99: { path: canonical } } }), "utf8");
  let openedUri = "";
  const obsRes = await runVaultOpen(root, "obsidian", {
    obsidian: { configPath: cfgPath, appPaths: [] },
    launchUri: async (uri) => {
      openedUri = uri;
    },
  });
  assert.deepEqual(obsRes, { opened: true, target: "obsidian" });
  assert.equal(openedUri, "obsidian://open?vault=vault_ok_99");
});

test("loopback HTTP /v1/vaults/:vk/summary and /v1/vaults/:vk/open enforce scope, validation, and safe launch", async (t) => {
  const daemon = await startDaemonServer({ uiReleaseDir: await stageUi(testHome) });
  t.after(() => {
    setVaultOpenHooksForTest(null);
    return daemon.close();
  });

  const { canonical, vaultKey } = await createVault("http-summary-vault");
  const obsidianCfg = join(testHome, "http-obsidian.json");
  await writeFile(obsidianCfg, JSON.stringify({ vaults: {} }), "utf8");

  const openedDirs: string[] = [];
  const openedUris: string[] = [];
  setVaultOpenHooksForTest({
    obsidian: { configPath: obsidianCfg, appPaths: [] },
    launchDirectory: async (dir) => {
      openedDirs.push(dir);
    },
    launchUri: async (uri) => {
      openedUris.push(uri);
    },
  });

  const readSession = await requestHttp("http.issue_session", "read", 1);
  const writeSession = await requestHttp("http.issue_session", "read_write", 1);
  const origin = writeSession.origin!;

  const req = (token: string, path: string, body?: unknown) =>
    fetch(origin + path, {
      ...(body !== undefined ? { method: "POST", body: JSON.stringify(body) } : {}),
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
    });

  // GET /summary works for both read and read_write scopes and decodes via protocol decoder.
  const readSummaryRes = await req(readSession.session_token!, `/v1/vaults/${vaultKey}/summary`);
  assert.equal(readSummaryRes.status, 200);
  const readSummaryReply = decodeReply(await readSummaryRes.text());
  assert.ok(readSummaryReply.ok);
  const decodedSummary = decodeVaultSummary(readSummaryReply.data);
  assert.equal(decodedSummary.folderName, "http-summary-vault");
  assert.equal(decodedSummary.obsidian.state, "installed_unregistered");
  assert.equal("vaultId" in (decodedSummary.obsidian as Record<string, unknown>), false);

  // POST /open with read-only scope returns 403 FORBIDDEN.
  const forbiddenRes = await req(readSession.session_token!, `/v1/vaults/${vaultKey}/open`, { target: "folder" });
  assert.equal(forbiddenRes.status, 403);

  // POST /open with invalid payloads returns 400 BAD_REQUEST.
  for (const badPayload of [
    { target: "invalid" },
    { target: "folder", extra: true },
    { unknownKey: "folder" },
    { target: "folder\0" },
    { target: 123 },
  ]) {
    const badRes = await req(writeSession.session_token!, `/v1/vaults/${vaultKey}/open`, badPayload);
    assert.equal(badRes.status, 400, `Expected 400 for payload ${JSON.stringify(badPayload)}`);
  }

  // POST /open with {} defaults to folder.
  const defaultOpenRes = await req(writeSession.session_token!, `/v1/vaults/${vaultKey}/open`, {});
  assert.equal(defaultOpenRes.status, 200);
  assert.deepEqual(openedDirs, [canonical]);

  // POST /open { target: "obsidian" } when unregistered returns 409 CONFLICT.
  const conflictRes = await req(writeSession.session_token!, `/v1/vaults/${vaultKey}/open`, { target: "obsidian" });
  assert.equal(conflictRes.status, 409);
  const conflictReply = decodeReply(await conflictRes.text());
  assert.equal(conflictReply.ok, false);
  if (!conflictReply.ok) assert.equal(conflictReply.code, "CONFLICT");

  // Register vault in obsidian.json -> POST /open { target: "obsidian" } launches safe URI.
  await writeFile(
    obsidianCfg,
    JSON.stringify({ vaults: { myVault_01: { path: canonical } } }),
    "utf8",
  );
  const obsidianOpenRes = await req(writeSession.session_token!, `/v1/vaults/${vaultKey}/open`, { target: "obsidian" });
  assert.equal(obsidianOpenRes.status, 200);
  assert.deepEqual(openedUris, ["obsidian://open?vault=myVault_01"]);
});
