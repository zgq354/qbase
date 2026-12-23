import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { probe } from "./probe.js";

test("probe sends HTTP revision and stops on event stream upgrade refusal", async () => {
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
        return Response.json({ ok: false, code: "UPGRADE_REQUIRED", error: "upgrade" }, { status: 409 });
      }
      return Response.json({ data: path === "/v1/vaults" ? [] : { instance_id: "same" } });
    },
  });
  assert.deepEqual(requests, [["/v1/health", "1"], ["/v1/vaults", "1"], ["/v1/events", "1"]]);
  assert.equal(timers, 0);
  assert.match(status.textContent, /更新并重启/);
});
