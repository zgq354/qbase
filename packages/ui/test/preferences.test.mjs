import test from "node:test";
import assert from "node:assert/strict";
import { connectPreferences } from "../src/data/preferences.ts";
import { createDaemonQueryClient, invalidateForDaemonEvent, refreshPreferences } from "../src/data/queries.ts";
import { createPreviewPreferences } from "../preview/mocks/preferences.ts";
import { createMockClient } from "../preview/mocks/mock-client.ts";
import { DEFAULT_PREVIEW_CONFIG } from "../preview/config.ts";

test("delayed reads, focus and SSE cannot overwrite queued optimistic changes", async t => {
  const cache = createDaemonQueryClient();
  const initial = { theme: "light", preferredAiLauncher: null, autoCheckUpdates: true };
  let stored = initial;
  const reads = [];
  const writes = [];
  const applied = [];
  const client = {
    initialHealth: { capabilities: ["http.preferences.v1"] },
    scope: "read_write",
    isActive: () => true,
    preferences: async (signal, patch) => {
      const result = Promise.withResolvers();
      if (!patch) {
        reads.push({ ...result, signal });
        return result.promise;
      }
      writes.push({ ...result, patch });
      await result.promise;
      return stored = { ...stored, ...patch };
    },
  };
  const sync = connectPreferences(client, cache, initial, data => applied.push(data), assert.fail);
  t.after(() => { sync.close(); cache.clear(); });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const first = sync.save({ theme: "dark" });
  const last = sync.save({ preferredAiLauncher: "codex" });
  await flush();
  assert.ok(reads[0].signal.aborted);
  reads[0].resolve(initial);
  assert.equal(writes.length, 1);
  refreshPreferences(cache);
  reads.at(-1).resolve(initial);
  await flush();
  writes[0].resolve();
  await first;
  await flush();
  assert.equal(writes.length, 2);
  invalidateForDaemonEvent(cache, { type: "preferences.changed", payload: {} }, "");
  const stale = reads.at(-1);
  assert.deepEqual(applied, []);
  writes[1].resolve();
  await last;
  const expected = { theme: "dark", preferredAiLauncher: "codex", autoCheckUpdates: true };
  assert.deepEqual(applied, [expected]);
  assert.notEqual(reads.at(-1), stale);
  reads.at(-1).resolve(expected);
  stale.resolve(initial);
  await flush();
  assert.deepEqual(applied.at(-1), expected);
});

test("toolbar and mock API share preferences only within the same workbench", { timeout: 3000 }, async t => {
  const preferences = createPreviewPreferences("light");
  const config = DEFAULT_PREVIEW_CONFIG;
  const main = createMockClient({ config, preferences });
  const settings = createMockClient({ config: { ...config, surface: "settings" }, preferences });
  const other = createMockClient({ config });
  const controller = new AbortController();
  const { signal } = controller;
  const changed = Promise.withResolvers();
  let otherChanges = 0;
  const watching = [
    main.events("", signal, e => { if (e.type === "preferences.changed") changed.resolve(); }, assert.fail),
    other.events("", signal, e => { if (e.type === "preferences.changed") otherChanges++; }, assert.fail),
  ];
  t.after(async () => { controller.abort(); await Promise.all(watching); });
  preferences.update({ theme: "dark" });
  await changed.promise;
  assert.equal((await main.readBootstrap()).preferences.theme, "dark");
  await settings.preferences(signal, { preferredAiLauncher: "codex" });
  assert.deepEqual(await main.preferences(signal), { theme: "dark", preferredAiLauncher: "codex", autoCheckUpdates: true });
  await settings.preferences(signal, { autoCheckUpdates: false });
  assert.equal((await main.preferences(signal)).autoCheckUpdates, false);
  for (const bad of [{}, { autostart: true }, { theme: "blue" }, { preferredAiLauncher: 42 }, { autoCheckUpdates: "false" }])
    await assert.rejects(settings.preferences(signal, bad));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(otherChanges, 0);
  assert.deepEqual(await other.preferences(signal), { theme: "light", preferredAiLauncher: null, autoCheckUpdates: true });
});
