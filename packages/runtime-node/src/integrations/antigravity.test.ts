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
    if (path.includes("/channels/v2/")) return new Response(null, { status: 404 });
    if (path.endsWith("/channels/preview.json")) {
      const hashes = ["cli", "git", "node"].map(name => [`${process.platform}-${process.arch}-${name}`, sha()]);
      return Response.json({ schema_version: 1, channel: "preview", version: "0.1.0", ...Object.fromEntries(hashes) });
    }
    return path === url ? new Response(content)
      : Response.json({ schema_version: 1, skill: { name: "qbase-vault", url, sha256: sha() } });
  });
  const ctx = { platform: "darwin" as const, homeDir: home, env: process.env };
  return {
    home, ctx, desktop: join(home, ".gemini", "antigravity"), cli: join(home, ".gemini", "antigravity-cli"),
    probe: () => probeSkillClient("agy", ctx, { version: null, sha256: sha() }),
    upgrade: () => { content = "second"; },
  };
}

for (const mode of ["desktop", "cli", "neither", "override"]) {
  test(`Antigravity targets only the selected home: ${mode}`, async t => {
    const { home, desktop, cli, probe } = await fixture(t);
    const target = mode === "override" ? join(home, "override") : mode === "cli" ? cli : desktop;
    if (mode === "override") {
      await mkdir(desktop, { recursive: true });
      process.env.AGY_HOME = target;
    } else if (mode !== "neither") await mkdir(target, { recursive: true });
    assert.equal((await probe()).detected, mode === "desktop" || mode === "cli");
    await installSkill(args);
    assert.equal(await readFile(file(target), "utf8"), "first");
    assert.equal((await probe()).skillInstalled, true);
    assert.equal((await probe()).outdated, false);
    for (const other of [cli, desktop].filter(dir => dir !== target)) await assert.rejects(readFile(file(other)), { code: "ENOENT" });
    await uninstallSkill(args);
    assert.equal((await probe()).skillInstalled, false);
  });
}

test("Antigravity repairs partial installs, checks both digests and verifies both receipts before uninstall", async t => {
  const { home, ctx, desktop, cli, probe, upgrade } = await fixture(t);
  await installSkill(args);
  await mkdir(cli);
  assert.equal((await probe()).skillInstalled, true);
  assert.equal((await probe()).outdated, true);
  await installSkillForTarget("agy", ctx);
  assert.equal((await probe()).outdated, false);
  assert.equal((await readdir(join(home, "data", "skills"))).length, 2);
  assert.deepEqual((await detectInstalledSkills()).installedClients.filter(c => c === "agy"), ["agy"]);
  upgrade();
  await installSkill(["--dir", join(desktop, "skills")]);
  assert.equal((await probe()).outdated, true);
  await installSkill(args);
  assert.equal(await readFile(file(cli), "utf8"), "second");
  assert.equal((await probe()).outdated, false);
  await writeFile(file(cli), "local");
  await assert.rejects(uninstallSkill(args), SkillLocalChangesError);
  assert.equal(await readFile(file(desktop), "utf8"), "second");
  await writeFile(file(cli), "second");
  const keep = join(cli, "skills", "qbase-vault", "custom");
  await writeFile(keep, "keep");
  await uninstallSkillForTarget("agy", ctx);
  assert.equal(await readFile(keep, "utf8"), "keep");
  assert.equal((await probe()).skillInstalled, false);
  assert.deepEqual(await readdir(join(home, "data", "skills")), []);
});

test("linked Antigravity home or skills blocks both targets", async t => {
  const { ctx, desktop, cli, probe } = await fixture(t);
  await installSkill(args);
  for (const path of [cli, join(cli, "skills")]) {
    if (path !== cli) await mkdir(cli);
    await symlink(desktop, path, "dir");
    assert.equal((await probe()).linkedExternal, true);
    await assert.rejects(installSkill(args), SkillTargetLinkedError);
    await assert.rejects(uninstallSkillForTarget("agy", ctx), SkillTargetLinkedError);
    assert.equal(await readFile(file(desktop), "utf8"), "first");
    await rm(path);
  }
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
  const report = await checkUpdates({ installDir: home, channel: "preview" });
  assert.equal(report.components["skill:agy"], "unavailable");
  assert.equal(report.components["skill:codex"], "different");
  assert.ok(report.outdatedSkills.includes("codex"));
  await assert.rejects(installSkill(args));
});
