import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import metadata from "../package.json" with { type: "json" };

declare const QBASE_VERSION: string;
export const version = typeof QBASE_VERSION === "undefined" ? metadata.version : QBASE_VERSION;

export type InstallKind = "managed" | "portable" | "source";

export interface InstallMetadata {
  schema_version: 1;
  install_kind: "managed" | "portable";
  install_root?: string;
}

export interface InstallIdentity {
  kind: InstallKind;
  installDir: string;
  installRoot: string;
  installId: string;
  legacyInstallId: string;
  source: "install.json" | "legacy-preview" | "none";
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

export function formatInstallMetadata(kind: "managed" | "portable", installRoot?: string): string {
  const payload: InstallMetadata =
    kind === "managed" && installRoot
      ? { schema_version: 1, install_kind: "managed", install_root: canonicalPath(installRoot) }
      : { schema_version: 1, install_kind: kind };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export function resolveInstallIdentity(installDir?: string): InstallIdentity {
  const resolvedDir = canonicalPath(installDir ?? import.meta.dirname);
  const legacyInstallId = hashInstallRoot(resolvedDir);
  const metaPath = join(resolvedDir, "install.json");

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
    if (record.install_kind === "portable") {
      return {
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

  const previewPath = join(resolvedDir, "preview.json");
  if (!existsSync(previewPath)) {
    return {
      kind: "source",
      installDir: resolvedDir,
      installRoot: resolvedDir,
      installId: hashInstallRoot(resolvedDir),
      legacyInstallId,
      source: "none",
    };
  }

  // Backward-compatibility heuristic for pre-D1c releases that carry preview.json without install.json:
  // Windows portable archives co-locate qbase.cmd with preview.json or live outside a `release.<id>` dir.
  const hasColocatedWindowsLauncher = existsSync(join(resolvedDir, "qbase.cmd"));
  const isReleaseDir = RELEASE_DIR_PATTERN.test(basename(resolvedDir));
  if (hasColocatedWindowsLauncher || !isReleaseDir) {
    return {
      kind: "portable",
      installDir: resolvedDir,
      installRoot: resolvedDir,
      installId: hashInstallRoot(resolvedDir),
      legacyInstallId,
      source: "legacy-preview",
    };
  }

  const installRoot = canonicalPath(dirname(resolvedDir));
  return {
    kind: "managed",
    installDir: resolvedDir,
    installRoot,
    installId: hashInstallRoot(installRoot),
    legacyInstallId,
    source: "legacy-preview",
  };
}

export function computeInstallId(installDir?: string): string {
  const dir = installDir ?? (process.argv[1] ? dirname(resolve(process.argv[1])) : import.meta.dirname);
  try {
    return resolveInstallIdentity(dir).installId;
  } catch {
    return hashInstallRoot(dir);
  }
}
