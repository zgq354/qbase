import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkUpdates, installSkill, runSelfUpdate } from "./distribution.js";

test("Skill installs verify bytes, skip unchanged files and preserve local edits", async context => {
  const root = await mkdtemp(join(tmpdir(), "qbase-skill-"));
  const env = process.env;
  process.env = {
    ...env,
    QBASE_DATA_HOME: root,
    CODEX_HOME: join(root, "codex"),
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    AGY_HOME: join(root, "agy"),
    PI_CODING_AGENT_DIR: join(root, "pi"),
    DSH_HOME: join(root, "dsh"),
    WORKBUDDY_HOME: join(root, "workbuddy"),
  };
  context.after(async () => {
    process.env = env;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(process.env.CODEX_HOME!);
  const file = join(root, "codex", "skills", "qbase-vault", "SKILL.md");
  const url = "https://qbase.zgq.me/skills/qbase-vault/SKILL.md";
  let text = "first";
  let corrupt = false;
  let downloads = 0;
  context.mock.method(globalThis, "fetch", async (path: string) => {
    const sha256 = createHash("sha256").update(text).digest("hex");
    if (path === url) {
      downloads++;
      return new Response(corrupt ? "wrong" : text);
    }
    if (path === "https://dl-qbase.zgq.me/channels/preview.json") {
      const keys = ["cli", "git", "node"].map(name => [`${process.platform}-${process.arch}-${name}`, sha256]);
      return Response.json({ schema_version: 1, channel: "preview", version: "0.1.0", ...Object.fromEntries(keys) });
    }
    assert.equal(path, "https://qbase.zgq.me/manifest.json");
    return Response.json({ schema_version: 1, skill: { name: "qbase-vault", url, sha256 } });
  });
  await installSkill([]);
  await installSkill(["--target", "codex"]);
  assert.equal(downloads, 1);
  assert.equal((await checkUpdates()).components["skill:codex"], "current");
  text = "next";
  corrupt = true;
  await assert.rejects(installSkill([]), /SHA-256 mismatch/);
  assert.equal(await readFile(file, "utf8"), "first");
  corrupt = false;
  await installSkill([]);
  assert.equal(await readFile(file, "utf8"), "next");
  await writeFile(file, "custom");
  await assert.rejects(installSkill([]), /Local changes/);
  await installSkill(["--dir", join(root, "claude", "skills")]);
  await installSkill(["--target", "agy"]);
  await installSkill(["--target", "pi"]);
  await installSkill(["--target", "dsh"]);
  if (!process.stdin.isTTY) await assert.rejects(installSkill([]), /Specify/);
  const { components } = await checkUpdates();
  assert.equal(components.cli, "unknown");
  assert.equal(components["skill:claude"], "current");
  assert.equal(components["skill:agy"], "current");
  assert.equal(components["skill:pi"], "current");
  assert.equal(components["skill:dsh"], "current");
  assert.equal(components["skill:codex"], "different");
  assert.equal(await readFile(file, "utf8"), "custom");
});

test("qbase update reuses cached runtimes, verifies SHA-256, smoke-tests, and swaps launcher atomically", async context => {
  if (process.platform === "win32") return; // tar-based unit fixture runs on Unix; Windows uses Expand-Archive
  const root = await mkdtemp(join(tmpdir(), "qbase-self-update-"));
  const prevEnv = process.env;
  process.env = {
    ...prevEnv,
    QBASE_DATA_HOME: join(root, "data"),
    CODEX_HOME: join(root, "codex"),
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    AGY_HOME: join(root, "agy"),
    PI_CODING_AGENT_DIR: join(root, "pi"),
    DSH_HOME: join(root, "dsh"),
    WORKBUDDY_HOME: join(root, "workbuddy"),
  };
  context.after(async () => {
    process.env = prevEnv;
    await rm(root, { recursive: true, force: true });
  });

  const platform = `${process.platform}-${process.arch}`;
  const previewRoot = join(root, "preview");
  const oldRelease = join(previewRoot, "release.old123456789");
  const cacheDir = join(previewRoot, "cache");
  const binDir = join(root, "bin");
  const launcherPath = join(binDir, "qbase");
  await mkdir(oldRelease, { recursive: true });
  await mkdir(cacheDir, { recursive: true });
  await mkdir(binDir, { recursive: true });

  // Rejects non-managed install (no preview.json)
  await assert.rejects(
    runSelfUpdate({ installDir: join(root, "source-checkout"), launcherPath }),
    /managed preview installs/,
  );

  // Build synthetic tar.gz archives for node, git, and cli v2
  const packTar = async (files: Record<string, { content: string; mode?: number }>) => {
    const dir = await mkdtemp(join(root, "pack-"));
    for (const [rel, spec] of Object.entries(files)) {
      const target = join(dir, rel);
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, spec.content, "utf8");
      if (spec.mode) await chmod(target, spec.mode);
    }
    const tarFile = join(root, `arc-${Math.random().toString(16).slice(2)}.tar.gz`);
    execFileSync("tar", ["-czf", tarFile, "."], { cwd: dir });
    const bytes = await readFile(tarFile);
    const sha = createHash("sha256").update(bytes).digest("hex");
    return { bytes, sha };
  };

  const fakeNodeScript = `#!/bin/sh\nif [ "$2" = "--version" ]; then echo "qbase 0.1.0-preview.newsha1"; exit 0; fi\nif [ "$2" = "init" ]; then echo '{"ok":true}'; exit 0; fi\nexit 1\n`;
  const nodeArc = await packTar({ "bin/node": { content: fakeNodeScript, mode: 0o755 } });
  const gitArc = await packTar({ "git/COPYING": { content: "GPL-2\n" } });
  const cliArc = await packTar({ "cli.mjs": { content: "// updated cli\n" } });

  // Pre-seed cache with node & git so update should only download cli
  await writeFile(join(cacheDir, `${nodeArc.sha}.tar.gz`), nodeArc.bytes);
  await writeFile(join(cacheDir, `${gitArc.sha}.tar.gz`), gitArc.bytes);

  const oldManifest = {
    schema_version: 1,
    channel: "preview",
    version: "0.1.0-preview.oldsha0",
    [`${platform}-node`]: nodeArc.sha,
    [`${platform}-git`]: gitArc.sha,
    [`${platform}-cli`]: "0".repeat(64),
  };
  const newManifest = {
    schema_version: 1,
    channel: "preview",
    version: "0.1.0-preview.newsha1",
    [`${platform}-node`]: nodeArc.sha,
    [`${platform}-git`]: gitArc.sha,
    [`${platform}-cli`]: cliArc.sha,
  };
  await writeFile(join(oldRelease, "preview.json"), JSON.stringify(oldManifest));
  await writeFile(launcherPath, `#!/bin/sh\n# qbase-preview\ndir="${oldRelease}"\nexec "$dir/bin/node" "$dir/cli.mjs" "$@"\n`, { mode: 0o755 });

  let corruptCli = true;
  let serveOld = false;
  context.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "https://dl-qbase.zgq.me/channels/preview.json") {
      return Response.json(serveOld ? oldManifest : newManifest);
    }
    if (url === `https://dl-qbase.zgq.me/objects/${cliArc.sha}.tar.gz`) {
      return new Response(corruptCli ? Buffer.from("corrupted") : cliArc.bytes);
    }
    if (url === "https://qbase.zgq.me/manifest.json") {
      return Response.json({ schema_version: 1, skill: { name: "qbase-vault", url: "https://qbase.zgq.me/skills/qbase-vault/SKILL.md", sha256: "a".repeat(64) } });
    }
    return new Response("not found", { status: 404 });
  });

  // 1. Corrupt CLI download fails safely and keeps old launcher intact
  await assert.rejects(runSelfUpdate({ installDir: oldRelease, launcherPath }), /cli SHA-256 mismatch/);
  assert.ok((await readFile(launcherPath, "utf8")).includes(oldRelease));

  // 2. Already up-to-date short-circuits cleanly
  serveOld = true;
  const noop = await runSelfUpdate({ installDir: oldRelease, launcherPath });
  assert.equal(noop.updated, false);

  // 3. Valid update downloads only cli, reuses cached node/git, and swaps launcher atomically
  serveOld = false;
  corruptCli = false;
  const res = await runSelfUpdate({ installDir: oldRelease, launcherPath });
  assert.equal(res.updated, true);
  assert.equal(res.fromVersion, "0.1.0-preview.oldsha0");
  assert.equal(res.toVersion, "0.1.0-preview.newsha1");
  assert.deepEqual(res.downloaded, ["cli"]);
  assert.deepEqual(res.cached, ["node", "git"]);
  const nextLauncher = await readFile(launcherPath, "utf8");
  assert.ok(nextLauncher.includes("# qbase-preview"));
  assert.ok(!nextLauncher.includes(oldRelease));
});
