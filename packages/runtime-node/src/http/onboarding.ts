import { access, lstat, mkdir, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path";
import type {
  CloudSyncWarning,
  ObsidianDiscoveredVault,
  OnboardingContext,
  SessionKind,
  VaultAttachResult,
  VaultCreateLayout,
  VaultCreateResult,
  VaultProbeResult,
  VaultSummaryPlatform,
} from "@qbase/core/daemon-protocol";
import { runInit } from "../vault/commands.js";
import { LinkedPathError, pinnedRoot, rejectLinks } from "../vault/pinned-root.js";
import { loadConfig } from "../vault/repo-fs.js";
import { listRegisteredVaults, registerVault } from "../runtime/runtime-registry.js";
import { listLocalObsidianVaults, type ObsidianDetectionOptions } from "../integrations/vault-summary.js";

export class OnboardingBadRequestError extends Error {
  readonly code = "BAD_REQUEST" as const;
  constructor(message: string) {
    super(message);
    this.name = "OnboardingBadRequestError";
  }
}

export class OnboardingForbiddenError extends Error {
  readonly code = "FORBIDDEN" as const;
  constructor(message: string) {
    super(message);
    this.name = "OnboardingForbiddenError";
  }
}

export class OnboardingConflictError extends Error {
  readonly code: "CONFLICT" | "CODE_REPO_CONFIRM_REQUIRED";
  constructor(message: string, code: "CONFLICT" | "CODE_REPO_CONFIRM_REQUIRED" = "CONFLICT") {
    super(message);
    this.name = "OnboardingConflictError";
    this.code = code;
  }
}

export interface OnboardingOptions {
  homeDir?: string;
  platform?: VaultSummaryPlatform;
  obsidian?: ObsidianDetectionOptions;
}

// Optional test-only runtime hooks for loopback integration tests.
let onboardingHooks: OnboardingOptions | null = null;

export function setOnboardingHooksForTest(hooks: OnboardingOptions | null): void {
  onboardingHooks = hooks;
}

function normalizePlatform(platform: string = process.platform): VaultSummaryPlatform {
  if (platform === "darwin") return "darwin";
  if (platform === "win32") return "win32";
  return "linux";
}

function normalizeLexical(p: string, platform: VaultSummaryPlatform): string {
  const trimmed = p.replace(/[\\/]+$/, "") || p;
  return platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

async function samePathOrInode(a: string, b: string, platform: VaultSummaryPlatform): Promise<boolean> {
  const [sa, sb] = await Promise.all([
    stat(a, { bigint: true }).catch(() => null),
    stat(b, { bigint: true }).catch(() => null),
  ]);
  if (sa && sb && sa.ino !== 0n && sb.ino !== 0n) {
    return sa.dev === sb.dev && sa.ino === sb.ino;
  }
  return normalizeLexical(resolve(a), platform) === normalizeLexical(resolve(b), platform);
}

export function defaultVaultRoot(options?: OnboardingOptions): string {
  const effective = options ?? onboardingHooks ?? undefined;
  const home = effective?.homeDir ?? homedir();
  return join(home, "qbase");
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

export function validateVaultName(rawName: unknown): string {
  if (typeof rawName !== "string") {
    throw new OnboardingBadRequestError("知识库名称不能为空");
  }
  const trimmed = rawName.trim();
  if (!trimmed || trimmed.length > 120) {
    throw new OnboardingBadRequestError("知识库名称长度需在 1 到 120 个字符之间");
  }
  if (
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    hasControlChars(trimmed)
  ) {
    throw new OnboardingBadRequestError("知识库名称不能包含路径分隔符或特殊控制字符");
  }
  return trimmed;
}

export function validateOnboardingPath(rawPath: unknown, platform: VaultSummaryPlatform = normalizePlatform()): string {
  if (typeof rawPath !== "string") {
    throw new OnboardingBadRequestError("目录路径无效");
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0") || hasControlChars(trimmed)) {
    throw new OnboardingBadRequestError("目录路径包含无效字符");
  }
  // Reject Windows UNC paths, device namespace paths (\\?\, \\.\), and network share paths BEFORE any fs access.
  if (/^\\\\/.test(trimmed) || /^\/\/[^/]/.test(trimmed) || /^\\[?.]\\/.test(trimmed)) {
    throw new OnboardingBadRequestError("不支持网络共享路径或设备命名空间路径");
  }
  if (platform === "win32" && !/^[A-Za-z]:[\\/]/.test(trimmed)) {
    throw new OnboardingBadRequestError("目录路径必须包含本地盘符");
  }
  if (!isAbsolute(trimmed)) {
    throw new OnboardingBadRequestError("目录路径必须是绝对路径");
  }
  const resolved = resolve(trimmed);
  const parsed = parse(resolved);
  if (resolved === parsed.root) {
    throw new OnboardingBadRequestError("不能选择文件系统根目录作为知识库目录");
  }
  return resolved;
}

export function detectCloudSyncWarning(
  absPath: string,
  options?: OnboardingOptions,
): CloudSyncWarning | undefined {
  const effective = options ?? onboardingHooks ?? undefined;
  const platform = effective?.platform ?? normalizePlatform();
  const home = effective?.homeDir ?? homedir();
  const norm = absPath.replace(/\\/g, "/");
  const lower = norm.toLowerCase();

  if (
    lower.includes("/library/mobile documents/") ||
    lower.includes("/icloud drive/") ||
    lower.includes("/iclouddrive/")
  ) {
    return {
      provider: "icloud",
      message: "检测到该路径位于 iCloud 云盘同步目录中，云盘占位符可能导致版本库损坏，建议改选本机普通目录（如 ~/qbase）。",
    };
  }
  if (/(^|\/)onedrive([^/]*)\//i.test(norm) || /\/onedrive$/i.test(norm)) {
    return {
      provider: "onedrive",
      message: "检测到该路径位于 OneDrive 同步目录中，云盘同步可能与本地版本记录冲突，建议改选本机普通目录。",
    };
  }
  if (/(^|\/)dropbox(\/|$)/i.test(norm)) {
    return {
      provider: "dropbox",
      message: "检测到该路径位于 Dropbox 同步目录中，实时同步可能损坏本地版本索引，建议改选本机普通目录。",
    };
  }
  if (
    lower.includes("/google drive/") ||
    lower.includes("/cloudstorage/googledrive") ||
    lower.includes("/my drive/")
  ) {
    return {
      provider: "google_drive",
      message: "检测到该路径位于 Google Drive 同步目录中，建议改选本机普通目录以保证版本稳定。",
    };
  }

  if (platform === "darwin" || platform === "win32") {
    const homeLower = home.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    const pathLower = lower.replace(/\/+$/, "");
    const desktopPrefix = `${homeLower}/desktop`;
    const documentsPrefix = `${homeLower}/documents`;
    if (
      pathLower === desktopPrefix ||
      pathLower.startsWith(`${desktopPrefix}/`) ||
      pathLower === documentsPrefix ||
      pathLower.startsWith(`${documentsPrefix}/`)
    ) {
      return {
        provider: "desktop_documents",
        message: "「桌面」和「文稿」目录常被系统云盘（iCloud / OneDrive）自动接管，如已开启云同步，建议改放到独立本机目录。",
      };
    }
  }

  return undefined;
}

async function existsReadable(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

const STRONG_CODE_MARKERS = [
  "package.json",
  "Cargo.toml",
  "go.mod",
  "pyproject.toml",
  "pom.xml",
  "build.gradle",
  "CMakeLists.txt",
] as const;

async function hasVaultConfig(root: string): Promise<boolean> {
  const path = join(root, ".qbase", "config.yaml");
  await checkNotSymlinkChain(path);
  return existsReadable(path);
}

async function checkNotSymlinkChain(targetPath: string): Promise<void> {
  try {
    await rejectLinks(targetPath);
  } catch (err) {
    if (err instanceof LinkedPathError) {
      throw new OnboardingBadRequestError("目录路径包含符号链接，不支持接入");
    }
    throw err;
  }
}

async function isAuthorizedForBrowserProbe(
  absPath: string,
  platform: VaultSummaryPlatform,
  effective?: OnboardingOptions,
): Promise<boolean> {
  const defaultRoot = resolve(defaultVaultRoot(effective));
  if (await samePathOrInode(absPath, defaultRoot, platform)) return true;

  // Direct safe child of defaultRoot (e.g. ~/qbase/<name>)
  if (await samePathOrInode(dirname(absPath), defaultRoot, platform)) return true;

  const [registered, obsidian] = await Promise.all([
    listRegisteredVaults(),
    listLocalObsidianVaults(effective?.obsidian),
  ]);

  for (const v of registered) {
    if (await samePathOrInode(absPath, v.path, platform)) return true;
  }
  for (const v of obsidian.vaults) {
    if (await samePathOrInode(absPath, v.path, platform)) return true;
  }
  return false;
}

export async function getOnboardingContext(
  sessionKind: SessionKind,
  options?: OnboardingOptions,
): Promise<OnboardingContext> {
  const effective = options ?? onboardingHooks ?? undefined;
  const platform = effective?.platform ?? normalizePlatform();
  const root = defaultVaultRoot(effective);

  const [obsidian, registered] = await Promise.all([
    listLocalObsidianVaults(effective?.obsidian),
    listRegisteredVaults(),
  ]);

  const obsidianVaults: ObsidianDiscoveredVault[] = await Promise.all(
    obsidian.vaults.map(async (v) => {
      const isQbase = await hasVaultConfig(v.path).catch(() => false);
      let isRegistered = false;
      for (const r of registered) {
        if (await samePathOrInode(v.path, r.path, platform)) {
          isRegistered = true;
          break;
        }
      }
      return {
        name: v.name,
        path: v.path,
        registered: isRegistered,
        isQbase,
      };
    }),
  );

  return {
    defaultRoot: root,
    sessionKind,
    obsidianInstalled: obsidian.installed,
    obsidianVaults,
  };
}

export async function probeVaultPath(
  rawPath: unknown,
  sessionKind: SessionKind = "desktop",
  options?: OnboardingOptions,
): Promise<VaultProbeResult> {
  const effective = options ?? onboardingHooks ?? undefined;
  const platform = effective?.platform ?? normalizePlatform();
  const absPath = validateOnboardingPath(rawPath, platform);

  // Enforce browser path-probing isolation BEFORE any filesystem inspection or directory enumeration.
  if (sessionKind === "browser") {
    const allowed = await isAuthorizedForBrowserProbe(absPath, platform, effective);
    if (!allowed) {
      throw new OnboardingForbiddenError(
        "浏览器模式仅支持探测默认目录、已登记知识库或本机已识别的 Obsidian 仓库。",
      );
    }
  }

  await checkNotSymlinkChain(absPath);

  const cloudSyncWarning = detectCloudSyncWarning(absPath, effective);
  const registered = await listRegisteredVaults();
  let alreadyRegistered = false;
  for (const r of registered) {
    if (await samePathOrInode(absPath, r.path, platform)) {
      alreadyRegistered = true;
      break;
    }
  }

  let info;
  try {
    info = await lstat(absPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return {
        kind: "empty_new",
        exists: false,
        alreadyRegistered,
        hasObsidian: false,
        ...(cloudSyncWarning ? { cloudSyncWarning } : {}),
      };
    }
    throw new OnboardingBadRequestError("无法访问目标目录");
  }

  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new OnboardingBadRequestError("所选路径不是有效文件夹");
  }

  const canonical = await realpath(absPath);
  const hasQbase = await hasVaultConfig(canonical);
  const hasObsidian = await existsReadable(join(canonical, ".obsidian"));

  if (hasQbase) {
    return {
      kind: "existing_qbase",
      exists: true,
      alreadyRegistered,
      hasObsidian,
      ...(cloudSyncWarning ? { cloudSyncWarning } : {}),
    };
  }

  const entries = await readdir(canonical).catch(() => [] as string[]);
  const entrySet = new Set(entries);
  const codeSignals: string[] = [];
  if (entrySet.has(".git")) codeSignals.push(".git");
  for (const marker of STRONG_CODE_MARKERS) {
    if (entrySet.has(marker)) codeSignals.push(marker);
  }

  const hasStrongCodeMarker = codeSignals.some((s) => s !== ".git");
  const isBareGitCodeRepo = entrySet.has(".git") && !hasObsidian;
  if (hasStrongCodeMarker || isBareGitCodeRepo) {
    return {
      kind: "code_repo_warning",
      exists: true,
      alreadyRegistered,
      hasObsidian,
      codeSignals,
      ...(cloudSyncWarning ? { cloudSyncWarning } : {}),
    };
  }

  if (entries.length === 0) {
    return {
      kind: "empty_new",
      exists: true,
      alreadyRegistered,
      hasObsidian: false,
      ...(cloudSyncWarning ? { cloudSyncWarning } : {}),
    };
  }

  return {
    kind: "plain_or_obsidian",
    exists: true,
    alreadyRegistered,
    hasObsidian,
    ...(cloudSyncWarning ? { cloudSyncWarning } : {}),
  };
}

export async function createVaultFromOnboarding(
  params: {
    name: unknown;
    parentDir?: unknown;
    layout: unknown;
    sessionKind: SessionKind;
  },
  options?: OnboardingOptions,
): Promise<VaultCreateResult> {
  const effective = options ?? onboardingHooks ?? undefined;
  const platform = effective?.platform ?? normalizePlatform();
  const name = validateVaultName(params.name);
  const layout: VaultCreateLayout =
    params.layout === "standard" || params.layout === "minimal"
      ? params.layout
      : (() => {
          throw new OnboardingBadRequestError("起步结构参数无效");
        })();

  const defaultRoot = resolve(defaultVaultRoot(effective));
  let parentDir: string;

  if (params.parentDir === undefined || params.parentDir === null || params.parentDir === "") {
    parentDir = defaultRoot;
  } else {
    const validatedParent = validateOnboardingPath(params.parentDir, platform);
    if (params.sessionKind === "browser") {
      if (!(await samePathOrInode(validatedParent, defaultRoot, platform))) {
        throw new OnboardingForbiddenError(
          "浏览器模式仅支持在默认目录中新建知识库；如需自定义目录，请使用桌面端或终端运行 qbase init。",
        );
      }
      parentDir = defaultRoot;
    } else {
      parentDir = validatedParent;
    }
  }

  // Ensure parentDir exists (create defaultRoot automatically; for custom desktop parentDir require existing non-symlink dir)
  if (await samePathOrInode(parentDir, defaultRoot, platform)) {
    await checkNotSymlinkChain(parentDir);
    await mkdir(parentDir, { recursive: true });
    await checkNotSymlinkChain(parentDir);
  } else {
    await checkNotSymlinkChain(parentDir);
    let pInfo;
    try {
      pInfo = await lstat(parentDir);
    } catch {
      throw new OnboardingBadRequestError("所选父目录不存在");
    }
    if (pInfo.isSymbolicLink() || !pInfo.isDirectory()) {
      throw new OnboardingBadRequestError("所选父目录不是有效文件夹");
    }
  }

  const canonicalParent = await realpath(parentDir);
  const targetPath = join(canonicalParent, name);
  await checkNotSymlinkChain(targetPath);

  // Refuse to overwrite an existing non-empty directory or existing qbase vault
  try {
    const existing = await lstat(targetPath);
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new OnboardingConflictError("目标路径已存在同名文件");
    }
    const items = await readdir(targetPath);
    if (items.length > 0) {
      throw new OnboardingConflictError("目标目录已存在且不为空，请改用「接入已有文件夹」或更换名称");
    }
  } catch (err) {
    if (err instanceof OnboardingConflictError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw new OnboardingBadRequestError("无法检查目标目录状态");
    }
  }

  try {
    await pinnedRoot.run(targetPath, () => runInit(targetPath, { name, layout, skipGit: false }));
  } catch (err) {
    if (
      err instanceof LinkedPathError ||
      (err instanceof Error && /Unsupported linked or special Git storage/.test(err.message))
    ) {
      throw new OnboardingBadRequestError("目标目录包含符号链接或不受支持的 Git 存储链接，不支持初始化");
    }
    throw err;
  }
  const canonicalTarget = await realpath(targetPath);
  const reg = await registerVault(canonicalTarget, { explicit: true });
  if (!reg.entry) {
    throw new Error("Failed to register newly created vault");
  }

  return {
    vaultKey: reg.entry.vaultKey,
    name: reg.entry.name,
    path: reg.entry.path,
  };
}

export async function attachVaultFromOnboarding(
  params: {
    path: unknown;
    confirmCodeRepo?: unknown;
    sessionKind: SessionKind;
  },
  options?: OnboardingOptions,
): Promise<VaultAttachResult> {
  const effective = options ?? onboardingHooks ?? undefined;
  const platform = effective?.platform ?? normalizePlatform();
  const absPath = validateOnboardingPath(params.path, platform);
  const confirmCodeRepo = params.confirmCodeRepo === true;

  let existingOnly = false;
  // Browser authorization runs BEFORE any directory enumeration.
  if (params.sessionKind === "browser") {
    const obsidian = await listLocalObsidianVaults(effective?.obsidian);
    let isKnownObsidian = false;
    for (const v of obsidian.vaults) {
      if (await samePathOrInode(absPath, v.path, platform)) {
        isKnownObsidian = true;
        break;
      }
    }
    if (!isKnownObsidian) {
      existingOnly = true;
      await checkNotSymlinkChain(absPath);
      const hasExistingQbase = await hasVaultConfig(absPath);
      if (!hasExistingQbase) {
        throw new OnboardingForbiddenError(
          "浏览器模式仅支持接入已有的 qbase 知识库或本机已验证的 Obsidian 仓库；如需接入任意文件夹，请使用桌面端或终端运行 qbase init。",
        );
      }
    }
  }

  await checkNotSymlinkChain(absPath);

  let info;
  try {
    info = await lstat(absPath);
  } catch {
    throw new OnboardingBadRequestError("所选目录不存在");
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new OnboardingBadRequestError("所选路径不是有效文件夹");
  }

  const canonical = await realpath(absPath);
  const probe = await probeVaultPath(canonical, "desktop", effective);

  if (existingOnly && probe.kind !== "existing_qbase") {
    throw new OnboardingForbiddenError("知识库配置已变化，请重新选择已有知识库");
  }
  if (probe.kind === "existing_qbase") {
    const config = await loadConfig(canonical);
    const reg = await registerVault(canonical, { explicit: true });
    if (!reg.entry) throw new Error("Failed to register existing vault");
    return {
      vaultKey: reg.entry.vaultKey,
      name: config.name || reg.entry.name,
      path: reg.entry.path,
      mode: "attached",
    };
  }

  if (probe.kind === "code_repo_warning" && !confirmCodeRepo) {
    throw new OnboardingConflictError(
      "检测到该目录包含代码仓库特征文件，需要二次确认后才可初始化接入。",
      "CODE_REPO_CONFIRM_REQUIRED",
    );
  }

  // Non-destructive minimal kernel initialization (never adds extra starter folders,
  // and only stages seeded metadata files so existing binary attachments respect Binary Guard).
  try {
    await pinnedRoot.run(canonical, () =>
      runInit(canonical, {
        name: basename(canonical) || "vault",
        layout: "minimal",
        skipGit: false,
      }),
    );
  } catch (err) {
    if (
      err instanceof LinkedPathError ||
      (err instanceof Error && /Unsupported linked or special Git storage/.test(err.message))
    ) {
      throw new OnboardingBadRequestError("目标目录包含符号链接或不受支持的 Git 存储链接，不支持初始化接入");
    }
    throw err;
  }
  const reg = await registerVault(canonical, { explicit: true });
  if (!reg.entry) throw new Error("Failed to register attached vault");

  return {
    vaultKey: reg.entry.vaultKey,
    name: reg.entry.name,
    path: reg.entry.path,
    mode: "initialized",
  };
}
