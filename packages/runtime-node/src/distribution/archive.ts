import { createReadStream } from "node:fs";
import { stat, mkdir, open, symlink, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createGunzip } from "node:zlib";
import { pipeline } from "node:stream/promises";

const MiB = 1024 ** 2;
const limits = { ui: 32, node: 192, git: 128, cli: 32, skill: 8 };
function requireValid(value: unknown): asserts value {
  if (!value) throw Error("Invalid or oversized component archive");
}
function field(bytes: Buffer) {
  const end = bytes.indexOf(0);
  if (end >= 0) requireValid(bytes.subarray(end).every((x) => !x));
  return bytes.subarray(0, end < 0 ? bytes.length : end).toString("latin1");
}
function octal(bytes: Buffer) {
  const text = bytes
    .toString("latin1")
    .replace(/[\0 ]+$/, "")
    .trimStart();
  requireValid(/^[0-7]+$/.test(text));
  return parseInt(text, 8);
}

export function checkSkillPath(path: string) {
  requireValid(typeof path === "string" && Buffer.byteLength(path) <= 100 &&
    path.split("/").every(segment => /^[a-zA-Z0-9_+-][a-zA-Z0-9_.+-]*$/.test(segment) &&
      !segment.endsWith(".") && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])([.]|$)/i.test(segment)));
}

// Consume headers and data incrementally. The caller owns a fresh disposable staging directory.
export async function extractTar(file: string, root: string, part: keyof typeof limits) {
  const skill = part === "skill";
  if (skill) requireValid((await stat(file)).size <= 2 * MiB);
  const paths: string[] = [];
  const folders = new Map<string, string>();
  const ui = part === "ui";
  const seen = new Set<string>();
  let total = 0,
    assets = 0,
    remaining = 0,
    padding = 0,
    zeros = 0;
  let output: FileHandle | undefined;
  const header = Buffer.alloc(512);
  let used = 0;
  async function entry() {
    if (header.every((x) => x === 0)) {
      zeros++;
      return;
    }
    requireValid(!zeros && seen.size < (ui ? 256 : 4096));
    const sum = octal(header.subarray(148, 156));
    header.fill(32, 148, 156);
    requireValid(header.reduce((a, b) => a + b, 0) === sum);
    const magic = header.toString("latin1", 257, 265);
    requireValid(magic === "ustar\x0000" || (!ui && magic === "ustar  \0"));
    const kind = header[156];
    const dir = kind === 53;
    const link = kind === 50;
    requireValid(dir || link || kind === 48 || kind === 0);
    requireValid(!header.subarray(345).some(Boolean));
    let name = field(header.subarray(0, 100));
    if (!ui && !skill) name = name.replace(/^\.\//, "");
    if (dir) name = name.replace(/\/$/, "");
    const size = octal(header.subarray(124, 136));
    requireValid(size <= limits[part] * MiB && (!(dir || link) || !size));
    if (!ui && !skill && dir && !name) return;
    requireValid(!seen.has(name.toLowerCase()));
    seen.add(name.toLowerCase());
    for (const segment of name.split("/")) {
      requireValid(
        /^[a-zA-Z0-9_.+-]+$/.test(segment) &&
          !segment.endsWith(".") &&
          !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(segment),
      );
    }
    if (skill) {
      checkSkillPath(name);
      for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1)) {
        const prefix = name.slice(0, i);
        const key = prefix.toLowerCase();
        requireValid(!seen.has(key) && (!folders.has(key) || folders.get(key) === prefix));
        folders.set(key, prefix);
      }
      requireValid(!folders.has(name.toLowerCase()));
      requireValid(kind === 48 && magic === "ustar\x0000" && !header.subarray(157, 257).some(Boolean));
      requireValid(octal(header.subarray(100, 108)) === 0o644 && !octal(header.subarray(108, 116)) &&
        !octal(header.subarray(116, 124)) && !octal(header.subarray(136, 148)));
      requireValid(seen.size <= 64 && (assets += size) <= 8 * MiB && name > (paths.at(-1) ?? ""));
      if (name === "SKILL.md") requireValid(size <= 256 * 1024);
      if (name === "skill-manifest.json") requireValid(size <= 65536);
      paths.push(name);
    } else if (ui) {
      requireValid(
        !link &&
          (dir ? name === "assets" : /^(index\.html|ui-manifest\.json|assets\/[a-zA-Z0-9_.-]+\.(js|css))$/.test(name)),
      );
      if (name === "ui-manifest.json") requireValid(size <= 65536);
      else requireValid(size <= 8 * MiB && (assets += size) <= 16 * MiB);
    } else {
      requireValid(
        part === "git"
          ? /^git(\/|$)/.test(name)
          : part === "node"
            ? /^(bin|bin\/node|node\.LICENSE)$/.test(name)
            : /^(cli\.mjs|LICENSE|yaml\.LICENSE)$/.test(name),
      );
    }
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true });
    if (link) {
      requireValid(
        part === "git" &&
          /^git\/bin\/git-(receive|upload)-pack$/.test(name) &&
          field(header.subarray(157, 257)) === "git",
      );
      await symlink("git", path);
    } else if (dir) await mkdir(path, { recursive: true });
    else {
      output = await open(path, "wx", !skill && !ui && octal(header.subarray(100, 108)) & 73 ? 0o755 : 0o644);
      remaining = size;
      padding = (512 - (size % 512)) % 512;
      if (!size) {
        await output.close();
        output = undefined;
      }
    }
  }
  try {
    await pipeline(createReadStream(file), createGunzip(), async (source) => {
      for await (const chunk of source) {
        let bytes = chunk as Buffer;
        requireValid((total += bytes.length) <= limits[part] * MiB + (skill ? 66 * 1024 : 0));
        while (bytes.length) {
          const n = Math.min(bytes.length, remaining || padding || 512 - used);
          if (remaining) {
            await output!.writeFile(bytes.subarray(0, n));
            remaining -= n;
            if (!remaining) {
              await output!.close();
              output = undefined;
            }
          } else if (padding) {
            requireValid(!bytes.subarray(0, n).some(Boolean));
            padding -= n;
          } else {
            bytes.copy(header, used, 0, n);
            used += n;
            if (used === 512) {
              await entry();
              used = 0;
            }
          }
          bytes = bytes.subarray(n);
        }
      }
    });
    requireValid((skill ? zeros === 2 : zeros >= 2) && !used);
    return paths;
  } finally {
    await output?.close();
  }
}
