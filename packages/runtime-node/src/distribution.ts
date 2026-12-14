import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import metadata from "../package.json" with { type: "json" };
import { resolveLocalDataHome } from "./backup.js";

declare const QBASE_VERSION: string;
export const version = typeof QBASE_VERSION === "undefined" ? metadata.version : QBASE_VERSION;
const site = "https://qbase.zgq.me";
const preview = "https://dl-qbase.zgq.me/channels/preview.json";
const skillUrl = `${site}/skills/qbase-vault/SKILL.md`;
const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

async function download(url: string): Promise<Buffer> {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15000) });
  if (!response.ok || !response.body) throw new Error(`${url}: HTTP ${response.status}`);
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > 2 ** 20) throw new Error("Unexpected download size");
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
  if (args.length) throw new Error("Usage: qbase skill install [--target codex|claude|agy|pi|workbuddy | --dir <skills-dir>]");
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
  throw new Error("Specify --target codex|claude|agy|pi|workbuddy or --dir <skills-dir>");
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
