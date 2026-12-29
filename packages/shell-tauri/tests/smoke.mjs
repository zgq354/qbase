import { createHash } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { lockInstaller } from "../../runtime-node/dist/distribution/install-lock.js";
// Run the Rust client against a disposable managed installation of the built CLI and static UI.
import { readFileSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { buildSync } from "esbuild";
import { launcherFor } from "../../runtime-node/dist/distribution/managed-launcher.js";

const shellDir = resolve(import.meta.dirname, "..");
process.chdir(shellDir);
const build = spawnSync("cargo", ["test", "--locked", "--no-run", "--message-format=json", ...process.argv.slice(2)], {
  encoding: "utf8",
  maxBuffer: 32 * 1024 * 1024,
  stdio: ["ignore", "pipe", "inherit"],
});
if (build.status !== 0) throw Error("Test binary build failed");
const binary = build.stdout
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line))
  .find((entry) => entry.executable)?.executable;
if (!binary) throw Error("Missing Rust test binary");
const win = process.platform === "win32";
const home = mkdtempSync(resolve("target/smoke-"));
const env = {
  ...process.env,
  HOME: home,
  LOCALAPPDATA: home,
  QBASE_DATA_HOME: join(home, "data"),
  QBASE_SMOKE: home,
};
const root = join(home, win ? "Programs/qbase/managed" : ".local/share/qbase/managed");
const dir = join(root, "release.smoke");
const launcher = win ? join(root, "bin/qbase.cmd") : join(root, "bin/qbase");
const cli = join(dir, "cli.mjs");
try {
  const repair = spawnSync(binary, ["--exact", "bootstrap::repair_tests::runtime_accepts_repaired_release", "--ignored"], {
    env,
    stdio: "inherit",
    timeout: 60000,
  });
  assert.equal(repair.status, 0, "Runtime recovery after desktop repair");
  mkdirSync(join(dir, "bin"), { recursive: true });
  cpSync("../ui/dist", join(dir, "ui"), { recursive: true });
  mkdirSync(join(launcher, ".."), { recursive: true });
  const probe = () =>
    spawnSync(binary, ["--exact", "bootstrap::installer_probe", "--ignored"], { env, timeout: 15000 });
  const release = await lockInstaller(root);
  try {
    assert.ok(probe().status > 0);
    const script = win
      ? ["powershell.exe", "-NoProfile", "-File", "../../site/install.ps1", "-Uninstall"]
      : ["sh", "../../site/install.sh", "--uninstall"];
    const attempt = spawnSync(script[0], script.slice(1), { env, timeout: 15000 });
    assert.ok(attempt.status > 0);
  } finally {
    await release();
  }
  assert.equal(probe().status, 0);
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import {lockInstaller} from "../runtime-node/dist/distribution/install-lock.js";
    await lockInstaller(process.argv[1]);
    process.stdout.write("ready");
  `,
      root,
    ],
    { env, stdio: ["ignore", "pipe", "inherit"] },
  );
  try {
    await once(child.stdout, "data", { signal: AbortSignal.timeout(15000) });
    assert.ok(probe().status > 0);
  } finally {
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }
  for (let n = 0; n < 50 && probe().status !== 0; n++) await delay(50);
  assert.equal(probe().status, 0);
  buildSync({
    absWorkingDir: shellDir,
    entryPoints: ["../runtime-node/dist/cli.js"],
    platform: "node",
    format: "esm",
    bundle: true,
    outfile: cli,
    banner: { js: 'import {createRequire} from "node:module"; const require=createRequire(import.meta.url);' },
  });
  writeFileSync(join(dir, "install.json"), JSON.stringify({ schema_version: 1, install_kind: "managed" }));
  const manifest = readFileSync(join(dir, "ui/ui-manifest.json"));
  const v1Receipt = { schema_version: 1, version: "1.0.0", channel: "preview" };
  const receipt = {
    ...v1Receipt, schema_version: 2, release_plan_id: "smoke",
    ui_version: JSON.parse(manifest).ui_version,
    ui_manifest_sha256: createHash("sha256").update(manifest).digest("hex"),
    ui_archive_sha256: "a".repeat(64),
  };
  for (const part of ["node", "git", "cli"]) {
    v1Receipt[`${process.platform}-${process.arch}-${part}`] = receipt[part] = "b".repeat(64);
  }
  writeFileSync(join(dir, "release.json"), JSON.stringify(v1Receipt));
  writeFileSync(join(dir, "release-v2.json"), JSON.stringify(receipt));
  if (win) cpSync(process.execPath, join(dir, "node.exe"));
  else copyFileSync(process.execPath, join(dir, "bin/node"));
  writeFileSync(launcher, launcherFor(win ? dir : "$HOME/.local/share/qbase/managed/release.smoke"), {
    mode: 0o755,
  });
  for (const name of ["notes", "work"]) {
    const vault = join(home, name);
    const init = spawnSync(process.execPath, [cli, "init", vault, "--skip-backup"], { env, stdio: "inherit" });
    if (init.status !== 0) throw Error("Fixture init failed");
    writeFileSync(join(vault, "change.md"), "smoke");
  }
  const result = spawnSync(binary, ["--exact", "daemon::client::tests::managed_cli", "--ignored", "--nocapture"], {
    env,
    stdio: "inherit",
    timeout: 180000,
  });
  process.exitCode = result.status ?? 1;
} finally {
  spawnSync(process.execPath, [cli, "daemon", "stop"], { env, timeout: 15000 });
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
