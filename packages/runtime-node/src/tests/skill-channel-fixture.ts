export function skillChannel(skill?: unknown, channel = "beta") {
  const sha256 = "a".repeat(64);
  const ref = (part: string, format = "tar.gz") => ({
    path: `blobs/${part}/aa/${sha256}.${format}`, format, size: 1, sha256,
  });
  const format = process.platform === "win32" ? "zip" : "tar.gz";
  return {
    schema_version: 2, channel, version: "0.1.0-beta.5", published_at: "2026-01-01", release_plan_id: "test",
    components: {
      skill, ui: { ...ref("ui"), ui_version: "1", ui_manifest_sha256: sha256 },
      platforms: { [`${process.platform}-${process.arch}`]: {
        node: ref("node", format), git: ref("git", format), cli: ref("cli", format),
        gui: { ...ref("gui", "zip"), gui_version: "1.0.0" },
      } },
    },
  };
}
