import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { download, DownloadHttpError, MissingManifest } from "./distribution-io.js";

const url = "https://dl-qbase.zgq.me/channels/v2/preview.json";
const fastRetry = [1, 1];

function socketHangUp() {
  return new TypeError("fetch failed", {
    cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
  });
}

function countFetch(t: test.TestContext, reply: (call: number) => Promise<Response>) {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => reply(++calls));
  return () => calls;
}

function withDataHome(t: test.TestContext) {
  const previous = process.env.QBASE_DATA_HOME;
  const home = mkdtempSync(join(tmpdir(), "qbase-download-"));
  process.env.QBASE_DATA_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.QBASE_DATA_HOME;
    else process.env.QBASE_DATA_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  return join(home, "runtime", "logs", "daemon.log");
}

test("download recovers from a transient socket failure on the second attempt", async t => {
  withDataHome(t);
  const calls = countFetch(t, async call => call === 1 ? Promise.reject(socketHangUp()) : Promise.resolve(new Response("body")));
  assert.equal((await download(url, 2 ** 10, 1000, fastRetry)).toString(), "body");
  assert.equal(calls(), 2);
});

test("download retries idempotent GET on 429, 502, 503 and 504 only", async t => {
  for (const status of [429, 502, 503, 504]) {
    await t.test(String(status), async t => {
      withDataHome(t);
      const calls = countFetch(t, async call =>
        call === 1 ? Promise.resolve(new Response("retry", { status })) : Promise.resolve(new Response("body")));
      assert.equal((await download(url, 2 ** 10, 1000, fastRetry)).toString(), "body");
      assert.equal(calls(), 2);
    });
  }
});

test("download never retries 404, other 4xx, 500, redirects or oversized bodies", async t => {
  await t.test("404", async t => {
    const calls = countFetch(t, async () => Promise.resolve(new Response(null, { status: 404 })));
    await assert.rejects(download(url, 2 ** 10, 1000, fastRetry), (error: unknown) => {
      assert.ok(error instanceof MissingManifest);
      assert.ok(error instanceof DownloadHttpError);
      assert.equal(error.status, 404);
      return /HTTP 404/.test(error.message);
    });
    assert.equal(calls(), 1);
  });
  await t.test("403", async t => {
    const calls = countFetch(t, async () => Promise.resolve(new Response("denied", { status: 403 })));
    await assert.rejects(download(url, 2 ** 10, 1000, fastRetry), (error: unknown) => {
      assert.ok(error instanceof DownloadHttpError);
      assert.equal(error.status, 403);
      return true;
    });
    assert.equal(calls(), 1);
  });
  await t.test("500", async t => {
    const calls = countFetch(t, async () => Promise.resolve(new Response("boom", { status: 500 })));
    await assert.rejects(download(url, 2 ** 10, 1000, fastRetry), (error: unknown) => {
      assert.ok(error instanceof DownloadHttpError);
      assert.equal(error.status, 500);
      return true;
    });
    assert.equal(calls(), 1);
  });
  await t.test("redirect", async t => {
    const calls = countFetch(t, async () => Promise.reject(
      new TypeError("fetch failed", { cause: new Error("unexpected redirect") })));
    await assert.rejects(download(url, 2 ** 10, 1000, fastRetry), /fetch failed/);
    assert.equal(calls(), 1);
  });
  await t.test("size", async t => {
    const calls = countFetch(t, async () => Promise.resolve(new Response("0123456789")));
    await assert.rejects(download(url, 4, 1000, fastRetry), /Unexpected download size/);
    assert.equal(calls(), 1);
  });
});

test("download exhausts bounded retries and logs sanitized attempt codes", async t => {
  const log = withDataHome(t);
  const calls = countFetch(t, async () => Promise.reject(socketHangUp()));
  await assert.rejects(download(url, 2 ** 10, 1000, fastRetry), /fetch failed/);
  assert.equal(calls(), 3);
  const records = readFileSync(log, "utf8").trimEnd().split("\n");
  assert.equal(records.length, 2);
  assert.match(records[0]!, /WARN \[daemon\.update\] download_retry attempt=1 code=NETWORK_ERROR$/);
  assert.match(records[1]!, /WARN \[daemon\.update\] download_retry attempt=2 code=NETWORK_ERROR$/);
  for (const record of records) assert.doesNotMatch(record, /dl-qbase|preview\.json|socket hang up|ECONNRESET/);
});
