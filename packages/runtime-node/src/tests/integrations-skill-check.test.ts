import { skillChannel } from "../tests/skill-channel-fixture.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { decodeIntegrationsStatus, decodeSkillBatch, type IntegrationsStatus } from "@qbase/core/daemon-protocol";
import { setIntegrationsHooksForTest } from "../integrations/integrations.js";
import { ConnectorRegistry } from "../integrations/connectors/registry.js";
import { createSkillClientConnector } from "../integrations/connectors/skill-clients.js";
import { SkillUpdateCheck, type SkillUpdateReference } from "../integrations/skill-update-check.js";
import { Loopback } from "../http/loopback-http.js";
import { StaticUi } from "../http/static-ui.js";
import { stageUi } from "../http/ui-fixture.js";
import { resolveInstallIdentity } from "../distribution/install-identity.js";
import { skillUrl } from "../distribution/skill-files.js";
import { VaultEvents } from "../runtime/vault-events.js";

const bundledSkill = "---\nname: qbase-vault\nversion: 0.1.0-dev\n---\n\n本地内置版本\n";
const remoteSkill = "---\nname: qbase-vault\nversion: 0.1.0-dev\n---\n\n远端更新版本\n";
const sha = (content: string) => createHash("sha256").update(content).digest("hex");
const bundledSha = sha(bundledSkill);
const remoteSha = sha(remoteSkill);

async function startLoopback(releaseDir: string, now = Date.now) {
  let origin = "";
  const loopback = new Loopback(
    new VaultEvents(),
    {
      health: () => ({ instance_id: "test-inst", capabilities: [], draining: false, in_flight: 0 }),
      execute: async () => {
        throw Error("Unexpected command");
      },
      outcome: () => undefined,
      trackWrite: async (fn) => fn(),
    },
    (value) => {
      origin = value;
    },
    new StaticUi(resolveInstallIdentity(releaseDir)),
    { now },
  );
  const grant = (await loopback.issue("http.issue_session", "read_write", true)) as unknown as {
    session_token: string;
  };
  return {
    origin,
    token: grant.session_token,
    async close() {
      loopback.drain();
      await loopback.finish();
    },
  };
}

async function status(origin: string, token: string, query = "") {
  const res = await fetch(`${origin}/v1/integrations/status${query}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const reply = (await res.json()) as { ok: boolean; code?: string; error?: string; data?: unknown };
  return {
    status: res.status,
    reply,
    data: reply.ok ? decodeIntegrationsStatus(reply.data) : undefined,
  };
}

function clientStatus(data: IntegrationsStatus, target: string) {
  const client = data.clients.find((item) => item.target === target);
  assert.ok(client, `missing client ${target}`);
  return client;
}

test("integrations status only reaches the network for an explicit Skill update check", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qbase-skill-check-"));
  const homes = {
    codex: join(root, "codex"),
    claude: join(root, "claude"),
    agy: join(root, "missing-agy"),
    pi: join(root, "missing-pi"),
    dsh: join(root, "missing-dsh"),
    workbuddy: join(root, "missing-workbuddy"),
  };
  t.after(() => rm(root, { recursive: true, force: true }));

  for (const home of [homes.codex, homes.claude]) {
    await mkdir(join(home, "skills", "qbase-vault"), { recursive: true });
    await writeFile(join(home, "skills", "qbase-vault", "SKILL.md"), bundledSkill, "utf8");
  }

  let remoteFetches = 0;
  let failRemote = false;
  let now = Date.parse("2026-02-03T04:05:06.000Z");
  let remote: SkillUpdateReference = { version: "0.1.0-dev", sha256: remoteSha, checkedAt: "" };
  const skillUpdateCheck = new SkillUpdateCheck({ now: () => now });
  const realFetch = globalThis.fetch.bind(globalThis);
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url.startsWith("http://127.0.0.1:")) return realFetch(url, init);
    if (url.includes("/channels/v2/")) {
      remoteFetches++;
      return Response.json(failRemote ? {} : skillChannel());
    }
    assert.ok(url.endsWith("/manifest.json"));
    return Response.json({ schema_version: 1, skill: { name: "qbase-vault", url: skillUrl, ...remote } });
  });

  setIntegrationsHooksForTest({
    clientHomes: homes,
    expectedVersion: "0.1.0-dev",
    expectedSha256: bundledSha,
    skillUpdateCheck,
    installSkillFn: async (args) => {
      const target = args[1]!;
      await mkdir(join(homes[target as keyof typeof homes], "skills", "qbase-vault"), { recursive: true });
      await writeFile(join(homes[target as keyof typeof homes], "skills", "qbase-vault", "SKILL.md"), remoteSkill, "utf8");
      return "Installed";
    },
  });

  const server = await startLoopback(await stageUi(root), () => now);
  try {
    // 1. Plain load stays offline and reports the bundled Skill as current.
    const baseline = await status(server.origin, server.token);
    assert.equal(baseline.status, 200);
    assert.equal(remoteFetches, 0);
    assert.equal(baseline.data!.skillUpdateCheck, undefined);
    assert.equal(clientStatus(baseline.data!, "codex").outdated, false);
    assert.equal(clientStatus(baseline.data!, "claude").outdated, false);

    // 2. An explicit check flags content drift even though the version string matches.
    const checked = await status(server.origin, server.token, "?checkSkillUpdates=1");
    assert.equal(checked.status, 200);
    assert.equal(remoteFetches, 1);
    assert.deepEqual(checked.data!.skillUpdateCheck, {
      checkedAt: "2026-02-03T04:05:06.000Z",
      latestVersion: "0.1.0-dev",
      latestSha256: remoteSha,
    });
    assert.equal(clientStatus(checked.data!, "codex").outdated, true);
    assert.equal(clientStatus(checked.data!, "claude").outdated, true);
    assert.equal(clientStatus(checked.data!, "codex").expectedVersion, "0.1.0-dev");

    // 3. Updating one client keeps the cached reference: that client flips to current.
    const installed = await fetch(`${server.origin}/v1/integrations/skill/install`, {
      method: "POST",
      headers: { Authorization: `Bearer ${server.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ target: "codex" }),
    });
    assert.equal(installed.status, 200);
    const installedData = decodeIntegrationsStatus(((await installed.json()) as { data: unknown }).data);
    assert.equal(remoteFetches, 1);
    assert.equal(clientStatus(installedData, "codex").outdated, false);
    assert.equal(clientStatus(installedData, "claude").outdated, true);

    // 4. A plain refresh keeps using the retained reference: no network, same verdicts,
    //    even days later — it never degrades back to the bundled Skill copy.
    now += 7 * 24 * 60 * 60 * 1000;
    const refreshed = await status(server.origin, server.token);
    assert.equal(refreshed.status, 200);
    assert.equal(remoteFetches, 1);
    assert.equal(clientStatus(refreshed.data!, "codex").outdated, false);
    assert.equal(clientStatus(refreshed.data!, "claude").outdated, true);
    assert.deepEqual(refreshed.data!.skillUpdateCheck, {
      checkedAt: "2026-02-03T04:05:06.000Z",
      latestVersion: "0.1.0-dev",
      latestSha256: remoteSha,
    });

    // 5. A failing remote fetch surfaces a clean error and leaves offline reads intact.
    failRemote = true;
    const failed = await status(server.origin, server.token, "?checkSkillUpdates=true");
    assert.equal(failed.status, 500);
    assert.equal(failed.reply.code, "EXEC_FAILED");
    assert.match(failed.reply.error!, /无法从更新服务获取 Skill 版本信息/);
    const afterFailure = await status(server.origin, server.token);
    assert.equal(afterFailure.status, 200);
    assert.equal(remoteFetches, 2);
    assert.equal(clientStatus(afterFailure.data!, "codex").outdated, false);
    assert.equal(clientStatus(afterFailure.data!, "claude").outdated, true);

    // 6. Only the documented query values are accepted.
    const rejected = await status(server.origin, server.token, "?checkSkillUpdates=yes");
    assert.equal(rejected.status, 400);
    assert.equal(rejected.reply.code, "BAD_REQUEST");
    assert.equal(remoteFetches, 2);
  } finally {
    setIntegrationsHooksForTest(null);
    await server.close();
  }
});

test("installing a Skill published after the last check adopts the installed reference", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qbase-skill-publish-"));
  const previousDataHome = process.env.QBASE_DATA_HOME;
  process.env.QBASE_DATA_HOME = join(root, "data");
  t.after(async () => {
    if (previousDataHome === undefined) delete process.env.QBASE_DATA_HOME;
    else process.env.QBASE_DATA_HOME = previousDataHome;
    await rm(root, { recursive: true, force: true });
  });

  const codexHome = join(root, "codex");
  await mkdir(codexHome, { recursive: true });

  // The published Skill can change between a check and the click on 更新 Skill; the
  // installer must report whatever it actually wrote.
  const published = {
    version: "0.1.0-dev",
    bytes: "---\nname: qbase-vault\nversion: 0.1.0-dev\n---\n\n首次发布\n",
  };
  const realFetch = globalThis.fetch.bind(globalThis);
  const remoteFetches: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("http://127.0.0.1:")) return realFetch(input, init);
    remoteFetches.push(url);
    if (url.includes("/channels/v2/")) return Response.json(skillChannel());
    if (url.endsWith("/manifest.json")) {
      return new Response(JSON.stringify({
        schema_version: 1,
        skill: { name: "qbase-vault", version: published.version, url: skillUrl, sha256: sha(published.bytes) },
      }));
    }
    if (url === skillUrl) return new Response(published.bytes);
    throw new Error("Unexpected remote fetch: " + url);
  });

  const skillUpdateCheck = new SkillUpdateCheck();
  setIntegrationsHooksForTest({
    clientHomes: {
      codex: codexHome,
      claude: join(root, "missing-claude"),
      agy: join(root, "missing-agy"),
      pi: join(root, "missing-pi"),
      dsh: join(root, "missing-dsh"),
      workbuddy: join(root, "missing-wb"),
    },
    expectedVersion: null,
    expectedSha256: null,
    skillUpdateCheck,
  });

  const server = await startLoopback(await stageUi(root));
  const install = async () => {
    const res = await fetch(`${server.origin}/v1/integrations/skill/install`, {
      method: "POST",
      headers: { Authorization: `Bearer ${server.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ target: "codex" }),
    });
    assert.equal(res.status, 200);
    return decodeIntegrationsStatus(((await res.json()) as { data: unknown }).data);
  };
  try {
    // 1. First install writes the first published copy and adopts it.
    const first = await install();
    assert.equal(clientStatus(first, "codex").installedVersion, "0.1.0-dev");
    assert.equal(clientStatus(first, "codex").outdated, false);
    assert.equal(first.skillUpdateCheck!.latestSha256, sha(published.bytes));

    // 2. A second publication is discovered by an explicit check.
    published.version = "0.2.0";
    published.bytes = "---\nname: qbase-vault\nversion: 0.2.0\n---\n\n第二次发布\n";
    const secondSha = sha(published.bytes);
    const checked = await status(server.origin, server.token, "?checkSkillUpdates=1");
    assert.equal(checked.status, 200);
    assert.equal(clientStatus(checked.data!, "codex").outdated, true);
    assert.equal(checked.data!.skillUpdateCheck!.latestSha256, secondSha);

    // 3. A third copy ships before the user clicks 更新 Skill. The install must adopt it,
    //    not keep comparing the freshly written file against the older checkout.
    published.version = "0.3.0";
    published.bytes = "---\nname: qbase-vault\nversion: 0.3.0\n---\n\n第三次发布\n";
    const thirdSha = sha(published.bytes);
    const updated = await install();
    assert.equal(clientStatus(updated, "codex").installedVersion, "0.3.0");
    assert.equal(clientStatus(updated, "codex").outdated, false);
    assert.deepEqual(updated.skillUpdateCheck, {
      checkedAt: updated.skillUpdateCheck!.checkedAt,
      latestVersion: "0.3.0",
      latestSha256: thirdSha,
    });
    assert.notEqual(skillUpdateCheck.current()?.sha256, secondSha);

    // 4. Later offline reads keep the installed reference instead of reverting.
    const after = await status(server.origin, server.token);
    assert.equal(clientStatus(after.data!, "codex").outdated, false);
    assert.equal(after.data!.skillUpdateCheck!.latestSha256, thirdSha);
    assert.equal(remoteFetches.filter((url) => url.endsWith("/manifest.json")).length, 3);
  } finally {
    setIntegrationsHooksForTest(null);
    await server.close();
  }
});

test("passive and explicit checks share the channel and batch writes isolate local changes", async t => {
  const root = await mkdtemp(join(tmpdir(), "qbase-skill-batch-"));
  const env = process.env;
  process.env = { ...env, QBASE_DATA_HOME: join(root, "data") };
  delete process.env.QBASE_CHANNEL;
  const clientHomes = { codex: join(root, "codex"), claude: join(root, "claude"), pi: join(root, "pi") };
  for (const home of Object.values(clientHomes)) await mkdir(home);
  setIntegrationsHooksForTest({ clientHomes, skillUpdateCheck: new SkillUpdateCheck() });
  const server = await startLoopback(await stageUi(root));
  t.after(async () => {
    await server.close();
    setIntegrationsHooksForTest(null);
    process.env = env;
    await rm(root, { recursive: true, force: true });
  });
  const headers = { Authorization: "Bearer " + server.token, "Content-Type": "application/json" };
  const request = async (path: string, input?: object, code = 200) => {
    const response = await fetch(server.origin + "/v1/" + path, {
      headers, ...(input && { method: "POST", body: JSON.stringify(input) }),
    });
    const reply = await response.json() as any;
    assert.equal(response.status, code, JSON.stringify(reply));
    return reply.data;
  };
  const passive = () => request("update/check?mode=passive");
  const batch = "integrations/skills/update-all";
  const real = globalThis.fetch.bind(globalThis);
  let manifests = 0, packages = 0;
  let blocked = false;
  let bytes = bundledSkill;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url.startsWith(server.origin)) return real(url, init);
    if (url.includes("/channels/v2/")) {
      manifests++;
      const hash = "a".repeat(64);
      return Response.json(skillChannel(blocked ? {
        name: "qbase-vault", protocol: "qbase/v0", skill_version: "0.1.0-beta.9", min_cli_version: "0.1.0-beta.8",
        path: "blobs/skill/aa/" + hash + ".tar.gz", size: 1, format: "tar.gz", sha256: hash, entry_sha256: hash,
        manifest_sha256: hash, summary: "改进快照说明。",
      } : undefined));
    }
    if (url.endsWith("/manifest.json")) return Response.json({
      schema_version: 1, skill: { name: "qbase-vault", version: "0.1.0-dev", url: skillUrl, sha256: sha(bytes) },
    });
    assert.equal(url, skillUrl);
    packages++;
    return new Response(bytes);
  });
  const { writePreferences } = await import("../vault/preferences.js");
  await writePreferences({ autoCheckUpdates: false });
  assert.equal((await passive()).status, "disabled");
  await request("integrations/status");
  assert.equal(manifests, 0);
  await writePreferences({ autoCheckUpdates: true });
  for (const target of Object.keys(clientHomes)) await request("integrations/skill/install", { target });
  bytes = remoteSkill;
  manifests = packages = 0;
  const [result, checked] = await Promise.all([passive(), request("integrations/status?checkSkillUpdates=1")]);
  assert.deepEqual(Object.keys(result).sort(), ["checkedAt", "report", "status"]);
  assert.deepEqual(checked.skillUpdate, result.report.skillUpdate);
  assert.equal(checked.skillUpdate.outdatedClients.length, 3);
  assert.equal(manifests, 1);
  await request("integrations/skill/install", { target: "pi" });
  const cached = await passive();
  assert.equal(cached.status, "cached");
  assert.deepEqual(cached.report.outdatedSkills, ["codex", "claude"]);
  assert.deepEqual(cached.report.skillUpdate.outdatedClients, ["codex", "claude"]);
  await request("integrations/skill/uninstall", { target: "codex" });
  assert.deepEqual((await passive()).report.outdatedSkills, ["claude"]);
  bytes += "new";
  await request("integrations/skill/install", { target: "codex" });
  bytes += "latest";
  const file = join(clientHomes.claude, "skills", "qbase-vault", "SKILL.md");
  await writeFile(file, "mine");
  packages = 0;
  await request(batch, { target: "codex" }, 400);
  const updated = await request(batch, {});
  assert.equal(packages, 1);
  assert.deepEqual(updated.results.filter((r: any) => r.status === "updated").map((r: any) => r.target), ["codex", "pi"]);
  assert.equal(updated.results.find((r: any) => r.target === "claude").status, "skipped");
  assert.equal(await readFile(file, "utf8"), "mine");
  assert.deepEqual((await passive()).report.skillUpdate.outdatedClients, []);
  blocked = true;
  const manual = await request("update/check");
  assert.equal(manual.skillUpdate.status, "requires_cli_update");
  assert.equal(manual.skillUpdate.summary, "改进快照说明。");
  assert.equal((await passive()).report.skillUpdate.status, "requires_cli_update");
  await request(batch, {}, 409);
  assert.equal(packages, 1);
});

test("unknown Skill probes stay unavailable across checks and batch results", async t => {
  const root = await mkdtemp(join(tmpdir(), "qbase-skill-unknown-"));
  const env = process.env;
  process.env = { ...env, QBASE_DATA_HOME: join(root, "data") };
  delete process.env.QBASE_CHANNEL;
  const registry = new ConnectorRegistry();
  registry.register({
    ...createSkillClientConnector("claude"),
    async probeDetailed() { throw Error("unreadable"); },
  });
  registry.register({
    ...createSkillClientConnector("pi"),
    probeDetailed: () => new Promise(() => {}),
  });
  const dsh = createSkillClientConnector("dsh");
  registry.register({
    ...dsh,
    async probeDetailed(ctx) {
      const result = await dsh.probeDetailed!(ctx);
      return { ...result, status: { ...result.status, state: "unknown" } };
    },
  });
  const server = await startLoopback(await stageUi(root));
  t.after(async () => {
    await server.close();
    setIntegrationsHooksForTest(null);
    process.env = env;
    await rm(root, { recursive: true, force: true });
  });
  setIntegrationsHooksForTest({ registry, clientHomes: {}, probeTimeoutMs: 20, skillUpdateCheck: new SkillUpdateCheck() });
  const realFetch = globalThis.fetch.bind(globalThis);
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url.startsWith(server.origin)) return realFetch(url, init);
    if (url.includes("/channels/v2/")) return Response.json(skillChannel());
    assert.ok(url.endsWith("/manifest.json"));
    return Response.json({ schema_version: 1, skill: { name: "qbase-vault", version: "0.1.0-dev", url: skillUrl, sha256: remoteSha } });
  });
  const { data } = await status(server.origin, server.token, "?checkSkillUpdates=1");
  assert.equal(data?.skillUpdateCheck?.latestSha256, remoteSha);
  assert.match(data.connectors?.find(c => c.id === "pi")?.detail ?? "", /timed out/i);
  const failed = ["claude", "pi", "dsh"];
  for (const target of failed) {
    assert.equal(clientStatus(data, target).skillOwnership, "unavailable");
    assert.equal(data.skillUpdate?.clients.find(c => c.target === target)?.status, "unavailable");
  }
  assert.equal(data.skillUpdate?.status, "unavailable");
  assert.deepEqual(data.skillUpdate.outdatedClients, []);
  const response = await fetch(server.origin + "/v1/integrations/skills/update-all", {
    method: "POST", headers: { Authorization: "Bearer " + server.token, "Content-Type": "application/json" }, body: "{}",
  });
  assert.equal(response.status, 200);
  const { results, integrations } = decodeSkillBatch((await response.json() as { data: unknown }).data);
  assert.equal(integrations.skillUpdate?.status, "unavailable");
  for (const target of failed) assert.deepEqual(results.find(r => r.target === target),
    { target, status: "skipped", reason: "无法确认安装状态" });
});
