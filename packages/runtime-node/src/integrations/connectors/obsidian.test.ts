import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { MAX_OBSIDIAN_CONFIG_BYTES, registerObsidianVault } from "./obsidian.js";
import { normalizePlatform } from "./primitives.js";
import type { ConnectorProbeContext } from "./types.js";

async function fixture(t: TestContext) {
  const homeDir = await realpath(await mkdtemp(join(tmpdir(), "qbase-register-")));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const vaultRoot = join(homeDir, "notes");
  await mkdir(vaultRoot);
  const configPath = join(homeDir, "obsidian", "obsidian.json");
  const platform = normalizePlatform();
  const launches: string[] = [];
  const ctx: ConnectorProbeContext = {
    platform, homeDir, env: {},
    obsidian: { configPath, appPaths: [homeDir] },
    isObsidianRunningFn: async () => false,
    launchUri: async uri => { launches.push(uri); },
  };
  const vault = { vaultRoot, platform };
  const register = (options?: { open?: boolean }) => registerObsidianVault(vault, ctx, options);
  return { homeDir, vault, ctx, configPath, register, launches };
}

test("Obsidian registration atomically preserves existing entries, is idempotent and only opens on request", async t => {
  const { homeDir, vault, ctx, configPath, register, launches } = await fixture(t);
  await mkdir(join(homeDir, "obsidian"));
  const original = { vaults: { old: { path: homeDir, extra: "x" } }, plugins: ["one"], future: { flag: false } };
  await writeFile(configPath, JSON.stringify(original));
  const before = await stat(configPath);
  assert.deepEqual(await register({ open: false }), { status: "registered", opened: false });
  const after = await stat(configPath);
  if (before.ino && after.ino) assert.notEqual(before.ino, after.ino);
  const data = JSON.parse(await readFile(configPath, "utf8"));
  const id = Object.keys(data.vaults).find(key => key !== "old")!;
  assert.match(id, /^[a-f0-9]{16}$/);
  assert.equal(data.vaults[id].path, vault.vaultRoot);
  assert.equal(typeof data.vaults[id].ts, "number");
  delete data.vaults[id];
  assert.deepEqual(data, original);
  ctx.isObsidianRunningFn = async () => true;
  assert.deepEqual(await register(), { status: "already_registered", opened: true });
  assert.deepEqual(launches, ["obsidian://open?vault=" + id]);
  assert.equal((await stat(configPath)).ino, after.ino);
});

test("running, unknown process state, or concurrent external changes never overwrite Obsidian settings", async t => {
  const { homeDir, ctx, configPath, register, launches } = await fixture(t);
  const dir = join(homeDir, "obsidian");
  await mkdir(dir);
  await writeFile(configPath, "{}");
  for (const startAt of [1, 2]) {
    let n = 0;
    ctx.isObsidianRunningFn = async () => {
      assert.deepEqual(await readdir(dir), ["obsidian.json"]);
      return ++n >= startAt;
    };
    assert.deepEqual(await register(), { status: "obsidian_running", opened: false });
    assert.equal(await readFile(configPath, "utf8"), "{}");
    assert.deepEqual(await readdir(dir), ["obsidian.json"]);
  }
  ctx.isObsidianRunningFn = async () => { throw Error("timeout"); };
  await assert.rejects(register(), /timeout/);
  ctx.isObsidianRunningFn = async () => { await writeFile(configPath, '{"other":true}'); return false; };
  await assert.rejects(register(), /changed/);
  assert.equal(await readFile(configPath, "utf8"), '{"other":true}');
  assert.deepEqual(launches, []);
});

test("same-content replacement or timestamp change aborts registration and removes staged files", async t => {
  const { homeDir, configPath, ctx, register } = await fixture(t);
  const dir = join(homeDir, "obsidian");
  await mkdir(dir);
  await writeFile(configPath, "{}");
  for (const replace of [false, true]) {
    const time = new Date(1700000000000);
    await utimes(configPath, time, time);
    let checks = 0;
    ctx.isObsidianRunningFn = async () => {
      if (++checks === 2) {
        if (replace) {
          const other = join(dir, "replacement");
          await writeFile(other, "{}");
          await utimes(other, time, time);
          await rename(other, configPath);
        } else {
          const newer = new Date(time.getTime() + 10000);
          await utimes(configPath, newer, newer);
        }
      }
      return false;
    };
    await assert.rejects(register(), /config changed/);
    assert.equal(await readFile(configPath, "utf8"), "{}");
    assert.deepEqual(await readdir(dir), ["obsidian.json"]);
  }
});

test("a replaced staging file cannot become obsidian.json", async t => {
  const { homeDir, configPath, register } = await fixture(t);
  const dir = join(homeDir, "obsidian");
  await mkdir(dir);
  await writeFile(configPath, "{}");
  const handle = await open(configPath, "r");
  const proto = Object.getPrototypeOf(handle);
  await handle.close();
  const sync = proto.sync;
  t.mock.method(proto, "sync", async function (this: typeof handle) {
    await sync.call(this);
    const name = (await readdir(dir)).find(name => name.endsWith(".tmp"))!;
    const temp = join(dir, name);
    await rename(temp, join(dir, "original"));
    await writeFile(temp, '{"replacement":true}');
  });
  await assert.rejects(register(), /temporary file changed/);
  assert.equal(await readFile(configPath, "utf8"), "{}");
  assert.deepEqual((await readdir(dir)).sort(), ["obsidian.json", "original"]);
});

test("missing config requires installation and parallel requests do not lose vaults", async t => {
  const { homeDir, vault, ctx, configPath, register } = await fixture(t);
  ctx.obsidian!.appPaths = [];
  await assert.rejects(register(), /not installed/);
  ctx.obsidian!.appPaths = [homeDir];
  ctx.launchUri = async () => { throw Error("launch failed"); };
  const [first, second] = await Promise.all([
    register(), registerObsidianVault({ ...vault, vaultRoot: homeDir }, ctx),
  ]);
  assert.deepEqual(first, { status: "registered", opened: false });
  assert.deepEqual(second, first);
  assert.equal(Object.keys(JSON.parse(await readFile(configPath, "utf8")).vaults).length, 2);
});

test("registration refuses malformed, oversized and linked configs or parents", async t => {
  const { homeDir, configPath, register } = await fixture(t);
  const dir = join(homeDir, "obsidian");
  await mkdir(dir);
  for (const text of ["{", "[]", '{"vaults":[]}', " ".repeat(MAX_OBSIDIAN_CONFIG_BYTES + 1)]) {
    await writeFile(configPath, text);
    await assert.rejects(register());
    assert.equal(await readFile(configPath, "utf8"), text);
  }
  await rm(configPath);
  if (process.platform !== "win32") {
    const target = join(homeDir, "settings");
    await writeFile(target, "{}");
    await symlink(target, configPath);
    await assert.rejects(register(), { code: "LINKED_PATH" });
    assert.equal(await readFile(target, "utf8"), "{}");
    await rm(configPath);
  }
  await rm(dir, { recursive: true });
  await symlink(join(homeDir, "notes"), dir, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(register(), { code: "LINKED_PATH" });
});
