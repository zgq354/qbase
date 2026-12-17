import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const channels = ["preview", "stable", "canary"];
export function parsePublishArgs(args) {
  const values = new Map();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (values.has(key)) throw new Error(`Duplicate argument: ${key}`);
    if (["--dry-run", "--publish"].includes(key)) values.set(key, true);
    else if (["--channel", "--init-from"].includes(key) && args[i+1]?.trim() && !args[i+1].startsWith("-")) {
      values.set(key, args[++i]);
    } else throw new Error(`Invalid argument: ${key}`);
  }
  const channel = values.get("--channel") ?? "preview";
  if (!channels.includes(channel) || values.has("--publish") === values.has("--dry-run")) {
    throw new Error("Expected one mode and a valid channel");
  }
  return { channel, publish: values.has("--publish"), initFrom: values.get("--init-from") };
}

// These workflows share the dl-qbase-preview-channel concurrency group.
// No local writer or public distribution of other tracks is authorized.
export function authorizePublish(source, channel, env = process.env) {
  const workflow = source === "macos" ? "release-macos-native" : "release-preview";
  const ref = "refs/heads/main";
  if (!["cli", "stage", "macos"].includes(source) || channel !== "preview" ||
      env.GITHUB_ACTIONS !== "true" || env.GITHUB_REPOSITORY !== "zgq354/qbase" ||
      env.GITHUB_REF !== ref || env.GITHUB_WORKFLOW_REF !== `zgq354/qbase/.github/workflows/${workflow}.yml@${ref}` ||
      !(env.GITHUB_EVENT_NAME === "workflow_dispatch" || (source === "cli" && env.GITHUB_EVENT_NAME === "push")) ||
      env.GITHUB_SHA !== execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim() ||
      execFileSync("git", ["status", "--porcelain", "--untracked-files=no"]).length) {
    throw new Error("Unauthorized publish source or channel");
  }
}

export function validateManifest(manifest, channel) {
  if (manifest.schema_version !== 1 || !channels.includes(channel) || manifest.channel !== channel ||
      typeof manifest.version !== "string" || !manifest.version) throw new Error("Invalid channel manifest");
  for (const platform of ["linux-x64", "darwin-arm64", "win32-x64"]) {
    for (const part of platform === "win32-x64" ? ["node", "git", "cli", "portable"] : ["node", "git", "cli"]) {
      const digest = manifest[`${platform}-${part}`];
      if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) throw new Error(`Invalid digest: ${platform}-${part}`);
    }
  }
}

export function packPortable(dir, manifest, file) {
  const receipt = { ...manifest };
  delete receipt["win32-x64-portable"];
  const metadata = { schema_version: 1, install_kind: "portable", channel: receipt.channel };
  for (const [name, value] of [["preview", receipt], ["install", metadata]]) {
    writeFileSync(join(dir, name + ".json"), JSON.stringify(value, null, 2) + "\n");
  }
  writeFileSync(join(dir, "qbase.cmd"), '@"%~dp0node.exe" "%~dp0cli.mjs" %*\r\n');
  const entries = ["node.exe", "node.LICENSE", "git", "cli.mjs", "LICENSE", "yaml.LICENSE", "preview.json", "install.json", "qbase.cmd"];
  execFileSync("find", [...entries, "-exec", "touch", "-d", "@946684800", "{}", "+"], { cwd: dir });
  execFileSync("python3", ["-m", "zipfile", "-c", file, ...entries], { cwd: dir, env: { ...process.env, TZ: "UTC" } });
}

export function checkGitPackage(platform, file, portable, manifest) {
  const windows = platform === "win32-x64";
  const list = windows ? execFileSync("unzip", ["-Z1", file]) : execFileSync("tar", ["-tzf", file]);
  const entries = list.toString().split("\n").filter(name => name && !name.endsWith("/"));
  const required = windows ? [
    "git/LICENSE.txt", "git/bin/git.exe", "git/bin/git-receive-pack.exe", "git/bin/git-upload-pack.exe",
    "git/bin/busybox.exe", "git/bin/sh.exe", "git/bin/libiconv-2.dll", "git/bin/libintl-8.dll",
    "git/bin/libpcre2-8-0.dll", "git/bin/libz-1.dll",
  ] : ["git/COPYING", "git/bin/git", "git/bin/git-receive-pack", "git/bin/git-upload-pack"];
  if (platform === "linux-x64") required.push("git/lib/libpcre2-8.so.0", "git/lib/libz.so.1",
    "git/git.copyright", "git/libpcre2-8-0.copyright", "git/zlib1g.copyright");
  if (portable) required.push("node.exe", "node.LICENSE", "cli.mjs", "LICENSE", "yaml.LICENSE", "preview.json", "install.json", "qbase.cmd");
  if (portable) {
    const json = name => JSON.parse(execFileSync("unzip", ["-p", file, name]));
    const meta = json("install.json");
    const receipt = json("preview.json");
    if (meta.schema_version !== 1 || meta.install_kind !== "portable" || meta.channel !== manifest.channel ||
        receipt.schema_version !== 1 || receipt.channel !== manifest.channel || receipt.version !== manifest.version ||
        "win32-x64-portable" in receipt || ["node", "git", "cli"].some(part =>
          receipt[`win32-x64-${part}`] !== manifest[`win32-x64-${part}`])) throw new Error("Invalid portable metadata");
  }
  const missing = new Set(required);
  for (const name of entries) {
    if (windows && name.startsWith("git/ucrt64/share/licenses/") && !name.includes("..") && !/\.(exe|dll|cmd|bat|ps1)$/i.test(name)) continue;
    if (!missing.delete(name)) throw new Error(`Unexpected or duplicate ${platform} archive entry: ${name}`);
  }
  if (missing.size) throw new Error(`Missing ${platform} archive entries: ${[...missing].join(", ")}`);
}

export async function resolveBase(channel, initFrom, getTarget) {
  if (!initFrom) {
    const response = await getTarget();
    if (!response.ok) throw new Error(`Cannot read ${channel} manifest: HTTP ${response.status}`);
    const manifest = await response.json();
    validateManifest(manifest, channel);
    return manifest;
  }
  // Only bytes committed to the authorized revision may seed a new channel.
  const reviewed = execFileSync("git", ["show", `HEAD:${initFrom}`]);
  if (!reviewed.equals(readFileSync(initFrom))) throw new Error("Unreviewed base manifest");
  const manifest = JSON.parse(reviewed);
  validateManifest(manifest, manifest.channel);
  if ((await getTarget()).status !== 404) throw new Error("Bootstrap requires a confirmed missing channel");
  return { ...manifest, channel };
}
