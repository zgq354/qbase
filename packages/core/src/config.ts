import { parse, stringify } from "yaml";

export interface QbaseRoleMap {
  raw: string;
  inbox: string;
  daily: string;
  projects: string;
  domains: string;
  wiki: string;
  works: string;
}

export interface QbaseAssetsConfig {
  blobsDir: string;
  indexModule: string;
}

export interface QbaseWorkspacesConfig {
  defaultRoot: string;
}

export type QbaseSyncMode = "manual" | "on-snapshot" | "daemon";
export type QbaseSyncTransport = "none" | "git-and-blobs" | "git-and-s3" | "p2p" | "managed";
export type QbaseSyncConflictPolicy = "keep-both" | "manual";
export type QbaseSyncBlobsPull = "eager" | "on-demand";

export interface QbaseSyncConfig {
  mode: QbaseSyncMode;
  transport: QbaseSyncTransport;
  conflictPolicy: QbaseSyncConflictPolicy;
  blobsPull: QbaseSyncBlobsPull;
}

export interface QbaseConfig {
  protocol: string;
  vaultId?: string;
  name: string;
  roles: QbaseRoleMap;
  assets: QbaseAssetsConfig;
  humanOnlyPaths: string[];
  workspaces: QbaseWorkspacesConfig;
  sync: QbaseSyncConfig;
}

const VAULT_ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

export function formatVaultIdFromBytes(bytes: Uint8Array): string {
  if (bytes.length < 24) {
    throw new Error("formatVaultIdFromBytes requires at least 24 random bytes");
  }
  let suffix = "";
  for (let i = 0; i < 24; i += 1) {
    const byte = bytes[i] ?? 0;
    suffix += VAULT_ID_ALPHABET[byte % 36];
  }
  return `v_${suffix}`;
}

export function createDefaultConfig(name: string, vaultId?: string): QbaseConfig {
  return {
    protocol: "qbase/v0",
    ...(vaultId ? { vaultId } : {}),
    name,
    roles: {
      raw: "raw",
      inbox: "inbox",
      daily: "daily",
      projects: "projects",
      domains: "domains",
      wiki: "wiki",
      works: "works",
    },
    assets: {
      blobsDir: "assets/blobs",
      indexModule: "assets",
    },
    humanOnlyPaths: ["works/"],
    workspaces: {
      defaultRoot: "~/workspaces",
    },
    sync: {
      mode: "manual",
      transport: "none",
      conflictPolicy: "keep-both",
      blobsPull: "eager",
    },
  };
}

interface RawConfigWire {
  protocol?: unknown;
  vault_id?: unknown;
  name?: unknown;
  roles?: Record<string, unknown>;
  assets?: {
    blobs_dir?: unknown;
    index_module?: unknown;
  };
  human_only_paths?: unknown;
  workspaces?: {
    default_root?: unknown;
  };
  sync?: {
    mode?: unknown;
    transport?: unknown;
    conflict_policy?: unknown;
    blobs_pull?: unknown;
  };
}

function asEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

function asNonEmptyString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

export function parseConfigYaml(source: string): QbaseConfig {
  const raw = parse(source) as RawConfigWire | null;
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid .qbase/config.yaml: expected YAML mapping");
  }
  const protocol = asNonEmptyString(raw.protocol, "");
  if (protocol !== "qbase/v0") {
    throw new Error(`Unsupported qbase protocol: "${protocol || "(missing)"}" (expected "qbase/v0")`);
  }

  const defaults = createDefaultConfig(asNonEmptyString(raw.name, "my-qbase"));
  const roles = raw.roles ?? {};
  const humanOnlyPaths = Array.isArray(raw.human_only_paths)
    ? raw.human_only_paths.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : defaults.humanOnlyPaths;

  const vaultId = asNonEmptyString(raw.vault_id, "");

  const configured = raw.assets?.blobs_dir;
  const blobsDir = configured === undefined ? defaults.assets.blobsDir : asNonEmptyString(configured, "");
  if (/[\\:\0]/.test(blobsDir) || blobsDir.split("/").some(part => !part || part === "." || part === ".." || /[ .]$/.test(part))) {
    throw new Error("Invalid assets.blobs_dir: expected a safe relative path");
  }
  if (/^(?:\.git|\.qbase|repo\.git|backup-manifest\.json|\.qbase-backup\.lock)(?:\/|$)/i.test(blobsDir)) {
    throw new Error("Invalid assets.blobs_dir: reserved vault or backup directory");
  }
  return {
    protocol,
    ...(vaultId ? { vaultId } : {}),
    name: defaults.name,
    roles: {
      raw: asNonEmptyString(roles.raw, defaults.roles.raw),
      inbox: asNonEmptyString(roles.inbox, defaults.roles.inbox),
      daily: asNonEmptyString(roles.daily, defaults.roles.daily),
      projects: asNonEmptyString(roles.projects, defaults.roles.projects),
      domains: asNonEmptyString(roles.domains, defaults.roles.domains),
      wiki: asNonEmptyString(roles.wiki, defaults.roles.wiki),
      works: asNonEmptyString(roles.works, defaults.roles.works),
    },
    assets: {
      blobsDir,
      indexModule: asNonEmptyString(raw.assets?.index_module, defaults.assets.indexModule),
    },
    humanOnlyPaths,
    workspaces: {
      defaultRoot: asNonEmptyString(raw.workspaces?.default_root, defaults.workspaces.defaultRoot),
    },
    sync: {
      mode: asEnum(raw.sync?.mode, ["manual", "on-snapshot", "daemon"] as const, defaults.sync.mode),
      transport: asEnum(
        raw.sync?.transport,
        ["none", "git-and-blobs", "git-and-s3", "p2p", "managed"] as const,
        defaults.sync.transport,
      ),
      conflictPolicy: asEnum(
        raw.sync?.conflict_policy,
        ["keep-both", "manual"] as const,
        defaults.sync.conflictPolicy,
      ),
      blobsPull: asEnum(raw.sync?.blobs_pull, ["eager", "on-demand"] as const, defaults.sync.blobsPull),
    },
  };
}

export function serializeConfigYaml(config: QbaseConfig): string {
  const wire = {
    protocol: config.protocol,
    ...(config.vaultId ? { vault_id: config.vaultId } : {}),
    name: config.name,
    roles: config.roles,
    assets: {
      blobs_dir: config.assets.blobsDir,
      index_module: config.assets.indexModule,
    },
    human_only_paths: config.humanOnlyPaths,
    workspaces: {
      default_root: config.workspaces.defaultRoot,
    },
    sync: {
      mode: config.sync.mode,
      transport: config.sync.transport,
      conflict_policy: config.sync.conflictPolicy,
      blobs_pull: config.sync.blobsPull,
    },
  };
  return stringify(wire, { defaultStringType: "QUOTE_DOUBLE", defaultKeyType: "PLAIN" });
}
