import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodeEvent, decodeReply } from "@qbase/core/daemon-protocol";
import { requestHttp, startDaemonServer } from "./daemon.js";
import { resolveRuntimePaths } from "./runtime-registry.js";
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

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createConnection } from "node:net";
import { chmod, mkdir, rename, symlink, writeFile } from "node:fs/promises";
import { runInit } from "./commands.js";
import {
  registerVault,
  resolveRegisteredVaultStrict,
  tryTouchVaultRegistry,
  unregisterVault,
} from "./runtime-registry.js";
import { getDaemonStatus, stopDaemon } from "./daemon.js";
import { checkSocketDirectory } from "./ipc-security.js";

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
