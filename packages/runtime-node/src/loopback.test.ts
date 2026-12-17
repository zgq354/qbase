import { VaultEvents } from "./vault-events.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createConnection } from "node:net";
import { chmod, mkdir, mkdtemp, readFile, rm, rename, symlink, writeFile } from "node:fs/promises";
import { runInit } from "./commands.js";
import {
  resolveRuntimePaths,
  registerVault,
  resolveRegisteredVaultStrict,
  tryTouchVaultRegistry,
  unregisterVault,
} from "./runtime-registry.js";

import { checkSocketDirectory } from "./ipc-security.js";

import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodeEvent, decodeReply } from "@qbase/core/daemon-protocol";
import { getDaemonStatus, stopDaemon, requestHttp, startDaemonServer } from "./daemon.js";
import { Loopback } from "./loopback-http.js";

const home = await mkdtemp(join(tmpdir(), "qbase-http-"));
process.env.QBASE_DATA_HOME = home;
test.after(() => rm(home, { recursive: true, force: true }));

test("v1 rejects unknown versions and codes", () => {
  assert.throws(() => decodeEvent('{"v":2,"type":"vaults.changed","ts":1,"payload":{}}'));
  assert.throws(() => decodeReply('{"ok":false,"code":"constructor","error":"x"}'));
});

test("concurrent discovery publishes only origin", async (t) => {
  const daemon = await startDaemonServer();
  t.after(() => daemon.close());
  assert.equal(daemon.info.http_origin, undefined);
  const origins = await Promise.all(Array.from({ length: 10 }, () => requestHttp("http.ensure")));
  assert.deepEqual([...new Set(origins.map((o) => o.origin))], [daemon.info.http_origin]);
  const { origin, ticket } = await requestHttp("http.issue_ticket");
  const { session_token } = await requestHttp("http.issue_session");
  const meta = await readFile((await resolveRuntimePaths()).daemonJsonPath, "utf8");
  assert.equal(JSON.parse(meta).http_origin, origin);
  for (const key of [ticket, session_token]) assert.ok(key && !meta.includes(key));
  const health = decodeReply(await (await fetch(origin + "/v1/health")).text());
  assert.ok(health.ok);
  assert.deepEqual(health.data, { instance_id: daemon.info.instance_id });
});

test("publication failure closes listener and allows retry", async (t) => {
  let failed = "";
  const http = new Loopback(
    {
      health: () => ({}),
      execute: async () => {
        throw Error();
      },
      outcome: () => null,
    },
    (origin) => {
      if (!failed) {
        failed = origin;
        throw Error("publication");
      }
    },
  );
  t.after(() => {
    http.drain();
    return http.finish();
  });
  await assert.rejects(http.issue("http.ensure", "read"), /publication/);
  assert.equal(http.state, "off");
  await assert.rejects(fetch(failed));
  await http.issue("http.ensure", "read");
  assert.equal(http.state, "listening");
});

function client(origin: string, token?: string) {
  return (path: string, data?: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) =>
    fetch(origin + path, {
      ...(signal ? { signal } : {}),
      ...(data !== undefined ? { method: "POST", body: JSON.stringify(data) } : {}),
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: "Bearer " + token } : {}),
        ...headers,
      },
    });
}

async function vault(name: string) {
  const root = join(home, name);
  await runInit(root, { skipBackup: true });
  const { entry } = await registerVault(root, { explicit: true });
  return entry!;
}

test("raw headers, CLI bootstrap, scope and strict fields", async (t) => {
  const daemon = await startDaemonServer();
  t.after(() => daemon.close());
  const { stdout } = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, "cli.js"),
    "ui",
    "--no-open",
  ]);
  const { origin, hash } = new URL(stdout.trim());
  const ticket = hash.slice(8);
  const page = await fetch(origin);
  assert.match(page.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.match(await page.text(), /history.replaceState/);
  for (const extra of [
    "Host: localhost",
    "Origin: null",
    "Origin: https://example.org",
    "Origin: " + origin + "\r\nOrigin: " + origin,
  ]) {
    const socket = createConnection(Number(new URL(origin).port), "127.0.0.1");
    socket.write("GET / HTTP/1.1\r\nHost: " + origin.slice(7) + "\r\n" + extra + "\r\nConnection: close\r\n\r\n");
    let raw = "";
    for await (const chunk of socket) raw += chunk;
    assert.match(raw, /^HTTP\/1.1 403/);
  }
  const anon = client(origin);
  const exchange = "/v1/auth/exchange";
  assert.equal((await anon(exchange, { ticket })).status, 403);
  assert.equal((await anon(exchange, { ticket }, { origin, "Content-Type": "text/plain" })).status, 415);
  assert.equal((await anon(exchange, { ticket: "x".repeat(17000) }, { origin })).status, 413);
  const grants = await Promise.all([1, 2].map(() => anon(exchange, { ticket }, { origin })));
  assert.deepEqual(grants.map((r) => r.status).sort(), [200, 401]);
  const { data } = await grants.find((r) => r.ok)!.json();
  const read = client(origin, data.session_token);
  const { vaultKey } = await vault("中文 仓");
  const base = "/v1/vaults/" + vaultKey;
  for (const path of ["/v1/vaults", ...["status", "check", "backups", "snapshots"].map((op) => base + "/" + op)]) {
    assert.equal((await anon(path)).status, 401);
    assert.equal((await read(path)).status, 200);
  }
  for (const query of ["fix", "cleanJunk", "cwd", "isWrite", "command"])
    assert.equal((await read(base + "/check?" + query)).status, 400);
  assert.equal((await read(base + "/snapshot", { requestId: "r" })).status, 403);
  const write = client(origin, (await requestHttp("http.issue_session", "read_write")).session_token);
  assert.equal((await write(base + "/snapshot", { requestId: "r", vaultRoot: home })).status, 400);
  assert.equal((await write(base + "/snapshot", { requestId: "r" })).status, 200);
  assert.equal((await write(base + "/snapshot", { requestId: "r" })).status, 409);
  assert.equal((await read("/v1/requests/r")).status, 409);
  assert.equal((await write("/v1/requests/r")).status, 200);
  assert.equal((await read("/v1/auth/logout", {})).status, 200);
  assert.equal((await read("/v1/vaults")).status, 401);
});

test("strict identity survives automatic touch, offline, unregister and traversal", async () => {
  const v = await vault("parent/child");
  const resolve = () => resolveRegisteredVaultStrict(v.vaultKey);
  const config = join(v.path, ".qbase/config.yaml");
  const source = await readFile(config, "utf8");
  await writeFile(config, source.replace("assets/blobs", "../escape"));
  await assert.rejects(resolve);
  await writeFile(config, source.replace("assets/blobs", '" ../escape "'));
  await assert.rejects(resolve);
  await writeFile(config, source.replace(v.vaultId!, "replacement"));
  await tryTouchVaultRegistry(v.path);
  await writeFile(config, source);
  await assert.rejects(resolve);
  await registerVault(v.path, { explicit: true });
  await resolve();
  await rename(v.path, v.path + "-offline");
  await assert.rejects(resolve);
  await rename(v.path + "-offline", v.path);
  await unregisterVault(v.vaultKey);
  await assert.rejects(resolve);
});

test("Unix fallback rejects open permissions and links", { skip: process.platform === "win32" }, async () => {
  const paths = await resolveRuntimePaths();
  const dir = join(home, "unsafe");
  await mkdir(dir);
  await chmod(dir, 0o755);
  await symlink(dir, dir + "-link");
  for (const d of [dir, dir + "-link"])
    await assert.rejects(checkSocketDirectory({ ...paths, ipcPath: join(d, "ipc.sock") }));
});

test("client abort cannot release accepted write or daemon lock during drain", { timeout: 10000 }, async (t) => {
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const v = await vault("drain");
  await writeFile(join(v.path, "change.md"), "write");
  const daemon = await startDaemonServer({
    onBeforeExec: async () => {
      started.resolve();
      await release.promise;
    },
  });
  t.after(() => {
    release.resolve();
    return daemon.close();
  });
  const { origin, session_token } = await requestHttp("http.issue_session", "read_write");
  const abort = new AbortController();
  const result = client(origin, session_token)(
    "/v1/vaults/" + v.vaultKey + "/snapshot",
    { requestId: "pending" },
    {},
    abort.signal,
  );
  await started.promise;
  abort.abort();
  await assert.rejects(result);
  assert.equal((await getDaemonStatus()).state, "running");
  assert.equal((await stopDaemon(50)).drained, false);
  await assert.rejects(requestHttp("http.ensure"));
  await assert.rejects(startDaemonServer(), /already running/);
  release.resolve();
  await daemon.close();
  const { runSnapshotStatus } = await import("./commands.js");
  assert.ok((await runSnapshotStatus(v.path)).clean);
});

test("pinned nested commands never discover the parent when child config disappears", async () => {
  const parent = await vault("nested");
  const child = await vault("nested/child");
  const { pinnedRoot } = await import("./pinned-root.js");
  const { runSnapshotStatus } = await import("./commands.js");
  const { runBackupList, runBackupSync } = await import("./backup.js");
  await rm(join(child.path, ".qbase/config.yaml"));
  assert.ok(await runSnapshotStatus(child.path));
  await pinnedRoot.run(child.path, async () => {
    for (const command of [runSnapshotStatus, runBackupList, runBackupSync]) await assert.rejects(command(child.path));
  });
  assert.ok(await resolveRegisteredVaultStrict(parent.vaultKey));
});

test(
  "backup sync rejects linked destinations before creating any files",
  { skip: process.platform === "win32" },
  async (t) => {
    const v = await vault("linked");
    const target = join(home, "target");
    const outside = join(home, "elsewhere");
    await mkdir(outside);
    await symlink(outside, target);
    await writeFile(
      join(v.path, ".qbase/local/backup.yaml"),
      JSON.stringify({ targets: [{ name: "local", path: target }] }),
    );
    const daemon = await startDaemonServer();
    t.after(() => daemon.close());
    const { origin, session_token } = await requestHttp("http.issue_session", "read_write");
    const result = await client(origin, session_token)("/v1/vaults/" + v.vaultKey + "/backup/sync", {
      requestId: "backup",
    });
    const reply = await result.json();
    assert.equal(reply.exitCode, 1);
    assert.equal(reply.data[0].status, "failed");
    await assert.rejects(readFile(join(outside, "README.txt")), { code: "ENOENT" });
  },
);

function frames(response: Response) {
  assert.equal(response.status, 200);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  return async function next(type: string) {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end < 0) {
        const chunk = await reader.read();
        if (chunk.done) {
          assert.equal(type, "end");
          return;
        }
        buffer += chunk.value;
        continue;
      }
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (frame.startsWith("event: " + type + "\n")) return decodeEvent(frame.split("data: ")[1]!);
    }
  };
}

test("SSE survives normal GET completion, logout and FIFO revoke all streams", { timeout: 15000 }, async (t) => {
  const daemon = await startDaemonServer();
  t.after(() => daemon.close());
  const { origin, session_token } = await requestHttp("http.issue_session");
  const get = client(origin, session_token);
  const streams = await Promise.all(Array.from({ length: 4 }, async () => frames(await get("/v1/events"))));
  for (const next of streams) assert.equal((await next("ready"))?.payload.instance_id, daemon.info.instance_id);
  assert.equal((await get("/v1/events")).status, 429);
  await get("/v1/auth/logout", {});
  for (const next of streams) await next("end");
  const oldest = client(origin, (await requestHttp("http.issue_session")).session_token);
  const next = frames(await oldest("/v1/events"));
  await next("ready");
  for (let i = 0; i < 32; i++) await requestHttp("http.issue_session");
  await next("end");
  assert.equal((await oldest("/v1/health")).status, 401);
});

test("watcher admission, LRU, grace, write echo and semantic unregister", { timeout: 15000 }, async (t) => {
  const [a, b, c] = (await Promise.all(["a", "b", "c"].map(vault))) as [
    Awaited<ReturnType<typeof vault>>,
    Awaited<ReturnType<typeof vault>>,
    Awaited<ReturnType<typeof vault>>,
  ];
  const hub = new VaultEvents();
  t.after(() => hub.drain());
  function subscribe(entry: typeof a) {
    const abort = new AbortController();
    const next = frames(hub.open("instance", abort.signal, new Set(), entry));
    return { next, close: () => abort.abort() };
  }
  const first = subscribe(a);
  assert.equal((await first.next("ready"))?.payload.watch, "starting");
  assert.equal((await first.next("vault.dirty"))?.payload.watch, "listening");
  const second = subscribe(b);
  const tab = subscribe(a);
  assert.equal((await tab.next("ready"))?.payload.watch, "listening");
  assert.deepEqual(hub.watched, [b.vaultKey, a.vaultKey]);
  tab.close();
  first.close();
  const third = subscribe(c);
  assert.deepEqual(hub.watched, [b.vaultKey, c.vaultKey]);
  const active = subscribe(a);
  assert.equal((await second.next("watch.degraded"))?.payload.reason, "preempted");
  hub.mutated(b.vaultKey);
  await second.next("vault.mutated");
  await active.next("vault.dirty");
  hub.mutated(a.vaultKey);
  await active.next("vault.mutated");
  const now = Date.now();
  await writeFile(join(a.path, "external.md"), "external");
  await active.next("vault.dirty");
  assert.ok(Date.now() - now >= 300);
  await tryTouchVaultRegistry(a.path);
  await hub.registryChanged();
  assert.ok(hub.watched.includes(a.vaultKey));
  await unregisterVault(a.vaultKey);
  await hub.registryChanged();
  await third.next("vaults.changed");
  assert.ok(!hub.watched.includes(a.vaultKey));
  await rename(c.path, c.path + "-gone");
  await third.next("watch.degraded");
  assert.equal(hub.watched.length, 0);
});

test("OS watcher limits preserve business and draining events", { timeout: 5000 }, async () => {
  const v = await vault("limit");
  for (const code of ["ENOSPC", "EMFILE"]) {
    const hub = new VaultEvents(() => {
      throw Object.assign(Error(code), { code });
    });
    try {
      const next = frames(hub.open("id", new AbortController().signal, new Set(), v));
      await next("ready");
      assert.equal((await next("watch.degraded"))?.payload.reason, "os_limit");
      assert.equal(hub.watched.length, 0);
      hub.mutated(v.vaultKey);
      await next("vault.mutated");
      await hub.drain();
      await next("daemon.draining");
      await next("end");
    } finally {
      await hub.drain();
    }
  }
});

test("cancel closes a Web stream exactly once, even before a transport abort", async () => {
  const hub = new VaultEvents();
  const session = new Set<() => void>();
  const abort = new AbortController();
  try {
    await hub.open("instance", abort.signal, session).body!.cancel();
    abort.abort();
    assert.equal(session.size, 0);
    assert.equal(hub.size, 0);
  } finally {
    await hub.drain();
  }
});

test(
  "HTTP snapshot and backup never follow nested Git storage links",
  { skip: process.platform === "win32" },
  async (t) => {
    const v = await vault("git-links");
    const daemon = await startDaemonServer();
    t.after(() => daemon.close());
    const { origin, session_token } = await requestHttp("http.issue_session", "read_write");
    const post = client(origin, session_token);
    const base = "/v1/vaults/" + v.vaultKey;
    const objects = join(v.path, ".git/objects");
    const outside = join(home, "objects");
    await rename(objects, outside);
    await symlink(outside, objects);
    await writeFile(join(v.path, "edit.md"), "new blob");
    const { readdir } = await import("node:fs/promises");
    const before = await readdir(outside, { recursive: true });
    const snapshot = await post(base + "/snapshot", { requestId: "snapshot" });
    assert.ok(!snapshot.ok);
    assert.deepEqual(await readdir(outside, { recursive: true }), before);
    await rm(objects);
    await rename(outside, objects);
    const target = join(home, "mirror");
    const { runBackupAdd, runBackupSync } = await import("./backup.js");
    await runBackupAdd(v.path, target);
    await runBackupSync(v.path);
    const refs = join(target, "repo.git/refs/heads");
    await rename(refs, outside);
    await symlink(outside, refs);
    const backup = await post(base + "/backup/sync", { requestId: "mirror" });
    const reply = await backup.json();
    assert.equal(reply.exitCode, 1);
    assert.equal(reply.data[0].status, "failed");
  },
);

test("drain cancels initial ensure without publishing a stale origin", { timeout: 2000 }, async () => {
  let published = false;
  const http = new Loopback(
    {
      health: () => ({}),
      execute: async () => {
        throw Error();
      },
      outcome: () => null,
    },
    () => {
      published = true;
    },
  );
  const issue = http.issue("http.issue_ticket", "read");
  http.drain();
  await assert.rejects(issue);
  await http.finish();
  assert.equal(published, false);
  assert.equal(http.state, "closed");
});

test("metadata release mismatch blocks credentials even when origin is live", async (t) => {
  const daemon = await startDaemonServer();
  const { daemonJsonPath } = await resolveRuntimePaths();
  t.after(async () => {
    await writeFile(daemonJsonPath, JSON.stringify(daemon.info));
    await daemon.close();
  });
  await requestHttp("http.ensure");
  await writeFile(daemonJsonPath, JSON.stringify({ ...daemon.info, release_id: "a".repeat(64) }));
  await assert.rejects(requestHttp("http.issue_session", "read_write"));
  await assert.rejects(requestHttp("http.issue_ticket"));
});

test("a disconnected client can query a finished write only in the original session", { timeout: 5000 }, async (t) => {
  const v = await vault("query");
  const locked = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const daemon = await startDaemonServer({
    onBeforeExec: async () => {
      locked.resolve();
      await resume.promise;
    },
  });
  t.after(() => {
    resume.resolve();
    return daemon.close();
  });
  const { origin, session_token } = await requestHttp("http.issue_session", "read_write");
  const get = client(origin, session_token);
  const abort = new AbortController();
  const write = get("/v1/vaults/" + v.vaultKey + "/snapshot", { requestId: "interrupted" }, {}, abort.signal);
  await locked.promise;
  abort.abort();
  await assert.rejects(write);
  assert.equal((await get("/v1/requests/interrupted")).status, 409);
  resume.resolve();
  for (let i = 0; i < 100; i++) {
    const result = await get("/v1/requests/interrupted");
    if (result.ok) {
      assert.equal((await result.json()).data.exitCode, 0);
      const other = client(origin, (await requestHttp("http.issue_session")).session_token);
      assert.equal((await other("/v1/requests/interrupted")).status, 409);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("lost accepted write");
});

test("lastSeenAt alone emits no registry event and a slow subscriber cannot stall drain", async () => {
  const v = await vault("semantic");
  const hub = new VaultEvents();
  try {
    const stream = hub.open("id", new AbortController().signal, new Set(), { ...v, watchEnabled: false });
    const reader = stream.body!.getReader();
    await reader.read();
    await hub.registryChanged();
    await tryTouchVaultRegistry(v.path);
    await hub.registryChanged();
    hub.mutated(v.vaultKey);
    assert.match(new TextDecoder().decode((await reader.read()).value), /^event: vault.mutated/);
    for (let i = 0; i < 100; i++) hub.mutated(v.vaultKey);
    assert.equal(hub.size, 0);
    await reader.cancel();
  } finally {
    await hub.drain();
  }
});

test("locked write refuses an explicit replacement registered after HTTP admission", async (t) => {
  const v = await vault("replacement");
  const daemon = await startDaemonServer({
    onBeforeExec: async () => {
      const config = join(v.path, ".qbase/config.yaml");
      await writeFile(config, (await readFile(config, "utf8")).replace(v.vaultId!, "replacement"));
      await registerVault(v.path, { explicit: true });
    },
  });
  t.after(() => daemon.close());
  const { origin, session_token } = await requestHttp("http.issue_session", "read_write");
  const response = await client(origin, session_token)("/v1/vaults/" + v.vaultKey + "/snapshot", {
    requestId: "replace",
  });
  assert.equal(response.status, 500);
  assert.ok(!(await response.text()).includes(v.path));
  const { runSnapshotStatus } = await import("./commands.js");
  assert.ok(!(await runSnapshotStatus(v.path)).clean);
});
