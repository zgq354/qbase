import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, renameSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname,join } from "node:path";

import { isValidReleaseNotes, parseReleaseNotes } from "../../packages/core/src/release-notes.ts";

export function validateReleaseNotes(notes) {
  if (!isValidReleaseNotes(notes)) throw Error("Invalid release notes");
  return parseReleaseNotes(notes);
}

function hasLoneSurrogate(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
    } else if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

export function validateSkillVersion(version, channel, field = "version") {
  const match = typeof version === "string" &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(beta|canary)\.[1-9]\d*)?$/.exec(version);
  check(match && (match[4] ?? "stable") === channel, "Skill " + field);
}

export function validateSkillRef(ref, channel) {
  check(["stable", "beta", "canary"].includes(channel), "Skill channel");
  check(ref && typeof ref === "object" && !Array.isArray(ref) &&
    ref.name === "qbase-vault" && ref.protocol === "qbase/v0" && ref.format === "tar.gz", "Skill metadata");
  for (const field of ["skill_version", "min_cli_version"]) {
    const version = ref[field];
    validateSkillVersion(version, channel, field);
  }
  for (const field of ["sha256", "manifest_sha256", "entry_sha256"]) {
    check(typeof ref[field] === "string" && /^[a-f0-9]{64}$/.test(ref[field]), "Skill " + field);
  }
  check(ref.path === `blobs/skill/${ref.sha256.slice(0, 2)}/${ref.sha256}.tar.gz`, "Skill path");
  check(Number.isSafeInteger(ref.size) && ref.size > 0 && ref.size <= 2 * 1024 ** 2, "Skill size");
  const { summary, requires_capabilities } = ref;
  if (summary !== undefined) {
    check(typeof summary === "string" && summary.trim() && [...summary].length <= 280 &&
      !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(summary) && !hasLoneSurrogate(summary), "Skill summary");
  }
  if (requires_capabilities !== undefined) {
    check(Array.isArray(requires_capabilities) && requires_capabilities.every(id =>
      typeof id === "string" && /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/.test(id)), "Skill requires_capabilities");
  }
}

export function validateGuiInstallerRef(platform, channel, installer) {
  check(["stable", "beta", "canary"].includes(channel), "GUI installer channel");
  const formats = {
    "win32-x64": ["exe", `installers/${channel}/win32-x64/qbase-setup-${installer?.gui_version}.exe`],
    "darwin-arm64": ["dmg", `installers/${channel}/darwin-arm64/qbase-${installer?.gui_version}-arm64.dmg`],
  };
  const expected = formats[platform];
  check(expected && installer && typeof installer.gui_version === "string" &&
    /^[A-Za-z0-9._-]+$/.test(installer.gui_version) && !installer.gui_version.includes("..") &&
    installer.format === expected[0] && installer.path === expected[1] &&
    installer.url === `https://dl-qbase.zgq.me/${installer.path}` && /^[a-f0-9]{64}$/.test(installer.sha256) &&
    Number.isSafeInteger(installer.size) && installer.size > 0 && installer.size <= 96 * 1024 ** 2 &&
    !installer.path.includes(".."), "GUI installer metadata");
  if (installer.release_notes !== undefined) validateReleaseNotes(installer.release_notes);
  if (installer.mirrors !== undefined) {
    check(Array.isArray(installer.mirrors) && installer.mirrors.length > 0 && installer.mirrors.length <= 8,
      "GUI installer mirrors");
    const ids = new Set();
    const urls = new Set([installer.url]);
    for (const mirror of installer.mirrors) {
      check(mirror && typeof mirror === "object" && !Array.isArray(mirror) &&
        Object.keys(mirror).length === 3 && ["id", "label", "url"].every(key => Object.hasOwn(mirror, key)) &&
        typeof mirror.id === "string" && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(mirror.id) && !ids.has(mirror.id) &&
        typeof mirror.label === "string" && mirror.label.length > 0 && mirror.label.trim().length > 0 && mirror.label.length <= 64 &&
        !/[\u0000-\u001f\u007f-\u009f]/.test(mirror.label) && !hasLoneSurrogate(mirror.label) &&
        typeof mirror.url === "string" && Buffer.byteLength(mirror.url) <= 512 && mirror.url.startsWith("https://") &&
        !/[\u0000-\u0020\u007f-\u009f]/.test(mirror.url) && !hasLoneSurrogate(mirror.url) && !mirror.url.includes("..") &&
        !urls.has(mirror.url), "GUI installer mirror");
      let parsed;
      try { parsed = new URL(mirror.url); } catch { check(false, "GUI installer mirror URL"); }
      check(parsed.protocol === "https:" && parsed.hostname.length > 0 && !parsed.username && !parsed.password,
        "GUI installer mirror URL");
      ids.add(mirror.id);
      urls.add(mirror.url);
    }
  }
  return installer;
}

export function readReleaseNotesFile(path) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
  return validateReleaseNotes(JSON.parse(text));
}

const channels = ["beta", "stable", "canary"];
export function parsePublishArgs(args) {
  const values = new Map();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (values.has(key)) throw new Error(`Duplicate argument: ${key}`);
    if (["--dry-run", "--publish"].includes(key)) values.set(key, true);
    else if (["--channel", "--init-from","--rollback", "--notes-file", "--version"].includes(key) && args[i+1]?.trim() && !args[i+1].startsWith("-")) {
      values.set(key, args[++i]);
    } else throw new Error(`Invalid argument: ${key}`);
  }
  if (values.has("--rollback") && (values.has("--notes-file") || values.has("--version") || values.has("--init-from"))) {
    throw Error("--rollback cannot be combined with --notes-file, --version or --init-from");
  }
  const channel = values.get("--channel") ?? "beta";
  if (!channels.includes(channel) || values.has("--publish") === values.has("--dry-run")) {
    throw new Error("Expected one mode and a valid channel");
  }
  const explicitVersion = values.get("--version");
  if (explicitVersion !== undefined) {
    if (channel === "canary") throw Error("Canary version is derived from git");
    const pattern = channel === "beta"
      ? /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-beta\.[1-9]\d*$/
      : /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
    if (!pattern.test(explicitVersion)) throw Error(`Invalid ${channel} version`);
  }
  return {
    channel, rollback: values.get("--rollback"), publish: values.has("--publish"), initFrom: values.get("--init-from"),
    ...(values.has("--notes-file") && { notesFile: values.get("--notes-file") }),
    ...(explicitVersion !== undefined && { version: explicitVersion }),
  };
}

export function parseShellArgs(args) {
  let channel, notesFile, version;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--notes-file" && notesFile === undefined && args[i+1]?.trim() && !args[i+1].startsWith("-")) {
      notesFile = args[++i];
    } else if (args[i] === "--channel" && channel === undefined && args[i + 1]?.trim() && !args[i + 1].startsWith("-")) {
      channel = args[++i];
    } else if (args[i] === "--version" && version === undefined && args[i + 1]?.trim() && !args[i + 1].startsWith("-")) {
      version = args[++i];
    } else {
      throw new Error(`Invalid argument: ${args[i]}`);
    }
  }
  const resolved = channel ?? "beta";
  if (resolved !== "beta" && resolved !== "canary") {
    throw new Error(`Invalid shell publish channel: ${resolved}`);
  }
  if (resolved === "canary" && version !== undefined) throw new Error("Canary shell version is derived from git");
  return { channel: resolved, ...(notesFile && { notesFile }), ...(version && { version }) };
}

export function readShellBaseVersion(cargoVersion) {
  if (cargoVersion === undefined) {
    cargoVersion = readFileSync("packages/shell-tauri/Cargo.toml", "utf8").match(/^version = "([^"]+)"$/m)?.[1];
  }
  if (typeof cargoVersion !== "string" || cargoVersion.includes("+") || cargoVersion !== cargoVersion.trim()) {
    throw new Error("Invalid shell Cargo.toml version");
  }
  const dashIdx = cargoVersion.indexOf("-");
  const core = dashIdx === -1 ? cargoVersion : cargoVersion.slice(0, dashIdx);
  const prerelease = dashIdx === -1 ? undefined : cargoVersion.slice(dashIdx + 1);
  const coreParts = core.split(".");
  const numeric = value => /^(0|[1-9]\d*)$/.test(value);
  if (coreParts.length !== 3 || !coreParts.every(numeric) ||
      (prerelease !== undefined && (!prerelease || !prerelease.split(".").every(ident =>
        /^[0-9A-Za-z-]+$/.test(ident) && (!/^\d+$/.test(ident) || numeric(ident)))))) {
    throw new Error("Invalid shell Cargo.toml version");
  }
  return coreParts.join(".");
}

export function resolveCanaryVersion(baseOrPackageVersion, commitCount) {
  const base = readShellBaseVersion(baseOrPackageVersion);
  if (typeof commitCount !== "string" || !/^[1-9]\d*$/.test(commitCount)) {
    throw new Error("Invalid canary git version inputs");
  }
  return `${base}-canary.${commitCount}`;
}

export function resolvePublishVersion(baseVersion, channel, revision, explicitVersion) {
  const base = readShellBaseVersion(baseVersion);
  if (channel !== "beta" && channel !== "stable") throw new Error(`Invalid publish version channel: ${channel}`);
  if (explicitVersion !== undefined) {
    const pattern = channel === "beta"
      ? /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-beta\.[1-9]\d*$/
      : /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
    if (!pattern.test(explicitVersion) || explicitVersion.split(/[-.]/).slice(0, 3).join(".") !== base) {
      throw new Error(`Explicit ${channel} version must match base version ${base}`);
    }
    return explicitVersion;
  }
  if (channel === "beta") throw new Error("Beta publish requires an explicit numeric <base>-beta.<N> version");
  if (typeof revision !== "string" || !revision.trim() || revision.includes(" ")) throw new Error("Invalid publish revision");
  return `${base}-${channel}.${revision}`;
}

export function resolveShellVersion({ cargoVersion, channel, commitCount, explicitVersion }) {
  const base = readShellBaseVersion(cargoVersion);
  if (channel === "canary") {
    if (explicitVersion !== undefined) throw new Error("Canary shell version cannot be explicit");
    return resolveCanaryVersion(base, commitCount);
  }
  if (channel === "beta") {
    const version = explicitVersion ?? cargoVersion;
    const suffix = version.startsWith(`${base}-beta.`) ? version.slice(`${base}-beta.`.length) : "";
    if (!/^[1-9]\d*$/.test(suffix)) throw new Error("Beta shell requires matching <base>-beta.<N>");
    return version;
  }
  if (channel === "stable" && (explicitVersion ?? cargoVersion) === base) return base;
  throw new Error("Stable shell requires exact Cargo.toml base version");
}

export function assertFullGitHistory(isShallow) {
  if (isShallow !== "false") throw new Error("Cannot resolve canary version from a shallow repository");
}

// Beta workflows share dl-qbase-beta-channel; canary CLI and macOS shell share dl-qbase-canary-channel.
// Beta is manual-only (workflow_dispatch); canary CLI and macOS shell may publish on main push.
export function authorizePublish(source, channel, env = process.env) {
  const workflow = source === "skill" ? (channel === "canary" ? "release-skill-canary" : "release-skill")
    : source === "windows-installer" ? "release-windows-shell"
    : source === "shell" ? "release-macos-shell"
    : source === "macos" ? "release-macos-native"
    : channel === "canary" ? "release-canary"
    : "release-beta";
  const ref = "refs/heads/main";
  const canaryAllowed = channel === "canary" && ["cli", "shell", "windows-installer", "skill"].includes(source);
  const channelAllowed = channel === "beta" || canaryAllowed;
  const eventAllowed = env.GITHUB_EVENT_NAME === "workflow_dispatch" ||
    (canaryAllowed && env.GITHUB_EVENT_NAME === "push");
  const expectedWorkflowRef = `zgq354/qbase/.github/workflows/${workflow}.yml@${ref}`;
  const reasons = [];
  if (!["cli", "stage", "macos", "shell", "windows-installer", "skill"].includes(source)) reasons.push(`source=${source}`);
  if (!channelAllowed) reasons.push(`channel=${source}:${channel}`);
  if (env.GITHUB_ACTIONS !== "true") reasons.push("not-actions");
  if (env.GITHUB_REPOSITORY !== "zgq354/qbase") reasons.push(`repo=${env.GITHUB_REPOSITORY ?? ""}`);
  if (env.GITHUB_REF !== ref) reasons.push(`ref=${env.GITHUB_REF ?? ""}`);
  const sharedCanary = source === "skill" && channel === "canary" &&
    env.GITHUB_WORKFLOW_REF === `zgq354/qbase/.github/workflows/release-canary.yml@${ref}`;
  if (!sharedCanary && env.GITHUB_WORKFLOW_REF !== expectedWorkflowRef) reasons.push(`workflow_ref=${env.GITHUB_WORKFLOW_REF ?? ""}`);
  if (!eventAllowed) reasons.push(`event=${env.GITHUB_EVENT_NAME ?? ""}`);
  if (!reasons.length) {
    const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    if (env.GITHUB_SHA !== head) reasons.push(`sha=${env.GITHUB_SHA ?? ""}!=HEAD(${head})`);
    const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }).trim();
    if (dirty) reasons.push(`dirty=[${dirty.replace(/\r?\n/g, "; ")}]`);
  }
  if (reasons.length) {
    throw new Error(`Unauthorized publish source or channel (${reasons.join(", ")})`);
  }
}

export function validateManifest(manifest, channel) {
  if (manifest.schema_version !== 1 || !channels.includes(channel) || manifest.channel !== channel ||
      typeof manifest.version !== "string" || !manifest.version) throw new Error("Invalid channel manifest");
  for (const platform of ["linux-x64", "darwin-arm64", "win32-x64"]) {
    for (const part of ["node", "git", "cli"]) {
      const digest = manifest[`${platform}-${part}`];
      if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) throw new Error(`Invalid digest: ${platform}-${part}`);
    }
  }
  const portable = manifest["win32-x64-portable"];
  if (portable !== undefined && (typeof portable !== "string" || !/^[a-f0-9]{64}$/.test(portable))) {
    throw new Error("Invalid digest: win32-x64-portable");
  }
}

export function packPortable(dir, manifest, file) {
  const receipt = { ...manifest };
  delete receipt["win32-x64-portable"];
  const metadata = { schema_version: 1, install_kind: "portable", channel: receipt.channel };
  for (const [name, value] of [["release", receipt], ["install", metadata]]) {
    writeFileSync(join(dir, name + ".json"), JSON.stringify(value, null, 2) + "\n");
  }
  writeFileSync(join(dir, "qbase.cmd"), '@"%~dp0node.exe" "%~dp0cli.mjs" %*\r\n');
  const entries = ["node.exe", "node.LICENSE", "git", "cli.mjs", "LICENSE", "yaml.LICENSE", "release.json", "install.json", "qbase.cmd"];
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
  if (portable) required.push("node.exe", "node.LICENSE", "cli.mjs", "LICENSE", "yaml.LICENSE", "release.json", "install.json", "qbase.cmd");
  if (portable) {
    const json = name => JSON.parse(execFileSync("unzip", ["-p", file, name]));
    const meta = json("install.json");
    const receipt = json("release.json");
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

import {randomUUID} from "node:crypto";
import {isDeepStrictEqual} from "node:util";
import {packUi,reference,sha256} from "./ui.mjs";
const encode = value => Buffer.from(JSON.stringify(value,null,2)+"\n");
const platforms = ["linux-x64","darwin-arm64","win32-x64"];
function check(condition, key) {
  if (!condition) throw Error("Release conflict: "+key);
}
export function directoryStore(root,readOnly=false) {
  return {
    read(key) {
      try {return readFileSync(join(root,key));}
      catch(error){if(error.code==="ENOENT")return null;throw error;}
    },
    write(key,bytes){
      check(!readOnly,key);
      const path=join(root,key);
      mkdirSync(dirname(path),{recursive:true});
      const temp=path+"."+randomUUID();
      writeFileSync(temp,bytes,{flush:true,flag:"wx"});
      renameSync(temp,path);
    }
  };
}
export function remoteStore(work, { originRead = Boolean(process.env.CLOUDFLARE_API_TOKEN && process.env.CLOUDFLARE_ACCOUNT_ID), run = spawnSync } = {}) {
  return {
    async read(key) {
      const limit = (key.startsWith("channels/") ? 2 : 96) * 1024 ** 2;
      if (originRead) {
        const file = join(work, "download-" + randomUUID());
        try {
          const res = run("wrangler", ["r2", "object", "get", "dl-qbase/" + key, "--remote", "--file", file], {
            encoding: "utf8",
            maxBuffer: 10 * 1024 * 1024,
            timeout: 180000,
          });
          if (res.error || res.status !== 0) {
            const output = `${res.error?.message ?? ""}\n${res.stderr ?? ""}\n${res.stdout ?? ""}`;
            if (!res.error && /The specified key does not exist|NoSuchKey|code:\s*10007/i.test(output)) return null;
            throw new Error(`wrangler r2 object get failed for ${key}: ${output.trim()}`);
          }
          check(statSync(file).size <= limit, key);
          return readFileSync(file);
        } finally {
          rmSync(file, { force: true });
        }
      }
      const response = await fetch("https://dl-qbase.zgq.me/" + key, { redirect: "error", signal: AbortSignal.timeout(180000) });
      if (response.status === 404) return null;
      check(response.ok, key);
      const chunks = [];
      let length = 0;
      for await (const chunk of response.body) {
        check((length += chunk.length) <= limit, key);
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    },
    async write(key,bytes,immutable) {
      const file = join(work,"upload");
      writeFileSync(file,bytes);
      execFileSync("wrangler",["r2","object","put","dl-qbase/"+key,"--remote","--file",file,
        "--content-type",key.endsWith(".json")?"application/json":"application/octet-stream",
        "--cache-control",immutable?"public, max-age=31536000, immutable":"no-store"],{stdio:"inherit"});
    }
  };
}

// Include recovery writes in the simulation. Only the read capability crosses this boundary.
export function dryRunStore({read}) {
  const overlay = new Map();
  return {
    read: key => overlay.get(key) ?? read(key),
    write: (key, bytes) => { overlay.set(key, bytes); },
  };
}

// All remote callers run in the protected channel concurrency group.
export async function publisher(store,channel,initFrom) {
  const existingTarget = await store.read(`channels/v2/${channel}.json`);
  if (existingTarget && initFrom) throw Error("--init-from cannot be used when the target channel already exists");
  const two = "channels/v2/"+channel+".json";
  const history = id => {
    check(typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id),"plan id");
    return "channels/history/"+channel+"/"+id+".json";
  };
  async function put(key,bytes,immutable=true) {
    const old = immutable && await store.read(key);
    if (old) return check(old.equals(bytes),key);
    await store.write(key,bytes,immutable);
    check((await store.read(key))?.equals(bytes),key);
  }
  async function verifyRef(module,ref,format) {
    check(/^[a-f0-9]{64}$/.test(ref.sha256) && ref.path ===
      `blobs/${module}/${ref.sha256.slice(0,2)}/${ref.sha256}.${format}` && ref.format === format,module);
    const bytes = await store.read(ref.path);
    check(bytes && bytes.length === ref.size && sha256(bytes) === ref.sha256,ref.path);
    return bytes;
  }
  async function components(next,v2,files) {
    if (next.schema_version === 1) validateManifest(next,channel);
    else check(next && next.channel === channel && typeof next.version === "string", "component manifest");
    const result = {};
    for (const platform of platforms) {
      const win = platform === "win32-x64";
      const format = win ? "zip" : "tar.gz";
      const refs = result[platform] = {};
      for (const part of ["node","git","cli"]) {
        const hash = next[platform+"-"+part];
        const key = `blobs/${part}/${hash?.slice(0,2)}/${hash}.${format}`;
        const bytes = files?.get(key) ?? await store.read(key);
        check(bytes && sha256(bytes) === hash,key);
        const ref = refs[part] = reference(part,bytes,format);
        if (files) {
          await put(ref.path,bytes);
        } else if (v2) {
          check(isDeepStrictEqual(v2.components.platforms[platform][part],ref),key);
          await verifyRef(part,ref,format);
        }
      }
      const gui = v2?.components.platforms[platform].gui;
      if (gui) {
        check(platform === "darwin-arm64" && !!gui.gui_version,"unsigned GUI");
        await verifyRef("gui",gui,"zip");
        if (gui.release_notes !== undefined) validateReleaseNotes(gui.release_notes);
        refs.gui = gui;
      }
      const installer = v2?.components.platforms[platform].gui_installer;
      if (installer) {
        validateGuiInstallerRef(platform, channel, installer);
        if (platform === "darwin-arm64") check(gui && gui.gui_version === installer.gui_version, "Darwin GUI installer requires matching GUI ZIP");
        const bytes = files?.get(installer.path) ?? await store.read(installer.path);
        check(bytes && bytes.length === installer.size && sha256(bytes) === installer.sha256, installer.path);
        refs.gui_installer = installer;
      }
    }
    const darwin = v2?.components.platforms["darwin-arm64"];
    if (darwin?.gui_installer) check(darwin.gui && darwin.gui.gui_version === darwin.gui_installer.gui_version,
      "Darwin GUI installer requires matching GUI ZIP");
    return result;
  }
  async function load(id) {
    const key = history(id);
    const plan = JSON.parse(await store.read(key));
    check(plan && plan.release_plan_id === id && plan.v2?.release_plan_id === id &&
      plan.v2.channel === channel && plan.v2.schema_version === 2 && typeof plan.v2.version === "string" &&
      plan.v2.version.length > 0 && typeof plan.v2.published_at === "string" && !Number.isNaN(Date.parse(plan.v2.published_at)) &&
      plan.v2.components?.ui && plan.v2.components.platforms && typeof plan.v2.components.platforms === "object",key);
    const skill = plan.v2.components.skill;
    if (skill !== undefined) {
      validateSkillRef(skill, channel);
      await verifyRef("skill", skill, "tar.gz");
    }
    if (plan.v2.release_notes !== undefined) validateReleaseNotes(plan.v2.release_notes);
    const digestMap = {schema_version:1,channel,version:plan.v2.version,release_plan_id:id};
    for (const [platform,parts] of Object.entries(plan.v2.components.platforms)) for (const part of ["node","git","cli"])
      digestMap[`${platform}-${part}`] = parts[part]?.sha256;
    await components(digestMap,plan.v2);
    const ui = plan.v2.components.ui;
    check(/^[a-f0-9]{64}$/.test(ui.ui_manifest_sha256) && !!ui.ui_version,key);
    await verifyRef("ui",ui,"tar.gz");
    return plan;
  }
  function writerBase(v2) {
    const result = {schema_version:1,channel,version:v2.version,release_plan_id:v2.release_plan_id};
    for (const [platform,parts] of Object.entries(v2.components.platforms)) for (const part of ["node","git","cli"])
      result[`${platform}-${part}`] = parts[part].sha256;
    return result;
  }
  const raw2 = await store.read(two);
  let base;
  let active;
  let predecessor;
  if (raw2) {
    const pointer = JSON.parse(raw2);
    active = await load(pointer.release_plan_id);
    check(isDeepStrictEqual(pointer,active.v2),two);
    base = {schema_version:1,channel,version:active.v2.version,release_plan_id:active.release_plan_id};
    for (const [platform,parts] of Object.entries(active.v2.components.platforms)) for (const part of ["node","git","cli"])
      base[`${platform}-${part}`] = parts[part].sha256;
    predecessor = {previous_plan_id:active.release_plan_id};
  } else {
    check(initFrom,"missing channel requires --init-from");
    base = await resolveBase(channel,initFrom,async()=>new Response(null,{status:404}));
    predecessor = {init_from:initFrom};
  }
  async function publish(v2, metadata) {
    const { release_plan_id } = v2;
    const plan = {release_plan_id, ...predecessor, ...metadata, v2};
    check(encode(v2).length <= 1024 * 1024, "v2 manifest exceeds 1 MiB");
    await put(history(release_plan_id),encode(plan));
    await load(release_plan_id);
    await put(two,encode(v2),false);
    return plan;
  }
  return {base,active,async commit(next,files=new Map(),options={}) {
    let {gitOnly=false,rollback,gui,guiInstaller,stagedUi,releaseNotes,skill,skillRollback} = options;
    if (skill !== undefined || skillRollback !== undefined) {
      check(active && (skill === undefined || skillRollback === undefined) && !gitOnly &&
        [rollback, gui, guiInstaller, stagedUi, releaseNotes].every(value => value === undefined), "Skill-only commit");
      let ref;
      if (skillRollback !== undefined) {
        ref = (await load(skillRollback)).v2.components.skill;
        check(ref !== undefined, "Missing historical Skill");
        await options.validateRollback?.(ref);
      } else {
        ref = skill?.ref;
        validateSkillRef(ref, channel);
        check(Buffer.isBuffer(skill.bytes) && skill.bytes.length === ref.size && sha256(skill.bytes) === ref.sha256,
          "Skill archive");
        await put(ref.path, skill.bytes);
      }
      return publish({
        ...active.v2, release_plan_id: randomUUID(), published_at: new Date().toISOString(),
        components: { ...active.v2.components, skill: ref },
      }, skillRollback !== undefined ? { skill_rollback_of: skillRollback } : {});
    }
    if (releaseNotes !== undefined) releaseNotes = validateReleaseNotes(releaseNotes);
    if (gui?.ref?.release_notes !== undefined) {
      gui = {...gui, ref: {...gui.ref, release_notes: validateReleaseNotes(gui.ref.release_notes)}};
    }
    if (guiInstaller?.ref?.release_notes !== undefined) {
      guiInstaller = {...guiInstaller, ref: {...guiInstaller.ref, release_notes: validateReleaseNotes(guiInstaller.ref.release_notes)}};
    }
    const source = rollback ? await load(rollback) : active;
    const release_plan_id = randomUUID();
    const v1 = rollback ? writerBase(source.v2) : next;
    const targets = await components(v1,source?.v2,files);
    const installerPlatform = guiInstaller?.platform ?? "win32-x64";
    if (gui && !(guiInstaller && installerPlatform === "darwin-arm64") && targets["darwin-arm64"].gui_installer &&
        targets["darwin-arm64"].gui_installer.gui_version !== gui.ref.gui_version) {
      throw Error("Refusing to retain stale Darwin GUI installer");
    }
    if(gui){
      authorizePublish("shell",channel);
      await put(gui.ref.path,gui.bytes);
      targets["darwin-arm64"].gui=gui.ref;
    }
    if (guiInstaller) {
      if (installerPlatform !== "win32-x64" && installerPlatform !== "darwin-arm64") throw Error("Invalid GUI installer platform");
      authorizePublish(installerPlatform === "darwin-arm64" ? "shell" : "windows-installer", channel);
      const installer = guiInstaller.ref;
      validateGuiInstallerRef(installerPlatform, channel, installer);
      check(Buffer.isBuffer(guiInstaller.bytes) && guiInstaller.bytes.length === installer.size && sha256(guiInstaller.bytes) === installer.sha256,
        "GUI installer metadata");
      if (installerPlatform === "darwin-arm64") check(gui && gui.ref.gui_version === installer.gui_version,
        "Darwin GUI and installer must be published together at the same version");
      const existing = await store.read(installer.path);
      if (existing !== null && (existing.length !== installer.size || sha256(existing) !== installer.sha256)) {
        throw Error("Refusing to overwrite existing installer with different content: " + installer.path);
      }
      await put(installer.path, guiInstaller.bytes);
      targets[installerPlatform].gui_installer = installer;
    }
    let ui = source?.v2.components.ui;
    if (!ui || (!rollback && !gitOnly)) {
      const packed = packUi();
      if(stagedUi)check(isDeepStrictEqual(stagedUi,packed.ref),"UI changed since build");
      ui = packed.ref;
      await put(ui.path,packed.bytes);
    }
    const notes = rollback || (gitOnly && !releaseNotes) ? source?.v2.release_notes : releaseNotes;
    const inheritedSkill = source?.v2.components.skill;
    const v2 = {schema_version:2,release_plan_id,channel,version:rollback ? source.v2.version : v1.version,published_at:new Date().toISOString(),
      ...(notes && { release_notes: notes }), components:{ui,platforms:targets,
        ...(inheritedSkill !== undefined && { skill: inheritedSkill })}};
    return publish(v2, rollback ? {rollback_of:rollback} : {});
  }};
}
