import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { probe } from "./probe.js";

async function runProbe(revisions: Record<string, unknown> = {}) {
  const html = await probe("same").text();
  const status = { textContent: "" };
  const requests: [string, string][] = [];
  let timers = 0;
  await runInNewContext(html.split(/<script[^>]*>/)[1]!.split("</script>")[0]!, {
    URLSearchParams, AbortController, TextDecoder,
    location: { hash: "" }, history: { replaceState() {} },
    window: { qbaseSession: "session", addEventListener() {} },
    document: { querySelector: () => status },
    setTimeout(resolve: () => void) { timers++; resolve(); },
    async fetch(path: string, { headers }: { headers?: Record<string, string> }) {
      if (headers?.Authorization) requests.push([path, headers["X-Qbase-Api-Rev"]!]);
      if (path === "/v1/events") {
        return Response.json({ ok: false, code: "UPGRADE_REQUIRED", error: "Client API revision is too old", target: "ui", min_ui_rev: 2 }, { status: 409 });
      }
      return Response.json({ data: path === "/v1/vaults" ? [] : { instance_id: "same", ...(headers?.Authorization && revisions) } });
    },
  });
  return { requests, timers, status };
}

test("probe rejects invalid authenticated revisions before listing or subscribing", async () => {
  for (const key of ["api_rev", "min_ui_rev"]) {
    for (const value of [0, -1, 1.5, 4294967296, "1", null]) {
      const { requests, status } = await runProbe({ [key]: value });
      assert.deepEqual(requests, [["/v1/health", "1"]]);
      assert.match(status.textContent, /连接失效/);
    }
  }
  const contradictory = await runProbe({ api_rev: 1, min_ui_rev: 2 });
  assert.match(contradictory.status.textContent, /连接失效/);
  assert.deepEqual(contradictory.requests, [["/v1/health", "1"]]);
  const newer = await runProbe({ api_rev: 0xffffffff, min_ui_rev: 2 });
  assert.match(newer.status.textContent, /更新并重启/);
  assert.deepEqual(newer.requests, [["/v1/health", "1"]]);
});

test("probe sends HTTP revision and stops on event stream upgrade refusal", async () => {
  const { requests, timers, status } = await runProbe({ api_rev: 1, min_ui_rev: 1 });
  assert.deepEqual(requests, [["/v1/health", "1"], ["/v1/vaults", "1"], ["/v1/events", "1"]]);
  assert.equal(timers, 0);
  assert.match(status.textContent, /更新并重启/);
});
