import { reference, sha256 } from "../ui.mjs";
import fixture from "./e608a4c.json" with {type:"json"};

export function legacyStore() {
  const objects = new Map();
  const v1 = {...fixture, channel: "beta", version: "0.1.0-beta.e608a4c"};
  for (const key of Object.keys(v1).filter(key=>key.includes("-"))) {
    const bytes = Buffer.from(key);
    v1[key] = sha256(bytes);
    const part = key.split("-").at(-1);
    objects.set(`blobs/${part}/${v1[key].slice(0,2)}/${v1[key]}${key.startsWith("win")?".zip":".tar.gz"}`,bytes);
  }
  const one = "channels/v2/beta.json";
  const uiBytes = Buffer.from("fixture ui archive");
  const ui = { ...reference("ui", uiBytes, "tar.gz"), ui_manifest_sha256: "a".repeat(64), ui_version: "fixture" };
  objects.set(ui.path, uiBytes);
  const platforms = {};
  for (const platform of ["linux-x64", "darwin-arm64", "win32-x64"]) {
    platforms[platform] = {};
    for (const part of ["node", "git", "cli"]) {
      const format = platform === "win32-x64" ? "zip" : "tar.gz";
      const hash = v1[`${platform}-${part}`];
      platforms[platform][part] = { path: `blobs/${part}/${hash.slice(0,2)}/${hash}.${format}`, sha256: hash, size: objects.get(`blobs/${part}/${hash.slice(0,2)}/${hash}.${format}`).length, format };
    }
  }
  const id = "fixture-plan";
  platforms["win32-x64"].portable = { path: "objects/retired-portable.zip", format: "zip" };
  const v2 = { schema_version: 2, release_plan_id: id, channel: "beta", version: v1.version, published_at: "2026-01-01T00:00:00.000Z", components: { ui, platforms } };
  objects.set(one, Buffer.from(JSON.stringify(v2)));
  objects.set(`channels/history/beta/${id}.json`, Buffer.from(JSON.stringify({ release_plan_id: id, v1: { ignored: true }, v2 })));
  return { objects, v1, one };
}

export function skillPackage(n = 1, channel = "beta") {
  const bytes = Buffer.from("skill-" + n);
  const version = i => "0.1.0" + (channel === "stable" ? "" : `-${channel}.${i}`);
  return { bytes, ref: {
    ...reference("skill", bytes, "tar.gz"), name: "qbase-vault", protocol: "qbase/v0",
    skill_version: version(n), min_cli_version: version(1),
    manifest_sha256: sha256("manifest"), entry_sha256: sha256("entry"),
  } };
}
