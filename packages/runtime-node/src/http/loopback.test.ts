import { StaticUi } from "./static-ui.js";
import { resolveInstallIdentity } from "../distribution/install-identity.js";
import { createHash } from "node:crypto";
import { setIntegrationsHooksForTest } from "../integrations/integrations.js";
import { parse } from "yaml";
import { stageUi } from "./ui-fixture.js";
import { fingerprint } from "./http-business.js";
import { VaultEvents } from "../runtime/vault-events.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createConnection } from "node:net";
import { chmod, mkdir, mkdtemp, readFile, rm, rename, symlink, writeFile } from "node:fs/promises";
import { runInit } from "../vault/commands.js";
import {
  resolveRuntimePaths,
  registerVault,
  resolveRegisteredVaultStrict,
  tryTouchVaultRegistry,
  unregisterVault,
} from "../runtime/runtime-registry.js";

import { checkSocketDirectory } from "../runtime/ipc-security.js";

import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodeVersionNotice, decodePassiveUpdateCheck, decodeUpdateCheck, decodeBootstrap, decodeEvent, decodeReply, type UpdateCheckReport } from "@qbase/core/daemon-protocol";
import { tryForwardToDaemon, sendIpcRequest, getDaemonStatus, stopDaemon, requestHttp, startDaemonServer } from "../runtime/daemon.js";
import { application, Loopback } from "./loopback-http.js";
import { readDiagnosticLogs } from "../vault/diagnostics-log.js";
import { readPreferences, writePreferences } from "../vault/preferences.js";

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
    new VaultEvents(),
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
  const uiReleaseDir = await stageUi(home);
  const daemon = await startDaemonServer({ uiReleaseDir });
  t.after(() => daemon.close());
  const { stdout } = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, "../cli.js"),
    "ui",
    "--no-open",
    "--read-only",
  ]);
  const { origin, hash } = new URL(stdout.trim());
  const ticket = hash.slice(8);
  const page = await fetch(origin);
  assert.match(page.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.match(await page.text(), /class="boot-shell"/);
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
  const welcome = await requestHttp("http.issue_session", "read", 1);
  assert.equal(welcome.shell_hint, "welcome");
  const bootstrap = "/v1/bootstrap";
  assert.equal((await anon(bootstrap)).status, 401);
  assert.equal((await read(bootstrap, {})).status, 405);
  for (const query of ["?vaultKey=bad", "?x=1", "?vaultKey=vk_0000000000000000&x=1"]) {
    const invalid = await read(bootstrap + query);
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).code, "BAD_REQUEST");
  }
  const empty = decodeBootstrap((await (await read(bootstrap)).json()).data);
  assert.deepEqual(empty.vaults, []);
  assert.ok(empty.onboardingContext && empty.integrations && !empty.activeVault);
  const { vaultKey } = await vault("中文 仓");
  const workspace = await requestHttp("http.issue_session", "read", 1);
  assert.equal(workspace.shell_hint, "workspace");
  assert.doesNotMatch(JSON.stringify(workspace), /中文 仓|vaultKey|vaultCount/);
  assert.ok(!JSON.stringify(workspace).includes(home));
  const other = await vault("private-other");
  const first = decodeBootstrap((await (await read(bootstrap)).json()).data);
  assert.equal(first.activeVaultKey, first.vaults[0]!.vaultKey);
  const key = first.activeVaultKey === vaultKey ? other.vaultKey : vaultKey;
  const selected = decodeBootstrap((await (await read(bootstrap + "?vaultKey=" + key)).json()).data);
  assert.equal(selected.activeVaultKey, key);
  assert.ok(selected.integrations && !selected.onboardingContext);
  assert.deepEqual(Object.keys(selected.activeVault!).sort(), ["backups", "snapshots", "status", "summary"]);
  const html = await (await anon("/")).text();
  assert.doesNotMatch(html, /中文 仓|private-other|vaultCount|onboardingContext|shell_hint/);
  assert.ok(!html.includes(home));
  assert.equal(html, await readFile(join(uiReleaseDir, "ui/index.html"), "utf8"));
  const asset = html.match(/\.(\/assets\/[a-f0-9]+\.js)/)![1]!;
  assert.deepEqual(Buffer.from(await (await anon(asset)).arrayBuffer()), await readFile(join(uiReleaseDir, "ui", asset)));
  assert.deepEqual((await (await anon("/v1/health")).json()).data, { instance_id: daemon.info.instance_id });
  await unregisterVault(other.vaultKey);
  const base = "/v1/vaults/" + vaultKey;
  for (const path of ["/v1/vaults", ...["status", "check", "backups", "snapshots"].map((op) => base + "/" + op)]) {
    assert.equal((await anon(path)).status, 401);
    assert.equal((await read(path)).status, 200);
  }
  for (const query of ["fix", "cleanJunk", "cwd", "isWrite", "command"])
    assert.equal((await read(base + "/check?" + query)).status, 400);
  assert.equal((await read(base + "/snapshot", { requestId: "r" })).status, 403);
  const expectedVaultFingerprint = (await (await read(base + "/status")).json()).data.vaultFingerprint;
  const write = client(origin, (await requestHttp("http.issue_session", "read_write", 1)).session_token);
  assert.equal(
    (await write(base + "/snapshot", { expectedVaultFingerprint, requestId: "r", vaultRoot: home })).status,
    400,
  );
  assert.equal((await write(base + "/snapshot", { expectedVaultFingerprint, requestId: "r" })).status, 200);
  assert.equal((await write(base + "/snapshot", { expectedVaultFingerprint, requestId: "r" })).status, 409);
  assert.equal((await read("/v1/requests/r")).status, 409);
  assert.equal((await write("/v1/requests/r")).status, 200);
  assert.equal((await read("/v1/auth/logout", {})).status, 200);
  assert.equal((await read("/v1/vaults")).status, 401);
});

test("bootstrap isolates a failed sub-read and pins all executions to the selected vault", async (t) => {
  const entry = await vault("bootstrap-partial");
  t.after(() => unregisterVault(entry.vaultKey));
  const expected = await fingerprint(entry.path);
  const status = { clean: true, entries: [], staged: 0, untracked: 0, vaultFingerprint: expected };
  const calls: string[] = [];
  const accessed: string[] = [];
  const http = new Loopback(new VaultEvents(), {
    health: () => ({}),
    outcome: () => null,
    onVaultAccessed: key => accessed.push(key),
    async execute(req, _owner, pin) {
      assert.equal(req.vaultRoot, entry.path);
      assert.equal(req.cwd, entry.path);
      assert.equal(pin, expected);
      assert.equal(req.isWrite, false);
      if (req.command === "snapshot.log") assert.deepEqual(req.args, { limit: 10 });
      calls.push(req.command);
      if (req.command === "vault.summary") throw Error("unavailable");
      return { exitCode: 0, data: req.command === "snapshot.status" ? status : [] };
    },
  }, () => {});
  t.after(() => {
    http.drain();
    return http.finish();
  });
  const grant = await http.issue("http.issue_session", "read", true);
  assert.ok("session_token" in grant && typeof grant.session_token === "string");
  const read = client(grant.origin, grant.session_token);
  const { data } = await (await read("/v1/bootstrap?vaultKey=" + entry.vaultKey)).json();
  assert.deepEqual(accessed, [entry.vaultKey]);
  assert.deepEqual(calls.sort(), ["backup.list", "snapshot.log", "snapshot.status", "vault.summary"]);
  assert.deepEqual(decodeBootstrap(data).activeVault, { status, snapshots: [], backups: [] });
  assert.ok(data.integrations);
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
    uiReleaseDir: await stageUi(home),
    onBeforeExec: async () => {
      started.resolve();
      await release.promise;
    },
  });
  t.after(() => {
    release.resolve();
    return daemon.close();
  });
  const { origin, session_token } = await requestHttp("http.issue_session", "read_write", 1);
  const abort = new AbortController();
  const result = client(origin, session_token)(
    "/v1/vaults/" + v.vaultKey + "/snapshot",
    { expectedVaultFingerprint: await fingerprint(v.path), requestId: "pending" },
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
  const { runSnapshotStatus } = await import("../vault/commands.js");
  assert.ok((await runSnapshotStatus(v.path)).clean);
});

test("pinned nested commands never discover the parent when child config disappears", async () => {
  const parent = await vault("nested");
  const child = await vault("nested/child");
  const { pinnedRoot } = await import("../vault/pinned-root.js");
  const { runSnapshotStatus } = await import("../vault/commands.js");
  const { runBackupList, runBackupSync } = await import("../vault/backup.js");
  await rm(join(child.path, ".qbase/config.yaml"));
  assert.ok(await runSnapshotStatus(child.path));
  await pinnedRoot.run(child.path, async () => {
    for (const command of [runSnapshotStatus, runBackupList, runBackupSync])
      await assert.rejects(command(child.path));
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
    const daemon = await startDaemonServer({ uiReleaseDir: await stageUi(home) });
    t.after(() => daemon.close());
    const { origin, session_token } = await requestHttp("http.issue_session", "read_write", 1);
    const result = await client(origin, session_token)("/v1/vaults/" + v.vaultKey + "/backup/sync", {
      expectedVaultFingerprint: await fingerprint(v.path),
      requestId: "backup",
    });
    const reply = await result.json();
    assert.equal(reply.exitCode, 1);
    assert.equal(reply.data.targets[0].status, "failed");
    const ipc = async () => {
      const response = await tryForwardToDaemon({
        command: "backup.sync", args: {}, cwd: v.path, vaultRoot: v.path, isWrite: true,
      });
      assert.ok(response.forwarded);
      assert.equal(response.result.exitCode, 1);
    };
    await ipc();
    await writeFile(join(v.path, "note.md"), "snapshot");
    const snapshot = await tryForwardToDaemon({
      command: "snapshot.save", args: {}, cwd: v.path, vaultRoot: v.path, isWrite: true,
    });
    assert.ok(snapshot.forwarded);
    assert.equal(snapshot.result.exitCode, 1);
    assert.deepEqual((snapshot.result.data as { backups: { status: string }[] }).backups.map(b => b.status), ["failed"]);
    await rm(target);
    await rename(join(v.path, "assets"), join(v.path, "assets.saved"));
    await symlink(outside, join(v.path, "assets"));
    await ipc();
    const source = await client(origin, session_token)("/v1/vaults/" + v.vaultKey + "/backup/sync", {
      expectedVaultFingerprint: await fingerprint(v.path),
      requestId: "backupSource",
    });
    assert.equal(source.status, 409);
    assert.equal((await source.json()).code, "VAULT_IDENTITY_UNAVAILABLE");
    await assert.rejects(readFile(join(target, "README.txt")), { code: "ENOENT" });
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

test("only accepted vault SSE subscriptions promote a cached vault", async (t) => {
  const first = await vault("watch-first");
  const second = await vault("watch-second");
  const accessed: string[] = [];
  const http = new Loopback(new VaultEvents(), {
    health: () => ({}),
    outcome: () => null,
    onVaultAccessed: key => accessed.push(key),
    async execute() { throw Error("no vault reads expected"); },
  }, () => {});
  t.after(async () => {
    http.drain();
    await http.finish();
    await unregisterVault(first.vaultKey);
    await unregisterVault(second.vaultKey);
  });
  const grant = await http.issue("http.issue_session", "read", true);
  assert.ok("session_token" in grant && typeof grant.session_token === "string");
  const read = client(grant.origin, grant.session_token);
  const path = "/v1/events?vaultKey=";
  assert.equal((await client(grant.origin)(path + first.vaultKey)).status, 401);
  assert.equal((await read(path + "vk_0000000000000000")).status, 409);
  await (await read("/v1/events")).body?.cancel();
  assert.deepEqual(accessed, []);
  const keys = [first.vaultKey, second.vaultKey, first.vaultKey];
  for (const key of keys) {
    const stream = await read(path + key);
    assert.equal(stream.status, 200);
    await stream.body?.cancel();
  }
  assert.deepEqual(accessed, keys);
});

test("cancelling SSE during vault resolution cannot promote the previous vault", async t => {
  const entry = await vault("watch-cancelled");
  const accessed: string[] = [];
  const context = {
    health: () => ({}),
    outcome: () => null,
    onVaultAccessed: (key: string) => accessed.push(key),
    async execute(): Promise<never> { throw Error("unexpected exec"); },
  };
  const http = new Loopback(new VaultEvents(), context, () => {});
  t.after(async () => {
    http.drain();
    await http.finish();
    await unregisterVault(entry.vaultKey);
  });
  const grant = await http.issue("http.issue_session", "read", true);
  assert.ok("session_token" in grant);
  const abort = new AbortController();
  const request = new Request(grant.origin + "/v1/events?vaultKey=" + entry.vaultKey, {
    headers: { Authorization: "Bearer " + grant.session_token },
    signal: abort.signal,
  });
  // Cancel at the first await, without depending on socket close timing.
  const pending = application(request, {
    ...context,
    credentials: http["credentials"],
    clientErrors: http["clientErrors"],
    events: http.events,
  });
  abort.abort();
  assert.equal((await pending).status, 503);
  assert.deepEqual(accessed, []);
  assert.equal(http.events.size, 0);
});

test("SSE survives normal GET completion, logout and FIFO revoke all streams", { timeout: 15000 }, async (t) => {
  const daemon = await startDaemonServer();
  t.after(() => daemon.close());
  const { origin, session_token } = await requestHttp("http.issue_session");
  const get = client(origin, session_token);
  const streams = await Promise.all(Array.from({ length: 8 }, async () => frames(await get("/v1/events"))));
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
    const daemon = await startDaemonServer({ uiReleaseDir: await stageUi(home) });
    t.after(() => daemon.close());
    const { origin, session_token } = await requestHttp("http.issue_session", "read_write", 1);
    const post = client(origin, session_token);
    const base = "/v1/vaults/" + v.vaultKey;
    const objects = join(v.path, ".git/objects");
    const outside = join(home, "objects");
    await rename(objects, outside);
    await symlink(outside, objects);
    await writeFile(join(v.path, "edit.md"), "new blob");
    const { readdir } = await import("node:fs/promises");
    const before = await readdir(outside, { recursive: true });
    const snapshot = await post(base + "/snapshot", {
      expectedVaultFingerprint: await fingerprint(v.path),
      requestId: "snapshot",
    });
    assert.equal(snapshot.status, 500);
    assert.equal((await snapshot.json()).code, "EXEC_FAILED");
    assert.deepEqual(await readdir(outside, { recursive: true }), before);
    await rm(objects);
    await rename(outside, objects);
    const target = join(home, "mirror");
    const { runBackupAdd, runBackupSync } = await import("../vault/backup.js");
    await runBackupAdd(v.path, target);
    await runBackupSync(v.path);
    const refs = join(target, "repo.git/refs/heads");
    await rename(refs, outside);
    await symlink(outside, refs);
    const backup = await post(base + "/backup/sync", {
      expectedVaultFingerprint: await fingerprint(v.path),
      requestId: "mirror",
    });
    const reply = await backup.json();
    assert.equal(reply.exitCode, 1);
    assert.equal(reply.data.targets[0].status, "failed");
  },
);

test("drain cancels initial ensure without publishing a stale origin", { timeout: 2000 }, async () => {
  let published = false;
  const http = new Loopback(
    new VaultEvents(),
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
  await assert.rejects(requestHttp("http.issue_session", "read_write", 1));
  await assert.rejects(requestHttp("http.issue_ticket"));
});

test(
  "a disconnected client can query a finished write only in the original session",
  { timeout: 5000 },
  async (t) => {
    const v = await vault("query");
    await writeFile(join(v.path, "change.md"), "new");
    await writeFile(
      join(v.path, ".qbase/local/backup.yaml"),
      JSON.stringify({ targets: [{ name: "bad", path: v.path, auto_on_snapshot: true }] }),
    );
    const locked = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    const daemon = await startDaemonServer({
      uiReleaseDir: await stageUi(home),
      onBeforeExec: async () => {
        locked.resolve();
        await resume.promise;
      },
    });
    t.after(() => {
      resume.resolve();
      return daemon.close();
    });
    const { origin, session_token } = await requestHttp("http.issue_session", "read_write", 1);
    const get = client(origin, session_token);
    const abort = new AbortController();
    const write = get(
      "/v1/vaults/" + v.vaultKey + "/snapshot",
      { expectedVaultFingerprint: await fingerprint(v.path), requestId: "interrupted" },
      {},
      abort.signal,
    );
    await locked.promise;
    abort.abort();
    await assert.rejects(write);
    assert.equal((await get("/v1/requests/interrupted")).status, 409);
    resume.resolve();
    for (let i = 0; i < 100; i++) {
      const result = await get("/v1/requests/interrupted");
      if (result.ok) {
        const receipt = (await result.json()).data;
        assert.equal(receipt.exitCode, 1);
        assert.ok(receipt.data.created && receipt.data.commit);
        assert.equal(receipt.data.backups[0].status, "failed");
        const other = client(origin, (await requestHttp("http.issue_session")).session_token);
        assert.equal((await other("/v1/requests/interrupted")).status, 409);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail("lost accepted write");
  },
);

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
    uiReleaseDir: await stageUi(home),
    onBeforeExec: async () => {
      const config = join(v.path, ".qbase/config.yaml");
      await writeFile(config, (await readFile(config, "utf8")).replace(v.vaultId!, "replacement"));
      await registerVault(v.path, { explicit: true });
    },
  });
  t.after(() => daemon.close());
  const { origin, session_token } = await requestHttp("http.issue_session", "read_write", 1);
  const response = await client(origin, session_token)("/v1/vaults/" + v.vaultKey + "/snapshot", {
    expectedVaultFingerprint: await fingerprint(v.path),
    requestId: "replace",
  });
  assert.equal(response.status, 409);
  assert.equal((await response.clone().json()).code, "VAULT_IDENTITY_MISMATCH");
  assert.ok(!(await response.text()).includes(v.path));
  const { runSnapshotStatus } = await import("../vault/commands.js");
  assert.ok(!(await runSnapshotStatus(v.path)).clean);
});

test("managed bundle, negotiated capability, closed raw targets and live revocation", async (t) => {
  const uiReleaseDir = await stageUi(home);
  const daemon = await startDaemonServer({ uiReleaseDir });
  t.after(() => daemon.close());
  const { ipc_path, token, instance_id, install_id, release_id, channel } = daemon.info;
  for (const op of ["http.issue_session", "http.issue_ticket"] as const) {
    for (const api_compat of ["1", null, false, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const { response } = await sendIpcRequest(ipc_path, {
        id: "invalid-version", token, op,
        payload: { instance_id, install_id, release_id, channel, scope: "read_write", api_compat },
      });
      assert.equal(response.ok, false);
      assert.equal(response.code, "BAD_REQUEST");
      assert.equal(response.data, undefined);
    }
  }
  const legacy = await requestHttp("http.issue_session", "read_write");
  assert.equal(legacy.scope, "read");
  assert.equal((await requestHttp("http.issue_session", "read_write", 2)).scope, "read");
  assert.equal((await requestHttp("http.issue_ticket", "read_write")).scope, "read");
  assert.equal((await requestHttp("http.issue_ticket", "read_write", 2)).scope, "read");
  assert.equal((await requestHttp("http.issue_ticket", "read", 1)).scope, "read");
  assert.equal((await requestHttp("http.issue_ticket", "read_write", 1)).scope, "read_write");
  const grant = await requestHttp("http.issue_session", "read_write", 1);
  assert.equal(grant.scope, "read_write");
  assert.deepEqual(Object.keys(grant).sort(), [
    "api_compat",
    "instance_id",
    "max_scope",
    "origin",
    "scope",
    "session_token",
    "shell_hint",
    "ui_mode",
    "ui_version",
  ]);
  const { origin, session_token } = grant;
  const get = client(origin, session_token);
  const page = await fetch(origin);
  const policy = page.headers.get("content-security-policy")!;
  assert.match(policy, /style-src 'self' 'sha256-[\w+/]{43}='/);
  assert.match(policy, /worker-src 'none'/);
  assert.match(policy, /form-action 'none'/);
  assert.doesNotMatch(policy, /unsafe-inline/);
  const asset = (await page.text()).match(/\.([/]assets[/][a-f0-9]+\.js)/)![1]!;
  const js = await fetch(origin + asset);
  assert.equal(js.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(js.headers.get("x-content-type-options"), "nosniff");
  await js.arrayBuffer();
  for (const path of [
    "/assets/../v1/health",
    "/assets/%2e%2e/v1/health",
    "/assets/./ok.js",
    "/assets/missing.js",
    "/assets/app.js.map",
    "/assets/a.js?x=1",
    "/assets/%2f",
    "/assets/%5c",
    "/assets/%",
    "/assets//js",
    "/?x=1",
    "/ui-manifest.json",
  ]) {
    const socket = createConnection(Number(new URL(origin).port), "127.0.0.1");
    socket.write("GET " + path + " HTTP/1.1\r\nHost: " + origin.slice(7) + "\r\nConnection: close\r\n\r\n");
    let raw = "";
    for await (const chunk of socket) raw += chunk;
    assert.match(raw, /^HTTP\/1.1 40[034]/);
    assert.match(raw, /cache-control: no-store/i);
  }
  await writeFile(join(uiReleaseDir, "ui", asset), "tampered");
  assert.equal((await fetch(origin)).status, 409);
  assert.equal((await get("/v1/vaults")).status, 401);
  assert.equal((await requestHttp("http.issue_session", "read_write", 1)).scope, "read");
  assert.match(await (await fetch(origin)).text(), /history.replaceState/);
});

test("legacy probe and isolated dev override are read only", async () => {
  for (const dev of [false, true]) {
    if (dev) process.env.QBASE_UI_DIR = join(await stageUi(home), "ui");
    const daemon = await startDaemonServer();
    try {
      const grant = await requestHttp("http.issue_session", "read_write", 1);
      assert.equal(grant.scope, "read");
      const get = client(grant.origin, grant.session_token);
      const page = await (await fetch(grant.origin)).text();
      assert.equal(page.includes("history.replaceState"), !dev);
      assert.equal((await get("/v1/vaults/vk_0000000000000000/snapshot", {})).status, 403);
    } finally {
      delete process.env.QBASE_UI_DIR;
      await daemon.close();
    }
  }
});

test("fingerprint, strict limits and sanitized business receipts", async (t) => {
  const v = await vault("limits");
  const daemon = await startDaemonServer({ uiReleaseDir: await stageUi(home) });
  t.after(() => daemon.close());
  const grant = await requestHttp("http.issue_session", "read_write", 1);
  const get = client(grant.origin, grant.session_token);
  const base = "/v1/vaults/" + v.vaultKey + "/";
  for (const query of ["limit=0", "limit=101", "limit=1&limit=2", "limit=1.0", "limit=01", "other=1"])
    assert.equal((await get(base + "snapshots?" + query)).status, 400);
  assert.equal((await get(base + "snapshots?limit=20")).status, 200);
  const expectedVaultFingerprint = await fingerprint(v.path);
  for (const args of [{}, { expectedVaultFingerprint: "fake" }, { expectedVaultFingerprint, allowBinary: true }])
    assert.equal((await get(base + "snapshot", { requestId: "invalid", ...args })).status, 400);
  const write = async (path: string, id: string, extra: object, status: number, code: string) => {
    const r = await get(base + path, { requestId: id, expectedVaultFingerprint, ...extra });
    assert.equal(r.status, status);
    const failure = await r.json();
    assert.deepEqual(failure, { ok: false, code, error: code });
    if (id !== "missing") assert.deepEqual((await (await get("/v1/requests/" + id)).json()).data, failure);
  };
  await write("backup/sync", "target", { targetName: "none" }, 404, "BACKUP_TARGET_NOT_FOUND");
  assert.equal((await get(base + "backup/open", { targetName: "none", extra: "1" })).status, 400);
  assert.equal((await get(base + "backup/open", { targetName: "none" })).status, 404);
  const readOnly = client(grant.origin, (await requestHttp("http.issue_session", "read", 1)).session_token);
  assert.equal((await readOnly(base + "backup/open", { targetName: "local-default" })).status, 403);
  await writeFile(join(v.path, "large.png"), Buffer.from([0, 1, 2]));
  await write("snapshot", "blocked", {}, 422, "BINARY_GUARD_BLOCKED");
  await rename(v.path, v.path + "-old");
  await write("snapshot", "missing", {}, 409, "VAULT_IDENTITY_UNAVAILABLE");
});

for (const legacy of [false, true])
  for (const locked of [false, true]) {
    test("same path replacement, legacy=" + legacy + ", locked=" + locked, async (t) => {
      const v = await vault("swap-" + legacy + locked);
      const config = join(v.path, ".qbase/config.yaml");
      if (legacy) {
        await writeFile(config, (await readFile(config, "utf8")).replace(/^vault_id:.*$/m, ""));
        await registerVault(v.path, { explicit: true });
      }
      const expectedVaultFingerprint = await fingerprint(v.path);
      const swap = async () => {
        const { cp } = await import("node:fs/promises");
        await rename(v.path, v.path + "-old");
        await cp(v.path + "-old", v.path, { recursive: true });
      };
      if (!locked) await swap();
      const daemon = await startDaemonServer({
        uiReleaseDir: await stageUi(home),
        ...(locked ? { onBeforeExec: swap } : {}),
      });
      t.after(() => daemon.close());
      const g = await requestHttp("http.issue_session", "read_write", 1);
      const r = await client(g.origin, g.session_token)("/v1/vaults/" + v.vaultKey + "/snapshot", {
        requestId: "swap",
        expectedVaultFingerprint,
      });
      assert.equal(r.status, 409);
      assert.equal((await r.json()).code, "VAULT_IDENTITY_MISMATCH");
      assert.deepEqual(
        await readFile(join(v.path, ".git/index")),
        await readFile(join(v.path + "-old", ".git/index")),
      );
    });
  }

test("first IPC health, instance-bound idempotent revocation and legacy failure codes", async (t) => {
  const daemon = await startDaemonServer({ uiReleaseDir: await stageUi(home) });
  t.after(() => daemon.close());
  const { instance_id, ipc_path, token } = daemon.info;
  async function send(op: string, payload: object) {
    const stream = createConnection(ipc_path);
    stream.write(JSON.stringify({ id: "test", token, op, payload }) + "\n");
    try {
      let line = "";
      for await (const chunk of stream) {
        line += chunk;
        if (line.includes("\n")) return JSON.parse(line);
      }
      throw Error("Missing reply");
    } finally {
      stream.destroy();
    }
  }
  const health = (await send("health", {})).data;
  assert.equal(health.ui_mode, "full");
  assert.equal(health.max_scope, "read_write");
  assert.equal(health.api_compat, 1);
  const grant = await requestHttp("http.issue_session", "read_write");
  const legacy = client(grant.origin, grant.session_token);
  const unavailable = "/v1/vaults/vk_0000000000000000/status";
  assert.deepEqual(decodeReply(await (await legacy(unavailable)).text()), {
    ok: false,
    code: "CONFLICT",
    error: "CONFLICT",
  });
  const revoke = (expectedInstanceId: string) =>
    send("http.revoke_session", { expectedInstanceId, session_token: grant.session_token });
  assert.equal((await revoke("wrong")).ok, false);
  assert.equal((await legacy("/v1/health")).status, 200);
  assert.deepEqual((await revoke(instance_id)).data, { revoked: true });
  assert.deepEqual((await revoke(instance_id)).data, { revoked: false });
  assert.equal((await legacy("/v1/health")).status, 401);
});

test("browser ticket write gate, dev override, CLI --read-only and manifest tamper revocation", async (t) => {
  const uiReleaseDir = await stageUi(home);
  const v = await vault("browser-write-gate");
  const daemon = await startDaemonServer({ uiReleaseDir });
  t.after(() => daemon.close());

  // Default `qbase ui --no-open` requests read_write with api_compat: 1 on managed full UI.
  const { stdout: rwOut } = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, "../cli.js"),
    "ui",
    "--no-open",
  ]);
  const rwUrl = new URL(rwOut.trim());
  const rwRes = await client(rwUrl.origin)("/v1/auth/exchange", { ticket: rwUrl.hash.slice(8) }, { origin: rwUrl.origin });
  assert.equal(rwRes.status, 200);
  const rwData = (await rwRes.json()).data;
  assert.equal(rwData.scope, "read_write");
  assert.equal(typeof rwData.expires_at, "number");
  assert.ok(rwData.expires_at > Date.now());
  const browserWrite = client(rwUrl.origin, rwData.session_token);
  const expectedVaultFingerprint = await fingerprint(v.path);
  assert.equal(
    (await browserWrite("/v1/vaults/" + v.vaultKey + "/snapshot", { expectedVaultFingerprint, requestId: "bw1" })).status,
    200,
  );

  // Explicit `--read-only` forces read scope even on managed full UI.
  const { stdout: roOut } = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, "../cli.js"),
    "ui",
    "--read-only",
    "--no-open",
  ]);
  const roUrl = new URL(roOut.trim());
  const roRes = await client(roUrl.origin)("/v1/auth/exchange", { ticket: roUrl.hash.slice(8) }, { origin: roUrl.origin });
  assert.equal(roRes.status, 200);
  const roData = (await roRes.json()).data;
  assert.equal(roData.scope, "read");
  assert.equal(
    (await client(roUrl.origin, roData.session_token)("/v1/vaults/" + v.vaultKey + "/snapshot", {
      expectedVaultFingerprint,
      requestId: "bro1",
    })).status,
    403,
  );

  // Tampering UI manifest immediately revokes active browser read_write session and pending read_write ticket.
  const pendingTicket = await requestHttp("http.issue_ticket", "read_write", 1);
  assert.equal(pendingTicket.scope, "read_write");
  const html = await (await fetch(rwUrl.origin)).text();
  const asset = html.match(/\.([/]assets[/][a-f0-9]+\.js)/)![1]!;
  await writeFile(join(uiReleaseDir, "ui", asset), "tampered-browser");
  assert.equal((await fetch(rwUrl.origin)).status, 409);
  assert.equal((await browserWrite("/v1/vaults")).status, 401);
  assert.equal(
    (await client(rwUrl.origin)("/v1/auth/exchange", { ticket: pendingTicket.ticket }, { origin: rwUrl.origin })).status,
    401,
  );
  assert.equal((await requestHttp("http.issue_ticket", "read_write", 1)).scope, "read");
});

test("dev QBASE_UI_DIR allows write only when QBASE_UI_ALLOW_WRITE=1", async () => {
  const uiDir = join(await stageUi(home), "ui");
  for (const allowWrite of [false, true]) {
    process.env.QBASE_UI_DIR = uiDir;
    if (allowWrite) process.env.QBASE_UI_ALLOW_WRITE = "1";
    else delete process.env.QBASE_UI_ALLOW_WRITE;
    const daemon = await startDaemonServer();
    try {
      const ticketGrant = await requestHttp("http.issue_ticket", "read_write", 1);
      assert.equal(ticketGrant.scope, allowWrite ? "read_write" : "read");
      const sessionGrant = await requestHttp("http.issue_session", "read_write", 1);
      assert.equal(sessionGrant.scope, allowWrite ? "read_write" : "read");
    } finally {
      delete process.env.QBASE_UI_DIR;
      delete process.env.QBASE_UI_ALLOW_WRITE;
      await daemon.close();
    }
  }
});

test("browser session enforces TTL and limits, and entry UI checks revoke tampered sessions", { timeout: 10000 }, async (t) => {
  const HOUR = 60 * 60 * 1000;
  let wallNow = 1_700_000_000_000;
  let monoNow = 10_000;
  const uiReleaseDir = await stageUi(home);
  const daemon = await startDaemonServer({
    uiReleaseDir,
    loopbackOptions: {
      now: () => wallNow,
      monotonicNow: () => monoNow,
      cleanupIntervalMs: 25,
    },
  });
  t.after(() => daemon.close());
  const checkUi = t.mock.method(Loopback.prototype, "checkUi");

  // Desktop session is exempt from browser TTLs and supports 8 SSE streams.
  const desktopGrant = await requestHttp("http.issue_session", "read_write", 1);
  const desktopClient = client(desktopGrant.origin, desktopGrant.session_token);

  // Browser session 1: sliding 2h idle TTL + wall-clock rollback immunity + 4-SSE limit + 429 non-touch.
  const t1 = await requestHttp("http.issue_ticket", "read_write", 1);
  const ex1 = await (await client(t1.origin)("/v1/auth/exchange", { ticket: t1.ticket }, { origin: t1.origin })).json();
  assert.equal(ex1.data.scope, "read_write");
  assert.equal(ex1.data.expires_at, wallNow + 12 * HOUR);
  const b1 = client(t1.origin, ex1.data.session_token);

  // Advance 1h59m -> admitted business HTTP request refreshes sliding idle window.
  monoNow += 2 * HOUR - 60_000;
  wallNow += 2 * HOUR - 60_000;
  assert.equal((await b1("/v1/health")).status, 200);

  // Open 4 browser SSE streams (all admitted); 5th returns 429 LIMIT.
  const b1Streams = await Promise.all(Array.from({ length: 4 }, async () => frames(await b1("/v1/events"))));
  for (const next of b1Streams) assert.equal((await next("ready"))?.payload.instance_id, daemon.info.instance_id);
  assert.equal((await b1("/v1/events")).status, 429);

  // Advance 1h50m and hit rejected endpoints (429 LIMIT, 404 NOT_FOUND, 405 METHOD) + roll wall clock back 24h.
  monoNow += 110 * 60 * 1000;
  wallNow -= 24 * HOUR;
  assert.equal((await b1("/v1/events")).status, 429);
  assert.equal((await b1("/v1/vaults/vk_0000000000000000/unknown")).status, 404);
  assert.equal((await b1("/v1/health", {})).status, 405);

  // Advance 15m (total 2h05m since last admitted request): rejected requests & wall rollback must NOT extend TTL.
  monoNow += 15 * 60 * 1000;
  for (const next of b1Streams) await next("end");
  assert.equal((await b1("/v1/health")).status, 401);

  // Browser session 2: 12h absolute TTL even when continuously active every 1.5h (and immune to wall-clock rollback).
  const t2 = await requestHttp("http.issue_ticket", "read_write", 1);
  const ex2 = await (await client(t2.origin)("/v1/auth/exchange", { ticket: t2.ticket }, { origin: t2.origin })).json();
  const b2 = client(t2.origin, ex2.data.session_token);
  const stream2 = frames(await b2("/v1/events"));
  await stream2("ready");
  for (let i = 0; i < 7; i++) {
    monoNow += 1.5 * HOUR;
    wallNow -= HOUR;
    assert.equal((await b2("/v1/health")).status, 200);
  }
  // 10.5h elapsed; advance 1.5h to hit 12h absolute ceiling.
  monoNow += 1.5 * HOUR;
  await stream2("end");
  assert.equal((await b2("/v1/health")).status, 401);

  // Desktop session is still alive after > 16h elapsed.
  monoNow += 12 * HOUR;
  assert.equal((await desktopClient("/v1/health")).status, 200);

  // Browser session 3: the memory-only cleanup timer stays idle; the root entry detects tampering.
  const t3 = await requestHttp("http.issue_ticket", "read_write", 1);
  const ex3 = await (await client(t3.origin)("/v1/auth/exchange", { ticket: t3.ticket }, { origin: t3.origin })).json();
  const b3 = client(t3.origin, ex3.data.session_token);
  const stream3 = frames(await b3("/v1/events"));
  await stream3("ready");
  const checksBeforeIdle = checkUi.mock.callCount();
  await writeFile(join(uiReleaseDir, "ui/ui-manifest.json"), '{"tampered":true}');
  await new Promise<void>(resolve => setTimeout(resolve, 80));
  assert.equal(checkUi.mock.callCount(), checksBeforeIdle);
  assert.equal((await fetch(t3.origin)).status, 409);
  await stream3("end");
  assert.equal((await b3("/v1/health")).status, 401);
});

test("invalid manifests, CSP digest and linked asset directories cannot grant write", async () => {
  const { StaticUi } = await import("./static-ui.js");
  const { resolveInstallIdentity } = await import("../distribution/install-identity.js");
  const dir = await stageUi(home);
  const path = join(dir, "ui/ui-manifest.json");
  const raw = await readFile(path, "utf8");
  const identity = resolveInstallIdentity(dir);
  const cap = () => new StaticUi(identity).capability;
  for (const invalid of ["duplicate", "short", "noncanonical", "wrong", "mime", "size", "traversal", "missing"]) {
    const m = JSON.parse(raw);
    switch (invalid) {
      case "duplicate":
        m.files.push(m.files[0]);
        break;
      case "short":
        m.csp_style_hashes = ["sha256-YQ=="];
        break;
      case "noncanonical":
        m.csp_style_hashes[0] += "=";
        break;
      case "wrong":
        m.csp_style_hashes = ["sha256-" + Buffer.alloc(32).toString("base64")];
        break;
      case "mime":
        m.files[0].mime = "text/plain";
        break;
      case "size":
        m.files[0].size++;
        break;
      case "traversal":
        m.files[0].path = "assets/../index.html";
        break;
      case "missing":
        m.files = m.files.filter((f: { path: string }) => f.path !== "index.html");
        break;
    }
    await writeFile(path, JSON.stringify(m));
    assert.equal(cap().max_scope, "read", invalid);
  }
  await writeFile(path, raw);
  assert.equal(cap().max_scope, "read_write");
  const assets = join(dir, "ui/assets");
  await rename(assets, assets + "-real");
  await symlink(assets + "-real", assets, "junction");
  assert.equal(cap().ui_mode, "probe");
});

test("unregister validates access, preserves files, broadcasts membership and allows explicit attach", { timeout: 15000 }, async (t) => {
  const v = await vault("unregister-ready");
  const note = join(v.path, "keep.md");
  await writeFile(note, "keep");
  const config = join(v.path, ".qbase/config.yaml");
  const before = await readFile(config);
  const daemon = await startDaemonServer({ uiReleaseDir: await stageUi(home) });
  t.after(() => daemon.close());
  const { origin, session_token } = await requestHttp("http.issue_session", "read_write", 1);
  const write = client(origin, session_token);
  const read = client(origin, (await requestHttp("http.issue_session", "read")).session_token);
  const path = "/v1/vaults/" + v.vaultKey + "/unregister";
  const next = frames(await write("/v1/events"));
  await next("ready");
  assert.equal((await (await client(origin)(path, {})).json()).code, "UNAUTHORIZED");
  assert.equal((await (await read(path, {})).json()).code, "FORBIDDEN");
  assert.equal((await (await write(path)).json()).code, "METHOD");
  for (const body of [[], null, 1, { path: v.path }]) {
    assert.equal((await (await write(path, body)).json()).code, "BAD_REQUEST");
  }
  const invalid = await fetch(origin + path, {
    method: "POST", body: "{", headers: { Authorization: "Bearer " + session_token, "Content-Type": "application/json" },
  });
  assert.equal((await invalid.json()).code, "BAD_REQUEST");
  assert.deepEqual((await (await write(path, {})).json()).data, { vaultKey: v.vaultKey, removed: true });
  await next("vaults.changed");
  const again = await write(path, {});
  assert.equal(again.status, 404);
  assert.equal((await again.json()).code, "NOT_FOUND");
  assert.equal(await readFile(note, "utf8"), "keep");
  assert.deepEqual(await readFile(config), before);
  const { registryPath } = await resolveRuntimePaths();
  const skipped = async () => parse(await readFile(registryPath, "utf8")).unregistered_paths?.includes(v.path) ?? false;
  assert.equal(await skipped(), true);
  assert.equal((await registerVault(v.path)).skippedUnregistered, true);
  const attached = await (await write("/v1/vaults/attach", { path: v.path })).json();
  assert.equal(attached.data?.vaultKey, v.vaultKey, JSON.stringify(attached));
  assert.equal(await skipped(), false);
  await resolveRegisteredVaultStrict(v.vaultKey);
});

test("unregister bypasses identity verification for broken vaults", async (t) => {
  const daemon = await startDaemonServer({ uiReleaseDir: await stageUi(home) });
  t.after(() => daemon.close());
  const { origin, session_token } = await requestHttp("http.issue_session", "read_write", 1);
  const write = client(origin, session_token);
  for (const status of ["missing", "conflict", "unavailable"]) {
    const v = await vault("unregister-" + status);
    const config = join(v.path, ".qbase/config.yaml");
    if (status === "missing") await rm(v.path, { recursive: true });
    else if (status === "unavailable") await writeFile(config, "invalid: [");
    else {
      await writeFile(config, (await readFile(config, "utf8")).replace(v.vaultId!, "replacement"));
      await tryTouchVaultRegistry(v.path);
    }
    const list = (await (await write("/v1/vaults")).json()).data;
    assert.equal(list.find((item: typeof v) => item.vaultKey === v.vaultKey)?.status, status);
    assert.equal(list.find((item: typeof v) => item.vaultKey === v.vaultKey)?.path, v.path);
    const result = await write("/v1/vaults/" + v.vaultKey + "/unregister", {});
    assert.deepEqual((await result.json()).data, { vaultKey: v.vaultKey, removed: true });
  }
});

test("HTTP revision options must form a positive ordered u32 pair", () => {
  const context = { health: () => ({}), execute: async () => { throw Error(); }, outcome: () => null };
  for (const [apiRev, minUiRev] of [[1, 2], [2, 0], [2, 1.5], [4294967296, 1], [NaN, 1]] as const) {
    assert.throws(() => new Loopback(new VaultEvents(), context, () => {}, undefined, { apiRev, minUiRev }), /Invalid HTTP revisions/);
  }
});

test("HTTP revision syntax is strict even with the default floor", async (t) => {
  const daemon = await startDaemonServer();
  t.after(() => daemon.close());
  const { origin, session_token } = await requestHttp("http.issue_session");
  const get = client(origin, session_token);
  for (const value of ["", "0", "-1", "01", "1.5", "1e3", "1, 2", "4294967296", "abc"]) {
    const response = await get("/v1/vaults", undefined, { "X-Qbase-Api-Rev": value });
    assert.equal(response.status, 400, value);
    assert.equal((await response.json()).code, "BAD_REQUEST");
  }
  assert.equal((await get("/v1/vaults", undefined, { "X-Qbase-Api-Rev": "4294967295" })).status, 200);
  const socket = createConnection(Number(new URL(origin).port), "127.0.0.1");
  socket.write([
    "GET /v1/vaults HTTP/1.1", "Host: " + origin.slice(7), "Authorization: Bearer " + session_token,
    "X-Qbase-Api-Rev: 1", "x-qbase-api-rev: 1", "Connection: close", "", "",
  ].join("\r\n"));
  let raw = "";
  for await (const chunk of socket) raw += chunk;
  assert.match(raw, /^HTTP\/1.1 400/);
  assert.match(raw, /"code":"BAD_REQUEST"/);
});

test("raised HTTP floor preserves recovery and rejects old clients before writes or SSE", async (t) => {
  const v = await vault("revision-floor");
  await writeFile(join(v.path, "pending.md"), "pending");
  const skillDir = join(home, "claude", "skills", "qbase-vault");
  const skill = join(skillDir, "SKILL.md");
  const receipts = join(process.env.QBASE_DATA_HOME!, "skills");
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const receipt = join(receipts, hash(skill));
  await mkdir(skillDir, { recursive: true });
  await mkdir(receipts, { recursive: true });
  await writeFile(skill, "installed");
  await writeFile(receipt, hash("installed"));
  let installs = 0;
  setIntegrationsHooksForTest({
    homeDir: home, clientHomes: { claude: join(home, "claude") },
    installSkillFn: async () => { installs++; return "installed"; },
  });
  t.after(() => setIntegrationsHooksForTest(null));
  const daemon = await startDaemonServer({
    uiReleaseDir: await stageUi(home), loopbackOptions: { apiRev: 2, minUiRev: 2 },
  });
  t.after(() => daemon.close());
  const { origin, session_token } = await requestHttp("http.issue_session", "read_write", 1);
  const anon = client(origin);
  const write = client(origin, session_token);
  const base = "/v1/vaults/" + v.vaultKey;
  const revision = (value: number) => ({ "X-Qbase-Api-Rev": String(value) });
  assert.equal((await anon("/")).status, 200);
  assert.deepEqual((await (await anon("/v1/health")).json()).data, { instance_id: daemon.info.instance_id });
  const { ticket } = await requestHttp("http.issue_ticket");
  const exchange = await anon("/v1/auth/exchange", { ticket }, { origin });
  assert.equal(exchange.status, 200);
  const read = client(origin, (await exchange.json()).data.session_token);
  const health = (await (await read("/v1/health")).json()).data;
  assert.equal(health.api_rev, 2);
  assert.equal(health.min_ui_rev, 2);
  assert.equal((await read(base + "/unregister", {}, revision(3))).status, 403);
  const snapshot = { expectedVaultFingerprint: await fingerprint(v.path), requestId: "floor" };
  const { registryPath } = await resolveRuntimePaths();
  const registry = await readFile(registryPath);
  const history = async () => (await (await write(base + "/snapshots", undefined, revision(2))).json()).data;
  const before = await history();
  assert.ok(before);
  for (const headers of [{}, revision(1)]) {
    const invalid = await client(origin, "invalid")("/v1/vaults", undefined, headers);
    assert.equal(invalid.status, 401);
    assert.equal((await invalid.json()).code, "UNAUTHORIZED");
    for (const [path, body] of [
      ["/v1/events"], ["/v1/bootstrap"], ["/v1/vaults"], ["/v1/update/check"], [base + "/snapshot", snapshot],
      [base + "/unregister", {}], ["/v1/integrations/skill/install", { target: "claude" }],
      ["/v1/integrations/skill/uninstall", { target: "claude" }],
    ] as const) {
      const response = await write(path, body, headers);
      assert.equal(response.status, 409, path);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("content-type"), "application/json");
      assert.deepEqual(await response.json(), {
        ok: false, code: "UPGRADE_REQUIRED", error: "Client API revision is too old", target: "ui", min_ui_rev: 2,
      });
    }
  }
  assert.equal(installs, 0);
  assert.equal(await readFile(skill, "utf8"), "installed");
  assert.equal(await readFile(receipt, "utf8"), hash("installed"));
  assert.deepEqual(await readFile(registryPath), registry);
  assert.deepEqual(await history(), before);
  assert.equal((await (await write("/v1/requests/floor")).json()).code, "OUTCOME_UNKNOWN");
  for (const rev of [2, 3]) {
    assert.equal((await write("/v1/vaults", undefined, revision(rev))).status, 200);
    const events = await write("/v1/events", undefined, revision(rev));
    assert.equal(events.status, 200);
    await events.body!.cancel();
  }
  assert.equal((await write(base + "/snapshot", snapshot, revision(2))).status, 200);
  assert.equal((await write("/v1/requests/floor", undefined, revision(1))).status, 200);
  assert.equal((await write(base + "/unregister", {}, revision(3))).status, 200);
  assert.equal((await read("/v1/auth/logout", {})).status, 200);
  assert.equal((await read("/v1/health")).status, 401);
});

test("Obsidian registration requires a writable session and strict vault, tracks writes and redacts metadata", async t => {
  const entry = await vault("register-obsidian");
  let tracked = false;
  let changed = 0;
  const calls: boolean[] = [];
  const http = new Loopback(new VaultEvents(), {
    health: () => ({}),
    outcome: () => null,
    async execute() { throw Error("unexpected exec"); },
    async trackWrite(fn) {
      tracked = true;
      try { return await fn(); } finally { tracked = false; }
    },
    onIntegrationsChanged: () => { changed++; },
    async registerObsidian(vault, _ctx, options) {
      assert.ok(tracked);
      assert.equal(vault.vaultRoot, entry.path);
      calls.push(options?.open !== false);
      const status = calls.length === 1 ? "obsidian_running" : calls.length === 2 ? "registered" : "already_registered";
      return { status, opened: status === "already_registered", vaultId: "private", configPath: "private" };
    },
  }, () => {}, new StaticUi(resolveInstallIdentity(await stageUi(home))));
  t.after(async () => {
    http.drain();
    await http.finish();
    await unregisterVault(entry.vaultKey);
  });
  const session = async (scope: "read" | "read_write") => {
    const grant = await http.issue("http.issue_session", scope, true);
    assert.ok("session_token" in grant && typeof grant.session_token === "string");
    return client(grant.origin, grant.session_token);
  };
  const path = "/v1/vaults/" + entry.vaultKey + "/obsidian/register";
  assert.equal((await (await session("read"))(path, {})).status, 403);
  const write = await session("read_write");
  for (const bad of [{ open: 1 }, { path: entry.path }, { requestId: "x" }]) {
    assert.equal((await write(path, bad)).status, 400);
  }
  assert.equal((await write(path.replace(entry.vaultKey, "vk_0000000000000000"), {})).status, 409);
  for (const status of ["obsidian_running", "registered", "already_registered"]) {
    const res = await write(path, status === "registered" ? { open: false } : {});
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).data, { status, opened: status === "already_registered" });
    if (status === "obsidian_running") assert.equal(changed, 0);
  }
  assert.equal(changed, 2);
  const grant = await http.issue("http.issue_session", "read_write", true);
  assert.ok("session_token" in grant);
  for (const chunk of ["", "2\r\n \t\r\n"]) {
    const socket = createConnection(Number(new URL(grant.origin).port), "127.0.0.1");
    socket.write([
      "POST " + path + " HTTP/1.1", "Host: " + grant.origin.slice(7), "Authorization: Bearer " + grant.session_token,
      "Transfer-Encoding: chunked", "Connection: close", "", chunk + "0", "", "",
    ].join("\r\n"));
    let raw = "";
    for await (const data of socket) raw += data;
    assert.match(raw, /^HTTP\/1.1 200/);
    assert.match(raw, /"status":"already_registered"/);
  }
  assert.deepEqual(calls, [true, false, true, true, true]);
});

test("read-only update check tolerates missing and untrusted release notes", async t => {
  const daemon = await startDaemonServer({ uiReleaseDir: await stageUi(home) });
  t.after(() => daemon.close());
  const { origin, session_token } = await requestHttp("http.issue_session", "read", 1);
  const read = client(origin, session_token);
  const platform = process.platform + "-" + process.arch;
  const sha256 = "a".repeat(64);
  function ref(name: string) {
    const format = name !== "ui" && process.platform === "win32" ? "zip" : "tar.gz";
    return { path: `blobs/${name}/aa/${sha256}.${format}`, sha256, format, size: 1 };
  }
  const fetchLocal = globalThis.fetch;
  let release_notes: unknown;
  t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
    if (url.startsWith(origin)) return fetchLocal(url, init);
    return Response.json({
      schema_version: 2, channel: "beta", version: "2.0", published_at: "2026-12-25", release_plan_id: "test",
      release_notes, components: {
        ui: { ...ref("ui"), ui_version: "2.0", ui_manifest_sha256: sha256 },
        platforms: { [platform]: { node: ref("node"), cli: ref("cli"), git: ref("git"), gui: { path: `blobs/gui/aa/${sha256}.zip`, sha256, format: "zip", size: 1, gui_version: "0.1.0-canary.191", release_notes: { summary: "桌面更新" } } } },
      },
    });
  });
  const notes = { summary: "本地服务更新" };
  for (const [raw, expected] of [[undefined, undefined], [notes, notes], [{ ...notes, url: "javascript:bad" }, notes], [42, undefined]]) {
    release_notes = raw;
    const response = await read("/v1/update/check");
    assert.equal(response.status, 200);
    const report = decodeUpdateCheck((await response.json()).data);
    assert.equal(report.available, "2.0");
    assert.deepEqual(report.releaseNotes, expected);
    assert.deepEqual(report.gui, { published: true, version: "0.1.0-canary.191", releaseNotes: { summary: "桌面更新" } });
  }
  assert.equal(decodeUpdateCheck({ version: "1", available: "1", channel: "beta", needsUpdate: false, outdatedSkills: [] }).gui, undefined);
});

test("passive update checks cache, back off, respect preference, deduplicate and do not touch browser idle TTL", async t => {
  let now = 10_000;
  let calls = 0;
  let failNext = false;
  const report: UpdateCheckReport = { version: "1.0.0", available: "1.1.0", channel: "beta", needsUpdate: true, outdatedSkills: [] };
  const http = new Loopback(new VaultEvents(), {
    health: () => ({ capabilities: ["update.passive_check"] }),
    outcome: () => null,
    async execute() { throw Error("unexpected exec"); },
  }, () => {}, undefined, {
    now: () => now,
    checkUpdates: async () => { calls++; await new Promise(resolve => setTimeout(resolve, 15)); if (failNext) throw Error("offline"); return report; },
  });
  t.after(async () => { http.drain(); await http.finish(); await writePreferences({ autoCheckUpdates: true }); });
  await writePreferences({ autoCheckUpdates: true });
  const ticket = await http.issue("http.issue_ticket", "read", true);
  assert.ok("ticket" in ticket);
  const exchanged = await fetch(ticket.origin + "/v1/auth/exchange", {
    method: "POST", headers: { Origin: ticket.origin, "Content-Type": "application/json" }, body: JSON.stringify({ ticket: ticket.ticket }),
  });
  const sessionToken = (await exchanged.json() as any).data.session_token as string;
  // v0.1.0-beta.3 rejects any fourth key, even when the current reader accepts it.
  const get = async () => {
    const response = await fetch(ticket.origin + "/v1/update/check?mode=passive", {
      headers: { Authorization: "Bearer " + sessionToken },
    });
    const { data } = await response.json() as { data: object };
    assert.deepEqual(Object.keys(data).sort(), ["checkedAt", "report", "status"]);
    return decodePassiveUpdateCheck(data);
  };
  const session = http["credentials"].sessions.get(sessionToken)!;
  const touched = session.lastActiveAt;
  const first = await Promise.all([get(), get()]);
  assert.equal(calls, 1);
  assert.deepEqual(first.map(data => data.status), ["checked", "checked"]);
  assert.equal(session.lastActiveAt, touched);
  now += 7_199_999;
  assert.equal((await get()).status, "cached");
  assert.equal(calls, 1);
  now += 2;
  assert.equal((await get()).status, "checked");
  assert.equal(calls, 2);
  failNext = true;
  now += 7_200_000;
  const offlinePassive = await get();
  assert.equal(offlinePassive.status, "error");
  assert.deepEqual(offlinePassive.report, report);
  assert.equal(calls, 3);
  const failedManual = await fetch(ticket.origin + "/v1/update/check", { headers: { Authorization: "Bearer " + sessionToken } });
  assert.equal(failedManual.status, 500);
  assert.deepEqual(await failedManual.json(), { ok: false, code: "EXEC_FAILED", error: "EXEC_FAILED" });
  assert.equal(calls, 4);
  now += 899_999;
  assert.equal((await get()).status, "backoff");
  assert.equal(calls, 4);
  await writePreferences({ autoCheckUpdates: false });
  assert.equal((await get()).status, "disabled");
  assert.equal(calls, 4);
  failNext = false;
  const forced = await fetch(ticket.origin + "/v1/update/check", { headers: { Authorization: "Bearer " + sessionToken } });
  assert.equal((await forced.json() as any).data.needsUpdate, true);
  assert.equal(calls, 5);
  assert.equal((await (await fetch(ticket.origin + "/v1/update/check?mode=passive&x=1", { headers: { Authorization: "Bearer " + sessionToken } })).json() as any).code, "BAD_REQUEST");
  assert.equal((await readPreferences()).autoCheckUpdates, false);
});

test("authenticated preferences are global, scoped and broadcast after commit", { timeout: 15000 }, async t => {
  const daemon = await startDaemonServer({ uiReleaseDir: await stageUi(home) });
  t.after(() => daemon.close());
  const { origin, session_token } = await requestHttp("http.issue_session", "read_write", 1);
  const write = client(origin, session_token);
  const read = client(origin, (await requestHttp("http.issue_session", "read", 1)).session_token);
  const path = "/v1/preferences";
  assert.equal((await client(origin)(path)).status, 401);
  assert.ok((await (await read("/v1/health")).json()).data.capabilities.includes("http.preferences.v1"));
  assert.ok((await (await read("/v1/health")).json()).data.capabilities.includes("diagnostics.open_logs"));
  assert.ok((await (await read("/v1/health")).json()).data.capabilities.includes("diagnostics.client_error"));
  assert.equal((await read(path, { theme: "dark" })).status, 403);
  for (const invalid of [{}, { autostart: true }, { theme: "bad" }, { preferredAiLauncher: "A!" }])
    assert.equal((await write(path, invalid)).status, 400);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const next = frames(await read("/v1/events", undefined, {}, controller.signal));
  await next("ready");
  const value = { theme: "dark", preferredAiLauncher: "codex", autoCheckUpdates: true };
  assert.deepEqual((await (await write(path, value)).json()).data, value);
  const event = await next("preferences.changed");
  assert.ok(event && !("vaultKey" in event));
  assert.deepEqual(event.payload, {});
  controller.abort();
  assert.deepEqual((await (await read(path)).json()).data, value);
  assert.deepEqual(decodeBootstrap((await (await read("/v1/bootstrap")).json()).data).preferences, value);
  const file = join(home, "preferences.json");
  await writeFile(file, Buffer.alloc(65537));
  try {
    assert.equal((await read(path)).status, 500);
    const partial = decodeBootstrap((await (await read("/v1/bootstrap")).json()).data);
    assert.ok(Array.isArray(partial.vaults));
    assert.ok(!("preferences" in partial));
  } finally {
    await rm(file);
  }
});

test("open logs requires a writable session, empty object and tracked fixed path", async t => {
  const calls: string[] = [];
  let tracked = false;
  let now = 0;
  const http = new Loopback(new VaultEvents(), {
    health: () => ({}),
    outcome: () => null,
    async execute() { throw Error("unexpected exec"); },
    async trackWrite(fn) {
      tracked = true;
      try { return await fn(); } finally { tracked = false; }
    },
    async openLogs(path) {
      assert.ok(tracked);
      calls.push(path);
    },
  }, () => {}, new StaticUi(resolveInstallIdentity(await stageUi(home))),
    { monotonicNow: () => now, browserIdleTtlMs: 100 });
  t.after(async () => { http.drain(); await http.finish(); });
  const session = async (scope: "read" | "read_write") => {
    const grant = await http.issue("http.issue_ticket", scope, true);
    assert.ok("ticket" in grant);
    const response = await client(grant.origin)("/v1/auth/exchange", { ticket: grant.ticket }, { origin: grant.origin });
    assert.equal(response.status, 200);
    return client(grant.origin, (await response.json()).data.session_token);
  };
  const path = "/v1/diagnostics/open-logs";
  const read = await session("read");
  const invalid = await session("read_write");
  const write = await session("read_write");
  now = 75;
  assert.equal((await read(path, {})).status, 403);
  assert.equal((await invalid(path, { path: "other" })).status, 400);
  assert.equal((await write(path, {})).status, 200);
  now = 125;
  assert.equal((await read("/v1/health")).status, 401);
  assert.equal((await invalid("/v1/health")).status, 401);
  assert.equal((await write("/v1/health")).status, 200);
  const link = join(home, "linked-data");
  await symlink(home, link, "junction");
  try {
    process.env.QBASE_DATA_HOME = link;
    assert.equal((await write(path, {})).status, 500);
  } finally {
    process.env.QBASE_DATA_HOME = home;
    await rm(link);
  }
  assert.deepEqual(calls, [join(home, "runtime", "logs")]);
});

test("ordinary HTTP and cleanup timer do not recheck UI; root entry revokes tampered sessions", async t => {
  const uiReleaseDir = await stageUi(home);
  const calls: string[] = [];
  const http = new Loopback(new VaultEvents(), {
    health: () => ({}), outcome: () => null, async execute() { throw Error("unexpected exec"); },
    async trackWrite(fn) { return await fn(); }, async openLogs(path) { calls.push(path); },
  }, () => {}, new StaticUi(resolveInstallIdentity(uiReleaseDir)), { cleanupIntervalMs: 25 });
  t.after(async () => { http.drain(); await http.finish(); });
  const grant = await http.issue("http.issue_session", "read_write", true);
  if (!("session_token" in grant) || typeof grant.session_token !== "string") throw new Error("Expected session grant");
  const sessionToken = grant.session_token as string;
  const origin = grant.origin;
  const write = client(origin, sessionToken);
  const response = await fetch(origin);
  const asset = (await response.text()).match(/\.([/]assets[/][a-f0-9]+\.js)/)![1]!;
  let checks = 0;
  const originalCheck = http.checkUi.bind(http);
  http.checkUi = () => { checks++; return originalCheck(); };
  assert.equal((await fetch(origin + "/v1/health")).status, 200);
  assert.equal((await fetch(origin + asset)).status, 200);
  assert.equal((await write("/v1/diagnostics/open-logs", {})).status, 200);
  assert.equal(checks, 0);
  const stream = frames(await write("/v1/events"));
  await stream("ready");
  await new Promise<void>(resolve => setTimeout(resolve, 80));
  assert.equal(checks, 0);
  const diskPath = join(uiReleaseDir, "ui", asset);
  const originalBytes = await readFile(diskPath);
  await writeFile(diskPath, "tampered immediately before write");
  const cachedAsset = await fetch(origin + asset);
  assert.equal(cachedAsset.status, 200);
  assert.deepEqual(Buffer.from(await cachedAsset.arrayBuffer()), originalBytes);
  await new Promise<void>(resolve => setTimeout(resolve, 80));
  assert.equal(checks, 0);
  assert.equal((await fetch(origin)).status, 409);
  await stream("end");
  assert.equal(calls.length, 1);
  assert.equal(checks, 1);
  assert.equal((await write("/v1/health")).status, 401);
});

test("tampered UI immediately rejects write-ticket exchange and preserves read-ticket exchange", async t => {
  const uiReleaseDir = await stageUi(home);
  const http = new Loopback(new VaultEvents(), {
    health: () => ({}), outcome: () => null, async execute() { throw Error("unexpected exec"); },
  }, () => {}, new StaticUi(resolveInstallIdentity(uiReleaseDir)), { cleanupIntervalMs: 60_000 });
  t.after(async () => { http.drain(); await http.finish(); });
  const writeTicket = await http.issue("http.issue_ticket", "read_write", true);
  const readTicket = await http.issue("http.issue_ticket", "read", true);
  if (!("ticket" in writeTicket) || !("ticket" in readTicket)) throw new Error("Expected ticket grants");
  const origin = writeTicket.origin;
  let checks = 0;
  const originalCheck = http.checkUi.bind(http);
  http.checkUi = () => { checks++; return originalCheck(); };
  const uiDir = join(uiReleaseDir, "ui");
  const html = await readFile(join(uiDir, "index.html"), "utf8");
  const asset = html.match(/\.([/]assets[/][a-f0-9]+\.js)/)![1]!;
  await writeFile(join(uiDir, asset), "tampered before ticket exchange");
  const exchange = (ticket: unknown) => client(origin)("/v1/auth/exchange", { ticket }, { origin });
  assert.equal((await exchange(writeTicket.ticket)).status, 401);
  assert.equal(checks, 1);
  assert.equal((await exchange(readTicket.ticket)).status, 200);
  assert.equal(checks, 1);
  assert.equal((await exchange(writeTicket.ticket)).status, 401);
});

test("client error reports stay authenticated, sanitized and rate limited", { timeout: 20000 }, async t => {
  let now = 0;
  let draining = false;
  const http = new Loopback(new VaultEvents(), {
    health: () => ({ draining }),
    outcome: () => null,
    async execute(): Promise<never> { throw Error("unexpected exec"); },
  }, () => {}, undefined, { monotonicNow: () => now, browserIdleTtlMs: 100 });
  t.after(async () => {
    http.drain();
    await http.finish();
  });
  let origin = "";
  const session = async () => {
    const grant = await http.issue("http.issue_ticket", "read", true);
    assert.ok("ticket" in grant);
    origin = grant.origin;
    const response = await client(grant.origin)("/v1/auth/exchange", { ticket: grant.ticket }, { origin: grant.origin });
    assert.equal(response.status, 200);
    return client(grant.origin, (await response.json()).data.session_token);
  };
  const path = "/v1/diagnostics/client-error";
  const first = await session();
  assert.equal((await client(origin)(path, {})).status, 401);
  assert.equal((await first(path)).status, 405);
  assert.equal((await first(path, {}, { "Content-Type": "text/plain" })).status, 415);
  for (const invalid of [
    {},
    { kind: "react_boundary" },
    { kind: "other", surface: "main" },
    { kind: "window_error", surface: "desktop" },
    { kind: "window_error", surface: "main", extra: "x" },
    { kind: "window_error", surface: "main", module: "Bad Module" },
    { kind: "window_error", surface: "main", name: "Type Error!" },
    { kind: "window_error", surface: "main", message: "字".repeat(241) },
    { kind: "window_error", surface: "main", location: "/Users/alice/qbase/assets/index.js:1:2" },
    { kind: "window_error", surface: "main", location: "index.js:0:0x" },
  ]) assert.equal((await first(path, invalid)).status, 400);
  const oversized = await first(path, { kind: "window_error", surface: "main", message: "a".repeat(17000) });
  assert.equal(oversized.status, 413);
  draining = true;
  assert.equal((await first(path, { kind: "window_error", surface: "main" })).status, 503);
  draining = false;
  assert.deepEqual(readDiagnosticLogs({ source: "ui" }), []);

  now = 50;
  const secret = "a".repeat(64);
  const accepted = await first(path, {
    kind: "react_boundary",
    surface: "browser",
    module: "overview",
    name: "TypeError",
    message:
      "读取 /Users/alice/Vault/secret note.md 与 私人日记.md 失败 fetch http://127.0.0.1:8080/assets/app.js?v=1#frag token=private " +
      secret,
    location: "index-DcBP4Odi.js:12:34",
  });
  assert.deepEqual((await accepted.json()).data, { accepted: true });
  const lines = readDiagnosticLogs({ source: "ui" });
  assert.equal(lines.length, 1);
  assert.match(
    lines[0]!,
    /ERROR \[ui\.react_boundary\] error surface=browser module=overview name=TypeError location=index-DcBP4Odi\.js:12:34 message=/,
  );
  assert.match(lines[0]!, /\[path\]/);
  // The spaced file name belongs to the path span; the bare Unicode name redacts on its own.
  assert.match(lines[0]!, /\[path\] 与 \[file\] 失败/);
  assert.doesNotMatch(lines[0]!, /alice|secret|note\.md|私人日记|日记\.md|private|a{64}|v=1|frag/);
  assert.match(lines[0]!, /redacted|\[redacted\]/);
  // A background error report never refreshes the browser idle timer.
  now = 120;
  assert.equal((await first("/v1/health")).status, 401);
  const second = await session();
  now = 170;
  assert.equal((await second("/v1/health")).status, 200);
  now = 250;
  assert.equal((await second("/v1/health")).status, 200);

  for (let i = 1; i < 30; i++) {
    const body = { kind: "window_error", surface: "main", name: "Error", message: "burst " + i };
    assert.deepEqual((await (await second(path, body)).json()).data, { accepted: true });
  }
  const written = readDiagnosticLogs({ source: "ui" }).length;
  const excess = await (await second(path, { kind: "window_error", surface: "main", message: "burst excess" })).json();
  assert.deepEqual(excess.data, { accepted: false });
  assert.equal(readDiagnosticLogs({ source: "ui" }).length, written);
});

test("version notice serializes authenticated updates and preserves unseen dimensions", async t => {
  const health = { daemon_version: "1.0.0", channel: "canary" };
  const http = new Loopback(new VaultEvents(), {
    health: () => health, outcome: () => null,
    async execute() { throw Error("unexpected exec"); },
  }, () => {}, new StaticUi(resolveInstallIdentity(await stageUi(home))));
  t.after(async () => { http.drain(); await http.finish(); });
  const path = "/v1/update/version-notice";
  const { runtimeDir } = await resolveRuntimePaths();
  await mkdir(runtimeDir, { recursive: true });
  const file = join(runtimeDir, "seen-versions.json");
  const session = async (scope: "read" | "read_write") => {
    const grant = await http.issue("http.issue_ticket", scope, true);
    assert.ok("ticket" in grant);
    assert.equal((await client(grant.origin)(path, {})).status, 401);
    const response = await client(grant.origin)("/v1/auth/exchange", { ticket: grant.ticket }, { origin: grant.origin });
    return client(grant.origin, (await response.json()).data.session_token);
  };
  const write = await session("read_write");
  const read = await session("read");
  assert.equal((await read(path, {})).status, 403);
  for (const bad of [{ serviceVersion: "2" }, ...[1, "", " ", "a\nb", "x".repeat(65)].map(guiVersion => ({ guiVersion }))]) {
    assert.equal((await write(path, bad)).status, 400);
  }
  await assert.rejects(readFile(file), { code: "ENOENT" });
  async function post(guiVersion?: string | null) {
    const response = await write(path, { guiVersion });
    assert.equal(response.status, 200);
    return decodeVersionNotice((await response.json()).data).notice;
  }
  assert.equal(await post(), null);
  assert.equal(await post(" 1.0.0 "), null);

  // Abort after persistence, before the handler can mark the notice delivered.
  const grant = await http.issue("http.issue_session", "read_write", true);
  assert.ok("session_token" in grant);
  const controller = new AbortController();
  health.daemon_version = "1.1.0";
  const aborted = await application(new Request(grant.origin + path, {
    method: "POST", body: "{}", signal: controller.signal,
    headers: { Authorization: "Bearer " + grant.session_token, "Content-Type": "application/json" },
  }), {
    credentials: http["credentials"], clientErrors: http["clientErrors"], events: http.events,
    health: () => health, outcome: () => null,
    async execute() { throw Error("unexpected exec"); },
    async trackWrite(run) {
      const result = await run();
      controller.abort();
      return result;
    },
  });
  assert.equal((await aborted.json()).data.notice.scope, "service");
  const recovery = await write(path, {});
  assert.equal((await recovery.json()).data.notice, null);
  assert.equal(recovery.headers.get("X-Qbase-Service-Notice"), null);

  health.daemon_version = "2.0.0";
  const notices = (await Promise.all([post("2.0.0"), post("2.0.0")])).filter(Boolean);
  assert.deepEqual(notices, [{ kind: "upgraded", scope: "all", serviceVersion: "2.0.0", guiVersion: "2.0.0",
    previousServiceVersion: "1.1.0", previousGuiVersion: "1.0.0", channel: "canary" }]);
  assert.equal((await write(path, {})).headers.get("X-Qbase-Service-Notice"), "delivered");
  health.daemon_version = "3.0.0";
  assert.equal((await post())?.scope, "service");
  assert.equal(await post(null), null);
  assert.equal(JSON.parse(await readFile(file, "utf8")).gui_version, "2.0.0");
  assert.equal((await post("3.0.0"))?.scope, "gui");
  health.channel = "beta";
  health.daemon_version = "1.0.0";
  assert.equal((await post("1.0.0"))?.kind, "switched");
  for (const bad of ["{", '{"schema_version":1,"service_version":"0.0.1","gui_version":5}']) {
    await writeFile(file, bad);
    assert.equal(await post(), null);
    assert.equal(JSON.parse(await readFile(file, "utf8")).service_version, "1.0.0");
  }
  await writeFile(file, "x".repeat(4097));
  assert.equal((await write(path, {})).ok, false);
  assert.equal((await readFile(file)).length, 4097);
  await rename(file, file + ".target");
  await writeFile(file + ".target", "untouched");
  await symlink(file + ".target", file);
  assert.equal((await write(path, {})).ok, false);
  assert.equal(await readFile(file + ".target", "utf8"), "untouched");
  await rm(file);

  const target = await mkdtemp(join(home, "redirect-"));
  const redirected = join(target, "seen-versions.json");
  await writeFile(redirected, "untouched");
  await rename(runtimeDir, runtimeDir + ".saved");
  try {
    await symlink(target, runtimeDir, "junction");
    assert.equal((await write(path, {})).ok, false);
    assert.equal(await readFile(redirected, "utf8"), "untouched");
  } finally {
    await rm(runtimeDir, { force: true });
    await rename(runtimeDir + ".saved", runtimeDir);
  }
});
