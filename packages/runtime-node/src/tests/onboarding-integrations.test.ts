import { VaultEvents } from "../runtime/vault-events.js";
import { createHash } from "node:crypto";
import { uninstallSkill } from "../integrations/skill-installation.js";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  decodeIntegrationsStatus,
  decodeOnboardingContext,
  decodeVaultAttach,
  decodeVaultCreate,
  decodeVaultProbe,
} from "@qbase/core/daemon-protocol";
import { runInit } from "../vault/commands.js";
import { DAEMON_EXEC_COMMANDS, LEGACY_FEATURE_ADVERTISEMENTS } from "../runtime/daemon.js";
import { git } from "../vault/git.js";
import { resolveInstallIdentity } from "../distribution/install-identity.js";
import { setIntegrationsHooksForTest } from "../integrations/integrations.js";
import { Loopback } from "../http/loopback-http.js";
import { detectCloudSyncWarning, setOnboardingHooksForTest } from "../http/onboarding.js";
import { StaticUi } from "../http/static-ui.js";
import { stageUi } from "../http/ui-fixture.js";
import { runVaultOpen, runVaultSummary, setVaultOpenHooksForTest } from "../integrations/vault-summary.js";

async function createMockCodexBundle(bundleDir: string): Promise<void> {
  await mkdir(join(bundleDir, "Contents", "MacOS"), { recursive: true });
  await writeFile(
    join(bundleDir, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.openai.codex</string>
  <key>CFBundleExecutable</key><string>Codex</string>
</dict></plist>
`,
    "utf8",
  );
  const exe = join(bundleDir, "Contents", "MacOS", "Codex");
  await writeFile(exe, "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(exe, 0o755);
}

async function readXmlPlistKeyForTest(plistPath: string, key: string): Promise<string | null> {
  const raw = await readFile(plistPath, "utf8");
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`<key>${escaped}</key>\\s*<string>([^<]+)</string>`).exec(raw);
  return match?.[1]?.trim() || null;
}

async function startTestLoopback(
  releaseDir: string,
  opts?: { getDraining?: () => boolean; onTrackWrite?: () => void },
) {
  let origin = "";
  let changes = 0;
  let inFlight = 0;
  const loopback = new Loopback(
    new VaultEvents(),
    {
      health: () => ({
        instance_id: "test-inst-d4b",
        capabilities: [...DAEMON_EXEC_COMMANDS, ...LEGACY_FEATURE_ADVERTISEMENTS],
        draining: opts?.getDraining?.() ?? false,
        in_flight: inFlight,
      }),
      execute: async (req) => {
        if (req.command === "vault.open") {
          const target = (req.args.target ?? "folder") as "folder" | "obsidian" | "codex";
          return { data: await runVaultOpen(req.cwd, target), exitCode: 0 };
        }
        throw new Error(`Unexpected command ${req.command}`);
      },
      outcome: () => undefined,
      onIntegrationsChanged: () => { changes++; },
      trackWrite: async (fn) => {
        if (opts?.getDraining?.()) throw new Error("draining");
        opts?.onTrackWrite?.();
        inFlight++;
        try {
          return await fn();
        } finally {
          inFlight--;
        }
      },
    },
    (o) => {
      origin = o;
    },
    new StaticUi(resolveInstallIdentity(releaseDir)),
  );
  const desktopGrant = (await loopback.issue("http.issue_session", "read_write", true)) as unknown as {
    session_token: string;
  };
  const desktopReadGrant = (await loopback.issue("http.issue_session", "read", true)) as unknown as {
    session_token: string;
  };
  const ticketGrant = (await loopback.issue("http.issue_ticket", "read_write", true)) as unknown as {
    ticket: string;
  };

  const exchangeRes = await fetch(`${origin}/v1/auth/exchange`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ ticket: ticketGrant.ticket }),
  });
  const exchangeJson = (await exchangeRes.json()) as { data: { session_token: string } };
  const browserToken = exchangeJson.data.session_token;

  return {
    origin,
    changes: () => changes,
    desktopToken: desktopGrant.session_token,
    desktopReadToken: desktopReadGrant.session_token,
    browserToken,
    async close() {
      loopback.drain();
      await loopback.finish();
    },
  };
}

async function api(origin: string, token: string, path: string, body?: unknown) {
  const res = await fetch(`${origin}${path}`, {
    method: body !== undefined ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: (await res.json()) as { ok: boolean; code?: string; error?: string; data?: any } };
}

test("detectCloudSyncWarning flags cloud providers and desktop/documents", () => {
  assert.equal(
    detectCloudSyncWarning("/Users/alice/Library/Mobile Documents/com~apple~CloudDocs/notes", {
      platform: "darwin",
      homeDir: "/Users/alice",
    })?.provider,
    "icloud",
  );
  assert.equal(
    detectCloudSyncWarning("/Users/alice/OneDrive - Work/notes", {
      platform: "darwin",
      homeDir: "/Users/alice",
    })?.provider,
    "onedrive",
  );
  assert.equal(
    detectCloudSyncWarning("/Users/alice/Dropbox/notes", {
      platform: "darwin",
      homeDir: "/Users/alice",
    })?.provider,
    "dropbox",
  );
  assert.equal(
    detectCloudSyncWarning("/Users/alice/Google Drive/notes", {
      platform: "darwin",
      homeDir: "/Users/alice",
    })?.provider,
    "google_drive",
  );
  assert.equal(
    detectCloudSyncWarning("/Users/alice/Documents/notes", {
      platform: "darwin",
      homeDir: "/Users/alice",
    })?.provider,
    "desktop_documents",
  );
  assert.equal(
    detectCloudSyncWarning("/Users/alice/qbase/my-notes", {
      platform: "darwin",
      homeDir: "/Users/alice",
    }),
    undefined,
  );
});

test("onboarding context, probe, create, and attach enforce security boundaries, symlink safety, and draining", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "qbase-onboarding-"));
  const prevQbaseDataHome = process.env.QBASE_DATA_HOME;
  const prevXdgDataHome = process.env.XDG_DATA_HOME;
  process.env.QBASE_DATA_HOME = join(tmp, "qbase-data");
  process.env.XDG_DATA_HOME = join(tmp, "xdg-data");

  const homeDir = join(tmp, "home");
  const customRoot = join(tmp, "custom-root");
  const obsidianVaultDir = join(tmp, "obs-vault");
  const fakeObsidianDir = join(tmp, "fake-obs-no-marker");
  const plainDir = join(tmp, "plain-notes");
  const codeRepoDir = join(tmp, "code-repo");
  const existingQbaseDir = join(tmp, "existing-qbase");
  const symlinkDir = join(tmp, "link-vault");
  const linkedParent = join(tmp, "link-parent");
  const poisonedDir = join(tmp, "poisoned-assets");
  const outsideDir = join(tmp, "outside-dir");
  const obsidianConfigPath = join(tmp, "obsidian.json");

  await mkdir(homeDir, { recursive: true });
  await mkdir(customRoot, { recursive: true });
  await mkdir(join(obsidianVaultDir, ".obsidian"), { recursive: true });
  await writeFile(join(obsidianVaultDir, "hello.md"), "# Hello Obsidian\n", "utf8");
  await writeFile(join(obsidianVaultDir, "photo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await mkdir(fakeObsidianDir, { recursive: true });
  await mkdir(plainDir, { recursive: true });
  await writeFile(join(plainDir, "note.md"), "# Note\n", "utf8");
  await mkdir(codeRepoDir, { recursive: true });
  await git(codeRepoDir, ["init", "-b", "main"]);
  await writeFile(join(codeRepoDir, "package.json"), '{"name":"demo"}\n', "utf8");
  await mkdir(existingQbaseDir, { recursive: true });
  await runInit(existingQbaseDir, { name: "Existing Vault", layout: "minimal", skipBackup: true });
  await symlink(plainDir, symlinkDir);
  await symlink(customRoot, linkedParent);
  await mkdir(poisonedDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await symlink(outsideDir, join(poisonedDir, "assets"));
  await writeFile(
    obsidianConfigPath,
    JSON.stringify({
      vaults: {
        secretVaultId123: { path: obsidianVaultDir },
        fakeNoMarkerId: { path: fakeObsidianDir },
      },
    }),
    "utf8",
  );
  const releaseDir = await stageUi(tmp);

  setOnboardingHooksForTest({
    homeDir,
    platform: "darwin",
    obsidian: { platform: "darwin", homeDir, configPath: obsidianConfigPath, appPaths: [] },
  });

  let draining = false;
  let trackedWrites = 0;
  const server = await startTestLoopback(releaseDir, {
    getDraining: () => draining,
    onTrackWrite: () => {
      trackedWrites++;
    },
  });
  try {
    // Health exposes new capabilities
    const health = await api(server.origin, server.desktopToken, "/v1/health");
    assert.equal(health.status, 200);
    assert(health.json.data.capabilities.includes("vault.onboarding"));
    assert(health.json.data.capabilities.includes("integrations.manage"));

    // Context distinguishes desktop vs browser, never leaks obsidian vaultId, and skips fake non-.obsidian entries
    const desktopCtx = await api(server.origin, server.desktopToken, "/v1/onboarding/context");
    assert.equal(desktopCtx.status, 200);
    const decodedDesktopCtx = decodeOnboardingContext(desktopCtx.json.data);
    assert.equal(decodedDesktopCtx.sessionKind, "desktop");
    assert.equal(decodedDesktopCtx.defaultRoot, join(homeDir, "qbase"));
    assert.equal(decodedDesktopCtx.obsidianInstalled, true);
    assert.equal(decodedDesktopCtx.obsidianVaults.length, 1);
    assert.equal(decodedDesktopCtx.obsidianVaults[0]!.name, "obs-vault");
    assert.equal("vaultId" in (decodedDesktopCtx.obsidianVaults[0] as Record<string, unknown>), false);

    const browserCtx = await api(server.origin, server.browserToken, "/v1/onboarding/context");
    assert.equal(decodeOnboardingContext(browserCtx.json.data).sessionKind, "browser");

    // Probe rejects invalid, UNC, device namespace, symlink leaf, and linked ancestor on missing leaf
    assert.equal((await api(server.origin, server.desktopToken, "/v1/vaults/probe", { path: "relative/dir" })).status, 400);
    assert.equal((await api(server.origin, server.desktopToken, "/v1/vaults/probe", { path: "/" })).status, 400);
    assert.equal((await api(server.origin, server.desktopToken, "/v1/vaults/probe", { path: "\\\\server\\share\\vault" })).status, 400);
    assert.equal((await api(server.origin, server.desktopToken, "/v1/vaults/probe", { path: "\\\\?\\C:\\vault" })).status, 400);
    assert.equal((await api(server.origin, server.desktopToken, "/v1/vaults/probe", { path: symlinkDir })).status, 400);
    assert.equal(
      (await api(server.origin, server.desktopToken, "/v1/vaults/probe", { path: join(linkedParent, "missing-leaf") })).status,
      400,
    );

    // P1 #1: Browser session CANNOT probe arbitrary filesystem paths outside defaultRoot / registered / validated Obsidian
    assert.equal((await api(server.origin, server.browserToken, "/v1/vaults/probe", { path: plainDir })).status, 403);
    assert.equal((await api(server.origin, server.browserToken, "/v1/vaults/probe", { path: fakeObsidianDir })).status, 403);
    // Browser session CAN probe defaultRoot and validated Obsidian vault
    assert.equal((await api(server.origin, server.browserToken, "/v1/vaults/probe", { path: join(homeDir, "qbase") })).status, 200);
    assert.equal((await api(server.origin, server.browserToken, "/v1/vaults/probe", { path: obsidianVaultDir })).status, 200);

    const probeExisting = await api(server.origin, server.desktopToken, "/v1/vaults/probe", { path: existingQbaseDir });
    assert.equal(decodeVaultProbe(probeExisting.json.data).kind, "existing_qbase");

    const probeObs = await api(server.origin, server.desktopToken, "/v1/vaults/probe", { path: obsidianVaultDir });
    const obsProbe = decodeVaultProbe(probeObs.json.data);
    assert.equal(obsProbe.kind, "plain_or_obsidian");
    assert.equal(obsProbe.hasObsidian, true);

    const probeCode = await api(server.origin, server.desktopToken, "/v1/vaults/probe", { path: codeRepoDir });
    const codeProbe = decodeVaultProbe(probeCode.json.data);
    assert.equal(codeProbe.kind, "code_repo_warning");
    assert(codeProbe.codeSignals?.includes("package.json"));

    // Create: read-only session blocked
    const roCreate = await api(server.origin, server.desktopReadToken, "/v1/vaults/create", {
      name: "blocked",
      layout: "standard",
    });
    assert.equal(roCreate.status, 403);

    // Create: browser session blocks arbitrary parentDir, allows defaultRoot
    const browserCustomCreate = await api(server.origin, server.browserToken, "/v1/vaults/create", {
      name: "nope",
      parentDir: customRoot,
      layout: "standard",
    });
    assert.equal(browserCustomCreate.status, 403);

    const browserDefaultCreate = await api(server.origin, server.browserToken, "/v1/vaults/create", {
      name: "browser-notes",
      layout: "standard",
    });
    assert.equal(browserDefaultCreate.status, 200);
    const createdStandard = decodeVaultCreate(browserDefaultCreate.json.data);
    assert.equal(createdStandard.name, "browser-notes");
    assert((await stat(join(createdStandard.path, "daily"))).isDirectory());
    assert((await stat(join(createdStandard.path, "projects"))).isDirectory());
    assert((await stat(join(createdStandard.path, "wiki"))).isDirectory());
    assert((await stat(join(createdStandard.path, "README.md"))).isFile());
    const summary = await runVaultSummary(createdStandard.path);
    assert.equal(summary.snapshotCount, 1);
    assert.notEqual(summary.firstSnapshotAt, null);
    assert.equal(summary.canonicalPath, createdStandard.path);

    // Create: desktop session allows custom parentDir + minimal layout
    const desktopMinCreate = await api(server.origin, server.desktopToken, "/v1/vaults/create", {
      name: "minimal-vault",
      parentDir: customRoot,
      layout: "minimal",
    });
    assert.equal(desktopMinCreate.status, 200);
    const createdMin = decodeVaultCreate(desktopMinCreate.json.data);
    assert((await stat(join(createdMin.path, ".qbase/config.yaml"))).isFile());
    await assert.rejects(() => stat(join(createdMin.path, "daily")));

    // P1 #2: Attach rejects directory containing linked `assets` descendant (no escape outside tree)
    const poisonedAttach = await api(server.origin, server.desktopToken, "/v1/vaults/attach", {
      path: poisonedDir,
    });
    assert.equal(poisonedAttach.status, 400);

    // Codex P1 regression: pre-existing symlink at .qbase/local/backup.yaml must be rejected before runBackupAdd writes
    const poisonedBackupDir = join(tmp, "poisoned-backup-yaml");
    const outsideSentinel = join(tmp, "outside-sentinel.yaml");
    await mkdir(join(poisonedBackupDir, ".qbase", "local"), { recursive: true });
    await writeFile(outsideSentinel, "sentinel: untouched\n", "utf8");
    await symlink(outsideSentinel, join(poisonedBackupDir, ".qbase", "local", "backup.yaml"));
    const poisonedBackupRes = await api(server.origin, server.desktopToken, "/v1/vaults/attach", {
      path: poisonedBackupDir,
    });
    assert.equal(poisonedBackupRes.status, 400);
    assert.equal(await readFile(outsideSentinel, "utf8"), "sentinel: untouched\n");

    // Attach: browser session blocks arbitrary plain folder & fake obsidian dir, allows existing qbase & validated Obsidian vault
    assert.equal((await api(server.origin, server.browserToken, "/v1/vaults/attach", { path: plainDir })).status, 403);
    assert.equal((await api(server.origin, server.browserToken, "/v1/vaults/attach", { path: fakeObsidianDir })).status, 403);

    const browserExistingAttach = await api(server.origin, server.browserToken, "/v1/vaults/attach", {
      path: existingQbaseDir,
    });
    assert.equal(browserExistingAttach.status, 200);
    assert.equal(decodeVaultAttach(browserExistingAttach.json.data).mode, "attached");

    const browserObsAttach = await api(server.origin, server.browserToken, "/v1/vaults/attach", {
      path: obsidianVaultDir,
    });
    assert.equal(browserObsAttach.status, 200);
    const obsAttached = decodeVaultAttach(browserObsAttach.json.data);
    assert.equal(obsAttached.mode, "initialized");
    // Minimal kernel only: existing note intact, no extra daily/ folder, and photo.png NOT committed bypassing Binary Guard!
    assert.equal(await readFile(join(obsidianVaultDir, "hello.md"), "utf8"), "# Hello Obsidian\n");
    await assert.rejects(() => stat(join(obsidianVaultDir, "daily")));
    const committedFiles = (await git(obsidianVaultDir, ["ls-tree", "-r", "--name-only", "HEAD"])).stdout;
    assert.equal(committedFiles.includes("photo.png"), false);

    // Attach: desktop session requires confirmCodeRepo for code repos
    const codeBlocked = await api(server.origin, server.desktopToken, "/v1/vaults/attach", {
      path: codeRepoDir,
    });
    assert.equal(codeBlocked.status, 409);
    assert.equal(codeBlocked.json.code, "CODE_REPO_CONFIRM_REQUIRED");

    const codeConfirmed = await api(server.origin, server.desktopToken, "/v1/vaults/attach", {
      path: codeRepoDir,
      confirmCodeRepo: true,
    });
    assert.equal(codeConfirmed.status, 200);
    assert.equal(decodeVaultAttach(codeConfirmed.json.data).mode, "initialized");

    // Codex P1 regression: existing .git repo with symlinked .git/objects must be rejected (pinnedRoot + checkGitStorage)
    const linkedGitObjectsDir = join(tmp, "linked-git-objects");
    const externalObjectsTarget = join(tmp, "external-git-objects");
    await mkdir(linkedGitObjectsDir, { recursive: true });
    await mkdir(externalObjectsTarget, { recursive: true });
    await git(linkedGitObjectsDir, ["init", "-b", "main"]);
    await rm(join(linkedGitObjectsDir, ".git", "objects"), { recursive: true, force: true });
    await symlink(externalObjectsTarget, join(linkedGitObjectsDir, ".git", "objects"));
    const linkedGitRes = await api(server.origin, server.desktopToken, "/v1/vaults/attach", {
      path: linkedGitObjectsDir,
      confirmCodeRepo: true,
    });
    assert.equal(linkedGitRes.status, 400);

    // Codex P2 regression: unborn .git repo with pre-staged photo.png, pre-existing AGENTS.md (staged v1 + dirty v2),
    // and restrictive .gitignore must NOT commit photo.png or pre-existing AGENTS.md, must succeed despite ignored .qbase/,
    // and must keep real index synced without clobbering user's staged AGENTS.md.
    const unbornStagedDir = join(tmp, "unborn-prestaged");
    await mkdir(unbornStagedDir, { recursive: true });
    await git(unbornStagedDir, ["init", "-b", "main"]);
    await writeFile(join(unbornStagedDir, ".gitignore"), "AGENTS.md\n.qbase/\n", "utf8");
    await writeFile(join(unbornStagedDir, "AGENTS.md"), "# User Agents v1\n", "utf8");
    await writeFile(join(unbornStagedDir, "photo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await git(unbornStagedDir, ["add", "-f", "AGENTS.md", "photo.png"]);
    await writeFile(join(unbornStagedDir, "AGENTS.md"), "# User Agents v2 unstaged\n", "utf8");
    const unbornAttachRes = await api(server.origin, server.desktopToken, "/v1/vaults/attach", {
      path: unbornStagedDir,
      confirmCodeRepo: true,
    });
    assert.equal(unbornAttachRes.status, 200);
    const unbornCommitted = (await git(unbornStagedDir, ["ls-tree", "-r", "--name-only", "HEAD"])).stdout;
    assert.equal(unbornCommitted.includes("photo.png"), false);
    assert.equal(unbornCommitted.includes("AGENTS.md"), false);
    assert(unbornCommitted.includes(".qbase/config.yaml"));
    assert.equal((await git(unbornStagedDir, ["show", ":AGENTS.md"])).stdout, "# User Agents v1\n");
    assert.equal(await readFile(join(unbornStagedDir, "AGENTS.md"), "utf8"), "# User Agents v2 unstaged\n");
    const unbornStatus = (await git(unbornStagedDir, ["status", "--porcelain"])).stdout;
    assert.equal(unbornStatus.includes("D  .qbase/config.yaml"), false);
    assert(unbornStatus.includes("A  photo.png"));

    // P1 #5: Tracked writes were counted and draining rejects new onboarding writes with 503
    assert(trackedWrites >= 5);
    draining = true;
    const drainingCreate = await api(server.origin, server.desktopToken, "/v1/vaults/create", {
      name: "during-drain",
      layout: "minimal",
    });
    assert.equal(drainingCreate.status, 503);
  } finally {
    setOnboardingHooksForTest(null);
    await server.close();
    if (prevQbaseDataHome === undefined) delete process.env.QBASE_DATA_HOME;
    else process.env.QBASE_DATA_HOME = prevQbaseDataHome;
    if (prevXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdgDataHome;
    await rm(tmp, { recursive: true, force: true });
  }
});

test("integrations status, Codex bundle validation, symlinked skill rejection, and offline version accuracy", async t => {
  const tmp = await mkdtemp(join(tmpdir(), "qbase-integrations-"));
  const prevQbaseDataHome = process.env.QBASE_DATA_HOME;
  const prevXdgDataHome = process.env.XDG_DATA_HOME;
  process.env.QBASE_DATA_HOME = join(tmp, "qbase-data");
  process.env.XDG_DATA_HOME = join(tmp, "xdg-data");

  const codexHome = join(tmp, "codex");
  const claudeHome = join(tmp, "claude");
  const agyHome = join(tmp, "agy");
  const externalSkillsDir = join(tmp, "external-skills");
  const emptyCodexApp = join(tmp, "EmptyCodex.app");
  const validCodexApp = join(tmp, "Codex.app");
  const vaultDir = join(tmp, "my-vault");

  await mkdir(join(codexHome, "skills", "qbase-vault"), { recursive: true });
  await writeFile(
    join(codexHome, "skills", "qbase-vault", "SKILL.md"),
    "---\nname: qbase-vault\nversion: 0.0.1-old\n---\n",
    "utf8",
  );
  await mkdir(claudeHome, { recursive: true });
  await mkdir(agyHome, { recursive: true });
  await mkdir(externalSkillsDir, { recursive: true });
  await symlink(externalSkillsDir, join(agyHome, "skills"));
  await mkdir(emptyCodexApp, { recursive: true });
  await createMockCodexBundle(validCodexApp);
  await mkdir(vaultDir, { recursive: true });
  await runInit(vaultDir, { name: "My Vault", layout: "minimal", skipBackup: true });
  const releaseDir = await stageUi(tmp);

  const installedTargets: string[] = [];
  const clientHomes = {
    codex: codexHome,
    claude: claudeHome,
    agy: agyHome,
    pi: join(tmp, "missing-pi"),
    dsh: join(tmp, "missing-dsh"),
    workbuddy: join(tmp, "missing-wb"),
  };

  // First test empty Codex.app directory is rejected (P1 #4) and null expectedVersion never false-flags outdated (P2 #14)
  setIntegrationsHooksForTest({
    clientHomes,
    expectedVersion: null,
    expectedSha256: null,
    codexApp: { platform: "darwin", appPaths: [emptyCodexApp], readPlistKey: readXmlPlistKeyForTest },
    obsidian: { platform: "darwin", configPath: join(tmp, "missing-obs.json"), appPaths: [] },
  });

  const server = await startTestLoopback(releaseDir);
  try {
    const emptyAppStatus = decodeIntegrationsStatus(
      (await api(server.origin, server.desktopToken, "/v1/integrations/status")).json.data,
    );
    assert.equal(emptyAppStatus.codexApp.installed, false);
    const codexUnknownRef = emptyAppStatus.clients.find((c) => c.target === "codex")!;
    assert.equal(codexUnknownRef.expectedVersion, null);
    assert.equal(codexUnknownRef.outdated, false);

    // Now test valid Codex.app bundle + explicit expectedVersion
    setIntegrationsHooksForTest({
      clientHomes,
      expectedVersion: "0.2.0",
      codexApp: { platform: "darwin", appPaths: [validCodexApp], readPlistKey: readXmlPlistKeyForTest },
      obsidian: { platform: "darwin", configPath: join(tmp, "missing-obs.json"), appPaths: [] },
      uninstallSkillFn: async (args) => {
        assert.deepEqual(args, ["--target", "claude"]);
        return uninstallSkill(["--dir", join(claudeHome, "skills")]);
      },
      installSkillFn: async (args) => {
        const target = args[1]!;
        installedTargets.push(target);
        const dir = join(clientHomes[target as keyof typeof clientHomes], "skills", "qbase-vault");
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "SKILL.md"), "---\nname: qbase-vault\nversion: 0.2.0\n---\n", "utf8");
        return "Installed";
      },
    });

    const launchedCodexUris: Array<{ uri: string; appPath?: string }> = [];
    setVaultOpenHooksForTest({
      codexApp: {
        platform: "darwin",
        appPaths: [validCodexApp],
        codexHomeDir: join(tmp, "missing-codex-state"),
        readPlistKey: readXmlPlistKeyForTest,
        verifyCodesign: async () => true,
      },
      launchCodexUri: async (uri, appPath) => {
        launchedCodexUris.push({ uri, ...(appPath ? { appPath } : {}) });
      },
    });

    const statusRes = await api(server.origin, server.desktopToken, "/v1/integrations/status");
    assert.equal(statusRes.status, 200);
    const status = decodeIntegrationsStatus(statusRes.json.data);
    assert.equal(status.codexApp.installed, true);
    assert.equal(status.obsidian.installed, false);

    const codexClient = status.clients.find((c) => c.target === "codex")!;
    assert.equal(codexClient.detected, true);
    assert.equal(codexClient.skillInstalled, true);
    assert.equal(codexClient.outdated, true);

    // Invalid target rejected with 400
    assert.equal(
      (await api(server.origin, server.desktopToken, "/v1/integrations/skill/install", { target: "../evil" })).status,
      400,
    );
    // P2 #8: Symlinked skill directory rejected with 400
    assert.equal(
      (await api(server.origin, server.desktopToken, "/v1/integrations/skill/install", { target: "agy" })).status,
      400,
    );
    // Read-only session rejected with 403
    assert.equal(
      (await api(server.origin, server.desktopReadToken, "/v1/integrations/skill/install", { target: "claude" })).status,
      403,
    );

    // Install claude skill
    const installRes = await api(server.origin, server.desktopToken, "/v1/integrations/skill/install", {
      target: "claude",
    });
    assert.equal(installRes.status, 200);
    const updated = decodeIntegrationsStatus(installRes.json.data);
    const refreshed = await api(server.origin, server.desktopToken, "/v1/integrations/status");
    assert.equal(refreshed.status, 200);
    const legacy = ["open_vault", "install_skill", "copy_launch_command", "copy_starter_prompt"];
    for (const response of [updated, decodeIntegrationsStatus(refreshed.json.data)]) {
      assert.equal(response.connectors?.find(c => c.id === "claude")?.supportsUninstallSkill, true);
      assert.ok(response.connectors?.every(c => c.capabilities.every(cap => legacy.includes(cap))));
    }
    assert.deepEqual(installedTargets, ["claude"]);
    const updatedClaude = updated.clients.find((c) => c.target === "claude")!;
    assert.equal(updatedClaude.skillInstalled, true);
    assert.equal(updatedClaude.outdated, false);

    const path = "/v1/integrations/skill/uninstall";
    const remove = (body: unknown, token = server.desktopToken) => api(server.origin, token, path, body);
    const target = { target: "claude" };
    assert.equal((await remove(target, "invalid")).status, 401);
    assert.equal((await api(server.origin, server.desktopToken, path)).json.code, "METHOD");
    assert.equal((await remove(target, server.desktopReadToken)).status, 403);
    for (const body of [{}, { target: "../evil" }, { ...target, force: true }, { target: "agy" }]) {
      assert.equal((await remove(body)).status, 400);
    }
    const conflict = await remove(target);
    assert.equal(conflict.status, 409);
    assert.match(conflict.json.error!, /Local changes/);
    assert.equal(server.changes(), 1);
    const file = join(claudeHome, "skills", "qbase-vault", "SKILL.md");
    const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
    const receipts = join(process.env.QBASE_DATA_HOME!, "skills");
    await mkdir(receipts, { recursive: true });
    const receipt = join(receipts, hash(file));
    const external = join(tmp, "external-receipt");
    const expected = hash(await readFile(file));
    await writeFile(external, expected);
    await symlink(external, receipt);
    const linked = await remove(target);
    assert.equal(linked.status, 400);
    assert.equal(linked.json.code, "BAD_REQUEST");
    assert.equal(linked.json.error, `Skill receipt path contains a symbolic link: ${receipt}`);
    assert.equal(await readlink(receipt), external);
    assert.equal(hash(await readFile(file)), expected);
    assert.equal(server.changes(), 1);
    await rm(receipt);
    await writeFile(receipt, expected);
    const original = await readFile(file);
    await writeFile(file, Buffer.alloc(262145));
    const oversized = await remove(target);
    assert.equal(oversized.status, 409);
    assert.equal(oversized.json.code, "CONFLICT");
    assert.equal((await stat(file)).size, 262145);
    assert.equal(await readFile(receipt, "utf8"), expected);
    await rm(file);
    await mkdir(file);
    const irregular = await remove(target);
    assert.equal(irregular.status, 400);
    assert.equal(irregular.json.code, "BAD_REQUEST");
    await rm(file, { recursive: true });
    await writeFile(file, original);
    const removed = await remove(target);
    assert.equal(removed.status, 200);
    assert.equal(server.changes(), 2);
    const afterRemoval = decodeIntegrationsStatus(removed.json.data);
    assert.equal(afterRemoval.clients.find(c => c.target === "claude")?.skillInstalled, false);
    assert.equal(afterRemoval.connectors?.find(c => c.id === "claude")?.supportsUninstallSkill, undefined);

    // Use the real installer and keep only loopback requests online.
    setIntegrationsHooksForTest({ clientHomes });
    await mkdir(join(claudeHome, "skills", "qbase-vault"), { recursive: true });
    await writeFile(file, Buffer.alloc(262145));
    const fetchLocal = globalThis.fetch;
    let remoteRequests = 0;
    const offline = t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url.startsWith(server.origin + "/")) return fetchLocal(url, init);
      remoteRequests++;
      throw new Error("Offline");
    });
    const install = await api(server.origin, server.desktopToken, "/v1/integrations/skill/install", target);
    offline.mock.restore();
    assert.equal(install.status, 409);
    assert.equal(install.json.code, "CONFLICT");
    assert.equal(remoteRequests, 0);
    assert.equal((await stat(file)).size, 262145);

    // Vault open with target: "codex"
    await runVaultOpen(vaultDir, "codex");
    assert.equal(launchedCodexUris.length, 1);
    assert.equal(launchedCodexUris[0]!.appPath, await stat(validCodexApp).then(() => validCodexApp));
    assert.ok(launchedCodexUris[0]!.uri.startsWith("codex://new?path="));

    // Empty / invalid Codex app bundle returns CodexAppNotInstalledError
    setVaultOpenHooksForTest({
      codexApp: { platform: "darwin", appPaths: [emptyCodexApp], readPlistKey: readXmlPlistKeyForTest },
    });
    await assert.rejects(() => runVaultOpen(vaultDir, "codex"), /Codex desktop app is not installed/);
  } finally {
    setIntegrationsHooksForTest(null);
    setVaultOpenHooksForTest(null);
    await server.close();
    if (prevQbaseDataHome === undefined) delete process.env.QBASE_DATA_HOME;
    else process.env.QBASE_DATA_HOME = prevQbaseDataHome;
    if (prevXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdgDataHome;
    await rm(tmp, { recursive: true, force: true });
  }
});
