import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { decodeIntegrationsStatus, type IntegrationsStatus } from "@qbase/core/daemon-protocol";
import { setIntegrationsHooksForTest } from "../integrations/integrations.js";
import { SkillUpdateCheck, type SkillUpdateReference } from "../integrations/skill-update-check.js";
import { Loopback } from "../http/loopback-http.js";
import { StaticUi } from "../http/static-ui.js";
import { stageUi } from "../http/ui-fixture.js";
import { resolveInstallIdentity } from "../distribution/install-identity.js";
import { VaultEvents } from "../runtime/vault-events.js";

const bundledSkill = "---\nname: qbase-vault\nversion: 0.1.0-dev\n---\n\n本地内置版本\n";
const remoteSkill = "---\nname: qbase-vault\nversion: 0.1.0-dev\n---\n\n远端更新版本\n";
const sha = (content: string) => createHash("sha256").update(content).digest("hex");
const bundledSha = sha(bundledSkill);
const remoteSha = sha(remoteSkill);

async function startLoopback(releaseDir: string) {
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
  const skillUpdateCheck = new SkillUpdateCheck({
    now: () => now,
    fetchReference: async () => {
      remoteFetches++;
      if (failRemote) throw new Error("offline");
      return { version: remote.version, sha256: remote.sha256 };
    },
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

  const server = await startLoopback(await stageUi(root));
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
