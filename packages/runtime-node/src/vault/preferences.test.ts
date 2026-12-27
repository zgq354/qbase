import fs, { mkdir, readdir } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readPreferences, writePreferences } from "./preferences.js";

const defaults = { theme: "system", preferredAiLauncher: null, autoCheckUpdates: true };

test("preferences serialize patches, replace atomically and guard future schemas", async t => {
  const home = await mkdtemp(join(tmpdir(), "preferences-"));
  t.after(() => rm(home, { recursive: true }));
  const file = join(home, "preferences.json");
  assert.deepEqual(await readPreferences(home), defaults);
  await Promise.all([
    writePreferences({ theme: "dark" }, home),
    writePreferences({ preferredAiLauncher: "codex" }, home),
    writePreferences({ autoCheckUpdates: false }, home),
  ]);
  const expected = { theme: "dark", preferredAiLauncher: "codex", autoCheckUpdates: false };
  assert.deepEqual(await readPreferences(home), expected);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { schema_version: 1, ...expected });
  const before = await stat(file);
  if (process.platform !== "win32") assert.equal(before.mode & 0o777, 0o600);
  await writePreferences({ preferredAiLauncher: null }, home);
  assert.notEqual((await stat(file)).ino, before.ino);
  assert.deepEqual(await readPreferences(home), { ...defaults, theme: "dark", autoCheckUpdates: false });
  for (const invalid of ["{", '{"schema_version":1,"theme":"other"}', Buffer.from([255])]) {
    await writeFile(file, invalid);
    assert.deepEqual(await readPreferences(home), defaults);
  }
  const future = '{"schema_version":2,"theme":"dark"}';
  await writeFile(file, future);
  assert.deepEqual(await readPreferences(home), defaults);
  await assert.rejects(writePreferences({ theme: "light" }, home), /Newer/);
  assert.equal(await readFile(file, "utf8"), future);
  const valid = JSON.stringify({ schema_version: 1, ...expected });
  for (const size of [65535, 65536]) {
    await writeFile(file, valid.padEnd(size));
    assert.deepEqual(await readPreferences(home), expected);
  }
  await writeFile(file, valid.padEnd(65537));
  await assert.rejects(readPreferences(home));
  await assert.rejects(writePreferences({ theme: "light" }, home));
});

test("preferences reject linked home and file", { skip: process.platform === "win32" }, async t => {
  const home = await mkdtemp(join(tmpdir(), "preferences-"));
  t.after(() => rm(home, { recursive: true }));
  await writePreferences({ theme: "dark" }, home);
  const link = join(home, "linked");
  await symlink(home, link);
  await assert.rejects(readPreferences(link));
  await assert.rejects(writePreferences({ theme: "light" }, link));
  const file = join(home, "preferences.json");
  await rename(file, file + ".real");
  await symlink(file + ".real", file);
  await assert.rejects(readPreferences(home));
  await assert.rejects(writePreferences({ theme: "light" }, home));
});

test("each invalid field defaults independently and a partial repair keeps its sibling", async t => {
  const home = await mkdtemp(join(tmpdir(), "preferences-"));
  t.after(() => rm(home, { recursive: true }));
  const file = join(home, "preferences.json");
  await writeFile(file, JSON.stringify({ schema_version: 1, theme: "dark", preferredAiLauncher: 42, autoCheckUpdates: "yes" }));
  assert.deepEqual(await readPreferences(home), { ...defaults, theme: "dark" });
  const repaired = { theme: "dark", preferredAiLauncher: "codex", autoCheckUpdates: true };
  assert.deepEqual(await writePreferences({ preferredAiLauncher: "codex" }, home), repaired);
  await writeFile(file, JSON.stringify({ schema_version: 1, theme: false, preferredAiLauncher: "codex" }));
  assert.deepEqual(await readPreferences(home), { ...defaults, preferredAiLauncher: "codex" });
  assert.deepEqual(await writePreferences({ theme: "dark", autoCheckUpdates: false }, home), { ...repaired, autoCheckUpdates: false });
  await assert.rejects(writePreferences({ autoCheckUpdates: "false" as unknown as boolean }, home));
});

test("another process cannot commit while the preferences transaction owns the lock", async t => {
  const home = await mkdtemp(join(tmpdir(), "preferences-"));
  t.after(() => rm(home, { recursive: true }));
  await mkdir(join(home, "runtime"));
  const lock = new DatabaseSync(join(home, "runtime", "preferences.lock.sqlite"));
  lock.exec("BEGIN IMMEDIATE");
  const child = promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { writePreferences } from "./preferences.js";
    await writePreferences({ theme: "dark" }, process.argv[1]);
  `, home], { cwd: import.meta.dirname });
  try {
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.deepEqual(await readPreferences(home), defaults);
    await writeFile(join(home, "preferences.json"), '{"schema_version":1,"preferredAiLauncher":"codex"}');
  } finally {
    lock.close();
    await child;
  }
  assert.deepEqual(await readPreferences(home), { theme: "dark", preferredAiLauncher: "codex", autoCheckUpdates: true });
});

test("a future schema published after temp flush survives replacement", async t => {
  const home = await mkdtemp(join(tmpdir(), "preferences-"));
  t.after(() => rm(home, { recursive: true }));
  await writePreferences({ theme: "dark" }, home);
  const file = join(home, "preferences.json");
  const future = '{"schema_version":2,"future":true}';
  const original = fs.writeFile;
  const mock = t.mock.method(fs, "writeFile", async (...args: Parameters<typeof original>) => {
    await original(...args);
    await original(file + ".next", future);
    await rename(file + ".next", file);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(writePreferences({ theme: "light" }, home), /Newer/);
    assert.equal(await readFile(file, "utf8"), future);
    assert.deepEqual((await readdir(home)).sort(), ["preferences.json", "runtime"]);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});
