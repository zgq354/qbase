import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

test("only shell symbols change Rust bytes and check never repairs drift", t => {
  const cwd = mkdtempSync(join(tmpdir(), "qbase-spec-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = "scripts/sync-capabilities.mjs";
  const registry = "docs/spec/capabilities.json";
  const rust = "packages/shell-tauri/src/capabilities.rs";
  const outputs = [rust, "packages/core/src/capabilities.ts", "docs/spec/capability-and-compatibility.md"];
  for (const file of [script, registry, ...outputs]) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    copyFileSync(new URL("../" + file, import.meta.url), join(cwd, file));
  }
  function run(mode, status = 0) {
    const result = spawnSync(process.execPath, [script, mode], { cwd, encoding: "utf8" });
    assert.equal(result.status, status, result.stderr);
  }
  const read = file => readFileSync(join(cwd, file));
  const write = (file, data) => writeFileSync(join(cwd, file), data);
  const baseline = read(rust);
  const data = JSON.parse(read(registry));
  data.capabilities.push({ id: "vaults.unregister", scope: "daemon", consumers: ["ui"] });
  write(registry, JSON.stringify(data));
  run("--check", 1);
  run("--write");
  assert.deepEqual(read(rust), baseline);
  data.capabilities.push({ id: "tray.future", scope: "daemon", consumers: ["shell"] });
  write(registry, JSON.stringify(data));
  run("--write");
  const added = 'pub const TRAY_FUTURE: &str = "tray.future";\n';
  assert.ok(read(rust).includes(added));
  assert.equal(read(rust).toString().replace(added, ""), baseline.toString());
  run("--check");
  for (const file of outputs) {
    const original = read(file);
    const drift = original.toString().replaceAll("tray.menu", "tray.menu ");
    write(file, drift);
    run("--check", 1);
    assert.equal(read(file).toString(), drift);
    write(file, original);
  }
});
