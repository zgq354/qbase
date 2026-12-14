import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";
import metadata from "../package.json" with { type: "json" };
import { resolveLocalDataHome } from "./backup.js";

const execFileAsync = promisify(execFile);

declare const QBASE_VERSION: string;
export const version = typeof QBASE_VERSION === "undefined" ? metadata.version : QBASE_VERSION;
const site = "https://qbase.zgq.me";
const previewBase = "https://dl-qbase.zgq.me";
const preview = `${previewBase}/channels/preview.json`;
const skillUrl = `${site}/skills/qbase-vault/SKILL.md`;
const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

async function download(url: string, maxBytes = 2 ** 20, timeoutMs = 15000): Promise<Buffer> {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok || !response.body) throw new Error(`${url}: HTTP ${response.status}`);
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > maxBytes) throw new Error("Unexpected download size");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function checksum(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new Error("Invalid component SHA-256");
  return value;
}

async function skillDigest(): Promise<string> {
  const manifest = JSON.parse((await download(`${site}/manifest.json`)).toString());
  if (manifest.schema_version !== 1 || manifest.skill?.name !== "qbase-vault" || manifest.skill.url !== skillUrl) {
    throw new Error("Invalid qbase Skill manifest");
  }
  return checksum(manifest.skill.sha256);
}

async function readOptional(path: string) {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

function clients(): Record<string, string> {
  return {
    codex: process.env.CODEX_HOME || join(homedir(), ".codex"),
    claude: process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
    agy: process.env.AGY_HOME || join(homedir(), ".gemini", "antigravity-cli"),
    pi: process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"),
    dsh: process.env.DSH_HOME || join(homedir(), ".dsh"),
    workbuddy: process.env.WORKBUDDY_HOME || join(homedir(), ".workbuddy"),
  };
}

function detected() {
  return Object.entries(clients()).filter(([, path]) => existsSync(path));
}

async function selectDirectory(args: string[]): Promise<string> {
  if (args.length === 2 && args[1] && !args[1].startsWith("-")) {
    if (args[0] === "--dir") return resolve(args[1]);
    if (args[0] === "--target" && Object.hasOwn(clients(), args[1])) return resolve(clients()[args[1]]!, "skills");
  }
  if (args.length) throw new Error("Usage: qbase skill install [--target codex|claude|agy|pi|dsh|workbuddy | --dir <skills-dir>]");
  const available = detected();
  if (available.length === 1) return resolve(available[0]![1], "skills");
  if (available.length > 1 && process.stdin.isTTY) {
    const terminal = createInterface({ input: process.stdin, output: process.stderr });
    try {
      const name = await terminal.question(`Choose target (${available.map(([name]) => name).join("/")}): `);
      return selectDirectory(["--target", name.trim()]);
    } finally {
      terminal.close();
    }
  }
  throw new Error("Specify --target codex|claude|agy|pi|dsh|workbuddy or --dir <skills-dir>");
}

async function replaceFile(path: string, content: Buffer | string) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function installSkill(args: string[]) {
  const directory = join(await selectDirectory(args), "qbase-vault");
  const file = join(directory, "SKILL.md");
  const state = join(resolveLocalDataHome(), "skills");
  const receipt = join(state, digest(file));
  const expected = await skillDigest();
  const current = await readOptional(file);
  if (current && digest(current) === expected) {
    if ((await readOptional(receipt))?.toString() !== expected) {
      await mkdir(state, { recursive: true });
      await replaceFile(receipt, expected);
    }
    return `Already current: ${file}`;
  }
  if (current && digest(current) !== (await readOptional(receipt))?.toString()) {
    throw new Error(`Local changes in ${file}; move the file aside before installing`);
  }
  const bytes = await download(skillUrl);
  if (digest(bytes) !== expected) throw new Error("Skill SHA-256 mismatch");
  await mkdir(directory, { recursive: true });
  await mkdir(state, { recursive: true });
  const latest = await readOptional(file);
  if (latest ? !current?.equals(latest) : current) throw new Error("Skill changed during installation");
  await replaceFile(file, bytes);
  await replaceFile(receipt, expected);
  return `Installed: ${file}`;
}

export async function checkUpdates() {
  const [channel, skill] = await Promise.all([download(preview), skillDigest()]);
  const manifest = JSON.parse(channel.toString());
  if (manifest.schema_version !== 1 || manifest.channel !== "preview" || typeof manifest.version !== "string") {
    throw new Error("Invalid preview manifest");
  }
  const receipt = await readOptional(join(import.meta.dirname, "preview.json"));
  const installed = receipt && JSON.parse(receipt.toString());
  const components: Record<string, string> = {};
  for (const name of ["node", "git", "cli"]) {
    const key = `${process.platform}-${process.arch}-${name}`;
    const expected = checksum(manifest[key]);
    components[name] = !installed ? "unknown" : checksum(installed[key]) === expected ? "current" : "different";
  }
  for (const [name, directory] of detected()) {
    const bytes = await readOptional(join(directory, "skills", "qbase-vault", "SKILL.md"));
    components[`skill:${name}`] = !bytes ? "not-installed" : digest(bytes) === skill ? "current" : "different";
  }
  return { channel: "preview", version, available: manifest.version, components, skillSha256: skill };
}

export interface SelfUpdateResult {
  updated: boolean;
  fromVersion: string;
  toVersion: string;
  downloaded: string[];
  cached: string[];
  launcherPath: string;
  outdatedSkills: string[];
}

function supportedPreviewPlatform(): string {
  const key = `${process.platform}-${process.arch}`;
  if (key === "linux-x64" || key === "darwin-arm64" || key === "win32-x64") return key;
  throw new Error(`Unsupported qbase preview platform: ${key}`);
}

async function extractArchive(archivePath: string, destinationDir: string, windows: boolean): Promise<void> {
  if (windows) {
    const escapedSrc = archivePath.replace(/'/g, "''");
    const escapedDst = destinationDir.replace(/'/g, "''");
    await execFileAsync("powershell.exe", [
      "-NoProfile",
      "-Command",
      `Expand-Archive -LiteralPath '${escapedSrc}' -DestinationPath '${escapedDst}' -Force`,
    ]);
  } else {
    await execFileAsync("tar", ["-xzf", archivePath, "-C", destinationDir]);
  }
}

export async function runSelfUpdate(options?: {
  installDir?: string;
  launcherPath?: string;
  onStep?: (message: string) => void;
}): Promise<SelfUpdateResult> {
  const step = options?.onStep ?? (() => {});
  const platform = supportedPreviewPlatform();
  const windows = platform === "win32-x64";
  const ext = windows ? "zip" : "tar.gz";

  const installDir = resolve(options?.installDir ?? import.meta.dirname);
  const receiptRaw = await readOptional(join(installDir, "preview.json"));
  if (!receiptRaw) {
    throw new Error(
      "Self-update is only available for managed preview installs (missing preview.json); in a source checkout, run `git pull && pnpm build`.",
    );
  }
  const installed = JSON.parse(receiptRaw.toString("utf8")) as Record<string, unknown>;
  const fromVersion = typeof installed.version === "string" ? installed.version : version;

  const previewRoot = dirname(installDir);
  const cacheDir = join(previewRoot, "cache");
  const launcherPath = resolve(
    options?.launcherPath ??
      (windows ? join(previewRoot, "bin", "qbase.cmd") : join(homedir(), ".local", "bin", "qbase")),
  );

  step(`1/5 检查 ${platform} preview 频道更新...`);
  const manifestBytes = await download(preview);
  const manifest = JSON.parse(manifestBytes.toString("utf8")) as Record<string, unknown>;
  if (manifest.schema_version !== 1 || manifest.channel !== "preview" || typeof manifest.version !== "string") {
    throw new Error("Invalid preview manifest");
  }
  const toVersion = manifest.version;

  let outdatedSkills: string[] = [];
  try {
    const expectedSkill = await skillDigest();
    for (const [name, directory] of detected()) {
      const bytes = await readOptional(join(directory, "skills", "qbase-vault", "SKILL.md"));
      if (bytes && digest(bytes) !== expectedSkill) outdatedSkills.push(name);
    }
  } catch {
    // Non-fatal: skill manifest check should not block CLI update
  }

  const parts = ["node", "git", "cli"] as const;
  const hashes: Record<(typeof parts)[number], string> = {
    node: checksum(manifest[`${platform}-node`]),
    git: checksum(manifest[`${platform}-git`]),
    cli: checksum(manifest[`${platform}-cli`]),
  };

  const allSame =
    fromVersion === toVersion &&
    parts.every((part) => installed[`${platform}-${part}`] === hashes[part]);
  if (allSame) {
    return {
      updated: false,
      fromVersion,
      toVersion,
      downloaded: [],
      cached: [...parts],
      launcherPath,
      outdatedSkills,
    };
  }

  // Verify launcher is managed before downloading or staging
  const existingLauncher = await readOptional(launcherPath);
  if (existingLauncher) {
    const text = existingLauncher.toString("utf8");
    const managed = windows ? text.startsWith('@"%~dp0..\\release.') : text.includes("# qbase-preview");
    if (!managed) {
      throw new Error(`Refusing to replace unmanaged launcher: ${launcherPath}`);
    }
  }

  await mkdir(cacheDir, { recursive: true });
  await mkdir(dirname(launcherPath), { recursive: true });

  const releaseName = `release.${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const stageDir = join(previewRoot, releaseName);
  await mkdir(stageDir, { recursive: true });

  const downloaded: string[] = [];
  const cached: string[] = [];
  let activated = false;

  try {
    let idx = 1;
    for (const part of parts) {
      idx += 1;
      const hash = hashes[part];
      const shortHash = hash.slice(0, 12);
      const archivePath = join(cacheDir, `${hash}.${ext}`);
      const existingArchive = await readOptional(archivePath);
      if (existingArchive && digest(existingArchive) === hash) {
        step(`${idx}/5 命中本地缓存 ${part} (${shortHash})，正在解压...`);
        cached.push(part);
      } else {
        step(`${idx}/5 下载组件 ${part} (${shortHash})...`);
        const bytes = await download(`${previewBase}/objects/${hash}.${ext}`, 96 * 1024 * 1024, 180000);
        if (digest(bytes) !== hash) {
          throw new Error(`${part} SHA-256 mismatch`);
        }
        await replaceFile(archivePath, bytes);
        step(`${idx}/5 校验 ${part} SHA-256 通过，正在解压...`);
        downloaded.push(part);
      }
      await extractArchive(archivePath, stageDir, windows);
    }

    await writeFile(join(stageDir, "preview.json"), manifestBytes);

    step("5/5 校验新版本与离线初始化自检...");
    const stagedNode = join(stageDir, windows ? "node.exe" : join("bin", "node"));
    const stagedCli = join(stageDir, "cli.mjs");
    const cleanEnv = { ...process.env };
    delete cleanEnv.NODE_OPTIONS;
    delete cleanEnv.NODE_PATH;

    const { stdout: verOut } = await execFileAsync(stagedNode, [stagedCli, "--version"], { env: cleanEnv });
    if (verOut.trim() !== `qbase ${toVersion}`) {
      throw new Error(`Version mismatch after staging: got "${verOut.trim()}", expected "qbase ${toVersion}"`);
    }

    const probeDir = join(stageDir, "probe");
    await execFileAsync(stagedNode, [stagedCli, "init", join(probeDir, "vault"), "--json"], {
      env: { ...cleanEnv, QBASE_DATA_HOME: join(probeDir, "data") },
    });
    await rm(probeDir, { recursive: true, force: true });

    const launcherContent = windows
      ? `@"%~dp0..\\${releaseName}\\node.exe" "%~dp0..\\${releaseName}\\cli.mjs" %*\r\n`
      : `#!/bin/sh\n# qbase-preview\ndir="${previewRoot}/${releaseName}"\nexec "$dir/bin/node" "$dir/cli.mjs" "$@"\n`;

    const pendingLauncher = `${launcherPath}.${randomUUID().slice(0, 8)}.tmp`;
    await writeFile(pendingLauncher, launcherContent, { mode: windows ? 0o644 : 0o755 });
    if (!windows) await chmod(pendingLauncher, 0o755);
    await rename(pendingLauncher, launcherPath);
    activated = true;

    return {
      updated: true,
      fromVersion,
      toVersion,
      downloaded,
      cached,
      launcherPath,
      outdatedSkills,
    };
  } finally {
    if (!activated) {
      await rm(stageDir, { recursive: true, force: true });
    }
  }
}
