import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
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
import { runInit } from "./commands.js";
import { git } from "./git.js";
import { DAEMON_CAPABILITIES } from "./daemon.js";
import { resolveInstallIdentity } from "./install-identity.js";
import { setIntegrationsHooksForTest } from "./integrations.js";
import { Loopback } from "./loopback-http.js";
import { detectCloudSyncWarning, setOnboardingHooksForTest } from "./onboarding.js";
import { StaticUi } from "./static-ui.js";
import { stageUi } from "./ui-fixture.js";
import { runVaultOpen, runVaultSummary, setVaultOpenHooksForTest } from "./vault-summary.js";

async function startTestLoopback(releaseDir: string) {
  let origin = "";
  const loopback = new Loopback(
    {
      health: () => ({
        instance_id: "test-inst-d4b",
        capabilities: [...DAEMON_CAPABILITIES],
      }),
      execute: async (req) => {
        if (req.command === "vault.open") {
          const target = (req.args.target ?? "folder") as "folder" | "obsidian" | "codex";
          return { data: await runVaultOpen(req.cwd, target), exitCode: 0 };
        }
        throw new Error(`Unexpected command ${req.command}`);
      },
      outcome: () => undefined,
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

test("onboarding context, probe, create, and attach enforce security boundaries and layouts", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "qbase-onboarding-"));
  const prevDataHome = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = join(tmp, "xdg-data");

  const homeDir = join(tmp, "home");
  const customRoot = join(tmp, "custom-root");
  const obsidianVaultDir = join(tmp, "obs-vault");
  const plainDir = join(tmp, "plain-notes");
  const codeRepoDir = join(tmp, "code-repo");
  const existingQbaseDir = join(tmp, "existing-qbase");
  const symlinkDir = join(tmp, "link-vault");
  const obsidianConfigPath = join(tmp, "obsidian.json");
  const uiDir = join(tmp, "ui");

  await mkdir(homeDir, { recursive: true });
  await mkdir(customRoot, { recursive: true });
  await mkdir(join(obsidianVaultDir, ".obsidian"), { recursive: true });
  await writeFile(join(obsidianVaultDir, "hello.md"), "# Hello Obsidian\n", "utf8");
  await mkdir(plainDir, { recursive: true });
  await writeFile(join(plainDir, "note.md"), "# Note\n", "utf8");
  await mkdir(codeRepoDir, { recursive: true });
  await git(codeRepoDir, ["init", "-b", "main"]);
  await writeFile(join(codeRepoDir, "package.json"), '{"name":"demo"}\n', "utf8");
  await mkdir(existingQbaseDir, { recursive: true });
  await runInit(existingQbaseDir, { name: "Existing Vault", layout: "minimal", skipBackup: true });
  await symlink(plainDir, symlinkDir);
  await writeFile(
    obsidianConfigPath,
    JSON.stringify({ vaults: { secretVaultId123: { path: obsidianVaultDir } } }),
    "utf8",
  );
  const releaseDir = await stageUi(tmp);

  setOnboardingHooksForTest({
    homeDir,
    platform: "darwin",
    obsidian: { platform: "darwin", homeDir, configPath: obsidianConfigPath, appPaths: [] },
  });

  const server = await startTestLoopback(releaseDir);
  try {
    // Health exposes new capabilities
    const health = await api(server.origin, server.desktopToken, "/v1/health");
    assert.equal(health.status, 200);
    assert(health.json.data.capabilities.includes("vault.onboarding"));
    assert(health.json.data.capabilities.includes("integrations.manage"));

    // Context distinguishes desktop vs browser and never leaks obsidian vaultId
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

    // Probe rejects invalid paths and classifies 3 states
    assert.equal((await api(server.origin, server.desktopToken, "/v1/vaults/probe", { path: "relative/dir" })).status, 400);
    assert.equal((await api(server.origin, server.desktopToken, "/v1/vaults/probe", { path: "/" })).status, 400);
    assert.equal((await api(server.origin, server.desktopToken, "/v1/vaults/probe", { path: symlinkDir })).status, 400);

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
    // Standard layout has daily/projects/wiki/README.md and initial snapshot
    assert((await stat(join(createdStandard.path, "daily"))).isDirectory());
    assert((await stat(join(createdStandard.path, "projects"))).isDirectory());
    assert((await stat(join(createdStandard.path, "wiki"))).isDirectory());
    assert((await stat(join(createdStandard.path, "README.md"))).isFile());
    const summary = await runVaultSummary(createdStandard.path);
    assert.equal(summary.snapshotCount, 1);
    assert.notEqual(summary.firstSnapshotAt, null);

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

    // Attach: browser session blocks arbitrary plain folder, allows existing qbase & Obsidian vault
    const browserPlainAttach = await api(server.origin, server.browserToken, "/v1/vaults/attach", {
      path: plainDir,
    });
    assert.equal(browserPlainAttach.status, 403);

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
    // Minimal kernel only: existing note intact, no extra daily/ folder created
    assert.equal(await readFile(join(obsidianVaultDir, "hello.md"), "utf8"), "# Hello Obsidian\n");
    await assert.rejects(() => stat(join(obsidianVaultDir, "daily")));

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
  } finally {
    setOnboardingHooksForTest(null);
    await server.close();
    if (prevDataHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevDataHome;
    await rm(tmp, { recursive: true, force: true });
  }
});

test("integrations status, skill install allowlist, and codex vault open", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "qbase-integrations-"));
  const prevDataHome = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = join(tmp, "xdg-data");

  const codexHome = join(tmp, "codex");
  const claudeHome = join(tmp, "claude");
  const codexAppPath = join(tmp, "Codex.app");
  const vaultDir = join(tmp, "my-vault");
  const uiDir = join(tmp, "ui");

  await mkdir(join(codexHome, "skills", "qbase-vault"), { recursive: true });
  await writeFile(
    join(codexHome, "skills", "qbase-vault", "SKILL.md"),
    "---\nname: qbase-vault\nversion: 0.0.1-old\n---\n",
    "utf8",
  );
  await mkdir(claudeHome, { recursive: true });
  await mkdir(codexAppPath, { recursive: true });
  await mkdir(vaultDir, { recursive: true });
  await runInit(vaultDir, { name: "My Vault", layout: "minimal", skipBackup: true });
  const releaseDir = await stageUi(tmp);

  const installedTargets: string[] = [];
  const clientHomes = {
    codex: codexHome,
    claude: claudeHome,
    agy: join(tmp, "missing-agy"),
    pi: join(tmp, "missing-pi"),
    dsh: join(tmp, "missing-dsh"),
    workbuddy: join(tmp, "missing-wb"),
  };

  setIntegrationsHooksForTest({
    clientHomes,
    expectedVersion: "0.2.0",
    codexApp: { platform: "darwin", appPaths: [codexAppPath] },
    obsidian: { platform: "darwin", configPath: join(tmp, "missing-obs.json"), appPaths: [] },
    installSkillFn: async (args) => {
      const target = args[1]!;
      installedTargets.push(target);
      const dir = join(clientHomes[target as keyof typeof clientHomes], "skills", "qbase-vault");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "SKILL.md"), "---\nname: qbase-vault\nversion: 0.2.0\n---\n", "utf8");
      return "Installed";
    },
  });

  const launchedCodex: Array<{ app: string; vault: string }> = [];
  setVaultOpenHooksForTest({
    codexApp: { platform: "darwin", appPaths: [codexAppPath] },
    launchCodex: async (app, vault) => {
      launchedCodex.push({ app, vault });
    },
  });

  const server = await startTestLoopback(releaseDir);
  try {
    const statusRes = await api(server.origin, server.desktopToken, "/v1/integrations/status");
    assert.equal(statusRes.status, 200);
    const status = decodeIntegrationsStatus(statusRes.json.data);
    assert.equal(status.codexApp.installed, true);
    assert.equal(status.obsidian.installed, false);

    const codexClient = status.clients.find((c) => c.target === "codex")!;
    assert.equal(codexClient.detected, true);
    assert.equal(codexClient.skillInstalled, true);
    assert.equal(codexClient.outdated, true);

    const claudeClient = status.clients.find((c) => c.target === "claude")!;
    assert.equal(claudeClient.detected, true);
    assert.equal(claudeClient.skillInstalled, false);

    // Invalid target rejected with 400
    assert.equal(
      (await api(server.origin, server.desktopToken, "/v1/integrations/skill/install", { target: "../evil" })).status,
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
    assert.deepEqual(installedTargets, ["claude"]);
    const updatedClaude = updated.clients.find((c) => c.target === "claude")!;
    assert.equal(updatedClaude.skillInstalled, true);
    assert.equal(updatedClaude.outdated, false);

    // Vault open with target: "codex"
    await runVaultOpen(vaultDir, "codex");
    assert.equal(launchedCodex.length, 1);
    assert.equal(launchedCodex[0]!.app, codexAppPath);

    // Missing Codex app returns CodexAppNotInstalledError
    setVaultOpenHooksForTest({ codexApp: { platform: "darwin", appPaths: [join(tmp, "MissingCodex.app")] } });
    await assert.rejects(() => runVaultOpen(vaultDir, "codex"), /Codex desktop app is not installed/);
  } finally {
    setIntegrationsHooksForTest(null);
    setVaultOpenHooksForTest(null);
    await server.close();
    if (prevDataHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevDataHome;
    await rm(tmp, { recursive: true, force: true });
  }
});
