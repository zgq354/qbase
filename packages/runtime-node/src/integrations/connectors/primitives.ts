import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve, sep, win32 } from "node:path";
import { checkLocalPath } from "../../vault/git.js";
import { pinnedRoot, rejectLinks } from "../../vault/pinned-root.js";
import { findQbaseRoot } from "../../vault/repo-fs.js";
import type {
  CodesignMetadataVerifier,
  ConnectorPlatform,
  PlistReader,
  SpawnDetachedFn,
  SpawnDetachedOptions,
  VerifiedVaultContext,
} from "./types.js";

export const OBSIDIAN_VAULT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export interface VerifiedMacOsAppBundle {
  bundlePath: string;
  bundleId: string;
  executablePath: string;
  cliPath?: string;
}

export interface InspectMacOsBundleOptions {
  readPlistKey?: PlistReader;
  optionalCliRelPaths?: readonly string[];
}

export function normalizePlatform(platform: string = process.platform): ConnectorPlatform {
  if (platform === "darwin") return "darwin";
  if (platform === "win32") return "win32";
  return "linux";
}

export function normalizeComparePath(p: string, platform: ConnectorPlatform): string {
  const trimmed =
    platform === "win32"
      ? p.replace(/[\\/]+$/, "") || p
      : p.replace(/\/+$/, "") || p;
  return platform === "darwin" || platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

export function stripSafeWindowsExtendedPrefix(
  raw: string,
  platform: ConnectorPlatform = normalizePlatform(),
): string {
  return platform === "win32" && /^\\\\\?\\[A-Za-z]:\\/.test(raw) ? raw.slice(4) : raw;
}

export function resolveOptionalProgramFiles(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env.ProgramFiles ?? env.PROGRAMFILES;
  if (value && /[\x00-\x1f\x7f]/.test(value)) return null;
  const raw = value?.trim();
  if (
    !raw || /[\x00-\x1f\x7f]/.test(raw) || /^\\\\/.test(raw) || /^\/\//.test(raw) ||
    !/^[A-Za-z]:[\\/]/.test(raw) || raw.split(/[\\/]+/).some((segment) => segment === "..")
  ) return null;
  return raw;
}

export async function pathAccessible(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export function isUnsafeRemoteOrRelativePath(
  raw: string,
  platform: ConnectorPlatform = normalizePlatform(),
): boolean {
  if (!raw || raw.includes("\0")) return true;
  if (/^\\\\/.test(raw) || /^\/\/[^/]/.test(raw)) return true;
  if (/^\\[?.]\\/.test(raw)) return true;
  if (platform === "win32" && !/^[A-Za-z]:[\\/]/.test(raw)) return true;
  return !(platform === "win32" ? win32.isAbsolute(raw) : isAbsolute(raw));
}

export function resolveValidatedSystemRoot(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.SystemRoot?.trim();
  if (!raw) return "C:\\Windows";
  if (
    raw.includes("\0") ||
    /^\\\\/.test(raw) ||
    /^\/\/[^/]/.test(raw) ||
    /^\\[?.]\\/.test(raw) ||
    !/^[A-Za-z]:[\\/]/.test(raw) ||
    raw.split(/[\\/]+/).some((seg) => seg === "..")
  ) {
    throw new Error("Invalid SystemRoot environment variable");
  }
  return raw;
}

export function assertAbsoluteExecutablePath(cmd: string, platform: ConnectorPlatform): void {
  if (!cmd || cmd.includes("\0")) {
    throw new Error("Executable path must be non-empty");
  }
  if (cmd.split(/[\\/]+/).some((seg) => seg === "..")) {
    throw new Error(`Executable path must not contain relative segments: ${cmd}`);
  }
  if (platform === "win32") {
    if (
      /^\\\\/.test(cmd) ||
      /^\/\/[^/]/.test(cmd) ||
      /^\\[?.]\\/.test(cmd) ||
      !/^[A-Za-z]:[\\/]/.test(cmd)
    ) {
      throw new Error(`Executable path must be a local absolute Windows path: ${cmd}`);
    }
    return;
  }
  if (!cmd.startsWith("/") || cmd.startsWith("//")) {
    throw new Error(`Executable path must be an absolute POSIX path: ${cmd}`);
  }
}

export async function verifyOptionalSqliteSidecar(sidecarPath: string): Promise<boolean> {
  try {
    await rejectLinks(sidecarPath);
    const info = await lstat(sidecarPath);
    return !info.isSymbolicLink() && info.isFile();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === "ENOENT";
  }
}

export async function verifyVaultDirectory(
  cwd: string,
  platform: ConnectorPlatform = normalizePlatform(),
): Promise<VerifiedVaultContext> {
  const repoRoot = await findQbaseRoot(cwd);
  checkLocalPath(repoRoot);
  const pinned = pinnedRoot.getStore();
  if (pinned) {
    if (resolve(repoRoot) !== repoRoot) throw new Error("Unsafe vault root");
    await rejectLinks(repoRoot);
  }
  const info = await lstat(repoRoot, { bigint: true });
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("Vault directory is unavailable or invalid");
  }
  const canonical = await realpath(repoRoot);
  if (pinned && canonical !== pinned) {
    throw new Error("Vault root does not match pinned root");
  }
  return {
    vaultRoot: canonical,
    platform,
    ...(info.ino !== 0n ? { dev: info.dev, ino: info.ino } : {}),
  };
}

export async function reverifyVaultDirectory(vaultCtx: VerifiedVaultContext): Promise<void> {
  checkLocalPath(vaultCtx.vaultRoot);
  await rejectLinks(vaultCtx.vaultRoot);
  const pinned = pinnedRoot.getStore();
  if (pinned && vaultCtx.vaultRoot !== pinned) {
    throw new Error("Vault root does not match pinned root");
  }
  const info = await lstat(vaultCtx.vaultRoot, { bigint: true });
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("Vault directory is unavailable or invalid");
  }
  const canonical = await realpath(vaultCtx.vaultRoot);
  if (canonical !== vaultCtx.vaultRoot) {
    throw new Error("Vault directory changed before launch");
  }
  if (vaultCtx.dev !== undefined && vaultCtx.ino !== undefined && info.ino !== 0n) {
    if (info.dev !== vaultCtx.dev || info.ino !== vaultCtx.ino) {
      throw new Error("Vault directory identity changed before launch");
    }
  }
}

export type FixedExecutableKind = "open" | "plutil" | "codesign" | "explorer" | "rundll32" | "xdg-open";

export function resolveSystemExecutable(
  kind: FixedExecutableKind,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (kind === "open") return "/usr/bin/open";
  if (kind === "plutil") return "/usr/bin/plutil";
  if (kind === "codesign") return "/usr/bin/codesign";
  if (kind === "xdg-open") return "/usr/bin/xdg-open";
  const systemRoot = resolveValidatedSystemRoot(env);
  if (kind === "explorer") return join(systemRoot, "explorer.exe");
  return join(systemRoot, "System32", "rundll32.exe");
}

export const spawnDetachedFixed: SpawnDetachedFn = async (
  cmd: string,
  args: string[],
  options?: SpawnDetachedOptions,
): Promise<void> => {
  const platform = options?.platform ?? normalizePlatform();
  assertAbsoluteExecutablePath(cmd, platform);
  const timeoutMs = options?.timeoutMs ?? 1500;
  const ignoreWinExit = options?.ignoreExitCodeOnWin32 ?? true;

  await new Promise<void>((resolveOp, rejectOp) => {
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectOp(err);
      else resolveOp();
    };
    // windows-hide-exempt: GUI application launcher must display its window on Windows
    const child = spawn(cmd, args, {
      stdio: "ignore",
      detached: true,
      shell: false,
      ...(platform === "win32"
        ? {
            ...(options?.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
            ...(options?.cwd ? { cwd: options.cwd } : {}),
          }
        : {}),
    });
    child.once("error", (err) => done(err));
    child.once("exit", (code, signal) => {
      if (platform === "win32" && ignoreWinExit) return done();
      if (code === 0) return done();
      done(new Error(`Launcher exited with code=${code ?? "null"}, signal=${signal ?? "null"}`));
    });
    const timer = setTimeout(() => {
      child.unref();
      done();
    }, timeoutMs);
    timer.unref?.();
  });
};

export async function launchSystemDirectory(
  dirPath: string,
  platform: ConnectorPlatform = normalizePlatform(),
  env: NodeJS.ProcessEnv = process.env,
  spawnFn: SpawnDetachedFn = spawnDetachedFixed,
  action: "reveal" | "open" = "reveal",
): Promise<void> {
  const systemRoot = platform === "win32" ? resolveValidatedSystemRoot(env) : undefined;
  const cmd =
    platform === "darwin"
      ? resolveSystemExecutable("open", env)
      : platform === "win32"
        ? resolveSystemExecutable("explorer", env)
        : resolveSystemExecutable("xdg-open", env);
  const selectPath = dirPath.replace(/[\\/]+$/, "");
  const canSelectWindowsPath =
    platform === "win32" &&
    action === "reveal" &&
    !/^[a-z]:[\\/]*$/i.test(dirPath) &&
    !/[,"\r\n\0]/.test(selectPath);
  const args = action === "open"
    ? [dirPath]
    : platform === "darwin"
      ? ["-R", dirPath]
      : canSelectWindowsPath
        ? [`/select,"${selectPath}"`]
        : [dirPath];
  await spawnFn(cmd, args, {
    platform,
    ...(systemRoot ? { cwd: systemRoot } : {}),
    ...(canSelectWindowsPath ? { windowsVerbatimArguments: true } : {}),
  });
}

export async function launchObsidianUri(
  uri: string,
  platform: ConnectorPlatform = normalizePlatform(),
  env: NodeJS.ProcessEnv = process.env,
  spawnFn: SpawnDetachedFn = spawnDetachedFixed,
): Promise<void> {
  if (!uri.startsWith("obsidian://open?vault=") || uri.includes("\0")) {
    throw new Error("Unsupported external URI");
  }
  const vaultId = uri.slice("obsidian://open?vault=".length);
  if (!OBSIDIAN_VAULT_ID_PATTERN.test(vaultId)) {
    throw new Error("Invalid Obsidian vault identifier");
  }

  const systemRoot = platform === "win32" ? resolveValidatedSystemRoot(env) : undefined;
  const cmd =
    platform === "darwin"
      ? resolveSystemExecutable("open", env)
      : platform === "win32"
        ? resolveSystemExecutable("rundll32", env)
        : resolveSystemExecutable("xdg-open", env);
  const args = platform === "win32" ? ["url.dll,FileProtocolHandler", uri] : [uri];

  await spawnFn(cmd, args, {
    platform,
    ...(systemRoot ? { cwd: systemRoot } : {}),
  });
}

export const readMacOsPlistKey: PlistReader = async (plistPath: string, key: string): Promise<string | null> => {
  if (!key || key.includes("\0") || !/^[A-Za-z0-9._-]+$/.test(key)) return null;
  return new Promise<string | null>((resolveOp) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const MAX_BYTES = 8192;

    const done = (val: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveOp(val);
    };

    const child = spawn(resolveSystemExecutable("plutil"), ["-extract", key, "raw", "--", plistPath], {
      stdio: ["ignore", "pipe", "ignore"],
      shell: false,
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BYTES) {
        child.kill();
        done(null);
        return;
      }
      chunks.push(chunk);
    });

    child.once("error", () => done(null));
    child.once("close", (code) => {
      if (code !== 0) return done(null);
      // Only strip trailing newline from plutil output; never trim leading/trailing spaces
      // so spoofed identifiers with whitespace cannot pass exact allowlist checks.
      const text = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
      done(text || null);
    });

    const timer = setTimeout(() => {
      child.kill();
      done(null);
    }, 3000);
    timer.unref?.();
  });
};

export const verifyMacOsCodesignMetadata: CodesignMetadataVerifier = async (
  bundlePath: string,
  expectedIdentifier: string,
): Promise<boolean> => {
  return new Promise<boolean>((resolveOp) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const MAX_BYTES = 16384;

    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveOp(ok);
    };

    // Offline metadata inspection only (-dv); never invoke slow/OCSP --verify.
    const child = spawn(resolveSystemExecutable("codesign"), ["-dv", "--", bundlePath], {
      stdio: ["ignore", "ignore", "pipe"],
      shell: false,
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BYTES) {
        child.kill();
        done(false);
        return;
      }
      chunks.push(chunk);
    });

    child.once("error", () => done(false));
    child.once("close", (code) => {
      if (code !== 0) return done(false);
      const output = Buffer.concat(chunks).toString("utf8");
      let identifier: string | null = null;
      let teamId: string | null = null;
      for (const line of output.split(/\r?\n/)) {
        if (line.startsWith("Identifier=")) {
          identifier = line.slice("Identifier=".length);
        } else if (line.startsWith("TeamIdentifier=")) {
          teamId = line.slice("TeamIdentifier=".length);
        }
      }
      done(
        identifier === expectedIdentifier &&
          teamId !== null &&
          teamId.length > 0 &&
          teamId !== "not set",
      );
    });

    const timer = setTimeout(() => {
      child.kill();
      done(false);
    }, 3000);
    timer.unref?.();
  });
};

function isPathStrictlyInside(childReal: string, parentReal: string): boolean {
  const prefix = parentReal.endsWith(sep) ? parentReal : `${parentReal}${sep}`;
  return childReal.startsWith(prefix);
}

export async function verifyBundleEmbeddedExecutable(
  canonicalBundlePath: string,
  relPath: string,
): Promise<string | null> {
  if (!relPath || relPath.includes("\0") || relPath.startsWith("/") || relPath.startsWith("\\")) {
    return null;
  }
  const parts = relPath.split(/[\\/]+/);
  if (parts.some((part) => !part || part === "." || part === "..")) {
    return null;
  }

  const candidate = join(canonicalBundlePath, ...parts);
  try {
    await rejectLinks(candidate);
    const info = await lstat(candidate);
    if (info.isSymbolicLink() || !info.isFile()) return null;
    await access(candidate, constants.X_OK);
    const canonical = await realpath(candidate);
    if (!isPathStrictlyInside(canonical, canonicalBundlePath)) return null;
    return canonical;
  } catch {
    return null;
  }
}

export async function inspectMacOsAppBundle(
  bundlePath: string,
  allowedBundleIds: readonly string[],
  options?: InspectMacOsBundleOptions,
): Promise<VerifiedMacOsAppBundle | null> {
  if (!bundlePath.endsWith(".app") || isUnsafeRemoteOrRelativePath(bundlePath, "darwin")) {
    return null;
  }

  try {
    await rejectLinks(bundlePath);
    const bundleInfo = await lstat(bundlePath);
    if (bundleInfo.isSymbolicLink() || !bundleInfo.isDirectory()) return null;
    const canonicalBundle = await realpath(bundlePath);

    const plistPath = join(bundlePath, "Contents", "Info.plist");
    await rejectLinks(plistPath);
    const plistInfo = await lstat(plistPath);
    if (plistInfo.isSymbolicLink() || !plistInfo.isFile()) return null;

    const readKey = options?.readPlistKey ?? readMacOsPlistKey;
    const bundleId = await readKey(plistPath, "CFBundleIdentifier");
    if (!bundleId || !allowedBundleIds.includes(bundleId)) return null;

    const executableName = await readKey(plistPath, "CFBundleExecutable");
    if (
      !executableName ||
      executableName === "." ||
      executableName === ".." ||
      executableName.includes("/") ||
      executableName.includes("\\") ||
      executableName.includes("\0")
    ) {
      return null;
    }

    const macosDir = join(bundlePath, "Contents", "MacOS");
    await rejectLinks(macosDir);
    const macosInfo = await lstat(macosDir);
    if (macosInfo.isSymbolicLink() || !macosInfo.isDirectory()) return null;

    const exePath = join(macosDir, executableName);
    await rejectLinks(exePath);
    const exeInfo = await lstat(exePath);
    if (exeInfo.isSymbolicLink() || !exeInfo.isFile()) return null;
    await access(exePath, constants.X_OK);
    const canonicalExe = await realpath(exePath);
    if (!isPathStrictlyInside(canonicalExe, canonicalBundle)) return null;

    let cliPath: string | undefined;
    for (const rel of options?.optionalCliRelPaths ?? []) {
      const verifiedCli = await verifyBundleEmbeddedExecutable(canonicalBundle, rel);
      if (verifiedCli) {
        cliPath = verifiedCli;
        break;
      }
    }

    return {
      bundlePath: canonicalBundle,
      bundleId,
      executablePath: canonicalExe,
      ...(cliPath ? { cliPath } : {}),
    };
  } catch {
    return null;
  }
}
