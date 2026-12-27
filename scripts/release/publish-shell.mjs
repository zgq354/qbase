import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readReleaseNotesFile, authorizePublish, parseShellArgs, publisher, remoteStore, resolveShellVersion, assertFullGitHistory } from "./release.mjs";
import { reference, sha256 } from "./ui.mjs";

const { channel, notesFile, version: explicitVersion } = parseShellArgs(process.argv.slice(2));
const releaseNotes = notesFile && readReleaseNotesFile(notesFile);
authorizePublish("shell", channel);
const cargoVersion = readFileSync("packages/shell-tauri/Cargo.toml", "utf8").match(/^version = "([^"]+)"$/m)?.[1];
if (channel === "canary") {
  assertFullGitHistory(execFileSync("git", ["rev-parse", "--is-shallow-repository"], { encoding: "utf8" }).trim());
}
const canaryCount = channel === "canary" ? execFileSync("git", ["rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim() : undefined;
const canarySha = channel === "canary" ? execFileSync("git", ["rev-parse", "--short=7", "HEAD"], { encoding: "utf8" }).trim() : undefined;
const expectedVersion = resolveShellVersion({ cargoVersion, channel, commitCount: canaryCount, shortSha: canarySha, explicitVersion });
const { QBASE_TEAM_ID: team, QBASE_GUI_REVISION: revision, QBASE_GUI_SHA256: digest, GITHUB_SHA } = process.env;
if (
  process.platform !== "darwin" ||
  process.arch !== "arm64" ||
  !/^[A-Z0-9]{10}$/.test(team ?? "") ||
  revision !== GITHUB_SHA
)
  throw Error("Invalid signing configuration or artifact source revision");
const dir = mkdtempSync(join(tmpdir(), "qbase-shell-"));
try {
  const writer = await publisher(remoteStore(dir), channel);
  if (!writer.active) throw Error("Publish the v2 bridge first");
  const archive = resolve("packages/shell-tauri/signed/qbase.app.zip");
  const bytes = readFileSync(archive);
  if (sha256(bytes) !== digest) throw Error("Changed signed artifact");
  execFileSync("ditto", ["-x", "-k", archive, dir]);
  const app = join(dir, "qbase.app");
  const bundle_id = "me.zgq.qbase.tray";
  const requirement =
    '=anchor apple generic and certificate leaf[subject.OU] = "' +
    team +
    '" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists';
  execFileSync("codesign", [
    "--verify",
    "--deep",
    "--strict",
    "-R",
    requirement + ' and identifier "' + bundle_id + '"',
    app,
  ]);
  execFileSync("codesign", [
    "--verify",
    "--strict",
    "-R",
    requirement,
    join(app, "Contents/Helpers/qbase-swap-helper"),
  ]);
  execFileSync("xcrun", ["stapler", "validate", app]);
  execFileSync("lipo", [join(app, "Contents/MacOS/qbase-tray"), "-verify_arch", "arm64"]);
  const gui_version = execFileSync(
    "/usr/libexec/PlistBuddy",
    ["-c", "Print :CFBundleShortVersionString", join(app, "Contents/Info.plist")],
    { encoding: "utf8" },
  ).trim();
  if (gui_version !== expectedVersion) throw Error("Unexpected GUI version");
  const gui = { ref: { ...reference("gui", bytes, "zip"), gui_version, bundle_id, ...(releaseNotes && { release_notes: releaseNotes }) }, bytes };
  await writer.commit(writer.base, new Map(), { gitOnly: true, gui });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
