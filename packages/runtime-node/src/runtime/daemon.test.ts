import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import fs, { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { QBASE_BACKUP_CONFIG_REL, runBackupAdd } from "../vault/backup.js";
import { vaults } from "../http/http-business.js";
import { Loopback } from "../http/loopback-http.js";
import { UiBundle } from "../distribution/ui-bundle.js";
import { TrayMenuController } from "./tray-menu.js";
import { runInit } from "../vault/commands.js";
import {
  DaemonUnavailableError,
  DaemonIncompatibleError,
  DaemonOutcomeUnknownError,
  getDaemonStatus,
  requestHttp,
  sendIpcRequest,
  startDaemonBackground,
  startDaemonServer,
  stopDaemon,
  tryForwardToDaemon,
} from "./daemon.js";
import {
  listRegisteredVaults,
  registerVault,
  resolveRuntimePaths,
  tryTouchVaultRegistry,
  unregisterVault,
} from "./runtime-registry.js";

const DIST_DIR = fileURLToPath(new URL(".", import.meta.url));
const CLI_PATH = join(DIST_DIR, "../cli.js");
const REGISTRY_MODULE_URL = pathToFileURL(join(DIST_DIR, "runtime-registry.js")).href;

function runCli(args: string[], options: { cwd: string; env: Record<string, string> }) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function runScript(code: string, env: Record<string, string>) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("Unix socket preference ends at 96 UTF-8 bytes", { skip: process.platform === "win32" }, async t => {
  const previous = process.env.QBASE_DATA_HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.QBASE_DATA_HOME;
    else process.env.QBASE_DATA_HOME = previous;
  });
  for (const prefix of ["/tmp/qbase-", "/tmp/测试-"]) {
    for (const size of [96, 97]) {
      const home = prefix + "x".repeat(size - Buffer.byteLength(join(prefix, "runtime/daemon.sock")));
      process.env.QBASE_DATA_HOME = home;
      const { ipcPath } = await resolveRuntimePaths();
      const preferred = join(home, "runtime/daemon.sock");
      assert.equal(Buffer.byteLength(preferred), size);
      if (size === 96) assert.equal(ipcPath, preferred);
      else assert.match(ipcPath, /qbase-daemon-[a-f0-9]{16}\/ipc\.sock$/);
    }
  }
});

test("startup retries short discovery locks but rejects persistent contention", { timeout: 10000 }, async t => {
  const sandbox = await mkdtemp(join(tmpdir(), "qbase-lock-"));
  const previous = process.env.QBASE_DATA_HOME;
  process.env.QBASE_DATA_HOME = sandbox;
  t.after(async () => {
    if (previous === undefined) delete process.env.QBASE_DATA_HOME;
    else process.env.QBASE_DATA_HOME = previous;
    await rm(sandbox, { recursive: true, force: true });
  });
  const paths = await resolveRuntimePaths();
  await mkdir(paths.runtimeDir);
  const lock = new DatabaseSync(paths.daemonLockPath);
  lock.exec("BEGIN IMMEDIATE");
  const timer = setTimeout(() => lock.exec("ROLLBACK"), 150);
  try {
    const daemon = await startDaemonServer();
    try {
      assert.equal((await getDaemonStatus()).info?.instance_id, daemon.info.instance_id);
    } finally {
      await daemon.close();
    }
    lock.exec("BEGIN IMMEDIATE");
    await assert.rejects(startDaemonServer(), /Cannot acquire daemon scope lock.*database is locked/);
    await assert.rejects(readFile(paths.daemonJsonPath), { code: "ENOENT" });
  } finally {
    clearTimeout(timer);
    lock.close();
  }
});

test("background readiness polling never competes for the child instance lock", async t => {
  const sandbox = await mkdtemp(join(tmpdir(), "qbase-start-"));
  const previous = process.env.QBASE_DATA_HOME;
  process.env.QBASE_DATA_HOME = sandbox;
  t.after(async () => {
    try {
      await stopDaemon();
    } finally {
      if (previous === undefined) delete process.env.QBASE_DATA_HOME;
      else process.env.QBASE_DATA_HOME = previous;
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  // Only pre-spawn discovery may take the instance lock. Stretch a second
  // parent transaction so the foreground child deterministically hits SQLITE_BUSY.
  const exec = DatabaseSync.prototype.exec;
  let probes = 0;
  t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    exec.call(this, sql);
    if (this.location()?.endsWith("daemon.lock.sqlite") && sql.includes("BEGIN IMMEDIATE") && ++probes > 1) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  });
  const info = await startDaemonBackground(CLI_PATH);
  assert.ok(info.pid > 0);
  assert.equal(probes, 1);
});

test("registry handles concurrent multi-process registration, explicit unregister opt-out, duplicate vault_id and shared backup targets", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "qbase-reg-"));
  const prevDataHome = process.env.QBASE_DATA_HOME;
  try {
    const dataHome = join(sandbox, "data-home");
    process.env.QBASE_DATA_HOME = dataHome;

    const vaultA = join(sandbox, "vault-a");
    const vaultB = join(sandbox, "vault-b");
    await runInit(vaultA, { name: "vault-a", skipBackup: true });
    await runInit(vaultB, { name: "vault-b", skipBackup: true });

    // Concurrent multi-process registration of two distinct vaults must preserve both
    const [r1, r2] = await Promise.all([
      runScript(
        `import { registerVault } from ${JSON.stringify(REGISTRY_MODULE_URL)}; await registerVault(${JSON.stringify(vaultA)}, { explicit: true });`,
        { QBASE_DATA_HOME: dataHome },
      ),
      runScript(
        `import { registerVault } from ${JSON.stringify(REGISTRY_MODULE_URL)}; await registerVault(${JSON.stringify(vaultB)}, { explicit: true });`,
        { QBASE_DATA_HOME: dataHome },
      ),
    ]);
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(r2.code, 0, r2.stderr);

    const listed = await listRegisteredVaults();
    assert.equal(listed.length, 2);

    // Explicit unregister prevents silent re-registration by ordinary CLI touch
    const unreg = await unregisterVault(vaultB);
    assert.equal(unreg.removed, true);
    await tryTouchVaultRegistry(vaultB);
    assert.equal((await listRegisteredVaults()).length, 1);

    // Copying vaultA wholesale creates duplicate vault_id + shared backup target warnings
    const sharedBackup = join(sandbox, "shared-backup");
    await runBackupAdd(vaultA, sharedBackup, { name: "ext-mirror" });
    const vaultACopy = join(sandbox, "vault-a-copy");
    await cp(vaultA, vaultACopy, { recursive: true });
    await registerVault(vaultACopy, { explicit: true });

    const withWarnings = await listRegisteredVaults();
    assert.equal(withWarnings.length, 2);
    for (const entry of withWarnings) {
      assert.ok(
        entry.warnings.some((w) => w.includes("duplicate_vault_id")),
        `Expected duplicate_vault_id warning on ${entry.path}`,
      );
      assert.ok(
        entry.warnings.some((w) => w.includes("shared_backup_target")),
        `Expected shared_backup_target warning on ${entry.path}`,
      );
    }
  } finally {
    if (prevDataHome === undefined) delete process.env.QBASE_DATA_HOME;
    else process.env.QBASE_DATA_HOME = prevDataHome;
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("daemon IPC forwards CLI commands with caller cwd, isolates QBASE_DATA_HOME instances, preserves partial-success exit code, and drains on stop", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "qbase-daemon-e2e-"));
  const prevDataHome = process.env.QBASE_DATA_HOME;
  let handle1: Awaited<ReturnType<typeof startDaemonServer>> | undefined;
  let handle2: Awaited<ReturnType<typeof startDaemonServer>> | undefined;
  try {
    const dataHome1 = join(sandbox, "data-1");
    const dataHome2 = join(sandbox, "data-2");
    const vault = join(sandbox, "vault");
    await runInit(vault, { name: "daemon-vault", skipBackup: true });

    // Start two isolated daemon instances under different QBASE_DATA_HOME roots
    process.env.QBASE_DATA_HOME = dataHome1;
    handle1 = await startDaemonServer();
    const paths1 = await resolveRuntimePaths();

    process.env.QBASE_DATA_HOME = dataHome2;
    handle2 = await startDaemonServer();
    const paths2 = await resolveRuntimePaths();
    assert.notEqual(paths1.scopeHash, paths2.scopeHash);
    assert.notEqual(handle1.info.ipc_path, handle2.info.ipc_path);

    // Switch back to dataHome1 and run CLI commands from a subdirectory (verifying caller cwd binding)
    process.env.QBASE_DATA_HOME = dataHome1;
    const subDir = join(vault, "daily");
    await mkdir(subDir, { recursive: true });
    await writeFile(join(subDir, "note.md"), "# hello daemon\n", "utf8");

    const saveRes = await runCli(["snapshot", "save", "-m", "via daemon", "--skip-backup", "--json"], {
      cwd: subDir,
      env: { QBASE_DATA_HOME: dataHome1 },
    });
    assert.equal(saveRes.code, 0, saveRes.stderr);
    const parsedSave = JSON.parse(saveRes.stdout) as { created: boolean; commit?: string };
    assert.equal(parsedSave.created, true);
    assert.ok(parsedSave.commit);

    // Relative asset add from subDir must resolve against caller subDir, NOT daemon process.cwd()
    await writeFile(join(subDir, "rel.png"), Buffer.from("png-bytes"));
    const addRes = await runCli(["asset", "add", "./rel.png", "--from", "./note.md", "--json"], {
      cwd: subDir,
      env: { QBASE_DATA_HOME: dataHome1 },
    });
    assert.equal(addRes.code, 0, addRes.stderr);
    const parsedAdd = JSON.parse(addRes.stdout) as { assetId: string; markdownPath: string };
    assert.ok(parsedAdd.assetId.startsWith("a_"));
    assert.ok(parsedAdd.markdownPath.startsWith("../assets/blobs/"));

    const blocked = join(sandbox, "backup-file");
    await runBackupAdd(vault, blocked, { name: "blocked" });
    await writeFile(blocked, "not a directory");
    const partial = await runCli(["snapshot", "save", "-m", "partial", "--allow-binary", "--json"], {
      cwd: subDir,
      env: { QBASE_DATA_HOME: dataHome1 },
    });
    assert.equal(partial.code, 1, partial.stderr);
    assert.ok(partial.stdout, partial.stderr);
    const saved = JSON.parse(partial.stdout);
    assert.ok(saved.commit);
    assert.equal(saved.backups[0].status, "failed");

    // Stop daemon via IPC and verify status reports not running
    const stopRes = await stopDaemon(3000);
    assert.equal(stopRes.wasRunning, true);
    const statusAfter = await getDaemonStatus();
    assert.equal(statusAfter.running, false);
    handle1 = undefined;

    // Second isolated daemon is unaffected and still running
    process.env.QBASE_DATA_HOME = dataHome2;
    const status2 = await getDaemonStatus();
    assert.equal(status2.running, true);
    await handle2.close();
    handle2 = undefined;
  } finally {
    await handle1?.close().catch(() => {});
    await handle2?.close().catch(() => {});
    if (prevDataHome === undefined) delete process.env.QBASE_DATA_HOME;
    else process.env.QBASE_DATA_HOME = prevDataHome;
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("tryForwardToDaemon returns OUTCOME_UNKNOWN without replaying when IPC drops mid-write, and rejects incompatible protocol", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "qbase-daemon-err-"));
  const prevDataHome = process.env.QBASE_DATA_HOME;
  let handle: Awaited<ReturnType<typeof startDaemonServer>> | undefined;
  try {
    const dataHome = join(sandbox, "data");
    process.env.QBASE_DATA_HOME = dataHome;
    const vault = join(sandbox, "vault");
    await runInit(vault, { name: "err-vault", skipBackup: true });

    // 1. Daemon pauses during write exec longer than client timeout -> OUTCOME_UNKNOWN (must NOT replay locally)
    handle = await startDaemonServer({
      onBeforeExec: async () => {
        await new Promise((r) => setTimeout(r, 400));
      },
    });
    await writeFile(join(vault, "daily/slow.md"), "# slow write\n", "utf8");

    await assert.rejects(
      () =>
        tryForwardToDaemon(
          {
            command: "snapshot.save",
            args: { message: "slow save", skipBackup: true },
            cwd: vault,
            vaultRoot: vault,
            isWrite: true,
          },
          { timeoutMs: 80 },
        ),
      (err: unknown) => {
        assert.ok(err instanceof DaemonOutcomeUnknownError);
        assert.equal(err.code, "OUTCOME_UNKNOWN");
        return true;
      },
    );

    // Allow in-flight handler to finish then close cleanly
    await new Promise((r) => setTimeout(r, 450));
    await handle.close();
    handle = undefined;

    // 2. Incompatible protocol version in daemon.json -> explicit DaemonIncompatibleError
    const paths = await resolveRuntimePaths();
    await mkdir(paths.runtimeDir, { recursive: true });
    await writeFile(
      paths.daemonJsonPath,
      JSON.stringify({
        pid: process.pid,
        instance_id: "d_fake",
        install_id: "dev",
        daemon_version: "9.9.9",
        ipc_protocol_version: 99,
        capabilities: ["snapshot.save"],
        ipc_path: paths.ipcPath,
        token: "deadbeef",
        started_at: new Date().toISOString(),
      }),
      "utf8",
    );

    await assert.rejects(
      () =>
        tryForwardToDaemon({
          command: "snapshot.save",
          args: { skipBackup: true },
          cwd: vault,
          vaultRoot: vault,
          isWrite: true,
        }),
      (err: unknown) => {
        assert.ok(err instanceof DaemonIncompatibleError);
        assert.equal(err.code, "DAEMON_INCOMPATIBLE");
        return true;
      },
    );
  } finally {
    await handle?.close().catch(() => {});
    if (prevDataHome === undefined) delete process.env.QBASE_DATA_HOME;
    else process.env.QBASE_DATA_HOME = prevDataHome;
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("daemon preserves split multibyte UTF-8 chunks, serializes concurrent startup, and returns drained=false cleanly on slow shutdown", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "qbase-daemon-fixes-"));
  const prevDataHome = process.env.QBASE_DATA_HOME;
  let handle: Awaited<ReturnType<typeof startDaemonServer>> | undefined;
  try {
    const dataHome = join(sandbox, "data");
    process.env.QBASE_DATA_HOME = dataHome;
    const vault = join(sandbox, "vault");
    await runInit(vault, { name: "utf8-vault", skipBackup: true });

    // 1. Concurrent startup in the same scope: exactly one succeeds, the other fails cleanly
    let pauseSlowWrite = false;
    let signalSlowEntered: (() => void) | undefined;
    const sharedOnBeforeExec = async (): Promise<void> => {
      if (pauseSlowWrite) {
        signalSlowEntered?.();
        await new Promise((r) => setTimeout(r, 350));
      }
    };
    const [s1, s2] = await Promise.allSettled([
      startDaemonServer({ onBeforeExec: sharedOnBeforeExec }),
      startDaemonServer({ onBeforeExec: sharedOnBeforeExec }),
    ]);
    const fulfilled = [s1, s2].filter((r) => r.status === "fulfilled");
    const rejected = [s1, s2].filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    handle = fulfilled[0]!.value;

    // 2. Split multibyte UTF-8 character ("中文快照") right across two raw socket writes
    await writeFile(join(vault, "daily/cn.md"), "# 中文测试\n", "utf8");
    const wireBytes = Buffer.from(
      JSON.stringify({
        id: "utf8-req-1",
        token: handle.info.token,
        op: "exec",
        payload: {
          requestId: "utf8-req-1",
          command: "snapshot.save",
          args: { message: "中文快照", skipBackup: true },
          cwd: vault,
          vaultRoot: vault,
          cliVersion: handle.info.daemon_version,
          isWrite: true,
        },
      }) + "\n",
      "utf8",
    );
    const cnByteOffset = wireBytes.indexOf(Buffer.from("中文快照", "utf8"));
    assert.ok(cnByteOffset > 0);
    // Split 1 byte into the first 3-byte UTF-8 character '中'
    const part1 = wireBytes.subarray(0, cnByteOffset + 1);
    const part2 = wireBytes.subarray(cnByteOffset + 1);

    const utf8Resp = await new Promise<{ ok: boolean; data?: { message?: string } }>((resolveResp, rejectResp) => {
      const sock = createConnection(handle!.info.ipc_path);
      sock.setEncoding("utf8");
      let buf = "";
      sock.on("connect", () => {
        sock.write(part1, () => {
          setTimeout(() => sock.end(part2), 20);
        });
      });
      sock.on("data", (chunk: string) => {
        buf += chunk;
        const idx = buf.indexOf("\n");
        if (idx >= 0) {
          sock.end();
          resolveResp(JSON.parse(buf.slice(0, idx)) as { ok: boolean; data?: { message?: string } });
        }
      });
      sock.on("end", () => rejectResp(new Error("EOF before async reply")));
      sock.on("error", rejectResp);
    });
    assert.equal(utf8Resp.ok, true);
    assert.equal(utf8Resp.data?.message, "中文快照");

    // Wait for actual backpressure before abandoning the response.
    const abrupt = createConnection(handle.info.ipc_path);
    const largeId = "x".repeat(2 * 1024 * 1024);
    abrupt.write(JSON.stringify({ id: largeId, token: handle.info.token, op: "health" }) + "\n");
    const [first] = await once(abrupt, "data");
    assert.ok(first.length < largeId.length);
    abrupt.destroy();
    assert.equal((await getDaemonStatus()).running, true);

    // 3. Shutdown while an in-flight write exceeds drainTimeoutMs returns drained=false without IPC timeout
    pauseSlowWrite = true;
    const slowEntered = new Promise<void>((r) => {
      signalSlowEntered = r;
    });
    await writeFile(join(vault, "daily/slow2.md"), "# slow2\n", "utf8");
    const slowExecPromise = tryForwardToDaemon({
      command: "snapshot.save",
      args: { message: "slow-for-shutdown", skipBackup: true },
      cwd: vault,
      vaultRoot: vault,
      isWrite: true,
    });
    await slowEntered;

    const stopRes = await stopDaemon(80);
    assert.equal((await getDaemonStatus()).state, "unknown");
    assert.equal(stopRes.stopped, false);
    assert.equal(stopRes.wasRunning, true);
    assert.equal(stopRes.drained, false);
    assert.equal((await slowExecPromise).forwarded, true);
    await handle.close();
    handle = undefined;

    // 4. Stale daemon.json from a dead PID with an older/incompatible version is cleaned and falls back locally
    const paths = await resolveRuntimePaths();
    await mkdir(paths.runtimeDir, { recursive: true });
    await writeFile(
      paths.daemonJsonPath,
      JSON.stringify({
        pid: 99999999,
        instance_id: "d_dead_old",
        install_id: "old",
        daemon_version: "0.0.1-stale",
        ipc_protocol_version: 99,
        capabilities: [],
        ipc_path: paths.ipcPath,
        token: "stale",
        started_at: new Date(0).toISOString(),
      }),
      "utf8",
    );
    const staleFwd = await tryForwardToDaemon({
      command: "snapshot.save",
      args: { skipBackup: true },
      cwd: vault,
      vaultRoot: vault,
      isWrite: true,
    });
    assert.equal(staleFwd.forwarded, false);
    assert.equal(staleFwd.reason, "stale-cleaned");
  } finally {
    await handle?.close().catch(() => {});
    if (prevDataHome === undefined) delete process.env.QBASE_DATA_HOME;
    else process.env.QBASE_DATA_HOME = prevDataHome;
    await rm(sandbox, { recursive: true, force: true });
  }
});

async function isolatedScope(t: test.TestContext) {
  const sandbox = await mkdtemp(join(tmpdir(), "qbase-ipc-"));
  const previous = process.env.QBASE_DATA_HOME;
  process.env.QBASE_DATA_HOME = join(sandbox, "data");
  t.after(async () => {
    if (previous === undefined) delete process.env.QBASE_DATA_HOME;
    else process.env.QBASE_DATA_HOME = previous;
    await rm(sandbox, { recursive: true, force: true });
  });
  const vault = join(sandbox, "vault");
  await runInit(vault, { name: "ipc", skipBackup: true });
  return {
    paths: await resolveRuntimePaths(),
    request: { command: "snapshot.save", args: { skipBackup: true }, isWrite: true, cwd: vault, vaultRoot: vault } as const,
  };
}

test("session issuance omits the optional hint when registry YAML is malformed", async (t) => {
  const { paths } = await isolatedScope(t);
  const handle = await startDaemonServer();
  try {
    await writeFile(paths.registryPath, "vaults: [");
    const grant = await requestHttp("http.issue_session", "read", 1);
    assert.ok(!("shell_hint" in grant));
    assert.ok(grant.session_token);
    const response = await fetch(grant.origin + "/v1/health", {
      headers: { Authorization: "Bearer " + grant.session_token },
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.instance_id, handle.info.instance_id);
  } finally {
    await handle.close();
  }
});

test("registry treats a linked vault config as missing regardless of external target existence", async (t) => {
  const { request } = await isolatedScope(t);
  const root = await realpath(request.vaultRoot);
  const config = join(root, ".qbase", "config.yaml");
  const external = root + "-external.yaml";
  await registerVault(root, { explicit: true });
  assert.equal((await vaults(false))[0]?.status, "ready");
  await rename(config, external);
  const missing = await vaults(false);
  assert.equal(missing[0]?.status, "missing");
  try {
    await symlink(external, config);
  } catch (err) {
    if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") throw err;
    return t.skip("Creating a file symlink requires Windows developer mode or elevated privileges");
  }
  const stats = t.mock.method(fs, "stat");
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await vaults(false), missing);
    await rm(external);
    assert.deepEqual(await vaults(false), missing);
    assert.ok(!stats.mock.calls.some(call => call.arguments[0] === config));
  } finally {
    stats.mock.restore();
    syncBuiltinESMExports();
  }
});

test("registry enumeration never reads a linked backup config or reports its shared target", async (t) => {
  const { request } = await isolatedScope(t);
  const first = await realpath(request.vaultRoot);
  const second = first + "-copy";
  await runBackupAdd(first, first + "-backup", { name: "shared" });
  await cp(first, second, { recursive: true });
  await registerVault(first, { explicit: true });
  await registerVault(second, { explicit: true });
  const hasShared = (entry: { warnings: string[] }) => entry.warnings.some(w => w.startsWith("shared_backup_target"));
  assert.equal((await listRegisteredVaults()).filter(hasShared).length, 2);

  const linked = join(second, QBASE_BACKUP_CONFIG_REL);
  const external = first + "-external.yaml";
  await rename(linked, external);
  try {
    await symlink(external, linked);
  } catch (err) {
    if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") throw err;
    return t.skip("Creating a file symlink requires Windows developer mode or elevated privileges");
  }
  const reads = t.mock.method(fs, "readFile");
  syncBuiltinESMExports();
  try {
    const entries = await listRegisteredVaults();
    assert.equal(entries.length, 2);
    assert.equal(entries.some(hasShared), false);
    const files = reads.mock.calls.map(call => String(call.arguments[0]));
    assert.ok(files.includes(join(first, QBASE_BACKUP_CONFIG_REL)));
    assert.ok(!files.includes(linked) && !files.includes(external));
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
});

test("stale discovery cannot delete or bypass the lock owner and retries against newly published metadata", async (t) => {
  const { paths, request } = await isolatedScope(t);
  const handle = await startDaemonServer();
  try {
    const stale = JSON.stringify({ ...handle.info, pid: 99999999, instance_id: "dead", ipc_protocol_version: 99 });
    await writeFile(paths.daemonJsonPath, stale);
    await assert.rejects(stopDaemon(), DaemonUnavailableError);
    await assert.rejects(tryForwardToDaemon(request), DaemonUnavailableError);
    assert.equal(await readFile(paths.daemonJsonPath, "utf8"), stale);

    const forwarding = tryForwardToDaemon(request);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await writeFile(paths.daemonJsonPath, JSON.stringify(handle.info));
    assert.equal((await forwarding).forwarded, true);
    assert.equal((await getDaemonStatus()).running, true);
  } finally {
    await handle.close();
  }
});

test("disconnect and drain timeout retain ownership until execution finishes, even with idle peers", { timeout: 5000 }, async (t) => {
  const { paths, request } = await isolatedScope(t);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const handle = await startDaemonServer({
    onBeforeExec: async () => {
      started.resolve();
      await release.promise;
    },
  });
  const idle = createConnection(paths.ipcPath);
  try {
    await once(idle, "connect");
    const client = createConnection(paths.ipcPath);
    client.write(JSON.stringify({
      id: "pending", token: handle.info.token, op: "exec",
      payload: { ...request, requestId: "pending", cliVersion: handle.info.daemon_version },
    }) + "\n");
    await started.promise;
    client.destroy();
    assert.equal((await stopDaemon(50)).drained, false);
    idle.destroy();
    await assert.rejects(startDaemonServer(), /already running/);
    await assert.rejects(tryForwardToDaemon(request), DaemonUnavailableError);
    const linger = createConnection(paths.ipcPath);
    await once(linger, "connect");
    try {
      const closing = handle.close();
      release.resolve();
      await handle.close();
      await assert.rejects(readFile(paths.daemonJsonPath), { code: "ENOENT" });
      await closing;
    } finally {
      linger.destroy();
    }
  } finally {
    idle.destroy();
    release.resolve();
    await handle.close();
  }
});

test("bad envelopes and null exec payloads cannot terminate the shared daemon", async (t) => {
  const { paths } = await isolatedScope(t);
  const handle = await startDaemonServer();
  const socket = createConnection(paths.ipcPath);
  try {
    const requests = ["http.issue_session", "http.issue_ticket", "http.revoke_session", "shutdown"].map(op =>
      JSON.stringify({ id: op, token: handle.info.token, op, payload: { expectedInstanceId: "wrong" } })
    );
    requests.push("null", JSON.stringify({ id: "bad", token: handle.info.token, op: "exec", payload: null }));
    // Inspect actual frames before the tolerant reader can synthesize a legacy message.
    socket.end(requests.join("\n") + "\n");
    let replies = "";
    for await (const chunk of socket) replies += chunk;
    const frames = replies.trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(frames.map(frame => frame.code), [
      "DAEMON_UNAVAILABLE", "DAEMON_UNAVAILABLE", "BAD_REQUEST", "DAEMON_UNAVAILABLE", "BAD_REQUEST", "BAD_REQUEST",
    ]);
    for (const frame of frames) {
      assert.equal(frame.ok, false);
      assert.ok(typeof frame.error === "string" && frame.error.trim());
    }
    assert.equal((await getDaemonStatus()).running, true);
  } finally {
    socket.destroy();
    await handle.close();
  }
});

test("health refusal reaches discovery and HTTP callers without an issue attempt", async t => {
  await isolatedScope(t);
  const handle = await startDaemonServer();
  try {
    const checkUi = t.mock.method(Loopback.prototype, "checkUi");
    assert.equal((await getDaemonStatus()).running, true);
    assert.equal(checkUi.mock.callCount(), 0);
    const failure = { code: "UPGRADE_REQUIRED", target: "cli", message: "Update client" };
    t.mock.getter(UiBundle.prototype, "capability", () => { throw failure; });
    const issue = t.mock.method(Loopback.prototype, "issue");
    await assert.rejects(getDaemonStatus(), failure);
    await assert.rejects(requestHttp("http.issue_session"), failure);
    assert.equal(issue.mock.callCount(), 0);
  } finally {
    await handle.close();
  }
});

test("real IPC handlers serialize thrown and returned upgrade refusals", async t => {
  const { paths, request } = await isolatedScope(t);
  const failure = { code: "UPGRADE_REQUIRED", target: "shell", error: "Update desktop" };
  const reject = async () => { throw Object.assign(new Error(failure.error), { code: failure.code, target: failure.target }); };
  const handle = await startDaemonServer({ onBeforeExec: reject });
  try {
    t.mock.method(Loopback.prototype, "issue", reject);
    t.mock.method(TrayMenuController.prototype, "getSnapshot", async () => ({ ok: false, ...failure }));
    t.mock.method(TrayMenuController.prototype, "executeAction", reject);
    const { instance_id, install_id, release_id, channel, token, daemon_version } = handle.info;
    for (const op of ["http.issue_session", "http.issue_ticket", "tray.menu", "tray.action", "exec"] as const) {
      const payload = op === "exec"
        ? { ...request, requestId: op, cliVersion: daemon_version }
        : { instance_id, install_id, release_id, channel, action_id: "open" };
      const { response } = await sendIpcRequest(paths.ipcPath, { id: op, token, op, payload });
      assert.deepEqual(response, { id: op, ok: false, ...failure });
    }
    const { response } = await sendIpcRequest(paths.ipcPath, {
      id: "lookup", token, op: "query_request", payload: { requestId: "exec" },
    });
    assert.deepEqual(response.data, { ok: false, ...failure });
  } finally {
    await handle.close();
  }
});

test("HTTP session requests retain structured upgrade errors from IPC", async (t) => {
  const { paths } = await isolatedScope(t);
  const handle = await startDaemonServer();
  await handle.close();
  await writeFile(paths.daemonJsonPath, JSON.stringify(handle.info));
  const fake = createServer(socket => {
    socket.once("data", bytes => {
      const { id, op } = JSON.parse(bytes.toString());
      const reply = op === "health"
        ? { id, ok: true, data: { ...handle.info, draining: false } }
        : { id, ok: false, code: "UPGRADE_REQUIRED", target: "shell", error: "Update desktop" };
      socket.end(JSON.stringify(reply) + "\n");
    });
  });
  fake.listen(paths.ipcPath);
  await once(fake, "listening");
  try {
    await assert.rejects(requestHttp("http.issue_session"), {
      code: "UPGRADE_REQUIRED", target: "shell", message: "Update desktop",
    });
  } finally {
    await new Promise<void>(resolve => fake.close(() => resolve()));
  }
});

test("malformed and mismatched write replies are OUTCOME_UNKNOWN without replay", async (t) => {
  const { paths, request } = await isolatedScope(t);
  const handle = await startDaemonServer();
  await handle.close();
  await writeFile(paths.daemonJsonPath, JSON.stringify(handle.info));
  let received = 0;
  const fake = createServer((socket) => {
    socket.once("data", () => {
      received++;
      socket.end(received === 1 ? "{\n" : '{"id":"wrong","ok":true,"data":{},"exitCode":0}\n');
    });
  });
  fake.listen(paths.ipcPath);
  await once(fake, "listening");
  try {
    await assert.rejects(tryForwardToDaemon(request), DaemonOutcomeUnknownError);
    await assert.rejects(tryForwardToDaemon(request), DaemonOutcomeUnknownError);
    assert.equal(received, 2);
  } finally {
    await new Promise<void>((resolve) => fake.close(() => resolve()));
  }
});

test("failed metadata publication releases listener and lock, and POSIX startup preserves non-sockets", async (t) => {
  const { paths } = await isolatedScope(t);
  await mkdir(paths.daemonJsonPath, { recursive: true });
  await assert.rejects(startDaemonServer());
  await rm(paths.daemonJsonPath, { recursive: true });
  if (process.platform !== "win32") {
    await assert.rejects(readFile(paths.ipcPath), { code: "ENOENT" });
    await writeFile(paths.ipcPath, "preserve");
    await assert.rejects(startDaemonServer(), /non-socket/);
    assert.equal(await readFile(paths.ipcPath, "utf8"), "preserve");
    await rm(paths.ipcPath);
  }
  const replacement = await startDaemonServer();
  await replacement.close();
});

test("cleanup re-reads instance identity under lock even if the replacement has the same dead PID", async (t) => {
  const { paths } = await isolatedScope(t);
  const handle = await startDaemonServer();
  await handle.close();
  const stale = { ...handle.info, pid: 99999999 };
  const replacement = JSON.stringify({ ...stale, instance_id: "replacement" });
  await writeFile(paths.daemonJsonPath, JSON.stringify(stale));

  // Publish between discovery and lock acquisition, at the first liveness probe.
  const kill = process.kill;
  t.mock.method(process, "kill", (pid: number, signal: number) => {
    assert.equal(pid, stale.pid);
    assert.equal(signal, 0);
    writeFileSync(paths.daemonJsonPath, replacement);
    return kill(pid, signal);
  }, { times: 1 });
  await assert.rejects(stopDaemon(), DaemonUnavailableError);
  assert.equal(await readFile(paths.daemonJsonPath, "utf8"), replacement);
});

test("discovery requires an unheld lock, live matching health and expected shutdown identity", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { acquireStartupGate } = await import("./daemon.js");
  const root = await mkdtemp(join(tmpdir(), "qbase-discovery-"));
  const env = process.env;
  process.env = { ...env, QBASE_DATA_HOME: root };
  t.after(async () => {
    process.env = env;
    await rm(root, { recursive: true, force: true });
  });
  assert.equal((await getDaemonStatus()).state, "absent");
  const paths = await resolveRuntimePaths();
  const lock = new DatabaseSync(paths.daemonLockPath);
  try {
    lock.exec("BEGIN IMMEDIATE");
    assert.equal((await getDaemonStatus()).state, "unknown");
    await writeFile(paths.daemonJsonPath, JSON.stringify({
      pid: 99999999, instance_id: "dead", install_id: "dev", daemon_version: "1",
      ipc_protocol_version: 1, ipc_path: paths.ipcPath, token: "stale",
    }));
    assert.equal((await getDaemonStatus()).state, "unknown");
  } finally {
    lock.close();
  }
  assert.equal((await getDaemonStatus()).state, "confirmedDead");
  const dead = JSON.parse(await readFile(paths.daemonJsonPath, "utf8"));
  for (const invalid of [{ install_id: null }, { release_id: 42 }, { channel: "bad" }]) {
    await writeFile(paths.daemonJsonPath, JSON.stringify({ ...dead, ...invalid }));
    assert.equal((await getDaemonStatus()).state, "unknown");
  }
  await writeFile(paths.daemonJsonPath, "{");
  assert.equal((await getDaemonStatus()).state, "unknown");
  const gate = await acquireStartupGate();
  try {
    for (const flags of [[], ["--foreground"]]) {
      // Node 24.24 can inherit the native environment when env is omitted,
      // bypassing the test's replacement process.env and the held startup gate.
      const child = spawn(process.execPath, [CLI_PATH, "daemon", "start", ...flags], {
        stdio: "ignore", env: { ...process.env, QBASE_DATA_HOME: root },
      });
      assert.equal((await once(child, "exit"))[0], 1);
    }
  } finally {
    gate.close();
  }
  const handle = await startDaemonServer();
  try {
    assert.equal((await getDaemonStatus()).state, "running");
    await assert.rejects(stopDaemon(100, "another-instance"), /instance changed/);
    await writeFile(paths.daemonJsonPath, JSON.stringify({ ...handle.info, release_id: "a".repeat(64) }));
    assert.equal((await getDaemonStatus()).state, "unknown");
    await assert.rejects(tryForwardToDaemon({
      command: "snapshot.save", args: {}, cwd: root, vaultRoot: root, isWrite: true,
    }), DaemonIncompatibleError);
    await writeFile(paths.daemonJsonPath, JSON.stringify(handle.info));
  } finally {
    await handle.close();
  }
  const server = createServer(socket => socket.resume());
  server.listen(paths.ipcPath);
  await once(server, "listening");
  try {
    await writeFile(paths.daemonJsonPath, JSON.stringify(handle.info));
    assert.equal((await getDaemonStatus()).state, "unknown");
  } finally {
    server.close();
  }
});
