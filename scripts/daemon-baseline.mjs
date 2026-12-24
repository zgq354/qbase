// Run after pnpm build. One real HTTP subscriber per vault, with all five kept open.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, readdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { getDaemonStatus, startDaemonServer, requestHttp } from "../packages/runtime-node/dist/runtime/daemon.js";
import { runInit } from "../packages/runtime-node/dist/vault/commands.js";
import { registerVault } from "../packages/runtime-node/dist/runtime/runtime-registry.js";

function watches() {
  if (process.platform !== "linux") return null;
  return readdirSync("/proc/self/fdinfo").reduce((count, fd) => {
    try {
      return count + (readFileSync("/proc/self/fdinfo/" + fd, "utf8").match(/^inotify wd:/gm)?.length ?? 0);
    } catch (err) {
      if (err.code === "ENOENT") return count;
      throw err;
    }
  }, 0);
}
const home = mkdtempSync(join(process.cwd(), "node_modules/qbase-watch-"));
process.env.QBASE_DATA_HOME = home;
const delay = monitorEventLoopDelay({ resolution: 10 });
const abort = new AbortController();
let daemon;
let timer;
try {
  const keys = [];
  for (let n = 0; n < 5; n++) {
    const root = join(home, "vault-" + n);
    await runInit(root, { skipBackup: true, skipGit: true });
    keys.push((await registerVault(root, { explicit: true })).entry.vaultKey);
    for (let i = 0; i < 100; i++) {
      const dir = join(root, "dir-" + i);
      mkdirSync(dir);
      for (let j = 0; j < 100; j++) writeFileSync(join(dir, j + ".md"), "note");
    }
    for (const excluded of [".git", ".qbase/local", ".obsidian", ".workbuddy", "node_modules"]) {
      for (let i = 0; i < 100; i++) mkdirSync(join(root, excluded, "prune", String(i)), { recursive: true });
    }
    if (process.platform !== "win32") symlinkSync(home, join(root, "outside"));
  }
  daemon = await startDaemonServer();
  const { origin } = await requestHttp("http.issue_session");
  const prior = watches(),
    rss = process.memoryUsage().rss,
    cpu = process.cpuUsage(),
    start = performance.now();
  const samples = [],
    health = [];
  let probe;
  timer = setInterval(() => {
    if (probe) return;
    const before = performance.now();
    probe = getDaemonStatus()
      .then((result) => health.push(result.running ? performance.now() - before : Infinity))
      .finally(() => {
        probe = undefined;
      });
  }, 25);
  delay.enable();
  for (const key of keys) {
    const { session_token } = await requestHttp("http.issue_session");
    const before = performance.now();
    const res = await fetch(origin + "/v1/events?vaultKey=" + key, {
      headers: { "X-Qbase-Api-Rev": "1", Authorization: "Bearer " + session_token },
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]),
    });
    if (!res.ok) throw Error(await res.text());
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let text = "",
      readyMs;
    while (!text.includes('"watch":"listening"')) {
      const { value, done } = await reader.read();
      assert.ok(!done);
      text += value;
      if (text.includes("event: ready")) readyMs ??= performance.now() - before;
      assert.ok(!text.includes("watch.degraded"));
    }
    const watchMs = performance.now() - before;
    const count = watches();
    samples.push({ readyMs, watchMs, count });
    if (count !== null) {
      const per = (count - prior) / Math.min(samples.length, 2);
      assert.ok((per >= 100 && per < 150) || (per >= 10100 && per < 10150), "unexpected inotify count " + count);
    }
  }
  clearInterval(timer);
  await probe;
  delay.disable();
  const usage = process.cpuUsage(cpu);
  const result = {
    vaults: 5,
    generatedFilesPerVault: 10000,
    visibleDirs: 100,
    excludedSubdirs: 500,
    prior,
    samples,
    elapsedMs: performance.now() - start,
    cpuMs: (usage.user + usage.system) / 1000,
    rssMiB: process.memoryUsage().rss / 2 ** 20,
    rssDeltaMiB: (process.memoryUsage().rss - rss) / 2 ** 20,
    loopMaxMs: delay.max / 1e6,
    healthSamples: health.length,
    healthMaxMs: Math.max(...health),
  };
  console.log(JSON.stringify(result, (_, v) => (typeof v === "number" ? +v.toFixed(2) : v), 2));
  assert.ok(health.length && result.healthMaxMs < 1500 && result.loopMaxMs < 1500);
} finally {
  clearInterval(timer);
  abort.abort();
  await daemon?.close();
  rmSync(home, { recursive: true, force: true });
}
