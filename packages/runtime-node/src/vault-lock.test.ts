import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInit, runSnapshotLog, runSnapshotSave } from "./commands.js";
import { git } from "./git.js";
import { getActiveCommandContext, VaultLockBusyError, withVaultWriteLock } from "./vault-lock.js";

const DIST_DIR = fileURLToPath(new URL(".", import.meta.url));
const VAULT_LOCK_MODULE_URL = pathToFileURL(join(DIST_DIR, "vault-lock.js")).href;
const COMMANDS_MODULE_URL = pathToFileURL(join(DIST_DIR, "commands.js")).href;

function spawnNodeScript(code: string, extraEnv?: Record<string, string>) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
    (resolve) => {
      child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
    },
  );
  return { child, done, getStdout: () => stdout };
}

async function waitForLine(getStdout: () => string, marker: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (getStdout().includes(marker)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for marker "${marker}"; stdout=${JSON.stringify(getStdout())}`);
}

test("vault write lock serializes concurrent processes, reports LOCK_BUSY with diagnostics, and allows cross-vault parallelism", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "qbase-lock-mp-"));
  try {
    const vaultA = join(sandbox, "vault-a");
    const vaultB = join(sandbox, "vault-b");
    await runInit(vaultA, { name: "vault-a", skipBackup: true });
    await runInit(vaultB, { name: "vault-b", skipBackup: true });

    // Hold lock on vaultA in a separate OS process
    const holder = spawnNodeScript(`
      import { withVaultWriteLock } from ${JSON.stringify(VAULT_LOCK_MODULE_URL)};
      await withVaultWriteLock(${JSON.stringify(vaultA)}, { command: "long-backup", holder: "daemon", timeoutMs: 3000 }, async () => {
        console.log("LOCK_ACQUIRED");
        await new Promise((r) => setTimeout(r, 1500));
      });
      console.log("LOCK_RELEASED");
    `);

    await waitForLine(holder.getStdout, "LOCK_ACQUIRED");

    // 1. Same vault from another caller times out with LOCK_BUSY and exposes active holder diagnostics
    await assert.rejects(
      () =>
        withVaultWriteLock(vaultA, { command: "snapshot save", timeoutMs: 250, pollIntervalMs: 25 }, async () => {
          return "unreachable";
        }),
      (err: unknown) => {
        assert.ok(err instanceof VaultLockBusyError);
        assert.equal(err.code, "LOCK_BUSY");
        assert.equal(err.activeHolder?.holder, "daemon");
        assert.equal(err.activeHolder?.command, "long-backup");
        assert.equal(err.activeHolder?.pid, holder.child.pid);
        return true;
      },
    );

    // 2. Different vault (vaultB) acquires lock and saves snapshot immediately while vaultA is held
    await writeFile(join(vaultB, "daily/note.md"), "# parallel vault B\n", "utf8");
    const startB = Date.now();
    const saveB = await runSnapshotSave(vaultB, { message: "vault B parallel save", skipBackup: true });
    const elapsedB = Date.now() - startB;
    assert.equal(saveB.created, true);
    assert.ok(elapsedB < 1200, `Expected vault B save not to wait for vault A lock (took ${elapsedB}ms)`);

    const holderRes = await holder.done;
    assert.equal(holderRes.code, 0, holderRes.stderr);
    assert.ok(holderRes.stdout.includes("LOCK_RELEASED"));
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("SIGKILL on lock holder releases OS lock cleanly so two competing processes serialize without double-write", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "qbase-lock-kill-"));
  try {
    const vault = join(sandbox, "vault");
    await runInit(vault, { name: "kill-vault", skipBackup: true });

    const doomed = spawnNodeScript(`
      import { withVaultWriteLock } from ${JSON.stringify(VAULT_LOCK_MODULE_URL)};
      await withVaultWriteLock(${JSON.stringify(vault)}, { command: "doomed-op", timeoutMs: 3000 }, async () => {
        console.log("HOLDING_LOCK");
        await new Promise((r) => setTimeout(r, 30000));
      });
    `);
    await waitForLine(doomed.getStdout, "HOLDING_LOCK");

    // Force-kill the lock holder (simulating abrupt crash / power loss)
    doomed.child.kill("SIGKILL");
    await doomed.done;

    // Launch two competing processes immediately after SIGKILL
    const makeCompetitor = (id: string) =>
      spawnNodeScript(`
        import { appendFile } from "node:fs/promises";
        import { withVaultWriteLock } from ${JSON.stringify(VAULT_LOCK_MODULE_URL)};
        const trace = ${JSON.stringify(join(sandbox, "trace.log"))};
        await withVaultWriteLock(${JSON.stringify(vault)}, { command: "competitor-${id}", timeoutMs: 5000, pollIntervalMs: 20 }, async () => {
          await appendFile(trace, "ENTER:${id}\\n", "utf8");
          await new Promise((r) => setTimeout(r, 120));
          await appendFile(trace, "EXIT:${id}\\n", "utf8");
        });
        console.log("DONE:${id}");
      `);

    const c1 = makeCompetitor("A");
    const c2 = makeCompetitor("B");
    const [r1, r2] = await Promise.all([c1.done, c2.done]);
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(r2.code, 0, r2.stderr);

    const { readFile } = await import("node:fs/promises");
    const lines = (await readFile(join(sandbox, "trace.log"), "utf8")).trim().split("\n");
    assert.equal(lines.length, 4);
    // Strict non-overlapping critical sections: ENTER:X -> EXIT:X -> ENTER:Y -> EXIT:Y
    assert.equal(lines[0]?.split(":")[0], "ENTER");
    assert.equal(lines[1], `EXIT:${lines[0]?.split(":")[1]}`);
    assert.equal(lines[2]?.split(":")[0], "ENTER");
    assert.equal(lines[3], `EXIT:${lines[2]?.split(":")[1]}`);
    assert.notEqual(lines[0]?.split(":")[1], lines[2]?.split(":")[1]);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("concurrent multi-process snapshot save --auto-ingest serializes safely and never stages .qbase/local even without .gitignore", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "qbase-lock-ingest-"));
  try {
    const vault = join(sandbox, "vault");
    await runInit(vault, { name: "ingest-vault", skipBackup: true });

    // Remove .qbase/local/ from .gitignore to verify explicit staging exclusion
    await writeFile(join(vault, ".gitignore"), "assets/blobs/\n", "utf8");
    await writeFile(join(vault, "daily/p1.png"), Buffer.from("img-bytes-1"));
    await writeFile(join(vault, "daily/note1.md"), "# Note 1\n\n![p1](./p1.png)\n", "utf8");
    await writeFile(join(vault, "daily/p2.png"), Buffer.from("img-bytes-2"));
    await writeFile(join(vault, "daily/note2.md"), "# Note 2\n\n![p2](./p2.png)\n", "utf8");

    const runSaveChild = (msg: string) =>
      spawnNodeScript(`
        import { runSnapshotSave } from ${JSON.stringify(COMMANDS_MODULE_URL)};
        const res = await runSnapshotSave(${JSON.stringify(vault)}, { message: ${JSON.stringify(msg)}, autoIngest: true, skipBackup: true });
        console.log(JSON.stringify(res));
      `);

    const [p1, p2] = await Promise.all([runSaveChild("save-from-proc-1").done, runSaveChild("save-from-proc-2").done]);
    assert.equal(p1.code, 0, p1.stderr);
    assert.equal(p2.code, 0, p2.stderr);

    const log = await runSnapshotLog(vault, { limit: 10 });
    assert.ok(log.length >= 2, "Expected initial commit plus at least one serialized snapshot commit");

    // Verify zero .qbase/local/* files ever entered Git history
    const { stdout: tracked } = await git(vault, ["ls-tree", "-r", "--name-only", "HEAD"]);
    assert.equal(
      tracked.split("\n").some((f) => f.startsWith(".qbase/local/")),
      false,
      `Found forbidden .qbase/local/ file in HEAD:\n${tracked}`,
    );

    // Verify nested same-vault write lock reuses execution context without self-deadlock
    await withVaultWriteLock(vault, { command: "outer", timeoutMs: 2000 }, async (outerCtx) => {
      assert.equal(getActiveCommandContext()?.requestId, outerCtx.requestId);
      await withVaultWriteLock(vault, { command: "inner", timeoutMs: 100 }, async (innerCtx) => {
        assert.equal(innerCtx.requestId, outerCtx.requestId);
      });
    });
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("in-process concurrent waiters honor timeoutMs, emit LOCK_BUSY, and keep FIFO queue intact", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "qbase-lock-inproc-"));
  try {
    const vault = join(sandbox, "vault");
    await runInit(vault, { name: "inproc-vault", skipBackup: true });

    let signalAcquired!: () => void;
    const acquired = new Promise<void>((r) => {
      signalAcquired = r;
    });

    const holderPromise = withVaultWriteLock(
      vault,
      { command: "in-proc-holder", holder: "daemon", timeoutMs: 2000 },
      async () => {
        signalAcquired();
        await new Promise((r) => setTimeout(r, 300));
        return "holder-done";
      },
    );

    await acquired;

    // Second in-process caller with short timeout must fail fast with LOCK_BUSY
    const waitStart = Date.now();
    await assert.rejects(
      () =>
        withVaultWriteLock(vault, { command: "in-proc-short-waiter", timeoutMs: 40 }, async () => {
          return "unreachable";
        }),
      (err: unknown) => {
        assert.ok(err instanceof VaultLockBusyError);
        assert.equal(err.code, "LOCK_BUSY");
        assert.equal(err.activeHolder?.command, "in-proc-holder");
        return true;
      },
    );
    const waitElapsed = Date.now() - waitStart;
    assert.ok(waitElapsed < 220, `Expected short waiter to time out promptly (took ${waitElapsed}ms)`);

    // Third caller with ample timeout still acquires cleanly once holder finishes
    const thirdPromise = withVaultWriteLock(vault, { command: "in-proc-third", timeoutMs: 2000 }, async () => {
      return "third-done";
    });

    assert.equal(await holderPromise, "holder-done");
    assert.equal(await thirdPromise, "third-done");
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});
