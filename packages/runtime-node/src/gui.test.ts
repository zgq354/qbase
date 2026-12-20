import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, type GuiTransaction } from "./gui.js";
import { codesignRequirement, hasArm64MachO, mac } from "./gui-native.js";
import { component } from "./manifest-v2.js";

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
