import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { extractTar } from "../distribution/archive.js";
import { digest } from "../distribution/distribution-io.js";
import { receiptPath } from "../distribution/skill-bundle.js";
import { fetchRemoteSkillReference } from "../distribution/skill-files.js";
import { checkUpdates } from "../distribution/update-check.js";
import { installSkillDirectories, uninstallSkillDirectories } from "../integrations/skill-installation.js";
import { skillChannel } from "./skill-channel-fixture.js";

const release = new URL("../../../../scripts/release/", import.meta.url);
const { packSkill } = await import(new URL("skill-bundle.mjs", release).href);
const { skillTar } = await import(new URL("skill-archive.mjs", release).href);

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "skill-test-"));
  const env = process.env;
  process.env = { ...env, QBASE_DATA_HOME: root, CODEX_HOME: join(root, "codex") };
  delete process.env.QBASE_CHANNEL;
  t.after(async () => {
    process.env = env;
    await rm(root, { recursive: true, force: true });
  });
  const dir = join(root, "source");
  await cp(new URL("../../skills/qbase-vault", release), dir, { recursive: true });
  const installDir = join(root, "release");
  await mkdir(installDir);
  const cli = (version: string, channel = "beta") =>
    writeFile(join(installDir, "release.json"), JSON.stringify({ schema_version: 1, channel, version }));
  await cli("0.1.0-beta.3");
  await writeFile(join(installDir, "install.json"), JSON.stringify({ schema_version: 1, install_kind: "managed" }));
  const publish = (n: number, channel = "beta") => packSkill({ dir, channel, version: `0.1.0-${channel}.${n}` });
  const remote = { pack: publish(4), channel: "beta", site: 0 };
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith(`/channels/v2/${remote.channel}.json`)) return Response.json(skillChannel(remote.pack.ref, remote.channel));
    if (url.endsWith("/" + remote.pack.ref?.path)) return new Response(remote.pack.bytes);
    remote.site++;
    throw Error("Unexpected " + url);
  });
  const skills = join(root, "codex", "skills");
  const target = join(skills, "qbase-vault");
  const install = () => installSkillDirectories([skills], undefined, installDir);
  const remove = () => uninstallSkillDirectories([skills]);
  const check = () => checkUpdates({ installDir });
  return { root, dir, installDir, cli, publish, remote, skills, target, install, remove, check };
}

test("real release bundles add, change, repair and retire only owned files", async t => {
  const { dir, publish, remote, target, install, remove, check } = await fixture(t);
  const first = remote.pack;
  await install();
  const source = join(dir, "references", "guide.md");
  const guide = join(target, "references", "guide.md");
  const entry = join(target, "SKILL.md");
  await mkdir(join(dir, "references"));
  await writeFile(source, "one");
  remote.pack = publish(5);
  await install();
  assert.equal(await readFile(guide, "utf8"), "one");
  await assert.rejects(readFile(join(target, "skill-manifest.json")), { code: "ENOENT" });
  await writeFile(source, "two");
  remote.pack = publish(6);
  await install();
  assert.equal(await readFile(guide, "utf8"), "two");
  await writeFile(guide, "local");
  assert.equal((await check()).components["skill:codex"], "different");
  await assert.rejects(install(), /Local changes/);
  await assert.rejects(remove(), /Local changes/);
  await rm(guide);
  if (process.platform !== "win32") {
    await symlink(entry, guide);
    await assert.rejects(install(), /Linked/);
    await assert.rejects(remove(), /Linked/);
    await rm(guide);
  }
  assert.equal((await check()).components["skill:codex"], "different");
  await install();
  await rm(entry);
  await install();
  assert.deepEqual(await readFile(entry), remote.pack.entryBytes);
  remote.pack = first;
  await assert.rejects(install(), /downgrade/);
  await rm(source);
  remote.pack = publish(7);
  await writeFile(join(target, "notes"), "mine");
  await install();
  await assert.rejects(readFile(guide), { code: "ENOENT" });
  await remove();
  assert.equal(await readFile(join(target, "notes"), "utf8"), "mine");
});

test("legacy ownership cannot claim existing extras or bypass damaged receipts", async t => {
  const { root, dir, target, install, remove, publish, remote } = await fixture(t);
  const receipt = receiptPath(target);
  await mkdir(join(root, "skills"));
  await mkdir(target, { recursive: true });
  await writeFile(join(target, "SKILL.md"), "old");
  await writeFile(receipt, digest("other"));
  await assert.rejects(install(), /Local changes/);
  await writeFile(receipt, digest("old"));
  await writeFile(join(dir, "extra"), "same");
  await writeFile(join(target, "extra"), "same");
  remote.pack = publish(5);
  await assert.rejects(install(), /Local changes/);
  await rm(join(target, "extra"));
  await install();
  const raw = await readFile(receipt, "utf8");
  assert.equal(JSON.parse(raw).schema_version, 2);
  await writeFile(receipt, raw.replace('"extra"', '"notes"'));
  await assert.rejects(install(), /Invalid Skill/);
  await assert.rejects(remove(), /Invalid Skill/);
  await writeFile(receipt, raw);
  await rm(join(target, "SKILL.md"));
  await remove();
  await assert.rejects(readFile(join(target, "extra")), { code: "ENOENT" });
});

test("channel isolation, source, capability and rollback gates", async t => {
  const { remote, cli, check, install, publish, installDir } = await fixture(t);
  await assert.rejects(fetchRemoteSkillReference(), /requires_cli_update/);
  await install();
  await cli("0.1.0-beta.2");
  assert.equal((await check()).components["skill:codex"], "installed_skill_incompatible");
  assert.equal((await check()).components.skill, "requires_cli_update");
  await assert.rejects(install(), /requires_cli_update/);
  await cli("0.1.0-beta.3");
  remote.pack.ref.requires_capabilities = ["future.skill"];
  await assert.rejects(install(), /requires_cli_update/);
  remote.pack.ref = null;
  const report = await check();
  assert.equal(report.components.skill, "unavailable");
  assert.equal(report.gui?.published, true);
  assert.equal(report.components.cli, "different");
  await assert.rejects(install(), /unavailable/);
  remote.channel = "canary";
  remote.pack = publish(1, "canary");
  const preview = await checkUpdates({ installDir, channel: "canary" });
  assert.equal(preview.components.skill, "requires_cli_update");
  process.env.QBASE_CHANNEL = "canary";
  await assert.rejects(install(), /切轨/);
  await cli("0.1.0-canary.236", "canary");
  await install();
  remote.pack.ref = undefined;
  await assert.rejects(install(), /unavailable/);
  assert.equal((await check()).components.skill, "unavailable");
  assert.equal(remote.site, 0);
});

test("Skill tar enforces shared paths, file types and independent limits", async t => {
  const { root } = await fixture(t);
  const file = join(root, "pack");
  async function extract(files: [string, Buffer][], mutate?: (header: Buffer) => void) {
    const bytes = skillTar(new Map(files));
    if (mutate) {
      mutate(bytes);
      bytes.fill(32, 148, 156);
      const sum = bytes.subarray(0, 512).reduce((a: number, b: number) => a + b, 0);
      bytes.write(sum.toString(8).padStart(6, "0"), 148);
      bytes[154] = 0;
    }
    await writeFile(file, gzipSync(bytes));
    await extractTar(file, await mkdtemp(join(root, "stage")), "skill");
  }
  const paths = JSON.parse(await readFile(new URL("fixtures/skill-paths.json", release), "utf8"));
  const empty = Buffer.alloc(0);
  for (const path of paths.valid) await extract([[path, empty]]);
  for (const path of paths.invalid) await assert.rejects(extract([[path, empty]]), /Invalid/);
  for (const kind of ["1", "2", "3", "5", "6", "x"])
    await assert.rejects(extract([["file", empty]], h => h.write(kind, 156)));
  await assert.rejects(extract([["file", empty]], h => h.write("0000755", 100)));
  await assert.rejects(extract([["Refs/a", empty], ["refs/b", empty]]));
  await assert.rejects(extract([["File", empty], ["file", empty]]));
  await assert.rejects(extract([["SKILL.md", Buffer.alloc(262145)]]));
  await assert.rejects(extract([["skill-manifest.json", Buffer.alloc(65537)]]));
  await assert.rejects(extract([["a", Buffer.alloc(2 ** 23)], ["b", Buffer.alloc(1)]]));
  await assert.rejects(extract(Array.from({ length: 65 }, (_, i) => [String(i), empty])));
});

test("Antigravity group rolls back failed writes, recovers a killed writer and serializes processes", async t => {
  const { root, dir, publish, remote, installDir } = await fixture(t);
  const dirs = ["config", "antigravity-cli"].map(home => join(root, ".gemini", home, "skills"));
  const files = dirs.map(dir => join(dir, "qbase-vault", "SKILL.md"));
  await writeFile(join(dir, "guide"), "old");
  await mkdir(join(dir, "topic"));
  await writeFile(join(dir, "topic", "old.md"), "topic");
  const initial = remote.pack = publish(4);
  await installSkillDirectories(dirs, undefined, installDir);
  const personal = join(dirs[1]!, "qbase-vault", "notes.md");
  await writeFile(personal, "personal");
  await rm(join(dir, "guide"));
  await mkdir(join(dir, "guide"));
  await writeFile(join(dir, "guide", "new.md"), "new");
  await rm(join(dir, "topic"), { recursive: true });
  await writeFile(join(dir, "topic"), "updated");
  async function assertOriginal() {
    for (const skills of dirs) {
      const target = join(skills, "qbase-vault");
      assert.deepEqual(await readFile(join(target, "SKILL.md")), initial.entryBytes);
      assert.equal(await readFile(join(target, "guide"), "utf8"), "old");
      assert.equal(await readFile(join(target, "topic", "old.md"), "utf8"), "topic");
      assert.equal(JSON.parse(await readFile(receiptPath(target), "utf8")).manifest_sha256, initial.ref.manifest_sha256);
    }
  }
  remote.pack = publish(5);
  const module = new URL("../integrations/skill-installation.js", import.meta.url).href;
  async function child(mode: string) {
    const script = `
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      import { DatabaseSync } from "node:sqlite";
      import { writeFileSync } from "node:fs";
      import { setTimeout as delay } from "node:timers/promises";
      const held = ${JSON.stringify(join(root, "held"))};
      const busy = ${JSON.stringify(join(root, "busy"))};
      async function waitFor(file) {
        for (let i = 0; i < 300; i++) {
          if (await fs.stat(file).catch(() => null)) return;
          await delay(10);
        }
        throw Error("Missing lock witness " + file);
      }
      if ("${mode}" === "wait") {
        await waitFor(held);
        const exec = DatabaseSync.prototype.exec;
        DatabaseSync.prototype.exec = function(sql) {
          try { return exec.call(this, sql); }
          catch (error) {
            if (sql.includes("BEGIN IMMEDIATE") && error.errcode === 5) writeFileSync(busy, "blocked");
            throw error;
          }
        };
      }
      const rename = fs.rename;
      fs.rename = async (a, b) => {
        if ("${mode}" === "nested" && b === ${JSON.stringify(join(dirs[0]!, "qbase-vault", "guide", "new.md"))}) process.exit(78);
        if (b === ${JSON.stringify(files[0])}) {
          if ("${mode}" === "hold") {
            await fs.writeFile(held, "held");
            await waitFor(busy);
          }
          if ("${mode}" === "kill") process.exit(77);
          if ("${mode}" === "fail") throw Error("injected failure");
        }
        return rename(a, b);
      };
      syncBuiltinESMExports();
      const { installSkillDirectories } = await import("${module}");
      globalThis.fetch = async url => url.includes("/channels/") ?
        Response.json(${JSON.stringify(skillChannel(remote.pack.ref))}) :
        new Response(Buffer.from("${remote.pack.bytes.toString("base64")}", "base64"));
      await installSkillDirectories(${JSON.stringify(dirs)}, undefined, ${JSON.stringify(installDir)});
    `;
    // Node 24.24 defaults to the native environment even after replacing process.env.
    const env = { ...process.env, QBASE_DATA_HOME: root, HOME: root, USERPROFILE: root, XDG_DATA_HOME: root };
    return promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true, env });
  }
  await assert.rejects(child("fail"), { code: 1, stderr: /Error: injected failure/ });
  await assertOriginal();
  const next = remote.pack;
  await assert.rejects(child("nested"), { code: 78 });
  remote.pack = initial;
  await installSkillDirectories([dirs[0]!], undefined, installDir);
  await assertOriginal();
  remote.pack = next;
  await assert.rejects(child("kill"), { code: 77 });
  assert.deepEqual(await readFile(files[1]!), remote.pack.entryBytes);
  remote.pack = initial;
  // Retrying only the untouched home must still undo the other home's committed receipt.
  await installSkillDirectories([dirs[0]!], undefined, installDir);
  await assertOriginal();
  remote.pack = next;
  await Promise.all([child("hold"), child("wait")]);
  for (const file of files) assert.deepEqual(await readFile(file), remote.pack.entryBytes);
  await uninstallSkillDirectories(dirs);
  assert.equal(await readFile(personal, "utf8"), "personal");
  for (const file of files) await assert.rejects(readFile(file), { code: "ENOENT" });
});

test("verified staging rejects mismatched digests, unlisted files, omissions and changed bodies", async t => {
  const { publish, dir, remote, target, install } = await fixture(t);
  await writeFile(join(dir, "guide"), "guide");
  const pack = publish(5);
  for (const key of ["manifest_sha256", "entry_sha256"]) {
    remote.pack = { ...pack, ref: { ...pack.ref, [key]: "0".repeat(64) } };
    await assert.rejects(install(), /Invalid Skill/);
  }
  remote.pack = { ...pack, bytes: Buffer.alloc(pack.bytes.length) };
  await assert.rejects(install(), /Invalid Skill/);
  for (const extras of [[], [["guide", Buffer.from("other")]], [["guide", Buffer.from("guide")], ["extra", Buffer.alloc(0)]]]) {
    const bytes = gzipSync(skillTar(new Map([["SKILL.md", pack.entryBytes], ["skill-manifest.json", pack.manifestBytes], ...extras] as [string, Buffer][])));
    const sha256 = digest(bytes);
    const path = `blobs/skill/${sha256.slice(0, 2)}/${sha256}.tar.gz`;
    remote.pack = { bytes, ref: { ...pack.ref, size: bytes.length, sha256, path } };
    await assert.rejects(install(), /Invalid Skill/);
  }
  await assert.rejects(readFile(join(target, "SKILL.md")), { code: "ENOENT" });
});

test("owned files and nested directories can trade places without claiming unrelated contents", async t => {
  const { dir, target, publish, remote, install, remove } = await fixture(t);
  const source = join(dir, "guide");
  const dest = join(target, "guide");
  await writeFile(source, "single");
  remote.pack = publish(4);
  await install();
  await rm(source);
  await mkdir(join(source, "sub"), { recursive: true });
  await writeFile(join(source, "sub", "a.md"), "A");
  await writeFile(join(source, "b.md"), "B");
  remote.pack = publish(5);
  await install();
  assert.equal(await readFile(join(dest, "sub", "a.md"), "utf8"), "A");
  const receipt = await readFile(receiptPath(target));
  await rm(source, { recursive: true });
  await writeFile(source, "combined");
  remote.pack = publish(6);
  const personal = join(dest, "sub", "personal");
  await writeFile(personal, "mine");
  await assert.rejects(install(), /Local changes/);
  assert.deepEqual(await readFile(receiptPath(target)), receipt);
  assert.equal(await readFile(personal, "utf8"), "mine");
  assert.equal(await readFile(join(dest, "b.md"), "utf8"), "B");
  await rm(personal);
  await install();
  assert.equal(await readFile(dest, "utf8"), "combined");
  await remove();
});

test("packaged CLI updates managed copies once and skips modified secondary files", async t => {
  const { root, dir, installDir, cli, publish, remote, skills } = await fixture(t);
  const { build } = await import("esbuild");
  const entry = join(installDir, "cli.mjs");
  await build({
    entryPoints: [join(import.meta.dirname, "..", "cli.js")], outfile: entry, bundle: true, format: "esm", platform: "node",
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
  });
  const env = {
    ...process.env, CLAUDE_CONFIG_DIR: join(root, "claude"), PI_CODING_AGENT_DIR: join(root, "pi"),
    WORKBUDDY_HOME: join(root, "wb"), AGY_HOME: join(root, "agy"), DSH_HOME: join(root, "dsh"),
  };
  const extra = join(dir, "guide.md");
  await writeFile(extra, "old");
  remote.pack = publish(5);
  const claude = join(env.CLAUDE_CONFIG_DIR, "skills");
  const pi = join(env.PI_CODING_AGENT_DIR, "skills");
  await installSkillDirectories([skills, claude, pi], undefined, installDir);
  const guide = (home: string) => join(home, "qbase-vault", "guide.md");
  await writeFile(guide(claude), "mine");
  await writeFile(extra, "new");
  remote.pack = publish(6);
  const preload = join(root, "fetch.mjs");
  await writeFile(join(root, "bundle"), remote.pack.bytes);
  await writeFile(preload, [
    'import { readFileSync, appendFileSync } from "node:fs";',
    'globalThis.fetch = async url => {',
    '  if (url.endsWith("/channels/v2/beta.json")) return Response.json(' + JSON.stringify(skillChannel(remote.pack.ref)) + ');',
    '  if (!url.endsWith(' + JSON.stringify(remote.pack.ref.path) + ')) throw Error("unexpected download");',
    '  appendFileSync("downloads", "1");',
    '  return new Response(readFileSync("bundle"));',
    '};',
  ].join("\n"));
  const run = (...args: string[]) => promisify(execFile)(process.execPath, ["--import", "./fetch.mjs", entry, "skill", "update", ...args],
    { cwd: root, env, windowsHide: true });
  await assert.rejects(run("--target", "pi", "--all"), /Usage/);
  await cli("0.1.0-beta.2");
  await assert.rejects(run("--all"), /qbase update/);
  await cli("0.1.0-beta.3");
  const { results } = JSON.parse((await run("--json")).stdout);
  assert.equal(results.filter((r: any) => r.status === "updated").length, 2);
  assert.equal(results.find((r: any) => r.target === "claude").status, "skipped");
  assert.equal(await readFile(guide(skills), "utf8"), "new");
  assert.equal(await readFile(guide(pi), "utf8"), "new");
  assert.equal(await readFile(guide(claude), "utf8"), "mine");
  assert.equal(JSON.parse((await run("--target", "pi", "--json")).stdout).results.length, 1);
  assert.match((await run("--all")).stdout, /pi skipped/);
  assert.equal(await readFile(join(root, "downloads"), "utf8"), "1");
});
