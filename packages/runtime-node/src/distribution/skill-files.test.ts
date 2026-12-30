import { skillChannel } from "../tests/skill-channel-fixture.js";
import assert from "node:assert/strict";
import test from "node:test";
import { fetchRemoteSkillReference, skillDigest, skillUrl } from "./skill-files.js";

const sha256 = "ab633871a3b6f37433ce58300dd2cbfd178be70e4b6801bd45f596f9a873371e";

function manifest(skill: Record<string, unknown>) {
  return { schema_version: 1, skill: { name: "qbase-vault", url: skillUrl, sha256, ...skill } };
}

function mockManifest(t: test.TestContext, body: unknown) {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("/channels/v2/")) return Response.json(skillChannel());
    requests++;
    return new Response(JSON.stringify(body));
  });
  return () => requests;
}

test("fetchRemoteSkillReference reads the published version and checksum", async (t) => {
  const requests = mockManifest(t, manifest({ version: " 0.2.0 " }));
  assert.deepEqual(await fetchRemoteSkillReference(), { version: "0.2.0", sha256 });
  assert.equal(await skillDigest(), sha256);
  assert.equal(requests(), 2);
});

test("fetchRemoteSkillReference reports a missing or blank version as null", async (t) => {
  for (const body of [
    manifest({}),
    manifest({ version: null }),
    manifest({ version: "   " }),
    manifest({ version: 2 }),
  ]) {
    mockManifest(t, body);
    const reference = await fetchRemoteSkillReference();
    assert.equal(reference.version, null);
    assert.equal(reference.sha256, sha256);
  }
});

test("fetchRemoteSkillReference rejects manifests that do not describe the qbase Skill", async (t) => {
  const invalid = [
    { schema_version: 2, skill: { name: "qbase-vault", url: skillUrl, sha256 } },
    manifest({ name: "other-skill" }),
    manifest({ url: "https://example.com/SKILL.md" }),
    manifest({ sha256: "not-a-checksum" }),
    manifest({ sha256: sha256.toUpperCase() }),
    {},
  ];
  for (const body of invalid) {
    mockManifest(t, body);
    await assert.rejects(fetchRemoteSkillReference(), /manifest|SHA-256/, JSON.stringify(body));
  }
});
