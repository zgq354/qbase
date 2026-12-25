import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readPreferences, writePreferences } from "./preferences.js";

const defaults = { theme: "system", preferredAiLauncher: null };

test("preferences serialize patches, replace atomically and guard future schemas", async t => {
  const home = await mkdtemp(join(tmpdir(), "preferences-"));
  t.after(() => rm(home, { recursive: true }));
  const file = join(home, "preferences.json");
  assert.deepEqual(await readPreferences(home), defaults);
  await Promise.all([
    writePreferences({ theme: "dark" }, home),
    writePreferences({ preferredAiLauncher: "codex" }, home),
  ]);
  const expected = { theme: "dark", preferredAiLauncher: "codex" };
  assert.deepEqual(await readPreferences(home), expected);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { schema_version: 1, ...expected });
  const before = await stat(file);
  if (process.platform !== "win32") assert.equal(before.mode & 0o777, 0o600);
  await writePreferences({ preferredAiLauncher: null }, home);
  assert.notEqual((await stat(file)).ino, before.ino);
  assert.deepEqual(await readPreferences(home), { ...defaults, theme: "dark" });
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
