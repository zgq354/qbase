import test from "node:test";
import assert from "node:assert/strict";
import { decodeBootstrap } from "@qbase/core/daemon-protocol";
import { hydrateBootstrap } from "../src/data/bootstrap.ts";
import { createDaemonQueryClient, prefetchSectionQueries, qbaseKeys } from "../src/data/queries.ts";
import { DEFAULT_PREVIEW_CONFIG } from "../preview/config.ts";
import { createMockClient } from "../preview/mocks/mock-client.ts";

const fixture = (scenario) => createMockClient({
  config: { ...DEFAULT_PREVIEW_CONFIG, host: "desktop", scenario },
});

test("bootstrap v1 validates every present optional field and ignores future additions", async () => {
  const data = await fixture("active-workspace").readBootstrap();
  assert.deepEqual(decodeBootstrap({ ...data, future: true }), data);
  for (const patch of [{ bootstrap_version: 2 }, { vaults: [{}] }, { activeVaultKey: "bad" },
    { preferences: { theme: "blue" } }, { activeVault: null }, { integrations: {} }, { onboardingContext: {} }]) {
    assert.throws(() => decodeBootstrap({ ...data, ...patch }));
  }
  for (const field of ["status", "summary", "snapshots", "backups"]) {
    assert.throws(() => decodeBootstrap({ ...data, activeVault: { [field]: {} } }));
  }
});

for (const scenario of ["active-workspace", "zero-vault"]) {
  test("one bootstrap fills all first screen queries for " + scenario, async (t) => {
    const cache = createDaemonQueryClient();
    t.after(() => cache.clear());
    const client = fixture(scenario);
    const empty = scenario === "zero-vault";
    assert.equal(client.shellHint, empty ? "welcome" : "workspace");
    const read = client.readBootstrap;
    let calls = 0;
    let result;
    client.readBootstrap = async (...args) => {
      calls++;
      return result = await read(...args);
    };
    client.read = () => { calls++; throw Error("unexpected individual request"); };
    await hydrateBootstrap(cache, client, client.initialHealth, "", t.signal);
    const key = result.activeVaultKey;
    await prefetchSectionQueries(cache, client, key ?? "", empty ? "onboarding" : "overview");
    assert.equal(calls, 1);
  assert.deepEqual(cache.getQueryData(qbaseKeys.preferences), { theme: "light", preferredAiLauncher: null, autoCheckUpdates: true });
    assert.deepEqual(cache.getQueryData(qbaseKeys.vaults), result.vaults);
    assert.ok(cache.getQueryData(qbaseKeys.integrationsStatus));
    if (empty) assert.ok(cache.getQueryData(qbaseKeys.onboardingContext));
    else for (const field of ["summary", "status", "snapshots", "backups"]) {
      assert.deepEqual(cache.getQueryData(qbaseKeys[field](key)), result.activeVault[field]);
    }
  });
}

test("legacy, 404, transient and incompatible payloads fall back without hiding upgrade refusal", async (t) => {
  const cache = createDaemonQueryClient();
  t.after(() => cache.clear());
  const { initialHealth } = fixture("zero-vault");
  let calls = 0;
  const run = (readBootstrap, health = initialHealth) =>
    hydrateBootstrap(cache, { readBootstrap }, health, "", t.signal);
  await run(() => { calls++; }, {});
  assert.equal(calls, 0);
  for (const reason of ["NOT_FOUND", "timeout"]) await run(() => { throw Error(reason); });
  await run(() => decodeBootstrap({ bootstrap_version: 2, vaults: [] }));
  assert.equal(cache.getQueryData(qbaseKeys.vaults), undefined);
  await assert.rejects(run(() => { throw Error("UPGRADE_REQUIRED"); }), /UPGRADE_REQUIRED/);
  const previous = { clients: [] };
  cache.setQueryData(qbaseKeys.integrationsStatus, previous);
  await run(() => ({ bootstrap_version: 1, vaults: [] }));
  assert.equal(cache.getQueryData(qbaseKeys.integrationsStatus), previous);
});
