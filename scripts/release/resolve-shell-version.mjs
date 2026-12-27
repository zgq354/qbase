import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { assertFullGitHistory, resolveShellVersion } from "./release.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2);
let channel, explicitVersion, config;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--channel" && !channel && args[i + 1]) channel = args[++i];
  else if (args[i] === "--version" && explicitVersion === undefined && args[i + 1]) explicitVersion = args[++i];
  else if (args[i] === "--tauri-config" && !config && args[i + 1]) config = args[++i];
  else throw new Error(`Invalid argument: ${args[i]}`);
}
if (!channel) throw new Error("Missing --channel");
const cargoVersion = readFileSync(resolve(root, "packages/shell-tauri/Cargo.toml"), "utf8").match(/^version = "([^"]+)"$/m)?.[1];
if (!cargoVersion) throw new Error("Missing shell Cargo.toml version");
let commitCount, shortSha;
if (channel === "canary") {
  const shallow = execFileSync("git", ["rev-parse", "--is-shallow-repository"], { cwd: root, encoding: "utf8" }).trim();
  assertFullGitHistory(shallow);
  commitCount = execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  shortSha = execFileSync("git", ["rev-parse", "--short=7", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
}
const version = resolveShellVersion({ cargoVersion, channel, commitCount, shortSha, explicitVersion });
if (config) writeFileSync(config, JSON.stringify({ version }) + "\n");
process.stdout.write(version + "\n");
