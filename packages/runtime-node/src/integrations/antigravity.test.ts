import { skillChannel } from "../tests/skill-channel-fixture.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { installSkill, uninstallSkill, SkillLocalChangesError, SkillTargetLinkedError } from "./skill-installation.js";
import { installSkillForTarget, probeSkillClient, uninstallSkillForTarget } from "./connectors/skill-clients.js";
import { detected } from "../distribution/skill-files.js";
import { checkUpdates } from "../distribution/update-check.js";
import { detectInstalledSkills } from "./vault-summary.js";

const args = ["--target", "agy"];
const file = (home: string) => join(home, "skills", "qbase-vault", "SKILL.md");
const gemini = (home: string, name: string) => join(home, ".gemini", name);
const legacyNames = ["antigravity", "antigravity-cli", "antigravity-ide"] as const;

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(await realpath(tmpdir()), "qbase-agy-"));
  const original = { ...process.env };
  Object.assign(process.env, { HOME: home, USERPROFILE: home, QBASE_DATA_HOME: join(home, "data") });
  delete process.env.AGY_HOME;
  t.after(() => {
    for (const key of ["HOME", "USERPROFILE", "QBASE_DATA_HOME", "AGY_HOME", "CODEX_HOME"]) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    return rm(home, { force: true, recursive: true });
  });
  assert.equal(homedir(), home);
  let content = "first";
  const sha = () => createHash("sha256").update(content).digest("hex");
  const url = "https://qbase.zgq.me/skills/qbase-vault/SKILL.md";
  t.mock.method(globalThis, "fetch", async (path: string) => {
    if (path.includes("/channels/v2/")) return Response.json(skillChannel());
    if (path.endsWith("/channels/beta.json")) {
      const hashes = ["cli", "git", "node"].map(name => [`${process.platform}-${process.arch}-${name}`, sha()]);
      return Response.json({ schema_version: 1, channel: "beta", version: "0.1.0", ...Object.fromEntries(hashes) });
    }
    return path === url ? new Response(content)
      : Response.json({ schema_version: 1, skill: { name: "qbase-vault", url, sha256: sha() } });
  });
  const ctx = { platform: "darwin" as const, homeDir: home, env: process.env };
  const shared = gemini(home, "config");
  const legacyDirs = legacyNames.map(name => gemini(home, name));
  return {
    home, ctx, shared, legacyDirs,
    probe: () => probeSkillClient("agy", ctx, { version: null, sha256: sha() }),
    report: () => checkUpdates({ installDir: home, channel: "beta" }),
    receipts: () => readdir(join(home, "data", "skills")).then(files => files.length),
    upgrade: () => { content = "second"; },
  };
}

for (const mode of ["shared", "antigravity", "antigravity-cli", "antigravity-ide", "neither", "override"] as const) {
  test(`Antigravity detects ${mode} and installs into the shared home`, async t => {
    const { home, shared, legacyDirs, probe, report, receipts } = await fixture(t);
    const override = join(home, "override");
    const seeded = mode === "shared" ? shared
      : mode === "neither" || mode === "override" ? undefined
      : gemini(home, mode);
    if (seeded) await mkdir(seeded, { recursive: true });
    if (mode === "override") {
      await mkdir(legacyDirs[0]!, { recursive: true });
      process.env.AGY_HOME = override;
    }
    assert.equal((await probe()).detected, mode !== "neither" && mode !== "override");

    await installSkill(args);
    // The shared home is the only write target; legacy homes only follow an existing copy.
    const target = mode === "override" ? override : shared;
    assert.equal(await readFile(file(target), "utf8"), "first");
    for (const dir of [shared, ...legacyDirs].filter(dir => dir !== target)) {
      await assert.rejects(readdir(join(dir, "skills")), { code: "ENOENT" }, dir);
    }
    const client = await probe();
    assert.equal(client.skillInstalled, true);
    assert.equal(client.outdated, false);
    assert.equal((await report()).components["skill:agy"], "current");
    assert.equal(await receipts(), 1);

    await uninstallSkill(args);
    assert.equal((await probe()).skillInstalled, false);
    await assert.rejects(readFile(file(target)), { code: "ENOENT" });
    assert.deepEqual(await readdir(join(home, "data", "skills")), []);
  });
}

test("Empty legacy Antigravity homes never report a current shared install as outdated", async t => {
  const { legacyDirs, shared, probe, report, receipts } = await fixture(t);
  await installSkill(args);
  // Surfaces such as the IDE or the CLI may already carry their own home without a Skill copy.
  for (const dir of legacyDirs) await mkdir(join(dir, "skills"), { recursive: true });
  assert.equal((await probe()).skillInstalled, true);
  assert.equal((await probe()).outdated, false);
  const updates = await report();
  assert.equal(updates.components["skill:agy"], "current");
  assert.deepEqual(updates.outdatedSkills, []);

  await installSkill(args);
  for (const dir of legacyDirs) {
    await assert.rejects(readdir(join(dir, "skills", "qbase-vault")), { code: "ENOENT" }, dir);
  }
  assert.equal(await receipts(), 1);
  assert.equal(await readFile(file(shared), "utf8"), "first");
  assert.deepEqual((await detectInstalledSkills()).installedClients.filter(name => name === "agy"), ["agy"]);
});

for (const name of legacyNames) {
  test(`A legacy ${name} copy migrates into the shared home and uninstalls together`, async t => {
    const { home, shared, probe, report, receipts, upgrade } = await fixture(t);
    const legacyHome = gemini(home, name);
    await installSkill(["--dir", join(legacyHome, "skills")]);
    assert.equal((await probe()).skillInstalled, true);
    assert.equal((await probe()).outdated, true);
    assert.equal((await report()).components["skill:agy"], "different");
    assert.ok((await report()).outdatedSkills.includes("agy"));

    upgrade();
    await installSkill(args);
    assert.equal(await readFile(file(shared), "utf8"), "second");
    assert.equal(await readFile(file(legacyHome), "utf8"), "second");
    const client = await probe();
    assert.equal(client.outdated, false);
    const updates = await report();
    assert.equal(updates.components["skill:agy"], "current");
    assert.deepEqual(updates.outdatedSkills, []);
    assert.equal(await receipts(), 2);

    // Local edits in either copy abort the whole uninstall before anything is removed.
    await writeFile(file(legacyHome), "local");
    await assert.rejects(uninstallSkill(args), SkillLocalChangesError);
    assert.equal(await readFile(file(shared), "utf8"), "second");
    await writeFile(file(legacyHome), "second");
    await uninstallSkill(args);
    await assert.rejects(readFile(file(shared)), { code: "ENOENT" });
    await assert.rejects(readFile(file(legacyHome)), { code: "ENOENT" });
    assert.deepEqual(await readdir(join(home, "data", "skills")), []);
    assert.equal((await probe()).skillInstalled, false);
  });
}

test("Uninstalling Antigravity without any copy stays idempotent on the shared home", async t => {
  const { home, probe } = await fixture(t);
  const sharedFile = file(gemini(home, "config"));
  // An existing legacy home without a copy must not become an extra uninstall target.
  await mkdir(gemini(home, "antigravity-ide"), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(await uninstallSkill(args), `Not installed: ${sharedFile}`);
  }
  assert.equal((await probe()).skillInstalled, false);
  await assert.rejects(readdir(join(home, ".gemini", "config")), { code: "ENOENT" });
});

test("Linked Antigravity homes or Skill copies block both writes and probes", async t => {
  const { home, ctx, shared, probe } = await fixture(t);
  const external = join(home, "external-skills");
  const cli = gemini(home, "antigravity-cli");
  await mkdir(external, { recursive: true });
  await mkdir(join(home, ".gemini"), { recursive: true });

  // The shared home itself links elsewhere.
  await symlink(external, shared, "dir");
  assert.equal((await probe()).linkedExternal, true);
  await assert.rejects(installSkill(args), SkillTargetLinkedError);
  await assert.rejects(uninstallSkillForTarget("agy", ctx), SkillTargetLinkedError);
  await rm(shared);

  // A legacy home links elsewhere while the shared home is healthy.
  await installSkill(args);
  await symlink(external, cli, "dir");
  assert.equal((await probe()).linkedExternal, true);
  await assert.rejects(installSkill(args), SkillTargetLinkedError);
  await assert.rejects(uninstallSkillForTarget("agy", ctx), SkillTargetLinkedError);
  assert.equal(await readFile(file(shared), "utf8"), "first");
  await rm(cli);

  // A legacy Skill copy links elsewhere.
  await mkdir(join(cli, "skills"), { recursive: true });
  await symlink(join(shared, "skills", "qbase-vault"), join(cli, "skills", "qbase-vault"), "dir");
  assert.equal((await probe()).linkedExternal, true);
  await assert.rejects(installSkill(args), SkillTargetLinkedError);
  await assert.rejects(uninstallSkillForTarget("agy", ctx), SkillTargetLinkedError);
  assert.equal(await readFile(file(shared), "utf8"), "first");
});

test("An empty linked skills directory in a legacy Antigravity home fails closed", async t => {
  const { home, ctx, shared, probe } = await fixture(t);
  const cli = gemini(home, "antigravity-cli");
  const external = join(home, "external-empty");
  await mkdir(external, { recursive: true });
  await installSkill(args);
  await mkdir(cli, { recursive: true });
  // The link points at an empty directory, so no copy exists behind it: the probe still reports
  // a linked external path and every write must fail closed instead of silently skipping it.
  await symlink(external, join(cli, "skills"), "dir");
  assert.equal((await probe()).linkedExternal, true);
  await assert.rejects(installSkill(args), SkillTargetLinkedError);
  await assert.rejects(uninstallSkillForTarget("agy", ctx), SkillTargetLinkedError);
  assert.equal(await readFile(file(shared), "utf8"), "first");
  await assert.rejects(readFile(file(cli)), { code: "ENOENT" });
});

test("an inaccessible Antigravity path does not hide Codex during discovery or update checks", async t => {
  const { home, upgrade } = await fixture(t);
  const invalid = join(home, "not-a-directory");
  await writeFile(invalid, "file");
  process.env.AGY_HOME = join(invalid, "agy");
  process.env.CODEX_HOME = join(home, "codex");
  await installSkill(["--target", "codex"]);
  assert.ok((await detected()).some(([name]) => name === "codex"));
  upgrade();
  const report = await checkUpdates({ installDir: home, channel: "beta" });
  assert.equal(report.components["skill:agy"], "unavailable");
  assert.equal(report.components["skill:codex"], "different");
  assert.ok(report.outdatedSkills.includes("codex"));
  await assert.rejects(installSkill(args));
});
