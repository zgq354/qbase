import { homedir } from "node:os";
import { join } from "node:path";
import {
  inspectMacOsAppBundle,
  isUnsafeRemoteOrRelativePath,
  resolveSystemExecutable,
  spawnDetachedFixed,
  verifyMacOsCodesignMetadata,
} from "./primitives.js";
import type { WorkBuddyAppDetectionOptions, WorkBuddyAppDetectionResult, WorkBuddyPlatformDriver } from "./types.js";

export const WORKBUDDY_MACOS_BUNDLE_IDS = ["com.tencent.workbuddy.mac"] as const;

export function defaultWorkBuddyMacOsCandidates(home: string): string[] {
  return ["/Applications/WorkBuddy.app", join(home, "Applications", "WorkBuddy.app")];
}

async function detect(options?: WorkBuddyAppDetectionOptions): Promise<WorkBuddyAppDetectionResult> {
  const candidates = options?.appPaths ?? defaultWorkBuddyMacOsCandidates(options?.homeDir ?? homedir());
  for (const candidate of candidates) {
    if (!candidate || candidate.includes("\0") || isUnsafeRemoteOrRelativePath(candidate, "darwin")) continue;
    const verified = await inspectMacOsAppBundle(candidate, WORKBUDDY_MACOS_BUNDLE_IDS, {
      ...(options?.readPlistKey ? { readPlistKey: options.readPlistKey } : {}),
    });
    if (verified) return { installed: true, appPath: verified.bundlePath, bundleId: verified.bundleId };
  }
  return { installed: false };
}

async function verifyForLaunch(appPath: string, options?: WorkBuddyAppDetectionOptions) {
  const verified = await inspectMacOsAppBundle(appPath, WORKBUDDY_MACOS_BUNDLE_IDS, {
    ...(options?.readPlistKey ? { readPlistKey: options.readPlistKey } : {}),
  });
  if (!verified) return null;
  if (!verified.bundlePath.startsWith("/Applications/")) {
    const verifyCodesign = options?.verifyCodesign ?? verifyMacOsCodesignMetadata;
    if (!(await verifyCodesign(verified.bundlePath, verified.bundleId))) {
      throw new Error("WorkBuddy bundle failed offline codesign metadata check");
    }
  }
  return { appPath: verified.bundlePath, bundleId: verified.bundleId };
}

async function launchUri(uri: string, app: { appPath: string }, options?: WorkBuddyAppDetectionOptions & { spawnDetached?: import("./types.js").SpawnDetachedFn }) {
  await (options?.spawnDetached ?? spawnDetachedFixed)(resolveSystemExecutable("open", options?.env), ["-a", app.appPath, uri], { platform: "darwin" });
}

export const workbuddyDarwinDriver: WorkBuddyPlatformDriver = { detect, verifyForLaunch, launchUri };
