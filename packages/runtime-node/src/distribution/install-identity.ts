import { readReleaseReceiptPath } from "./legacy-preview-compat.js";
import { cliDirectory } from "./cli-directory.js";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import metadata from "../../package.json" with { type: "json" };

declare const QBASE_VERSION: string;
export const version = typeof QBASE_VERSION === "undefined" ? metadata.version : QBASE_VERSION;

export const channels = ["stable", "preview", "canary"] as const;
export type Channel = typeof channels[number];

export function parseChannel(value: unknown): Channel {
  if (value === "stable" || value === "preview" || value === "canary") return value;
  throw new Error("Invalid channel: expected stable, preview or canary");
}

export type InstallKind = "managed" | "portable" | "source";

export interface InstallMetadata {
  schema_version: 1;
  install_kind: "managed" | "portable";
  channel?: Channel;
  install_root?: string;
}

export interface InstallIdentity {
  releaseId: string;
  channel: Channel;
  kind: InstallKind;
  installDir: string;
  installRoot: string;
  installId: string;
  legacyInstallId: string;
  source: "install.json" | "legacy-receipt" | "none";
}

const RELEASE_DIR_PATTERN = /^release\.[A-Za-z0-9_-]+$/;

export function canonicalPath(targetPath: string): string {
  const resolved = resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function hashInstallRoot(rootPath: string): string {
  return createHash("sha256").update(canonicalPath(rootPath)).digest("hex").slice(0, 12);
}

export function formatInstallMetadata(kind: "managed" | "portable", installRoot?: string, channel?: Channel): string {
  const payload: InstallMetadata =
    kind === "managed" && installRoot
      ? { schema_version: 1, install_kind: "managed", install_root: canonicalPath(installRoot) }
      : { schema_version: 1, install_kind: kind };
  if (channel !== undefined) payload.channel = channel;
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export function resolveInstallIdentity(installDir?: string): InstallIdentity {
  const resolvedDir = canonicalPath(installDir ?? cliDirectory);
  const legacyInstallId = hashInstallRoot(resolvedDir);
  const metaPath = join(resolvedDir, "install.json");

  const receiptPath = readReleaseReceiptPath(resolvedDir);
  const releaseId = createHash("sha256").update(resolvedDir).digest("hex");
  let receiptChannel: Channel | undefined;
  if (existsSync(receiptPath)) {
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8").replace(/^\uFEFF/, ""));
    if (receipt?.schema_version !== 1 || typeof receipt.version !== "string") throw new Error("Invalid release receipt");
    if (receipt.channel !== undefined) receiptChannel = parseChannel(receipt.channel);
  }
  const release = { releaseId, channel: receiptChannel ?? ("preview" as const) };

  if (existsSync(metaPath)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(metaPath, "utf8").replace(/^\uFEFF/, ""));
    } catch (err) {
      throw new Error(
        `Invalid install metadata (${metaPath}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!parsed || typeof parsed !== "object") {
      throw new Error(`Invalid install metadata (${metaPath}): expected JSON object`);
    }
    const record = parsed as Record<string, unknown>;
    if (record.schema_version !== 1) {
      throw new Error(`Unsupported install metadata schema_version in ${metaPath}: ${String(record.schema_version)}`);
    }
    if (record.channel !== undefined && parseChannel(record.channel) !== receiptChannel) {
      throw new Error("Corrupt install metadata: receipt channel mismatch");
    }
    if (record.install_kind === "portable") {
      return {
        ...release,
        kind: "portable",
        installDir: resolvedDir,
        installRoot: resolvedDir,
        installId: hashInstallRoot(resolvedDir),
        legacyInstallId,
        source: "install.json",
      };
    }
    if (record.install_kind === "managed") {
      const rawRoot =
        typeof record.install_root === "string" && record.install_root.trim().length > 0
          ? resolve(resolvedDir, record.install_root)
          : dirname(resolvedDir);
      const installRoot = canonicalPath(rawRoot);
      return {
        ...release,
        kind: "managed",
        installDir: resolvedDir,
        installRoot,
        installId: hashInstallRoot(installRoot),
        legacyInstallId,
        source: "install.json",
      };
    }
    throw new Error(`Unsupported install_kind in ${metaPath}: ${String(record.install_kind)}`);
  }

  if (!existsSync(receiptPath)) {
    return {
      ...release,
      kind: "source",
      installDir: resolvedDir,
      installRoot: resolvedDir,
      installId: hashInstallRoot(resolvedDir),
      legacyInstallId,
      source: "none",
    };
  }

  // Backward-compatibility heuristic for pre-D1c releases that carry release.json without install.json:
  // Windows portable archives co-locate qbase.cmd with release.json or live outside a `release.<id>` dir.
  const hasColocatedWindowsLauncher = existsSync(join(resolvedDir, "qbase.cmd"));
  const isReleaseDir = RELEASE_DIR_PATTERN.test(basename(resolvedDir));
  if (hasColocatedWindowsLauncher || !isReleaseDir) {
    return {
      ...release,
      kind: "portable",
      installDir: resolvedDir,
      installRoot: resolvedDir,
      installId: hashInstallRoot(resolvedDir),
      legacyInstallId,
      source: "legacy-receipt",
    };
  }

  const installRoot = canonicalPath(dirname(resolvedDir));
  return {
    ...release,
    kind: "managed",
    installDir: resolvedDir,
    installRoot,
    installId: hashInstallRoot(installRoot),
    legacyInstallId,
    source: "legacy-receipt",
  };
}

export function computeInstallId(installDir?: string): string {
  const dir = installDir ?? (process.argv[1] ? dirname(resolve(process.argv[1])) : cliDirectory);
  try {
    return resolveInstallIdentity(dir).installId;
  } catch {
    return hashInstallRoot(dir);
  }
}
