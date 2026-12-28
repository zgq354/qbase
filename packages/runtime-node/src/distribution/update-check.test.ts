import assert from "node:assert/strict";
import test from "node:test";
import { planUpdate, route, supportedManagedPlatform } from "./update-check.js";
import { distributionBase } from "./distribution-io.js";

test("a hanging optional Skill check is aborted once without losing release data", { timeout: 10000 }, async t => {
  const platform = supportedManagedPlatform();
  const sha = "a".repeat(64);
  const ref = (module: string, format: string) => ({
    sha256: sha, path: `blobs/${module}/${sha.slice(0, 2)}/${sha}.${format}`, format, size: 1,
  });
  const format = platform === "win32-x64" ? "zip" : "tar.gz";
  const manifest = {
    schema_version: 2, channel: "preview", version: "0.1.0-beta.1", release_plan_id: "plan-beta1",
    published_at: "2026-12-28T00:00:00Z", release_notes: { summary: "主版本说明" },
    components: {
      ui: { ...ref("ui", "tar.gz"), ui_version: "ui-beta1", ui_manifest_sha256: sha },
      platforms: { [platform]: {
        node: ref("node", format), git: ref("git", format), cli: ref("cli", format),
        gui: { ...ref("gui", "zip"), gui_version: "gui-beta1", release_notes: { summary: "桌面版本说明" } },
      } },
    },
  };
  let skillRequests = 0;
  let aborted = false;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === `${distributionBase}/channels/v2/preview.json`) return new Response(JSON.stringify(manifest));
    skillRequests++;
    return await new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) throw new Error("Skill request must carry AbortSignal");
      signal.addEventListener("abort", () => {
        aborted = true;
        reject(signal.reason);
      }, { once: true });
    });
  });
  const started = Date.now();
  const result = await planUpdate("/qbase-update-check-test-no-install", route("preview"));
  assert.ok(Date.now() - started < 7000);
  assert.equal(skillRequests, 1);
  assert.equal(aborted, true);
  assert.equal(result.report.available, "0.1.0-beta.1");
  assert.equal(result.report.gui?.published && result.report.gui.version, "gui-beta1");
  assert.equal(result.report.releaseNotes?.summary, "主版本说明");
  assert.equal(result.report.components.skill, "unavailable");
});
