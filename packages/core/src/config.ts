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

export interface QbaseConfig {
  protocol: string;
  name: string;
  roles: QbaseRoleMap;
  assets: QbaseAssetsConfig;
  humanOnlyPaths: string[];
  workspaces: QbaseWorkspacesConfig;
}

export function createDefaultConfig(name: string): QbaseConfig {
  return {
    protocol: "qbase/v0",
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
  };
}

interface RawConfigWire {
  protocol?: unknown;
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

  return {
    protocol,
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
      blobsDir: asNonEmptyString(raw.assets?.blobs_dir, defaults.assets.blobsDir).replace(/^\/+|\/+$/g, ""),
      indexModule: asNonEmptyString(raw.assets?.index_module, defaults.assets.indexModule),
    },
    humanOnlyPaths,
    workspaces: {
      defaultRoot: asNonEmptyString(raw.workspaces?.default_root, defaults.workspaces.defaultRoot),
    },
  };
}

export function serializeConfigYaml(config: QbaseConfig): string {
  const wire = {
    protocol: config.protocol,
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
  };
  return stringify(wire, { defaultStringType: "QUOTE_DOUBLE", defaultKeyType: "PLAIN" });
}
