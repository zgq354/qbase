import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { authorizePublish, assertFullGitHistory, parseShellArgs, publisher, readReleaseNotesFile, remoteStore, resolveShellVersion } from "./release.mjs";

const { channel, notesFile, version: explicitVersion } = parseShellArgs(process.argv.slice(2));
authorizePublish("windows-installer", channel);
if (channel === "canary") assertFullGitHistory(execFileSync("git", ["rev-parse", "--is-shallow-repository"], { encoding: "utf8" }).trim());
const cargoVersion = readFileSync("packages/shell-tauri/Cargo.toml", "utf8").match(/^version = "([^"]+)"$/m)?.[1];
const commitCount = channel === "canary" ? execFileSync("git", ["rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim() : undefined;
const expectedVersion = resolveShellVersion({ cargoVersion, channel, commitCount, explicitVersion });
const bytes = readFileSync(resolve(`packages/shell-tauri/release-out/qbase-setup-${expectedVersion}.exe`));
const digest = createHash("sha256").update(bytes).digest("hex");
if (process.env.QBASE_GUI_REVISION !== process.env.GITHUB_SHA || process.env.QBASE_WIN_INSTALLER_SHA256 !== digest || process.env.QBASE_GUI_VERSION !== expectedVersion) {
  throw Error("Windows installer metadata does not match the build artifact");
}
const releaseNotes = notesFile ? readReleaseNotesFile(notesFile) : undefined;
const path = `installers/${channel}/win32-x64/qbase-setup-${expectedVersion}.exe`;
const ref = { gui_version: expectedVersion, format: "exe", sha256: digest, size: bytes.length, path,
  url: `https://dl-qbase.zgq.me/${path}`, ...(releaseNotes && { release_notes: releaseNotes }) };
const work = mkdtempSync(join(tmpdir(), "qbase-windows-installer-"));
try {
  const writer = await publisher(remoteStore(work), channel);
  if (!writer.active) throw Error("Publish the v2 bridge first");
  await writer.commit(writer.base, new Map(), { gitOnly: true, guiInstaller: { platform: "win32-x64", ref, bytes } });
} finally { rmSync(work, { recursive: true, force: true }); }
