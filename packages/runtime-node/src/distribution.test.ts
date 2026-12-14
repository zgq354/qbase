import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkUpdates, installSkill } from "./distribution.js";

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
  if (!process.stdin.isTTY) await assert.rejects(installSkill([]), /Specify/);
  const { components } = await checkUpdates();
  assert.equal(components.cli, "unknown");
  assert.equal(components["skill:claude"], "current");
  assert.equal(components["skill:agy"], "current");
  assert.equal(components["skill:pi"], "current");
  assert.equal(components["skill:codex"], "different");
  assert.equal(await readFile(file, "utf8"), "custom");
});
