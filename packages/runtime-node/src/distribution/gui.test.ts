import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyGuiManifestAvailability,
  classifyGuiUpdateGuard,
  GuiUpdateGuardError,
  resolveGuiTargetForAction,
  guiExitCode,
  compareStrictSemver,
  compareGuiVersionForChannel,
  decide,
  formatGuiStatusLines,
  guiLaunchEnvironment,
  guiExecutablePath,
  guiOperation,
  GuiNotPublishedOnChannelError,
  requireAutoGui,
  type GuiTransaction,
} from "./gui.js";
import { isLegacyPreviewRoot } from "./legacy-preview-compat.js";
import type { InstallIdentity } from "./install-identity.js";
import { codesignRequirement, DuplicateOrRelocatedGuiError, guiBundleId, hasArm64MachO, mac, windowsGuiPath } from "./gui-native.js";
import { component, project } from "./manifest-v2.js";
import { resolveGuiUpdateFromManifest } from "@qbase/core/daemon-protocol";

test("live GUI manifest metadata resolves availability, notes and channel alignment", () => {
  assert.deepEqual(resolveGuiUpdateFromManifest({ published: false }, "canary", "0.1.0-canary.190.gc93eb47"), { state: "not_published_on_channel", channel: "canary" });
  assert.deepEqual(resolveGuiUpdateFromManifest({ published: true, version: "0.1.0-canary.191", releaseNotes: { summary: "桌面更新" } }, "canary", "0.1.0-canary.190.gc93eb47"), { state: "available", channel: "canary", available: "0.1.0-canary.191", releaseNotes: { summary: "桌面更新" } });
  assert.deepEqual(resolveGuiUpdateFromManifest({ published: true, version: "1.0.0" }, "stable", "1.0.0"), { state: "up_to_date", channel: "stable" });
  assert.deepEqual(resolveGuiUpdateFromManifest({ published: true, version: "bad" }, "beta", "1.0.0"), { state: "unavailable" });
  const installer = "https://dl-qbase.zgq.me/installers/beta/win32-x64/qbase-setup-1.2.0.exe";
  assert.deepEqual(resolveGuiUpdateFromManifest({ published: true, version: "1.2.0", delivery: "manual", downloadUrl: installer }, "beta", "1.0.0"),
    { state: "available", channel: "beta", available: "1.2.0", delivery: "manual", downloadUrl: installer });
  assert.deepEqual(resolveGuiUpdateFromManifest({ published: true, version: "1.2.0", delivery: "manual", downloadUrl: "https://bad.test/a.exe" }, "beta", "1.0.0"), { state: "unavailable" });
  assert.deepEqual(resolveGuiUpdateFromManifest({ published: true, version: "1.2.0-canary.2" }, "canary", "1.2.0-preview.9"), { state: "available", channel: "canary", available: "1.2.0-canary.2" });
});

test("GUI rollback is an unsuccessful CLI outcome", () => {
  assert.equal(guiExitCode({ state: "rolled_back" }), 1);
  assert.equal(guiExitCode({ state: "committed" }), 0);
});

test("desktop update guard classifies all stable blocking reasons", () => {
  const cases = [
    [{ target: "/Applications/qbase.app", competitors: 0 }, "target_missing"],
    [{ oldVersion: "1", hasCurrent: true, target: "/Applications/qbase.app", currentPath: "/Volumes/qbase.app", currentVersion: "1", competitors: 0 }, "alternate_or_mounted_running"],
    [{ oldVersion: "1", hasCurrent: true, target: "/Applications/qbase.app", competitors: 0 }, "alternate_or_mounted_running"],
    [{ oldVersion: "2", hasCurrent: true, target: "/Applications/qbase.app", currentPath: "/Applications/qbase.app", currentVersion: "1", competitors: 0 }, "version_mismatch"],
    [{ oldVersion: "2", hasCurrent: true, target: "/Applications/qbase.app", currentPath: "/Applications/qbase.app", competitors: 0 }, "version_mismatch"],
    [{ oldVersion: "1", hasCurrent: false, target: "/Applications/qbase.app", competitors: 2 }, "duplicate_app"],
    [{ oldVersion: "1", hasCurrent: true, target: "/Applications/qbase.app", currentPath: "/Applications/qbase.app", currentVersion: "1", competitors: 0 }, undefined],
    [{ oldVersion: "1", hasCurrent: false, target: "/Applications/qbase.app", competitors: 0 }, undefined],
  ] as const;
  for (const [input, code] of cases) assert.equal(classifyGuiUpdateGuard(input), code);
  const error = new GuiUpdateGuardError("target_missing", "missing");
  assert.equal(error.code, "target_missing");
});

test("duplicate installed applications map to structured duplicate_app guard on update", async () => {
  await assert.rejects(
    resolveGuiTargetForAction("update", async () => {
      throw new DuplicateOrRelocatedGuiError();
    }),
    (err: unknown) => err instanceof GuiUpdateGuardError && err.code === "duplicate_app",
  );
  await assert.rejects(
    resolveGuiTargetForAction("install", async () => {
      throw new DuplicateOrRelocatedGuiError();
    }),
    (err: unknown) => err instanceof DuplicateOrRelocatedGuiError && !(err instanceof GuiUpdateGuardError),
  );
});

test("desktop GUI identity and Windows installation target use qbase paths", () => {
  assert.equal(guiBundleId, "me.zgq.app.qbase");
  assert.equal(windowsGuiPath("C:\\Users\\Alice\\AppData\\Local"),
    join("C:\\Users\\Alice\\AppData\\Local", "Programs/qbase/qbase.exe"));
  assert.equal(guiExecutablePath("/Applications/qbase.app", true), "/Applications/qbase.app/Contents/MacOS/qbase");
});

test("legacy preview GUI install and update fail before network or host access", async t => {
  const root = await mkdtemp(join(tmpdir(), "qbase-gui-legacy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacyRoot = join(root, "preview");
  await mkdir(legacyRoot);
  assert.equal(isLegacyPreviewRoot(legacyRoot), true);
  const id = { installRoot: legacyRoot, channel: "beta" } as InstallIdentity;
  let downloads = 0;
  let shellCalls = 0;
  const host = {
    isProcessAlive: () => "dead" as const,
    shell: async () => { shellCalls += 1; return null; },
  };
  const services = {
    ready: async () => "daemon",
    download: async () => { downloads += 1; return Buffer.from("{}"); },
  };
  for (const action of ["install", "update"] as const) {
    await assert.rejects(guiOperation(host, id, services, action), /legacy preview.*incompatible.*\.dmg.*--uninstall/i);
  }
  assert.equal(downloads, 0);
  assert.equal(shellCalls, 0);
  assert.equal(await guiOperation(host, id, services), undefined, "CLI update recovery hook remains a no-op without a pending transaction");
  assert.equal(shellCalls, 0);
  const status = await guiOperation(host, id, services, "status");
  assert.equal((status as { running?: boolean } | undefined)?.running, false);
  assert.equal(downloads, 1, "status remains a read-only manifest check");
});

test("GUI child launch scopes restore state to rollback launches", () => {
  const previousRestore = process.env.QBASE_GUI_RESTORE;
  try {
    process.env.QBASE_GUI_RESTORE = "1";
    const restored = guiLaunchEnvironment("tx-restore", true);
    assert.equal(restored.QBASE_GUI_RESTORE, "1");
    assert.equal(restored.QBASE_GUI_TRANSACTION, "tx-restore");

    const candidate = guiLaunchEnvironment("tx-candidate", false);
    assert.equal(candidate.QBASE_GUI_RESTORE, undefined);
    assert.equal(candidate.QBASE_GUI_TRANSACTION, "tx-candidate");
  } finally {
    if (previousRestore === undefined) delete process.env.QBASE_GUI_RESTORE;
    else process.env.QBASE_GUI_RESTORE = previousRestore;
  }
});

test("GUI recovery follows verified disk content and positive process absence", () => {
  const tx: GuiTransaction = {
    schema_version: 1,
    transaction_id: "id",
    state: "staging",
    swap_method: mac ? "rename_swap" : "replace_file_w",
    target_path: "target",
    staging_path: "stage",
    backup_path: "backup",
    old_version: "1",
    new_version: "2",
    old_sha256: "old",
    new_sha256: "new",
    signer_identity: "publisher",
    shell_was_running: false,
    had_window: false,
    started_at: "now",
  };
  const before = () => decide(tx, "old", "new", mac ? "new" : null, false, "dead");
  assert.equal(before(), "cancel");
  tx.shell_was_running = true;
  tx.state = "stopping_old";
  assert.equal(before(), "restore");
  tx.state = "swapping";
  const after = (live = false, pid: "alive" | "dead" | "unknown" = "dead") =>
    decide(tx, "new", mac ? tx.old_sha256 : null, tx.old_sha256, live, pid);
  assert.equal(after(true), "verify");
  assert.equal(after(), "launch");
  tx.state = "verifying_new";
  tx.new_pid = 1;
  assert.equal(after(), "reverse");
  assert.equal(after(false, "alive"), "manual");
  assert.equal(after(false, "unknown"), "manual");
  tx.swap_method = "atomic_install";
  tx.old_sha256 = null;
  assert.equal(after(), "remove");
  assert.equal(decide(tx, "other", null, null, false, "dead"), "manual");
  tx.state = "recovery_required";
  assert.equal(after(), "manual");
});
test("component validation binds module, digest prefix, format and exact path", () => {
  const sha256 = "a".repeat(64);
  const ref = { sha256, path: "blobs/ui/aa/" + sha256 + ".tar.gz", format: "tar.gz", size: 1 };
  assert.equal(component("ui", ref, "tar.gz").path, ref.path);
  for (const change of [
    { path: ref.path + "?x" },
    { path: ref.path.replace("aa/", "bb/") },
    { sha256: sha256.toUpperCase() },
    { size: 0 },
    { format: "zip" },
  ]) {
    assert.throws(() => component("ui", { ...ref, ...change }, "tar.gz"));
  }
});
test("hasArm64MachO verifies arm64 thin and universal Mach-O headers without Xcode tools", () => {
  const thinArm64 = Buffer.alloc(16);
  thinArm64.writeUInt32LE(0xfeedfacf, 0);
  thinArm64.writeUInt32LE(0x0100000c, 4);
  assert.equal(hasArm64MachO(thinArm64), true);

  const thinX64 = Buffer.alloc(16);
  thinX64.writeUInt32LE(0xfeedfacf, 0);
  thinX64.writeUInt32LE(0x01000007, 4);
  assert.equal(hasArm64MachO(thinX64), false);

  const fatUniversal = Buffer.alloc(8 + 20 * 2);
  fatUniversal.writeUInt32BE(0xcafebabe, 0);
  fatUniversal.writeUInt32BE(2, 4);
  fatUniversal.writeUInt32BE(0x01000007, 8);
  fatUniversal.writeUInt32BE(0x0100000c, 28);
  assert.equal(hasArm64MachO(fatUniversal), true);

  assert.equal(hasArm64MachO(Buffer.from("not-mach-o")), false);
});
test("codesignRequirement uses leading '=' for inline codesign -R syntax and validates Team ID", () => {
  const req = codesignRequirement("ABCDE12345");
  assert.equal(req.startsWith("=anchor apple generic "), true);
  assert.match(req, /subject\.OU\] = "ABCDE12345"/);
  assert.throws(() => codesignRequirement(""), /Missing pinned Team ID/);
  assert.throws(() => codesignRequirement("bad"), /Missing pinned Team ID/);
});

test("classifyGuiManifestAvailability validates v2 structure, distinguishes all 4 states, and matches Rust SemVer", () => {
  const sha = "a".repeat(64);
  const ref = (mod: string, format: string) => ({
    sha256: sha,
    path: `blobs/${mod}/aa/${sha}.${format}`,
    format,
    size: 1024,
  });
  const makeV2 = (channel: string, guiEntry?: unknown) => ({
    schema_version: 2,
    channel,
    version: "0.2.0",
    release_plan_id: "plan-1",
    published_at: "2026-12-22T00:00:00.000Z",
    components: {
      ui: {
        ...ref("ui", "tar.gz"),
        ui_version: "0.2.0",
        ui_manifest_sha256: sha,
      },
      platforms: {
        "darwin-arm64": {
          node: ref("node", "tar.gz"),
          git: ref("git", "tar.gz"),
          cli: ref("cli", "tar.gz"),
          ...(guiEntry !== undefined ? { gui: guiEntry } : {}),
        },
      },
    },
  });

  const validGui = { ...ref("gui", "zip"), gui_version: "0.2.0" };
  assert.deepEqual(
    classifyGuiManifestAvailability(makeV2("canary", validGui), "canary", "darwin-arm64", "0.1.0"),
    { state: "available", channel: "canary", available: "0.2.0" },
  );
  assert.deepEqual(
    classifyGuiManifestAvailability(makeV2("canary", validGui), "canary", "darwin-arm64", "0.2.0"),
    { state: "up_to_date", channel: "canary" },
  );
  assert.deepEqual(
    classifyGuiManifestAvailability(makeV2("canary", validGui), "canary", "darwin-arm64", null),
    { state: "available", channel: "canary", available: "0.2.0" },
  );
  const paired = makeV2("canary", validGui);
  Object.assign(paired.components.platforms["darwin-arm64"], { gui_installer: {
    gui_version: "0.2.0", format: "dmg", sha256: sha, size: 1024,
    path: "installers/canary/darwin-arm64/qbase-0.2.0-arm64.dmg",
    url: "https://dl-qbase.zgq.me/installers/canary/darwin-arm64/qbase-0.2.0-arm64.dmg",
    mirrors: [{ id: "mirror-one", label: "备用", url: "https://mirror.example/qbase.dmg" }],
  } });
  assert.deepEqual(
    classifyGuiManifestAvailability(paired, "canary", "darwin-arm64", "0.1.0"),
    { state: "available", channel: "canary", available: "0.2.0" },
  );

  for (const [remote, current, channel, expected] of [
    ["0.1.0-canary.191", "0.1.0-canary.190", "canary", "available"],
    ["0.1.0-canary.190", "0.1.0-canary.191", "canary", "up_to_date"],
    ["0.1.0-canary.191", "0.1.0-canary.190.gc93eb47", "canary", "available"],
    ["0.1.0-canary.190.gc93eb47", "0.1.0-canary.191", "canary", "up_to_date"],
    ["0.1.0-beta.10", "0.1.0-beta.2", "beta", "available"],
    ["0.1.0-beta.1", "0.1.0-beta.2", "beta", "up_to_date"],
    ["0.1.0", "0.2.0", "stable", "up_to_date"],
    ["0.1.0-beta.1", "0.1.0-canary.190", "beta", "available"],
    ["0.1.0-canary.190", "0.1.0-beta.1", "canary", "available"],
    ["0.1.0-beta.1", "0.1.0", "beta", "available"],
    ["0.1.0-canary.190", "0.1.0", "canary", "available"],
    ["0.1.0-canary.462+meta", "0.1.0", "canary", "unavailable"],
  ] as const) assert.equal(compareGuiVersionForChannel(remote, current, channel), expected);

  // SemVer parity with Rust semver::Version
  assert.equal(compareStrictSemver("1.0.0-beta.10", "1.0.0-beta.2"), 1);
  assert.equal(compareStrictSemver("1.0.0-alpha.1", "1.0.0-alpha.beta"), -1);
  assert.equal(compareStrictSemver("01.2.3", "1.0.0"), null);
  assert.equal(compareStrictSemver("1.0.0+build.1", "1.0.0"), null);
  assert.equal(compareStrictSemver("1.0.0-01", "1.0.0"), null);
  assert.deepEqual(
    classifyGuiManifestAvailability(
      makeV2("canary", { ...ref("gui", "zip"), gui_version: "1.0.0-beta.10" }),
      "canary",
      "darwin-arm64",
      "1.0.0-beta.2",
    ),
    { state: "available", channel: "canary", available: "1.0.0-beta.10" },
  );
  assert.deepEqual(
    classifyGuiManifestAvailability(makeV2("canary", validGui), "canary", "darwin-arm64", "0.1.0+bad"),
    { state: "unavailable" },
  );

  // Valid v2 manifest with missing or null gui -> not_published_on_channel
  assert.deepEqual(
    classifyGuiManifestAvailability(makeV2("beta"), "beta", "darwin-arm64", "0.1.0"),
    { state: "not_published_on_channel", channel: "beta" },
  );
  assert.deepEqual(
    classifyGuiManifestAvailability(makeV2("beta", null), "beta", "darwin-arm64", "0.1.0"),
    { state: "not_published_on_channel", channel: "beta" },
  );

  // Malformed falsy gui values (false, 0, "") -> unavailable (NOT not_published_on_channel)
  for (const bad of [false, 0, ""]) {
    assert.deepEqual(
      classifyGuiManifestAvailability(makeV2("beta", bad), "beta", "darwin-arm64", "0.1.0"),
      { state: "unavailable" },
    );
  }

  // GUI entry missing valid archive reference -> unavailable
  assert.deepEqual(
    classifyGuiManifestAvailability(makeV2("canary", { gui_version: "0.2.0" }), "canary", "darwin-arm64", "0.1.0"),
    { state: "unavailable" },
  );

  // Incomplete v2 manifest -> unavailable
  assert.deepEqual(
    classifyGuiManifestAvailability(
      { schema_version: 2, channel: "beta", components: { platforms: { "darwin-arm64": {} } } },
      "beta",
      "darwin-arm64",
      "0.1.0",
    ),
    { state: "unavailable" },
  );

  const err = new GuiNotPublishedOnChannelError("beta", "darwin-arm64");
  assert.equal(err.code, "GUI_NOT_PUBLISHED_ON_CHANNEL");
  assert.match(err.message, /not_published_on_channel/);
});

test("formatGuiStatusLines recommends install vs update and formats all states", () => {
  const missingAvailable = formatGuiStatusLines({
    running: false,
    installed: false,
    channel: "canary",
    gui_update: { state: "available", channel: "canary" },
  }).join("\n");
  assert.match(missingAvailable, /not installed/);
  assert.match(missingAvailable, /qbase gui install/);

  const installedAvailable = formatGuiStatusLines({
    running: false,
    installed: true,
    gui_version: "0.1.0",
    channel: "canary",
    gui_update: { state: "available", channel: "canary" },
  }).join("\n");
  assert.match(installedAvailable, /stopped \(installed=0\.1\.0\)/);
  assert.match(installedAvailable, /qbase gui update/);

  const unpublished = formatGuiStatusLines({
    running: true,
    installed: true,
    pid: 1234,
    gui_version: "0.1.0",
    channel: "beta",
    gui_update: { state: "not_published_on_channel", channel: "beta" },
  }).join("\n");
  assert.match(unpublished, /running \(pid=1234, version=0\.1\.0\)/);
  assert.match(unpublished, /not_published_on_channel/);

  const withInspectErr = formatGuiStatusLines({
    running: false,
    installed: false,
    inspect_error: "codesign failed",
    channel: "beta",
    gui_update: { state: "unavailable" },
  }).join("\n");
  assert.match(withInspectErr, /codesign failed/);
  assert.match(withInspectErr, /unavailable/);
});

test("manual GUI status prints the verified installer URL", () => {
  const url = "https://dl-qbase.zgq.me/installers/beta/win32-x64/qbase-setup-1.exe";
  assert.match(formatGuiStatusLines({ installed: true, gui_update: { state: "available", delivery: "manual", available: "1.1.0", downloadUrl: url } }).join("\n"), new RegExp(url.replaceAll(".", "\\.")));
});

test("Windows GUI installer is projected as manual metadata and never as an auto GUI archive", () => {
  const sha = "a".repeat(64);
  const archive = (module: string) => ({ sha256: sha, path: `blobs/${module}/aa/${sha}.zip`, format: "zip", size: 1024 });
  const path = "installers/beta/win32-x64/qbase-setup-1.0.1.exe";
  const result = project({ schema_version: 2, channel: "beta", version: "1.0.1", release_plan_id: "plan",
    published_at: "2026-12-22T00:00:00Z", components: { ui: { ...archive("ui"), format: "tar.gz", path: `blobs/ui/aa/${sha}.tar.gz`, ui_version: "1.0.1", ui_manifest_sha256: sha },
      platforms: { "win32-x64": { node: archive("node"), git: archive("git"), cli: archive("cli"),
        gui_installer: { gui_version: "1.0.1", format: "exe", sha256: sha, size: 1024, path, url: `https://dl-qbase.zgq.me/${path}` } } } } }, "beta", "win32-x64");
  assert.equal(result.hasGui, true);
  assert.equal(result.hasAutoGui, false);
  assert.deepEqual(result.gui, { version: "1.0.1", delivery: "manual", downloadUrl: `https://dl-qbase.zgq.me/${path}` });
  assert.throws(() => requireAutoGui(result, "beta", "win32-x64"), /requires manual installation.*https:\/\/dl-qbase\.zgq\.me/);
});
