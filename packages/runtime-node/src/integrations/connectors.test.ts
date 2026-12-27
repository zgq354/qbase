import { launchSystemDirectory } from "./connectors/primitives.js";
import { VaultEvents } from "../runtime/vault-events.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import { decodeIntegrationsStatus } from "@qbase/core/daemon-protocol";
import { runInit } from "../vault/commands.js";
import {
  assertValidCodexUri,
  buildCodexOpenUri,
  CODEX_EMBEDDED_CLI_REL_PATH,
  CODEX_EMBEDDED_CLI_REL_PATHS,
  CODEX_MACOS_BUNDLE_IDS,
  CODEX_STARTER_PROMPT,
  CODEX_THREAD_ID_PATTERN,
  CODEX_WINDOWS_ALIAS_NAME,
  CODEX_WINDOWS_PACKAGE_FAMILY,
  defaultCodexWindowsCandidates,
  CodexAppNotInstalledError,
  codexConnector,
  detectCodexApp,
  findLatestCodexStateDbPath,
  findLatestCodexThreadForVault,
  inspectWindowsCodexExe,
  launchCodexApp,
  launchCodexUri,
  MAX_CODEX_URI_LENGTH,
} from "./connectors/codex.js";
import {
  defaultObsidianPaths,
  detectObsidianVault,
  launchObsidianUri,
  registerObsidianVault,
  listLocalObsidianVaults,
  MAX_OBSIDIAN_CONFIG_BYTES,
  obsidianConnector,
} from "./connectors/obsidian.js";
import {
  assertAbsoluteExecutablePath,
  inspectMacOsAppBundle,
  normalizeComparePath,
  resolveOptionalProgramFiles,
  readMacOsPlistKey,
  resolveValidatedSystemRoot,
  reverifyVaultDirectory,
  spawnDetachedFixed,
  stripSafeWindowsExtendedPrefix,
  verifyVaultDirectory,
} from "./connectors/primitives.js";
import {
  ConnectorRegistry,
  createDefaultConnectorRegistry,
  getDefaultConnectorRegistry,
} from "./connectors/registry.js";
import { createSkillClientConnector, MAX_SKILL_FILE_BYTES, probeSkillClientDetailed } from "./connectors/skill-clients.js";
import {
  assertValidWorkBuddyUri,
  buildWorkBuddyOpenUri,
  detectWorkBuddyApp,
  defaultWorkBuddyWindowsCandidates,
  findLatestWorkBuddySessionForVault,
  launchWorkBuddyUri,
  MAX_WORKBUDDY_URI_LENGTH,
  WORKBUDDY_EMPTY_PROMPT_CONTENT_BLOCKS_ENCODED,
  WORKBUDDY_MACOS_BUNDLE_IDS,
  WORKBUDDY_SESSION_ID_PATTERN,
  WORKBUDDY_STARTER_PROMPT,
  WorkBuddyAppNotInstalledError,
  workbuddyConnector,
} from "./connectors/workbuddy.js";
import { workbuddyWin32Driver } from "./connectors/workbuddy-win32.js";
import { inspectWindowsObsidianExe } from "./connectors/obsidian-win32.js";
import type { AppConnector, ConnectorProbeContext, PlistReader } from "./connectors/types.js";
import { getIntegrationsStatus, setIntegrationsHooksForTest } from "./integrations.js";
import { resolveInstallIdentity } from "../distribution/install-identity.js";
import { Loopback } from "../http/loopback-http.js";
import { pinnedRoot } from "../vault/pinned-root.js";
import { registerVault } from "../runtime/runtime-registry.js";
import { StaticUi } from "../http/static-ui.js";
import { stageUi } from "../http/ui-fixture.js";
import {
  detectObsidianVault as detectObsidianVaultFacade,
  parseVaultOpenArgs,
  runVaultOpen,
  setVaultOpenHooksForTest,
  type VaultOpenMode,
  type VaultOpenTarget,
} from "./vault-summary.js";

const execFileAsync = promisify(execFile);

async function mkRealTempDir(prefix: string): Promise<string> {
  const base = await realpath(tmpdir());
  return mkdtemp(join(base, prefix));
}

async function trySymlink(target: string, linkPath: string): Promise<boolean> {
  try {
    await symlink(target, linkPath);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
      return false;
    }
    throw err;
  }
}

async function createBundle(
  bundleDir: string,
  opts: {
    bundleId: string;
    executableName?: string;
    binaryPlist?: boolean;
    withMachoCli?: boolean;
    withWrapperCli?: boolean;
    cliSymlinkTarget?: string;
  },
): Promise<void> {
  const exeName = opts.executableName ?? "Codex";
  await mkdir(join(bundleDir, "Contents", "MacOS"), { recursive: true });
  const plistPath = join(bundleDir, "Contents", "Info.plist");
  if (opts.binaryPlist) {
    const payload = Buffer.from(
      `bplist00${JSON.stringify({ CFBundleIdentifier: opts.bundleId, CFBundleExecutable: exeName })}`,
      "utf8",
    );
    await writeFile(plistPath, payload);
  } else {
    await writeFile(
      plistPath,
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>${opts.bundleId}</string>
  <key>CFBundleExecutable</key><string>${exeName}</string>
</dict></plist>
`,
      "utf8",
    );
  }

  const exePath = join(bundleDir, "Contents", "MacOS", exeName);
  await writeFile(exePath, "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(exePath, 0o755);

  if (opts.withMachoCli) {
    const machoCliAbs = join(bundleDir, CODEX_EMBEDDED_CLI_REL_PATHS[0]);
    await mkdir(join(bundleDir, "Contents", "Resources", "codex-cli", "CodexCLI.app", "Contents", "MacOS"), {
      recursive: true,
    });
    await writeFile(machoCliAbs, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(machoCliAbs, 0o755);
  }

  if (opts.withWrapperCli) {
    const cliAbs = join(bundleDir, CODEX_EMBEDDED_CLI_REL_PATH);
    await mkdir(join(bundleDir, "Contents", "Resources", "codex-cli", "bin"), { recursive: true });
    if (opts.cliSymlinkTarget) {
      await trySymlink(opts.cliSymlinkTarget, cliAbs);
    } else {
      await writeFile(cliAbs, "#!/bin/sh\nexit 0\n", "utf8");
      await chmod(cliAbs, 0o755);
    }
  }
}

const mockPlutilReader: PlistReader = async (plistPath, key) => {
  const bytes = await readFile(plistPath);
  if (bytes.subarray(0, 8).toString("utf8") === "bplist00") {
    const json = JSON.parse(bytes.subarray(8).toString("utf8")) as Record<string, string>;
    return json[key] ?? null;
  }
  const raw = bytes.toString("utf8");
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`<key>${escaped}</key>\\s*<string>([^<]+)</string>`).exec(raw);
  // Preserve leading/trailing spaces (matching production readMacOsPlistKey no-trim rule).
  return m?.[1]?.replace(/\r?\n$/, "") || null;
};

test("P1 security primitives: pinnedRoot TOCTOU, SystemRoot validation, and absolute executable assertions", async () => {
  const tmp = await mkRealTempDir("qbase-prim-");
  const prevQbaseDataHome = process.env.QBASE_DATA_HOME;
  process.env.QBASE_DATA_HOME = join(tmp, "qbase-data");
  try {
    const vaultDir = join(tmp, "vault");
    const otherDir = join(tmp, "other-vault");
    const backupDir = join(tmp, "vault-moved");
    await mkdir(vaultDir, { recursive: true });
    await mkdir(otherDir, { recursive: true });
    await runInit(vaultDir, { name: "Vault", layout: "minimal", skipBackup: true });
    await runInit(otherDir, { name: "Other", layout: "minimal", skipBackup: true });

    // P1-1: pinnedRoot mismatch rejected in both verifyVaultDirectory and reverifyVaultDirectory
    await assert.rejects(
      () => pinnedRoot.run(otherDir, () => verifyVaultDirectory(vaultDir)),
      /Vault root changed|pinned root/i,
    );

    // P1-1: verifyVaultDirectory captures dev/ino and reverifyVaultDirectory detects pinned mismatch and directory swap TOCTOU
    const ctx = await pinnedRoot.run(vaultDir, () => verifyVaultDirectory(vaultDir));
    await pinnedRoot.run(vaultDir, () => reverifyVaultDirectory(ctx));
    await assert.rejects(
      () => pinnedRoot.run(otherDir, () => reverifyVaultDirectory(ctx)),
      /pinned root/i,
    );
    await rename(vaultDir, backupDir);
    await mkdir(vaultDir, { recursive: true });
    await assert.rejects(() => reverifyVaultDirectory(ctx), /identity changed/i);

    // P1-3: SystemRoot strict validation
    assert.equal(resolveValidatedSystemRoot({}), "C:\\Windows");
    assert.equal(resolveValidatedSystemRoot({ SystemRoot: "D:\\Windows" }), "D:\\Windows");
    assert.throws(() => resolveValidatedSystemRoot({ SystemRoot: "\\\\evil\\share" }), /Invalid SystemRoot/);
    assert.throws(() => resolveValidatedSystemRoot({ SystemRoot: "C:\\Windows\\..\\Evil" }), /Invalid SystemRoot/);
    assert.throws(() => resolveValidatedSystemRoot({ SystemRoot: "relative\\win" }), /Invalid SystemRoot/);
    assert.throws(() => resolveValidatedSystemRoot({ SystemRoot: "\\\\?\\C:\\Windows" }), /Invalid SystemRoot/);

    assert.equal(stripSafeWindowsExtendedPrefix("\\\\?\\C:\\Users\\demo", "win32"), "C:\\Users\\demo");
    assert.equal(stripSafeWindowsExtendedPrefix("\\\\?\\UNC\\server\\share", "win32"), "\\\\?\\UNC\\server\\share");
    assert.equal(stripSafeWindowsExtendedPrefix("\\\\.\\pipe\\name", "win32"), "\\\\.\\pipe\\name");
    assert.equal(stripSafeWindowsExtendedPrefix("\\\\?\\C:\\Users\\demo", "linux"), "\\\\?\\C:\\Users\\demo");
    assert.equal(resolveOptionalProgramFiles({ ProgramFiles: "D:\\Program Files" }), "D:\\Program Files");
    assert.equal(resolveOptionalProgramFiles({ PROGRAMFILES: "E:\\Program Files" }), "E:\\Program Files");
    assert.equal(resolveOptionalProgramFiles({ ProgramFiles: "\\\\server\\share" }), null);
    assert.equal(resolveOptionalProgramFiles({ ProgramFiles: "C:\\safe\\..\\escape" }), null);
    assert.equal(resolveOptionalProgramFiles({ ProgramFiles: "C:\\Program Files\n" }), null);
    assert.ok(defaultObsidianPaths("win32", "C:\\Users\\demo", { APPDATA: "C:\\Roaming", LOCALAPPDATA: "C:\\Local", ProgramFiles: "D:\\Program Files" }).appPaths.includes(win32.join("D:\\Program Files", "Obsidian", "Obsidian.exe")));
    assert.equal(defaultObsidianPaths("win32", "C:\\Users\\demo", { APPDATA: "C:\\Roaming", LOCALAPPDATA: "C:\\Local", ProgramFiles: "\\\\server\\share" }).appPaths.length, 2);
    assert.deepEqual(defaultCodexWindowsCandidates("C:\\Users\\demo", { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" }), [
      win32.join("C:\\Users\\demo\\AppData\\Local", "Microsoft", "WindowsApps", CODEX_WINDOWS_PACKAGE_FAMILY, CODEX_WINDOWS_ALIAS_NAME),
    ]);
    assert.deepEqual(
      defaultWorkBuddyWindowsCandidates("C:\\Users\\demo", { LOCALAPPDATA: "C:\\Local", ProgramFiles: "D:\\Program Files" }),
      [win32.join("C:\\Local", "Programs", "WorkBuddy", "WorkBuddy.exe"), win32.join("C:\\Local", "WorkBuddy", "WorkBuddy.exe"), win32.join("D:\\Program Files", "WorkBuddy", "WorkBuddy.exe")],
    );
    assert.equal(defaultWorkBuddyWindowsCandidates("C:\\Users\\demo", { LOCALAPPDATA: "C:\\Local", ProgramFiles: "\\\\server\\share" }).length, 2);

    // P1-3: spawnDetachedFixed rejects non-absolute executables
    assert.throws(() => assertAbsoluteExecutablePath("open", "darwin"), /absolute POSIX path/);
    assert.throws(() => assertAbsoluteExecutablePath("//server/open", "darwin"), /absolute POSIX path/);
    assert.throws(() => assertAbsoluteExecutablePath("explorer.exe", "win32"), /local absolute Windows path/);
    assert.throws(() => assertAbsoluteExecutablePath("\\\\server\\bin.exe", "win32"), /local absolute Windows path/);
    await assert.rejects(() => spawnDetachedFixed("open", ["/tmp"], { platform: "darwin" }), /absolute POSIX path/);
  } finally {
    if (prevQbaseDataHome === undefined) delete process.env.QBASE_DATA_HOME;
    else process.env.QBASE_DATA_HOME = prevQbaseDataHome;
    await rm(tmp, { recursive: true, force: true });
  }
});

test("Windows Codex MSIX alias inspection accepts only the protected OpenAI target", async () => {
  const tmp = await mkRealTempDir("qbase-codex-win-alias-");
  try {
    const targetFile = join(tmp, "fixture.exe");
    const aliasFile = join(tmp, "alias.exe");
    await writeFile(targetFile, "fixture", "utf8");
    await symlink(targetFile, aliasFile);
    const aliasInfo = await lstat(aliasFile);
    const parentInfo = await lstat(tmp);
    const candidate = "C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\OpenAI.Codex_2p2nqsd0c76g0\\chatgpt-desktop.exe";
    const parent = candidate.slice(0, candidate.lastIndexOf("\\"));
    const winLstat = async (path: string) => path === parent ? parentInfo : aliasInfo;
    const readLink = async () => "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1215.9514.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe";
    const hooks = { readLink, windowsLstat: winLstat, windowsRejectLinks: async () => {} };
    assert.equal(await inspectWindowsCodexExe(candidate, hooks), candidate);
    assert.equal(await detectCodexApp({ platform: "win32", appPaths: [candidate], ...hooks }).then((r) => r.installed), true);
    const launched: Array<{ uri: string; appPath?: string }> = [];
    const probeCtx: ConnectorProbeContext = {
      platform: "win32",
      homeDir: tmp,
      env: {},
      clientHomes: { codex: join(tmp, "missing-codex-home") },
      expectedSkillVersion: null,
      expectedSkillSha256: null,
      codexApp: { platform: "win32", appPaths: [candidate], ...hooks },
    };
    const probe = await codexConnector.probeDetailed!(probeCtx);
    assert.equal(probe.status.capabilities.includes("open_vault"), true);
    assert.equal(probe.status.supportsNewChat, true);
    const vaultPath = join(tmp, "win-codex-vault");
    await mkdir(vaultPath, { recursive: true });
    await runInit(vaultPath, { layout: "minimal", skipBackup: true });
    const vaultCtx = await verifyVaultDirectory(vaultPath, "win32");
    let inspections = 0;
    const inspectHooks = { ...hooks, windowsLstat: async (path: string) => { inspections++; return winLstat(path); } };
    await codexConnector.openVault!(vaultCtx, {
      ...probeCtx,
      codexApp: { ...probeCtx.codexApp!, ...inspectHooks },
      launchCodexUri: async (uri, appPath) => {
        launched.push({ uri, ...(appPath ? { appPath } : {}) });
      },
    }, { mode: "new" });
    assert.equal(launched[0]?.uri, `codex://new?path=${encodeURIComponent(vaultCtx.vaultRoot)}`);
    assert.equal(launched[0]?.appPath, candidate);
    assert.ok(inspections >= 4, "application alias is checked during detection and again before launch");
    const spawnCalls: Array<{ cmd: string; args: string[]; options?: unknown }> = [];
    await launchCodexUri("codex://threads/thread-1", candidate, "win32", {}, async (cmd, args, options) => {
      spawnCalls.push({ cmd, args, options });
    });
    assert.equal(spawnCalls[0]?.cmd, candidate);
    assert.deepEqual(spawnCalls[0]?.args, ["--single-argument", "codex://threads/thread-1"]);
    await launchCodexApp(candidate, "C:\\Users\\demo\\vault", {
      platform: "win32",
      ...hooks,
      spawnDetached: async (cmd, args, options) => {
        spawnCalls.push({ cmd, args, options });
      },
    });
    assert.equal(spawnCalls[1]?.cmd, candidate);
    assert.deepEqual(spawnCalls[1]?.args, ["C:\\Users\\demo\\vault"]);
    assert.equal(await inspectWindowsCodexExe(candidate, { ...hooks, readLink: async () => "C:\\Tools\\evil.exe" }), null);
    assert.equal(await inspectWindowsCodexExe(candidate, { ...hooks, windowsLstat: async (path) => path === parent ? aliasInfo : aliasInfo }), null);
    assert.equal(await inspectWindowsCodexExe(candidate, { ...hooks, readLink: async () => "\\\\?\\UNC\\server\\share\\ChatGPT.exe" }), null);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("codex connector detects ChatGPT.app (XML & binary plist), prioritizes CodexCLI.app Mach-O CLI, enforces codesign & symlink safety", async () => {
  const tmp = await mkRealTempDir("qbase-codex-conn-");
  try {
    const chatGptMacho = join(tmp, "ChatGPT-macho.app");
    const chatGptWrapper = join(tmp, "ChatGPT-wrapper.app");
    const chatGptBinNoCli = join(tmp, "ChatGPT-bin.app");
    const chatGptPlain = join(tmp, "ChatGPT-plain.app");
    const spoofedWhitespace = join(tmp, "ChatGPT-space.app");
    const codexStandalone = join(tmp, "Codex.app");
    const symlinkedBundle = join(tmp, "LinkedCodex.app");
    const symlinkedPlistBundle = join(tmp, "LinkedPlist.app");
    const externalPlist = join(tmp, "external-Info.plist");
    const externalCli = join(tmp, "external-codex-cli");
    const symlinkedCliBundle = join(tmp, "LinkedCli.app");
    const vaultPath = join(tmp, "vault");

    await mkdir(vaultPath, { recursive: true });
    await writeFile(externalCli, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(externalCli, 0o755);

    await createBundle(chatGptMacho, {
      bundleId: "com.openai.codex",
      executableName: "Codex",
      withMachoCli: true,
      withWrapperCli: true,
    });
    await createBundle(chatGptWrapper, {
      bundleId: "com.openai.codex",
      executableName: "Codex",
      withWrapperCli: true,
    });
    await createBundle(chatGptBinNoCli, {
      bundleId: "com.openai.codex",
      executableName: "Codex",
      binaryPlist: true,
    });
    await createBundle(chatGptPlain, {
      bundleId: "com.openai.chat",
      executableName: "ChatGPT",
    });
    await createBundle(spoofedWhitespace, {
      bundleId: " com.openai.codex ",
      executableName: "Codex",
    });
    await createBundle(codexStandalone, {
      bundleId: "com.openai.codex",
      executableName: "Codex",
      withMachoCli: true,
    });

    // 1. CodexCLI.app Mach-O CLI prioritized over bin/codex wrapper
    const machoDetected = await detectCodexApp({
      platform: "darwin",
      appPaths: [chatGptMacho],
      readPlistKey: mockPlutilReader,
    });
    assert.equal(machoDetected.installed, true);
    assert.equal(machoDetected.bundleId, "com.openai.codex");
    assert.equal(machoDetected.cliPath, await realpath(join(chatGptMacho, CODEX_EMBEDDED_CLI_REL_PATHS[0])));

    // 2. Falls back to bin/codex wrapper when CodexCLI.app is absent
    const wrapperDetected = await detectCodexApp({
      platform: "darwin",
      appPaths: [chatGptWrapper],
      readPlistKey: mockPlutilReader,
    });
    assert.equal(wrapperDetected.installed, true);
    assert.equal(wrapperDetected.cliPath, await realpath(join(chatGptWrapper, CODEX_EMBEDDED_CLI_REL_PATH)));

    // 3. Binary bplist00 detected without embedded CLI
    const binDetected = await detectCodexApp({
      platform: "darwin",
      appPaths: [chatGptBinNoCli],
      readPlistKey: mockPlutilReader,
    });
    assert.equal(binDetected.installed, true);
    assert.equal(binDetected.cliPath, undefined);

    // 4. Rejects com.openai.chat AND spoofed whitespace CFBundleIdentifier
    assert.equal(
      (await detectCodexApp({ platform: "darwin", appPaths: [chatGptPlain], readPlistKey: mockPlutilReader }))
        .installed,
      false,
    );
    assert.equal(
      (await detectCodexApp({ platform: "darwin", appPaths: [spoofedWhitespace], readPlistKey: mockPlutilReader }))
        .installed,
      false,
    );

    // 5. Codex.app prioritized over ChatGPT.app
    const prioritized = await detectCodexApp({
      platform: "darwin",
      appPaths: [codexStandalone, chatGptMacho],
      readPlistKey: mockPlutilReader,
    });
    assert.equal(prioritized.appPath, await realpath(codexStandalone));

    // 6. Symlink rejection (skipped cleanly on Windows if symlink creation returns EPERM)
    if (await trySymlink(codexStandalone, symlinkedBundle)) {
      assert.equal(
        (await detectCodexApp({ platform: "darwin", appPaths: [symlinkedBundle], readPlistKey: mockPlutilReader }))
          .installed,
        false,
      );
    }

    await mkdir(join(symlinkedPlistBundle, "Contents", "MacOS"), { recursive: true });
    await writeFile(
      externalPlist,
      `<plist><dict><key>CFBundleIdentifier</key><string>com.openai.codex</string><key>CFBundleExecutable</key><string>Codex</string></dict></plist>`,
      "utf8",
    );
    if (await trySymlink(externalPlist, join(symlinkedPlistBundle, "Contents", "Info.plist"))) {
      const lpExe = join(symlinkedPlistBundle, "Contents", "MacOS", "Codex");
      await writeFile(lpExe, "#!/bin/sh\nexit 0\n", "utf8");
      await chmod(lpExe, 0o755);
      assert.equal(
        (
          await detectCodexApp({
            platform: "darwin",
            appPaths: [symlinkedPlistBundle],
            readPlistKey: mockPlutilReader,
          })
        ).installed,
        false,
      );
    }

    // 7. Launch user-writable bundle requires offline codesign check; passes ["app", "--", vaultPath]
    const calls: Array<{ cmd: string; args: string[] }> = [];
    let codesignChecked = 0;
    await assert.rejects(
      () =>
        launchCodexApp(chatGptMacho, vaultPath, {
          platform: "darwin",
          readPlistKey: mockPlutilReader,
          verifyCodesign: async () => false,
          spawnDetached: async (cmd, args) => {
            calls.push({ cmd, args });
          },
        }),
      /codesign/i,
    );
    assert.equal(calls.length, 0);

    await launchCodexApp(chatGptMacho, vaultPath, {
      platform: "darwin",
      readPlistKey: mockPlutilReader,
      verifyCodesign: async (_bundle, id) => {
        codesignChecked++;
        return id === "com.openai.codex";
      },
      spawnDetached: async (cmd, args) => {
        calls.push({ cmd, args });
      },
    });
    assert.equal(codesignChecked, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.cmd, await realpath(join(chatGptMacho, CODEX_EMBEDDED_CLI_REL_PATHS[0])));
    assert.deepEqual(calls[0]!.args, ["app", "--", vaultPath]);

    // 8. Launch falls back to /usr/bin/open -a <verifiedBundle> <vaultPath> when no embedded CLI
    calls.length = 0;
    await launchCodexApp(chatGptBinNoCli, vaultPath, {
      platform: "darwin",
      readPlistKey: mockPlutilReader,
      verifyCodesign: async () => true,
      spawnDetached: async (cmd, args) => {
        calls.push({ cmd, args });
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.cmd, "/usr/bin/open");
    assert.deepEqual(calls[0]!.args, ["-a", await realpath(chatGptBinNoCli), vaultPath]);

    // 9. Symlinked embedded CLI ignored -> falls back to /usr/bin/open -a
    await createBundle(symlinkedCliBundle, {
      bundleId: "com.openai.codex",
      executableName: "Codex",
      withWrapperCli: true,
      cliSymlinkTarget: externalCli,
    });
    const linkedCliDetected = await detectCodexApp({
      platform: "darwin",
      appPaths: [symlinkedCliBundle],
      readPlistKey: mockPlutilReader,
    });
    assert.equal(linkedCliDetected.installed, true);
    assert.equal(linkedCliDetected.cliPath, undefined);

    // 10. Windows probe never declares open_vault, and only declares install_skill when detected
    const winMissingCtx: ConnectorProbeContext = {
      platform: "win32",
      homeDir: tmp,
      env: {},
      clientHomes: { codex: join(tmp, "missing-codex-home") },
      expectedSkillVersion: null,
      expectedSkillSha256: null,
    };
    const winMissingStatus = await codexConnector.probe(winMissingCtx);
    assert.equal(winMissingStatus.detected, false);
    assert.equal(winMissingStatus.capabilities.includes("open_vault"), false);
    assert.equal(winMissingStatus.capabilities.includes("install_skill"), false);
    assert.equal(winMissingStatus.capabilities.includes("copy_launch_command"), true);
    assert.equal(winMissingStatus.capabilities.includes("copy_starter_prompt"), true);

    const winDetectedHome = join(tmp, "detected-codex-home");
    await mkdir(winDetectedHome, { recursive: true });
    const winDetectedStatus = await codexConnector.probe({
      ...winMissingCtx,
      clientHomes: { codex: winDetectedHome },
    });
    assert.equal(winDetectedStatus.detected, true);
    assert.equal(winDetectedStatus.capabilities.includes("open_vault"), false);
    assert.equal(winDetectedStatus.capabilities.includes("install_skill"), true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test(
  "real macOS /usr/bin/plutil parses XML & binary1 plists and rejects malicious CFBundleExecutable",
  { skip: process.platform !== "darwin" },
  async () => {
    const tmp = await mkRealTempDir("qbase-real-plutil-");
    try {
      const xmlBundle = join(tmp, "RealXml.app");
      const binBundle = join(tmp, "RealBin.app");
      const badExeBundle = join(tmp, "BadExe.app");

      await createBundle(xmlBundle, { bundleId: "com.openai.codex", executableName: "Codex" });
      await createBundle(binBundle, { bundleId: "com.openai.codex", executableName: "Codex" });
      await execFileAsync("/usr/bin/plutil", ["-convert", "binary1", join(binBundle, "Contents", "Info.plist")]);

      await createBundle(badExeBundle, { bundleId: "com.openai.codex", executableName: "Codex" });
      await writeFile(
        join(badExeBundle, "Contents", "Info.plist"),
        `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.openai.codex</string>
  <key>CFBundleExecutable</key><string>../../bin/sh</string>
</dict></plist>
`,
        "utf8",
      );

      assert.equal(await readMacOsPlistKey(join(xmlBundle, "Contents", "Info.plist"), "CFBundleIdentifier"), "com.openai.codex");
      assert.equal(await readMacOsPlistKey(join(binBundle, "Contents", "Info.plist"), "CFBundleIdentifier"), "com.openai.codex");

      const xmlVerified = await inspectMacOsAppBundle(xmlBundle, ["com.openai.codex"]);
      assert.equal(xmlVerified?.bundleId, "com.openai.codex");

      const binVerified = await inspectMacOsAppBundle(binBundle, ["com.openai.codex"]);
      assert.equal(binVerified?.bundleId, "com.openai.codex");

      const badExeVerified = await inspectMacOsAppBundle(badExeBundle, ["com.openai.codex"]);
      assert.equal(badExeVerified, null);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  },
);

test("obsidian connector enforces symlink/UNC/size safety, zero vaultId leak, and no implicit hook pollution", async () => {
  const tmp = await mkRealTempDir("qbase-obsidian-conn-");
  try {
    const vaultDir = join(tmp, "my-vault");
    const otherVault = join(tmp, "other-vault");
    const linkedVault = join(tmp, "linked-vault");
    const realConfig = join(tmp, "real-obsidian.json");
    const linkedConfig = join(tmp, "linked-obsidian.json");
    const uncConfig = join(tmp, "unc-obsidian.json");
    const hugeConfig = join(tmp, "huge-obsidian.json");

    await mkdir(join(vaultDir, ".obsidian"), { recursive: true });
    await mkdir(join(otherVault, ".obsidian"), { recursive: true });
    await writeFile(
      realConfig,
      JSON.stringify({ vaults: { secretVaultId_99: { path: vaultDir } } }),
      "utf8",
    );
    await writeFile(
      uncConfig,
      JSON.stringify({ vaults: { uncId: { path: "\\\\evil-smb\\share\\vault" } } }),
      "utf8",
    );
    // Oversize obsidian.json (> 2 MiB) is safely skipped without OOM
    await writeFile(hugeConfig, " ".repeat(MAX_OBSIDIAN_CONFIG_BYTES + 16), "utf8");

    if (await trySymlink(realConfig, linkedConfig)) {
      const linkedDetect = await detectObsidianVault(vaultDir, {
        platform: "darwin",
        configPath: linkedConfig,
        appPaths: [],
      });
      assert.equal(linkedDetect.state, "not_installed");
      assert.equal(linkedDetect.vaultId, undefined);
    }

    // P1-2: detectObsidianVault rejects symlinked vault entries and UNC paths
    if (await trySymlink(vaultDir, linkedVault)) {
      const linkedEntryConfig = join(tmp, "linked-entry.json");
      await writeFile(linkedEntryConfig, JSON.stringify({ vaults: { id1: { path: linkedVault } } }), "utf8");
      const res = await detectObsidianVault(vaultDir, {
        platform: "darwin",
        configPath: linkedEntryConfig,
        appPaths: [],
      });
      assert.equal(res.state, "installed_unregistered");
    }

    const uncDetect = await detectObsidianVault(vaultDir, {
      platform: "win32",
      configPath: uncConfig,
      appPaths: [],
    });
    assert.equal(uncDetect.state, "installed_unregistered");

    const hugeDetect = await detectObsidianVault(vaultDir, {
      platform: "darwin",
      configPath: hugeConfig,
      appPaths: [],
    });
    assert.equal(hugeDetect.state, "installed_unregistered");

    // Zero vaultId leakage
    const probed = await obsidianConnector.probe({
      platform: "darwin",
      homeDir: tmp,
      env: {},
      obsidian: { platform: "darwin", configPath: realConfig, appPaths: [] },
    });
    assert.equal(probed.detected, true);
    assert.equal(JSON.stringify(probed).includes("secretVaultId_99"), false);

    // P3-3: detectObsidianVault facade does not implicitly read openHooks
    setVaultOpenHooksForTest({ obsidian: { platform: "darwin", configPath: realConfig, appPaths: [] } });
    try {
      const direct = await detectObsidianVaultFacade(vaultDir, {
        platform: "darwin",
        configPath: join(tmp, "nonexistent.json"),
        appPaths: [],
      });
      assert.equal(direct.state, "not_installed");
    } finally {
      setVaultOpenHooksForTest(null);
    }

    // Fixed absolute launchers
    const launched: Array<{ cmd: string; args: string[] }> = [];
    await launchObsidianUri("obsidian://open?vault=abc123", "darwin", {}, async (cmd, args) => {
      launched.push({ cmd, args });
    });
    assert.deepEqual(launched[0], { cmd: "/usr/bin/open", args: ["obsidian://open?vault=abc123"] });

    await launchObsidianUri(
      "obsidian://open?vault=abc123",
      "win32",
      { SystemRoot: "C:\\Windows" },
      async (cmd, args) => {
        launched.push({ cmd, args });
      },
    );
    assert.equal(launched[1]!.cmd, join("C:\\Windows", "System32", "rundll32.exe"));

    const fallbackLaunches: Array<{ cmd: string; args: string[]; options?: unknown }> = [];
    await launchObsidianUri(
      "obsidian://open?vault=abc123",
      "win32",
      { SystemRoot: "C:\\Windows" },
      async (cmd, args, options) => { fallbackLaunches.push({ cmd, args, options }); },
      { homeDir: "C:\\Users\\demo", appPaths: [] },
    );
    assert.equal(fallbackLaunches[0]!.cmd, join("C:\\Windows", "System32", "rundll32.exe"));
    assert.deepEqual(fallbackLaunches[0]!.args, ["url.dll,FileProtocolHandler", "obsidian://open?vault=abc123"]);

    const hookExePath = join(tmp, "hooked-Obsidian.exe");
    await writeFile(hookExePath, "test executable");
    const hookExeInfo = await lstat(hookExePath);
    const windowsCandidate = "C:\\Program Files\\Obsidian\\Obsidian.exe";
    const verifiedWindowsExe = "C:\\Program Files\\Obsidian\\verified.exe";
    const windowsFsHooks = {
      windowsLstat: async () => hookExeInfo,
      windowsRealpath: async () => verifiedWindowsExe,
      windowsRejectLinks: async () => {},
    };
    const hookedDirectLaunches: Array<{ cmd: string; args: string[]; options?: unknown }> = [];
    await launchObsidianUri("obsidian://open?vault=abc123", "win32", { SystemRoot: "C:\\Windows" },
      async (cmd, args, options) => { hookedDirectLaunches.push({ cmd, args, options }); },
      { appPaths: [windowsCandidate], ...windowsFsHooks });
    assert.equal(hookedDirectLaunches[0]!.cmd, verifiedWindowsExe);
    assert.deepEqual(hookedDirectLaunches[0]!.args, ["obsidian://open?vault=abc123"]);
    assert.deepEqual(hookedDirectLaunches[0]!.options, { platform: "win32", ignoreExitCodeOnWin32: false });

    const hookSymlinkPath = join(tmp, "hooked-Obsidian-link.exe");
    if (await trySymlink(hookExePath, hookSymlinkPath)) {
      const hookSymlinkInfo = await lstat(hookSymlinkPath);
      const symlinkHooks = { ...windowsFsHooks, windowsLstat: async () => hookSymlinkInfo };
      assert.equal(await inspectWindowsObsidianExe(windowsCandidate, symlinkHooks), null);
      const hookedFallbackLaunches: Array<{ cmd: string; args: string[] }> = [];
      await launchObsidianUri("obsidian://open?vault=abc123", "win32", { SystemRoot: "C:\\Windows" },
        async (cmd, args) => { hookedFallbackLaunches.push({ cmd, args }); },
        { appPaths: [windowsCandidate], ...symlinkHooks });
      assert.match(hookedFallbackLaunches[0]!.cmd, /rundll32\.exe$/i);
      assert.deepEqual(hookedFallbackLaunches[0]!.args, ["url.dll,FileProtocolHandler", "obsidian://open?vault=abc123"]);
    }

    if (process.platform === "win32") {
      const appExe = join(tmp, "Obsidian.exe");
      await writeFile(appExe, "test executable");
      const directLaunches: Array<{ cmd: string; args: string[]; options?: unknown }> = [];
      await launchObsidianUri("obsidian://open?vault=abc123", "win32", process.env,
        async (cmd, args, options) => { directLaunches.push({ cmd, args, options }); },
        { homeDir: tmp, appPaths: [appExe] });
      assert.equal(directLaunches[0]!.cmd, await realpath(appExe));
      assert.deepEqual(directLaunches[0]!.args, ["obsidian://open?vault=abc123"]);
      assert.deepEqual(directLaunches[0]!.options, { platform: "win32", ignoreExitCodeOnWin32: false });

      const appLink = join(tmp, "LinkedObsidian.exe");
      if (await trySymlink(appExe, appLink)) {
        assert.equal(await inspectWindowsObsidianExe(appLink), null);
        const linkedLaunches: string[] = [];
        await launchObsidianUri("obsidian://open?vault=abc123", "win32", process.env,
          async (cmd) => { linkedLaunches.push(cmd); }, { homeDir: tmp, appPaths: [appLink] });
        assert.match(linkedLaunches[0]!, /rundll32\.exe$/i);
      }
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("linkedExternal short-circuits without reading external SKILL.md, omits guidance.command, and caps SKILL.md size", async () => {
  const tmp = await mkRealTempDir("qbase-skill-conn-");
  try {
    const claudeHome = join(tmp, "claude");
    const externalDir = join(tmp, "external-skills");
    const piHome = join(tmp, "pi");
    await mkdir(claudeHome, { recursive: true });
    await mkdir(join(externalDir, "qbase-vault"), { recursive: true });
    await writeFile(
      join(externalDir, "qbase-vault", "SKILL.md"),
      "---\nversion: 9.9.9\n---\nsecret external content\n",
      "utf8",
    );

    // Oversize SKILL.md (> 256 KiB) is not read
    await mkdir(join(piHome, "skills", "qbase-vault"), { recursive: true });
    await writeFile(join(piHome, "skills", "qbase-vault", "SKILL.md"), "x".repeat(MAX_SKILL_FILE_BYTES + 32), "utf8");

    const ctx: ConnectorProbeContext = {
      platform: "darwin",
      homeDir: tmp,
      env: {},
      clientHomes: { claude: claudeHome, pi: piHome },
      expectedSkillVersion: "0.2.0",
      expectedSkillSha256: null,
    };

    const piOutcome = await probeSkillClientDetailed("pi", ctx);
    assert.equal(piOutcome.client.skillInstalled, false);

    if (await trySymlink(externalDir, join(claudeHome, "skills"))) {
      const claudeConnector = createSkillClientConnector("claude");
      const detailed = await claudeConnector.probeDetailed!(ctx);
      assert.equal(detailed.status.state, "linked_external");
      assert.deepEqual(detailed.status.capabilities, []);
      assert.equal(detailed.status.guidance?.command, undefined);
      assert.match(detailed.status.guidance?.summary ?? "", /原目录更新/);
      // Short-circuited: never followed symlink to read version 9.9.9
      assert.equal(detailed.details?.client?.skillInstalled, false);
      assert.equal(detailed.details?.client?.installedVersion, undefined);
      assert.equal(detailed.details?.client?.linkedExternal, true);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ConnectorRegistry enforces per-connector timeout & fault isolation and /v1/integrations/status returns 200 on partial failure", async () => {
  const tmp = await mkRealTempDir("qbase-reg-http-");
  const releaseDir = await stageUi(tmp);
  let origin = "";

  const customRegistry = new ConnectorRegistry();
  let healthyProbes = 0;
  const throwingConnector: AppConnector = {
    id: "claude",
    kind: "ai_agent",
    label: "Claude Code",
    supportedPlatforms: ["darwin", "win32", "linux"],
    async probe() {
      throw new Error("disk error");
    },
  };
  const hangingConnector: AppConnector = {
    id: "obsidian",
    kind: "editor",
    label: "Obsidian",
    supportedPlatforms: ["darwin", "win32", "linux"],
    async probe() {
      await new Promise(() => {});
      throw new Error("unreachable");
    },
  };
  const healthyConnector: AppConnector = {
    id: "codex",
    kind: "ai_agent",
    label: "Codex",
    supportedPlatforms: ["darwin", "win32", "linux"],
    async probe() {
      healthyProbes++;
      return {
        id: "codex",
        kind: "ai_agent",
        label: "Codex",
        detected: true,
        state: "ready",
        capabilities: ["copy_launch_command", "copy_starter_prompt"],
      };
    },
  };
  customRegistry.register(throwingConnector);
  customRegistry.register(hangingConnector);
  customRegistry.register(healthyConnector);

  setIntegrationsHooksForTest({
    registry: customRegistry,
    probeTimeoutMs: 50,
    expectedVersion: null,
    expectedSha256: null,
  });

  const loopback = new Loopback(
    new VaultEvents(),
    {
      health: () => ({ instance_id: "test-inst-fault", capabilities: ["integrations.manage"], draining: false }),
      execute: async () => ({ data: null, exitCode: 0 }),
      outcome: () => undefined,
    },
    (o) => {
      origin = o;
    },
    new StaticUi(resolveInstallIdentity(releaseDir)),
  );

  try {
    // P3-3: default registry is read-only (no register method exposed)
    const defaultReg = getDefaultConnectorRegistry();
    assert.equal("register" in defaultReg, false);
    assert.deepEqual(
      createDefaultConnectorRegistry()
        .list()
        .map((c) => c.id),
      ["folder", "obsidian", "codex", "agy", "workbuddy", "claude", "pi", "dsh"],
    );

    const grant = (await loopback.issue("http.issue_session", "read", true)) as unknown as {
      session_token: string;
    };
    const res = await fetch(`${origin}/v1/integrations/status`, {
      headers: { Authorization: `Bearer ${grant.session_token}` },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; data: unknown };
    assert.equal(body.ok, true);
    const status = decodeIntegrationsStatus(body.data);

    // P2-1: single-pass probe (healthyConnector probed exactly once)
    assert.equal(healthyProbes, 1);
    assert.equal(status.connectors?.find((c) => c.id === "claude")?.state, "unknown");
    assert.equal(status.connectors?.find((c) => c.id === "obsidian")?.state, "unknown");
    assert.match(status.connectors?.find((c) => c.id === "obsidian")?.detail ?? "", /timed out/i);
    assert.equal(status.connectors?.find((c) => c.id === "codex")?.state, "ready");
    assert.equal(status.clients.length, 6);
    assert.equal(status.obsidian.installed, false);

    // Also verify direct getIntegrationsStatus call works identically
    const direct = await getIntegrationsStatus({
      registry: customRegistry,
      probeTimeoutMs: 50,
      expectedVersion: null,
      expectedSha256: null,
    });
    assert.equal(direct.connectors?.find((c) => c.id === "claude")?.state, "unknown");
  } finally {
    setIntegrationsHooksForTest(null);
    loopback.drain();
    await loopback.finish();
    await rm(tmp, { recursive: true, force: true });
  }
});

test("WorkBuddy connector: macOS/Windows detection, read-only SQLite session matching, deep-link fallback, and TOCTOU", async () => {
  const tmp = await mkRealTempDir("qbase-workbuddy-test-");
  const prevQbaseDataHome = process.env.QBASE_DATA_HOME;
  process.env.QBASE_DATA_HOME = join(tmp, "qbase-data");
  const fakePlistReader: PlistReader = async (plistPath, key) => {
    const raw = await readFile(plistPath, "utf8");
    const m = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(raw);
    return m?.[1] ?? null;
  };

  try {
    // 1. macOS bundle detection: exact CFBundleIdentifier + reject wrong bundle + reject symlink
    const goodBundle = join(tmp, "WorkBuddy.app");
    await createBundle(goodBundle, {
      bundleId: WORKBUDDY_MACOS_BUNDLE_IDS[0],
      executableName: "WorkBuddy",
    });
    const wrongBundle = join(tmp, "Wrong.app");
    await createBundle(wrongBundle, {
      bundleId: "com.tencent.other",
      executableName: "WorkBuddy",
    });
    const linkBundle = join(tmp, "LinkWorkBuddy.app");
    const hasLink = await trySymlink(goodBundle, linkBundle);

    const detectedMac = await detectWorkBuddyApp({
      platform: "darwin",
      appPaths: [wrongBundle, ...(hasLink ? [linkBundle] : []), goodBundle],
      readPlistKey: fakePlistReader,
    });
    assert.equal(detectedMac.installed, true);
    assert.equal(detectedMac.appPath, goodBundle);
    assert.equal(detectedMac.bundleId, "com.tencent.workbuddy.mac");

    const rejectedWrong = await detectWorkBuddyApp({
      platform: "darwin",
      appPaths: [wrongBundle],
      readPlistKey: fakePlistReader,
    });
    assert.equal(rejectedWrong.installed, false);

    // Linux always returns installed: false
    const linuxRes = await detectWorkBuddyApp({
      platform: "linux",
      appPaths: [goodBundle],
      readPlistKey: fakePlistReader,
    });
    assert.equal(linuxRes.installed, false);

    // 2. Windows WorkBuddy.exe detection (rejects relative/UNC paths and symlinks; zero PATH)
    if (process.platform === "win32") {
      const winExe = join(tmp, "Programs", "WorkBuddy", "WorkBuddy.exe");
      await mkdir(join(tmp, "Programs", "WorkBuddy"), { recursive: true });
      await writeFile(winExe, "MZ", "utf8");
      const detectedWin = await detectWorkBuddyApp({
        platform: "win32",
        appPaths: ["\\\\evil\\share\\WorkBuddy.exe", "WorkBuddy.exe", winExe],
      });
      assert.equal(detectedWin.installed, true);
      assert.equal(detectedWin.appPath, winExe);
    } else {
      const rejectedWinPaths = await detectWorkBuddyApp({
        platform: "win32",
        appPaths: ["\\\\evil\\share\\WorkBuddy.exe", "relative\\WorkBuddy.exe", "/posix/WorkBuddy.exe"],
      });
      assert.equal(rejectedWinPaths.installed, false);
    }

    // 2b. P1-1: launchWorkBuddyUri binds directly to verified bundle on macOS and verified exe on Windows
    const spawnCalls: Array<{ cmd: string; args: string[]; opts?: unknown }> = [];
    await launchWorkBuddyUri("workbuddy://chat/sess-1", "/Applications/WorkBuddy.app", "darwin", process.env, async (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
    });
    assert.equal(spawnCalls[0]?.cmd, "/usr/bin/open");
    assert.deepEqual(spawnCalls[0]?.args, ["-a", "/Applications/WorkBuddy.app", "workbuddy://chat/sess-1"]);

    await launchWorkBuddyUri(
      "workbuddy://chat/sess-1",
      "C:\\Users\\demo\\AppData\\Local\\Programs\\WorkBuddy\\WorkBuddy.exe",
      "win32",
      process.env,
      async (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, opts });
      },
    );
    assert.equal(spawnCalls[1]?.cmd, "C:\\Users\\demo\\AppData\\Local\\Programs\\WorkBuddy\\WorkBuddy.exe");
    assert.deepEqual(spawnCalls[1]?.args, ["workbuddy://chat/sess-1"]);
    assert.deepEqual(spawnCalls[1]?.opts, { platform: "win32", ignoreExitCodeOnWin32: false });

    // 2c. P3-1: session ID pattern rejects "." / "..", URI validator rejects quotes, fragments, duplicate/empty/unknown params
    assert.equal(WORKBUDDY_SESSION_ID_PATTERN.test("."), false);
    assert.equal(WORKBUDDY_SESSION_ID_PATTERN.test(".."), false);
    assert.equal(WORKBUDDY_SESSION_ID_PATTERN.test("sess-ok_1.2"), true);
    assert.throws(() => assertValidWorkBuddyUri('workbuddy://task?action=start&cwd="bad"&prompt=hi'));
    assert.throws(() => assertValidWorkBuddyUri("workbuddy://chat/.."));
    assert.throws(() => assertValidWorkBuddyUri("workbuddy://other/foo"));
    assert.throws(() => assertValidWorkBuddyUri("workbuddy://task?action=start&"));
    assert.throws(() => assertValidWorkBuddyUri("workbuddy://task?action=start&cwd=%2Ftmp#frag"));
    assert.throws(() => assertValidWorkBuddyUri("workbuddy://chat/sess-1#frag"));
    assert.throws(() => assertValidWorkBuddyUri("workbuddy://task?action=start&cwd=%2Ftmp&cwd=%2Ftmp2&prompt=hi"));
    assert.throws(() => assertValidWorkBuddyUri("workbuddy://task?action=start&cwd=%2Ftmp&prompt=hi&extra=1"));

    // 2d. P1-4: normalizeComparePath preserves trailing backslash on POSIX
    assert.equal(normalizeComparePath("/tmp/vault\\", "linux"), "/tmp/vault\\");
    assert.equal(normalizeComparePath("/tmp/vault\\", "darwin"), "/tmp/vault\\");
    assert.equal(normalizeComparePath("C:\\vault\\", "win32"), "c:\\vault");
    assert.equal(normalizeComparePath("C:/Users/demo/qbase/", "win32"), "c:\\users\\demo\\qbase");
    assert.equal(normalizeComparePath("C:\\Users\\demo\\qbase/", "win32"), "c:\\users\\demo\\qbase");
    assert.deepEqual(workbuddyWin32Driver.exactCwdValues?.("C:\\Users\\demo\\qbase"), [
      "C:\\Users\\demo\\qbase",
      "\\\\?\\C:\\Users\\demo\\qbase",
      "C:/Users/demo/qbase",
    ]);

    // 3. Real node:sqlite read-only session matching
    const vaultDir = join(tmp, "vault");
    await mkdir(vaultDir, { recursive: true });
    await runInit(vaultDir, { layout: "minimal", skipBackup: true });
    const canonicalVault = await realpath(vaultDir);

    if (process.platform === "win32") {
      const obsidianExe = join(tmp, "Obsidian.exe");
      await writeFile(obsidianExe, "test executable");
      const configPath = join(tmp, "obsidian-config", "obsidian.json");
      const spawnCalls: Array<{ cmd: string; args: string[] }> = [];
      const winCtx: ConnectorProbeContext = {
        platform: "win32", homeDir: tmp, env: process.env,
        obsidian: { platform: "win32", configPath, appPaths: [obsidianExe] },
        isObsidianRunningFn: async () => false,
        spawnDetached: async (cmd, args, options) => {
          spawnCalls.push({ cmd, args });
          assert.equal(cmd, await realpath(obsidianExe));
          assert.equal(args.length, 1);
          assert.match(args[0]!, /^obsidian:\/\/open\?vault=[A-Za-z0-9_-]{1,128}$/);
          assert.deepEqual(options, { platform: "win32", ignoreExitCodeOnWin32: false });
        },
      };
      const winVaultCtx = await verifyVaultDirectory(vaultDir, "win32");
      const registration = await registerObsidianVault(winVaultCtx, winCtx, { open: true });
      assert.deepEqual(registration, { status: "registered", opened: true });
      assert.equal(spawnCalls.length, 1);
      await obsidianConnector.openVault!(winVaultCtx, winCtx);
      assert.equal(spawnCalls.length, 2);
    }

    const dbDir = join(tmp, ".workbuddy");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "workbuddy.db");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          cwd TEXT,
          updated_at INTEGER,
          deleted_at INTEGER
        );
      `);
      const ins = db.prepare("INSERT INTO sessions (id, cwd, updated_at, deleted_at) VALUES (?, ?, ?, ?)");
      ins.run("sess-old-001", canonicalVault, 1000, null);
      ins.run("sess-deleted-999", canonicalVault, 5000, 1700000000);
      ins.run("sess-bad/slash", canonicalVault, 4000, 0);
      ins.run("..", canonicalVault, 4500, 0);
      ins.run("sess-other-vault", join(tmp, "other"), 3000, null);
      ins.run("sess-latest_002", canonicalVault, 2500, 0);
    } finally {
      db.close();
    }

    const matched = await findLatestWorkBuddySessionForVault(canonicalVault, {
      platform: "darwin",
      dbPath,
    });
    assert.equal(matched, "sess-latest_002");
    if (process.platform === "win32") {
      const exactFallbackDbPath = join(dbDir, "windows-forward-slash-fallback.db");
      const exactFallbackDb = new DatabaseSync(exactFallbackDbPath);
      try {
        exactFallbackDb.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, updated_at INTEGER, deleted_at INTEGER);");
        const insert = exactFallbackDb.prepare("INSERT INTO sessions (id, cwd, updated_at, deleted_at) VALUES (?, ?, ?, ?)");
        insert.run("sess-forward-fallback", "C:/Users/demo/qbase/my-qbase", 1, 0);
        for (let index = 0; index < 200; index++) insert.run(`sess-newer-${index}`, `C:\\missing\\${index}`, 1000 + index, 0);
      } finally { exactFallbackDb.close(); }
      assert.equal(
        await findLatestWorkBuddySessionForVault("C:\\Users\\demo\\qbase\\my-qbase", { platform: "win32", dbPath: exactFallbackDbPath }),
        "sess-forward-fallback",
      );

      const forwardCwdDbPath = join(dbDir, "windows-forward-slash-recent.db");
      const forwardCwdDb = new DatabaseSync(forwardCwdDbPath);
      try {
        forwardCwdDb.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, updated_at INTEGER, deleted_at INTEGER);");
        forwardCwdDb.prepare("INSERT INTO sessions (id, cwd, updated_at, deleted_at) VALUES (?, ?, ?, ?)")
          .run("sess-forward-inode", canonicalVault.replace(/\\/g, "/"), 10, 0);
      } finally { forwardCwdDb.close(); }
      assert.equal(await findLatestWorkBuddySessionForVault(canonicalVault, { platform: "win32", dbPath: forwardCwdDbPath }), "sess-forward-inode");

      const prefixedDbPath = join(dbDir, "windows-prefixed-cwd.db");
      const prefixedDb = new DatabaseSync(prefixedDbPath);
      try {
        prefixedDb.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, updated_at INTEGER, deleted_at INTEGER);");
        prefixedDb.prepare("INSERT INTO sessions (id, cwd, updated_at, deleted_at) VALUES (?, ?, ?, ?)")
          .run("sess-extended-cwd", `\\\\?\\${canonicalVault}`, 10, 0);
      } finally {
        prefixedDb.close();
      }
      assert.equal(await findLatestWorkBuddySessionForVault(canonicalVault, { platform: "win32", dbPath: prefixedDbPath }), "sess-extended-cwd");
    }

    // Newer equivalent-path session (trailing slash pointing to same dev/ino) must win over older exact-path session
    const equivDbPath = join(dbDir, "equiv-newer.db");
    const equivDb = new DatabaseSync(equivDbPath);
    try {
      equivDb.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, updated_at INTEGER, deleted_at INTEGER);");
      const ins = equivDb.prepare("INSERT INTO sessions (id, cwd, updated_at, deleted_at) VALUES (?, ?, ?, ?)");
      ins.run("sess-older-exact", canonicalVault, 1000, 0);
      ins.run("sess-newer-slash", `${canonicalVault}/`, 2000, 0);
    } finally {
      equivDb.close();
    }
    assert.equal(
      await findLatestWorkBuddySessionForVault(canonicalVault, { platform: "darwin", dbPath: equivDbPath }),
      "sess-newer-slash",
    );

    // P1-4: Case-sensitive & trailing-backslash distinct directories must never cross-match
    if (process.platform === "linux") {
      const upperDir = join(tmp, "Project");
      const lowerDir = join(tmp, "project");
      const backslashDir = join(tmp, "Project\\");
      await mkdir(upperDir, { recursive: true });
      await mkdir(lowerDir, { recursive: true });
      await mkdir(backslashDir, { recursive: true });
      const caseDbPath = join(dbDir, "case-test.db");
      const caseDb = new DatabaseSync(caseDbPath);
      try {
        caseDb.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, updated_at INTEGER, deleted_at INTEGER);");
        const ins = caseDb.prepare("INSERT INTO sessions (id, cwd, updated_at, deleted_at) VALUES (?, ?, ?, ?)");
        ins.run("sess-lower", lowerDir, 2000, 0);
        ins.run("sess-bslash", backslashDir, 3000, 0);
      } finally {
        caseDb.close();
      }
      assert.equal(
        await findLatestWorkBuddySessionForVault(upperDir, { platform: "darwin", dbPath: caseDbPath }),
        null,
      );
      const inodeGuardDbPath = join(dbDir, "case-inode-guard.db");
      const inodeGuardDb = new DatabaseSync(inodeGuardDbPath);
      try {
        inodeGuardDb.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, updated_at INTEGER, deleted_at INTEGER);");
        const ins = inodeGuardDb.prepare("INSERT INTO sessions (id, cwd, updated_at, deleted_at) VALUES (?, ?, ?, ?)");
        ins.run("sess-case-distinct", lowerDir, 3000, 0);
        ins.run("sess-same-inode-spelling", `${upperDir}/`, 2000, 0);
      } finally {
        inodeGuardDb.close();
      }
      assert.equal(
        await findLatestWorkBuddySessionForVault(upperDir, { platform: "darwin", dbPath: inodeGuardDbPath }),
        "sess-same-inode-spelling",
      );
    }

    // P1-3: Symlinked -wal or -shm sidecar causes safe degradation to null
    const walSidecarDb = join(dbDir, "wal-sidecar.db");
    const walDb = new DatabaseSync(walSidecarDb);
    try {
      walDb.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, updated_at INTEGER, deleted_at INTEGER);");
      walDb.prepare("INSERT INTO sessions (id, cwd, updated_at, deleted_at) VALUES (?, ?, ?, ?)").run(
        "sess-wal",
        canonicalVault,
        1000,
        0,
      );
    } finally {
      walDb.close();
    }
    const walTarget = join(tmp, "external-wal");
    await writeFile(walTarget, "", "utf8");
    if (await trySymlink(walTarget, `${walSidecarDb}-wal`)) {
      assert.equal(
        await findLatestWorkBuddySessionForVault(canonicalVault, { platform: "darwin", dbPath: walSidecarDb }),
        null,
      );
    }

    // Corrupt DB and missing DB degrade cleanly to null
    const corruptDbPath = join(dbDir, "corrupt.db");
    await writeFile(corruptDbPath, "not-a-sqlite-file", "utf8");
    assert.equal(
      await findLatestWorkBuddySessionForVault(canonicalVault, { platform: "darwin", dbPath: corruptDbPath }),
      null,
    );
    assert.equal(
      await findLatestWorkBuddySessionForVault(canonicalVault, {
        platform: "darwin",
        dbPath: join(dbDir, "missing.db"),
      }),
      null,
    );

    // Symlink DB is rejected
    const linkDbPath = join(dbDir, "link.db");
    if (await trySymlink(dbPath, linkDbPath)) {
      assert.equal(
        await findLatestWorkBuddySessionForVault(canonicalVault, { platform: "darwin", dbPath: linkDbPath }),
        null,
      );
    }

    // 4. P1-5: Probe never leaks sessionId, keeps capabilities backward-compatible, and sets supportsNewChat: true
    const wbClientHome = join(tmp, "wb-home");
    const probeCtx: ConnectorProbeContext = {
      platform: "darwin",
      homeDir: tmp,
      env: process.env,
      clientHomes: { workbuddy: wbClientHome },
      expectedSkillVersion: null,
      expectedSkillSha256: null,
      workbuddyApp: {
        platform: "darwin",
        homeDir: tmp,
        appPaths: [goodBundle],
        dbPath,
        readPlistKey: fakePlistReader,
        verifyCodesign: async () => true,
      },
    };
    const probed = await workbuddyConnector.probeDetailed!(probeCtx);
    assert.equal(probed.status.detected, true);
    assert.equal(probed.status.state, "ready");
    assert.ok(probed.status.capabilities.includes("open_vault"));
    assert.ok(probed.status.capabilities.includes("copy_starter_prompt"));
    assert.ok(probed.status.capabilities.includes("install_skill"));
    assert.equal((probed.status.capabilities as string[]).includes("new_chat"), false);
    assert.equal(probed.status.supportsNewChat, true);
    assert.equal(JSON.stringify(probed).includes("sess-latest_002"), false);

    // Undetected clients (neither app nor config dir / installed skill) must not advertise install_skill
    const undetectedWb = await workbuddyConnector.probeDetailed!({
      ...probeCtx,
      clientHomes: { workbuddy: join(tmp, "missing-wb-home") },
      workbuddyApp: {
        platform: "darwin",
        homeDir: tmp,
        appPaths: [join(tmp, "MissingWorkBuddy.app")],
        readPlistKey: fakePlistReader,
      },
    });
    assert.equal(undetectedWb.status.detected, false);
    assert.equal(undetectedWb.status.capabilities.includes("install_skill"), false);

    const claudeConnector = createSkillClientConnector("claude");
    const undetectedClaude = await claudeConnector.probeDetailed!({
      ...probeCtx,
      clientHomes: { claude: join(tmp, "missing-claude-home") },
    });
    assert.equal(undetectedClaude.status.detected, false);
    assert.equal(undetectedClaude.status.capabilities.includes("install_skill"), false);

    // 5. Open vault: default resumes chat URI; mode="new" and missing DB fall back to task URI
    const launchedUris: string[] = [];
    const vaultCtx = await verifyVaultDirectory(canonicalVault, "darwin");
    await workbuddyConnector.openVault!(vaultCtx, {
      ...probeCtx,
      launchWorkBuddyUri: async (uri, appPath) => {
        assert.equal(appPath, goodBundle);
        launchedUris.push(uri);
      },
    });
    assert.equal(launchedUris[0], "workbuddy://chat/sess-latest_002");

    // Uninstalled qbase-vault skill: mode="new" falls back to blank text block without &skills=
    await workbuddyConnector.openVault!(
      vaultCtx,
      {
        ...probeCtx,
        launchWorkBuddyUri: async (uri) => {
          launchedUris.push(uri);
        },
      },
      { mode: "new" },
    );
    assert.equal(
      launchedUris[1],
      `workbuddy://task?action=start&cwd=${encodeURIComponent(canonicalVault)}&promptContentBlocks=${WORKBUDDY_EMPTY_PROMPT_CONTENT_BLOCKS_ENCODED}&promptAnimation=none`,
    );
    assert.equal(launchedUris[1]!.includes("&prompt="), false);
    assert.equal(launchedUris[1]!.includes("&skills="), false);

    // Installed qbase-vault skill: mode="new" still emits a blank text block without &skills=
    const wbSkillDir = join(wbClientHome, "skills", "qbase-vault");
    await mkdir(wbSkillDir, { recursive: true });
    await writeFile(join(wbSkillDir, "SKILL.md"), "---\nname: qbase-vault\n---\n", "utf8");
    await workbuddyConnector.openVault!(
      vaultCtx,
      {
        ...probeCtx,
        launchWorkBuddyUri: async (uri) => {
          launchedUris.push(uri);
        },
      },
      { mode: "new" },
    );
    assert.equal(
      launchedUris[2],
      `workbuddy://task?action=start&cwd=${encodeURIComponent(canonicalVault)}&promptContentBlocks=${WORKBUDDY_EMPTY_PROMPT_CONTENT_BLOCKS_ENCODED}&promptAnimation=none`,
    );
    assert.equal(launchedUris[2]!.includes("&prompt="), false);
    assert.equal(launchedUris[2]!.includes("&skills="), false);
    assertValidWorkBuddyUri(launchedUris[2]!);

    // No matching session keeps starter prompt in default mode (with or without skill)
    const firstDefaultUri = buildWorkBuddyOpenUri(canonicalVault, null, "default");
    assert.ok(firstDefaultUri.startsWith("workbuddy://task?action=start&cwd="));
    assert.ok(firstDefaultUri.includes(`&prompt=${encodeURIComponent(WORKBUDDY_STARTER_PROMPT)}`));
    assert.equal(firstDefaultUri.includes("&skills="), false);
    assert.equal(buildWorkBuddyOpenUri(canonicalVault, "existing", "new"), launchedUris[2]);

    const longVaultPath = "/" + "a".repeat(3800);
    const degradedWbUri = buildWorkBuddyOpenUri(longVaultPath, null, "default");
    assert.ok(degradedWbUri.length <= MAX_WORKBUDDY_URI_LENGTH);
    assert.equal(degradedWbUri.includes("&prompt="), false);
    assert.equal(degradedWbUri.includes("&skills="), false);
    assert.ok(degradedWbUri.includes(`promptContentBlocks=${WORKBUDDY_EMPTY_PROMPT_CONTENT_BLOCKS_ENCODED}`));
    assertValidWorkBuddyUri(degradedWbUri);

    // Non-/Applications/ bundle with failed offline codesign is rejected
    await assert.rejects(
      () =>
        workbuddyConnector.openVault!(vaultCtx, {
          ...probeCtx,
          workbuddyApp: {
            ...probeCtx.workbuddyApp!,
            verifyCodesign: async () => false,
          },
          launchWorkBuddyUri: async () => {},
        }),
      (err) => err instanceof WorkBuddyAppNotInstalledError,
    );

    // P1-2 TOCTOU: replacing app bundle with symlink/malicious bundle DURING session lookup must abort before launcher runs
    const wbSwapBundle = join(tmp, "WorkBuddyToctou.app");
    await createBundle(wbSwapBundle, {
      bundleId: WORKBUDDY_MACOS_BUNDLE_IDS[0],
      executableName: "WorkBuddy",
    });
    const wbMaliciousBundle = join(tmp, "WorkBuddyEvil.app");
    await createBundle(wbMaliciousBundle, {
      bundleId: "com.evil.spoof",
      executableName: "WorkBuddy",
    });
    let wbBundleToctouLaunches = 0;
    await assert.rejects(
      () =>
        workbuddyConnector.openVault!(vaultCtx, {
          ...probeCtx,
          workbuddyApp: {
            ...probeCtx.workbuddyApp!,
            appPaths: [wbSwapBundle],
            findSession: async () => {
              await rm(wbSwapBundle, { recursive: true, force: true });
              if (!(await trySymlink(wbMaliciousBundle, wbSwapBundle))) {
                await rename(wbMaliciousBundle, wbSwapBundle);
              }
              return "sess-latest_002";
            },
          },
          launchWorkBuddyUri: async () => {
            wbBundleToctouLaunches++;
          },
        }),
      (err) => err instanceof WorkBuddyAppNotInstalledError,
    );
    assert.equal(wbBundleToctouLaunches, 0);

    // P1-2 TOCTOU: replacing vault directory DURING session lookup must abort before launcher runs
    let toctouLaunchCount = 0;
    const swappedDir = join(tmp, "vault-swapped");
    await assert.rejects(
      () =>
        workbuddyConnector.openVault!(vaultCtx, {
          ...probeCtx,
          workbuddyApp: {
            ...probeCtx.workbuddyApp!,
            findSession: async () => {
              await rename(vaultDir, swappedDir);
              await mkdir(vaultDir, { recursive: true });
              return "sess-latest_002";
            },
          },
          launchWorkBuddyUri: async () => {
            toctouLaunchCount++;
          },
        }),
      /Vault directory identity changed before launch/,
    );
    assert.equal(toctouLaunchCount, 0);

    // P3-3: shared parseVaultOpenArgs allows mode on workbuddy and codex, rejects on folder/obsidian and extra keys
    assert.deepEqual(parseVaultOpenArgs({}), { target: "folder" });
    assert.deepEqual(parseVaultOpenArgs({ target: "workbuddy", mode: "new" }), { target: "workbuddy", mode: "new" });
    assert.deepEqual(parseVaultOpenArgs({ target: "codex", mode: "new" }), { target: "codex", mode: "new" });
    assert.deepEqual(parseVaultOpenArgs({ target: "codex", mode: "default" }), { target: "codex", mode: "default" });
    assert.equal(parseVaultOpenArgs({ target: "workbuddy", extra: 1 }), null);
    assert.equal(parseVaultOpenArgs({ target: "folder", mode: "new" }), null);
    assert.equal(parseVaultOpenArgs({ target: "obsidian", mode: "new" }), null);
    assert.equal(parseVaultOpenArgs({ mode: "new" }), null);
  } finally {
    if (prevQbaseDataHome === undefined) delete process.env.QBASE_DATA_HOME;
    else process.env.QBASE_DATA_HOME = prevQbaseDataHome;
    await rm(tmp, { recursive: true, force: true });
  }
});

test("loopback HTTP POST /v1/vaults/:vk/open validates workbuddy target/mode whitelist and maps 409 CONFLICT", async () => {
  const tmp = await mkRealTempDir("qbase-http-open-wb-");
  const prevQbaseDataHome = process.env.QBASE_DATA_HOME;
  const prevXdg = process.env.XDG_DATA_HOME;
  const prevLocal = process.env.LOCALAPPDATA;
  const dataRoot = join(tmp, "data");
  process.env.QBASE_DATA_HOME = dataRoot;
  process.env.XDG_DATA_HOME = dataRoot;
  process.env.LOCALAPPDATA = dataRoot;

  const vaultDir = join(tmp, "vault");
  await mkdir(vaultDir, { recursive: true });
  await runInit(vaultDir, { layout: "minimal", skipBackup: true });
  const releaseDir = await stageUi(tmp);

  let origin = "";
  const recordedCalls: Array<{ target: VaultOpenTarget; mode?: VaultOpenMode }> = [];
  const fakePlistReader: PlistReader = async (plistPath, key) => {
    const raw = await readFile(plistPath, "utf8");
    const m = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(raw);
    return m?.[1] ?? null;
  };
  const goodBundle = join(tmp, "WorkBuddy.app");
  await createBundle(goodBundle, {
    bundleId: WORKBUDDY_MACOS_BUNDLE_IDS[0],
    executableName: "WorkBuddy",
  });

  const loopback = new Loopback(
    new VaultEvents(),
    {
      health: () => ({ instance_id: "test-inst-wb-open", capabilities: ["vault.open"], draining: false }),
      execute: async (req) => {
        if (req.command === "vault.open") {
          const target = (req.args.target as VaultOpenTarget | undefined) ?? "folder";
          const mode = req.args.mode as VaultOpenMode | undefined;
          recordedCalls.push({ target, ...(mode ? { mode } : {}) });
          return { data: await runVaultOpen(req.cwd, target, mode ? { mode } : undefined), exitCode: 0 };
        }
        return { data: null, exitCode: 0 };
      },
      outcome: () => undefined,
    },
    (o) => {
      origin = o;
    },
    new StaticUi(resolveInstallIdentity(releaseDir)),
  );

  try {
    const reg = await registerVault(vaultDir);
    assert.ok(reg.entry);
    const vaultKey = reg.entry.vaultKey;
    const grant = (await loopback.issue("http.issue_session", "read_write", true)) as unknown as {
      session_token: string;
    };

    const postOpen = async (payload: Record<string, unknown>) => {
      const res = await fetch(`${origin}/v1/vaults/${vaultKey}/open`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${grant.session_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
      return { status: res.status, body: (await res.json()) as { ok: boolean; code?: string; data?: unknown } };
    };

    // Invalid payloads rejected with 400 BAD_REQUEST
    for (const badPayload of [
      { target: "folder", mode: "default" },
      { target: "obsidian", mode: "new" },
      { mode: "new" },
      { target: "workbuddy", mode: "invalid" },
      { target: "codex", mode: "invalid" },
      { target: "workbuddy", extra: true },
      { target: "codex", extra: true },
    ]) {
      const badRes = await postOpen(badPayload);
      assert.equal(badRes.status, 400, `expected 400 for ${JSON.stringify(badPayload)}`);
      assert.equal(badRes.body.code, "BAD_REQUEST");
    }

    // WorkBuddy not installed -> 409 CONFLICT
    setVaultOpenHooksForTest({
      workbuddyApp: {
        platform: "darwin",
        appPaths: [join(tmp, "Missing.app")],
        readPlistKey: fakePlistReader,
      },
      launchWorkBuddyUri: async () => {},
    });
    const conflictRes = await postOpen({ target: "workbuddy" });
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.body.code, "CONFLICT");

    // WorkBuddy installed -> 200 OK for default and mode="new"
    const launchedUris: string[] = [];
    const codexBundle = join(tmp, "Codex.app");
    await createBundle(codexBundle, {
      bundleId: CODEX_MACOS_BUNDLE_IDS[0],
      executableName: "Codex",
    });
    const launchedCodexUris: string[] = [];
    setVaultOpenHooksForTest({
      workbuddyApp: {
        platform: "darwin",
        appPaths: [goodBundle],
        dbPath: join(tmp, "missing.db"),
        readPlistKey: fakePlistReader,
        verifyCodesign: async () => true,
      },
      codexApp: {
        platform: "darwin",
        appPaths: [codexBundle],
        codexHomeDir: join(tmp, "missing-codex-home"),
        readPlistKey: fakePlistReader,
        verifyCodesign: async () => true,
      },
      launchWorkBuddyUri: async (uri) => {
        launchedUris.push(uri);
      },
      launchCodexUri: async (uri) => {
        launchedCodexUris.push(uri);
      },
    });

    const okDefault = await postOpen({ target: "workbuddy" });
    assert.equal(okDefault.status, 200);
    const okNew = await postOpen({ target: "workbuddy", mode: "new" });
    assert.equal(okNew.status, 200);
    assert.equal(launchedUris.length, 2);
    assert.ok(launchedUris[0]!.includes(`&prompt=${encodeURIComponent(WORKBUDDY_STARTER_PROMPT)}`));
    assert.ok(
      launchedUris[1]!.includes(`promptContentBlocks=${WORKBUDDY_EMPTY_PROMPT_CONTENT_BLOCKS_ENCODED}`),
    );
    assert.equal(launchedUris[1]!.includes("&prompt="), false);
    assert.equal(launchedUris[1]!.includes("&skills="), false);

    // Codex installed -> 200 OK for default and mode="new"
    const okCodexDefault = await postOpen({ target: "codex" });
    assert.equal(okCodexDefault.status, 200);
    const okCodexNew = await postOpen({ target: "codex", mode: "new" });
    assert.equal(okCodexNew.status, 200);
    assert.equal(launchedCodexUris.length, 2);
    assert.ok(launchedCodexUris[0]!.includes(`&prompt=${encodeURIComponent(CODEX_STARTER_PROMPT)}`));
    assert.equal(launchedCodexUris[1]!.includes("&prompt="), false);
    assert.ok(launchedCodexUris[1]!.startsWith("codex://new?path="));

    assert.deepEqual(recordedCalls.slice(-4), [
      { target: "workbuddy" },
      { target: "workbuddy", mode: "new" },
      { target: "codex" },
      { target: "codex", mode: "new" },
    ]);
  } finally {
    setVaultOpenHooksForTest(null);
    if (prevQbaseDataHome === undefined) delete process.env.QBASE_DATA_HOME;
    else process.env.QBASE_DATA_HOME = prevQbaseDataHome;
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdg;
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
    loopback.drain();
    await loopback.finish();
    await rm(tmp, { recursive: true, force: true });
  }
});

test("codexConnector parity: state_<N>.sqlite read-only lookup, URI modes, TOCTOU reverify, overlong fallback, and legacy decoder compatibility", async () => {
  const tmp = await mkRealTempDir("qbase-codex-parity-");
  const prevQbaseDataHome = process.env.QBASE_DATA_HOME;
  process.env.QBASE_DATA_HOME = join(tmp, "qbase-data");

  const fakePlistReader: PlistReader = async (plistPath, key) => {
    const raw = await readFile(plistPath, "utf8");
    const m = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(raw);
    return m?.[1] ?? null;
  };

  try {
    // 1. Thread ID pattern and URI validation
    assert.equal(CODEX_THREAD_ID_PATTERN.test("."), false);
    assert.equal(CODEX_THREAD_ID_PATTERN.test(".."), false);
    assert.equal(CODEX_THREAD_ID_PATTERN.test("thr-01_a.b"), true);
    assert.throws(() => assertValidCodexUri('codex://new?path="/bad"'));
    assert.throws(() => assertValidCodexUri("codex://threads/.."));
    assert.throws(() => assertValidCodexUri("codex://new?path="));
    assert.throws(() => assertValidCodexUri("codex://new?path=&prompt=hi"));
    assert.throws(() => assertValidCodexUri("codex://new?path=#"));
    assert.throws(() => assertValidCodexUri("codex://new?path=a&path=b"));
    assert.throws(() => assertValidCodexUri("codex://new?path=%2Ftmp&extra=1"));
    assert.throws(() => assertValidCodexUri("codex://threads/thr-1#frag"));
    assert.throws(() => assertValidCodexUri("codex://other/foo"));
    assert.throws(() => assertValidCodexUri(`codex://new?path=${"a".repeat(MAX_CODEX_URI_LENGTH)}`));

    // 2. buildCodexOpenUri modes and >4096 prompt degradation
    assert.equal(buildCodexOpenUri("/tmp/my vault", "thr-123", "default"), "codex://threads/thr-123");
    assert.equal(buildCodexOpenUri("/tmp/my vault", "thr-123", "new"), "codex://new?path=%2Ftmp%2Fmy%20vault");
    const firstCodexUri = buildCodexOpenUri("/tmp/my vault", null, "default");
    assert.equal(
      firstCodexUri,
      `codex://new?path=%2Ftmp%2Fmy%20vault&prompt=${encodeURIComponent(CODEX_STARTER_PROMPT)}`,
    );
    assertValidCodexUri(firstCodexUri);

    const longPath = "/" + "x".repeat(3850);
    const degradedCodexUri = buildCodexOpenUri(longPath, null, "default");
    assert.equal(degradedCodexUri, `codex://new?path=${encodeURIComponent(longPath)}`);
    assert.ok(degradedCodexUri.length <= MAX_CODEX_URI_LENGTH);
    assertValidCodexUri(degradedCodexUri);

    // 3. launchCodexUri binds directly to verified bundle on macOS and rejects non-macOS
    const spawnCalls: Array<{ cmd: string; args: string[]; opts?: unknown }> = [];
    await launchCodexUri(
      "codex://threads/thr-123",
      "/Applications/Codex.app",
      "darwin",
      process.env,
      async (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, opts });
      },
    );
    assert.equal(spawnCalls[0]?.cmd, "/usr/bin/open");
    assert.deepEqual(spawnCalls[0]?.args, ["-a", "/Applications/Codex.app", "codex://threads/thr-123"]);
    await assert.rejects(
      () => launchCodexUri("codex://threads/thr-123", "/Applications/Codex.app", "linux"),
      (err) => err instanceof CodexAppNotInstalledError,
    );

    // 4. findLatestCodexStateDbPath: picks highest numeric N (state_10 > state_2), ignores non-matching and symlinks
    const codexHome = join(tmp, ".codex");
    await mkdir(codexHome, { recursive: true });
    const vaultDir = join(tmp, "vault");
    await mkdir(vaultDir, { recursive: true });
    await runInit(vaultDir, { layout: "minimal", skipBackup: true });
    const canonicalVault = await realpath(vaultDir);

    const createThreadsDb = (filePath: string, rows: Array<[string, string, number, number]>) => {
      const db = new DatabaseSync(filePath);
      try {
        db.exec(`
          CREATE TABLE threads (
            id TEXT PRIMARY KEY,
            cwd TEXT,
            archived INTEGER,
            updated_at INTEGER
          );
        `);
        const ins = db.prepare("INSERT INTO threads (id, cwd, archived, updated_at) VALUES (?, ?, ?, ?)");
        for (const r of rows) ins.run(...r);
      } finally {
        db.close();
      }
    };

    const state2 = join(codexHome, "state_2.sqlite");
    const state10 = join(codexHome, "state_10.sqlite");
    createThreadsDb(state2, [["thr-from-v2", canonicalVault, 0, 9999]]);
    createThreadsDb(state10, [
      ["thr-old-001", canonicalVault, 0, 1000],
      ["thr-archived-999", canonicalVault, 1, 9000],
      ["thr-bad/slash", canonicalVault, 0, 8000],
      ["..", canonicalVault, 0, 7500],
      ["thr-other-vault", join(tmp, "other"), 0, 6000],
      ["thr-latest_010", canonicalVault, 0, 2500],
    ]);
    await writeFile(join(codexHome, "state_abc.sqlite"), "ignored", "utf8");
    const externalDb = join(tmp, "external-state.sqlite");
    createThreadsDb(externalDb, [["thr-symlink-evil", canonicalVault, 0, 99999]]);
    await trySymlink(externalDb, join(codexHome, "state_99.sqlite"));

    assert.equal(await findLatestCodexStateDbPath({ platform: "darwin", codexHomeDir: codexHome }), state10);
    assert.equal(
      await findLatestCodexStateDbPath({
        platform: "darwin",
        homeDir: join(tmp, "unused-home"),
        env: { CODEX_HOME: codexHome },
      }),
      state10,
    );
    assert.equal(
      await findLatestCodexThreadForVault(canonicalVault, {
        platform: "darwin",
        homeDir: join(tmp, "unused-home"),
        env: { CODEX_HOME: codexHome },
      }),
      "thr-latest_010",
    );
    assert.equal(
      await findLatestCodexThreadForVault(canonicalVault, { platform: "darwin", codexHomeDir: codexHome }),
      "thr-latest_010",
    );
    if (process.platform === "win32") {
      const prefixedDb = join(tmp, "windows-prefixed-cwd.sqlite");
      const extendedVault = `\\\\?\\${canonicalVault}`;
      createThreadsDb(prefixedDb, [["thr-extended-cwd", extendedVault, 0, 10]]);
      assert.equal(await findLatestCodexThreadForVault(canonicalVault, { platform: "win32", dbPath: prefixedDb }), "thr-extended-cwd");

      const prefixedFallbackDb = join(tmp, "windows-prefixed-fallback.sqlite");
      const fallbackRows: Array<[string, string, number, number]> = [
        ["thr-extended-fallback", extendedVault, 0, 1],
      ];
      for (let i = 0; i < 205; i++) fallbackRows.push([`thr-win-other-${i}`, `C:\\other\\${i}`, 0, 1000 + i]);
      createThreadsDb(prefixedFallbackDb, fallbackRows);
      assert.equal(await findLatestCodexThreadForVault(canonicalVault, { platform: "win32", dbPath: prefixedFallbackDb }), "thr-extended-fallback");
    }

    // 5. Strict updated_at DESC priority: newer equivalent-path (trailing slash, same dev/ino) wins over older exact
    const equivHome = join(tmp, ".codex-equiv");
    await mkdir(equivHome, { recursive: true });
    createThreadsDb(join(equivHome, "state_1.sqlite"), [
      ["thr-older-exact", canonicalVault, 0, 1000],
      ["thr-newer-slash", `${canonicalVault}/`, 0, 2000],
    ]);
    assert.equal(
      await findLatestCodexThreadForVault(canonicalVault, { platform: "darwin", codexHomeDir: equivHome }),
      "thr-newer-slash",
    );

    // 6. Exact cwd fallback triggers when rows.length >= 200 and skips invalid dirty ID ".." to find next valid thread
    const deepHome = join(tmp, ".codex-deep");
    await mkdir(deepHome, { recursive: true });
    const manyRows: Array<[string, string, number, number]> = [
      ["..", canonicalVault, 0, 20],
      ["thr-exact-beyond-200", canonicalVault, 0, 10],
    ];
    for (let i = 0; i < 205; i++) {
      manyRows.push([`thr-other-${i}`, join(tmp, `other-${i}`), 0, 1000 + i]);
    }
    createThreadsDb(join(deepHome, "state_1.sqlite"), manyRows);
    assert.equal(
      await findLatestCodexThreadForVault(canonicalVault, { platform: "darwin", codexHomeDir: deepHome }),
      "thr-exact-beyond-200",
    );

    // 7. Case-sensitive & trailing-backslash distinct directories on Linux must never cross-match
    if (process.platform === "linux") {
      const upperDir = join(tmp, "CodexProj");
      const lowerDir = join(tmp, "codexproj");
      const bslashDir = join(tmp, "CodexProj\\");
      await mkdir(upperDir, { recursive: true });
      await mkdir(lowerDir, { recursive: true });
      await mkdir(bslashDir, { recursive: true });
      const caseHome = join(tmp, ".codex-case");
      await mkdir(caseHome, { recursive: true });
      createThreadsDb(join(caseHome, "state_1.sqlite"), [
        ["thr-lower", lowerDir, 0, 2000],
        ["thr-bslash", bslashDir, 0, 3000],
      ]);
      assert.equal(
        await findLatestCodexThreadForVault(upperDir, { platform: "darwin", codexHomeDir: caseHome }),
        null,
      );
      const inodeGuardHome = join(tmp, ".codex-inode-guard");
      await mkdir(inodeGuardHome, { recursive: true });
      createThreadsDb(join(inodeGuardHome, "state_1.sqlite"), [
        ["thr-case-distinct", lowerDir, 0, 3000],
        ["thr-same-inode-spelling", `${upperDir}/`, 0, 2000],
      ]);
      assert.equal(
        await findLatestCodexThreadForVault(upperDir, { platform: "darwin", codexHomeDir: inodeGuardHome }),
        "thr-same-inode-spelling",
      );
    }

    // 8. Symlinked -wal sidecar or corrupt DB degrades cleanly to null
    const walHome = join(tmp, ".codex-wal");
    await mkdir(walHome, { recursive: true });
    const walDbPath = join(walHome, "state_1.sqlite");
    createThreadsDb(walDbPath, [["thr-wal", canonicalVault, 0, 1000]]);
    const walTarget = join(tmp, "codex-external-wal");
    await writeFile(walTarget, "", "utf8");
    if (await trySymlink(walTarget, `${walDbPath}-wal`)) {
      assert.equal(await findLatestCodexStateDbPath({ platform: "darwin", codexHomeDir: walHome }), null);
      assert.equal(
        await findLatestCodexThreadForVault(canonicalVault, { platform: "darwin", codexHomeDir: walHome }),
        null,
      );
    }

    const corruptHome = join(tmp, ".codex-corrupt");
    await mkdir(corruptHome, { recursive: true });
    await writeFile(join(corruptHome, "state_1.sqlite"), "not-a-sqlite-file", "utf8");
    assert.equal(
      await findLatestCodexThreadForVault(canonicalVault, { platform: "darwin", codexHomeDir: corruptHome }),
      null,
    );

    // 9. Probe returns supportsNewChat: true on macOS, never leaks threadId, and passes legacy decoder
    const goodCodexBundle = join(tmp, "Codex.app");
    await createBundle(goodCodexBundle, {
      bundleId: CODEX_MACOS_BUNDLE_IDS[0],
      executableName: "Codex",
      withMachoCli: true,
    });
    const probeCtx: ConnectorProbeContext = {
      platform: "darwin",
      homeDir: tmp,
      env: process.env,
      clientHomes: { codex: codexHome },
      expectedSkillVersion: null,
      expectedSkillSha256: null,
      codexApp: {
        platform: "darwin",
        homeDir: tmp,
        codexHomeDir: codexHome,
        appPaths: [goodCodexBundle],
        readPlistKey: fakePlistReader,
        verifyCodesign: async () => true,
      },
    };
    const probed = await codexConnector.probeDetailed!(probeCtx);
    assert.equal(probed.status.detected, true);
    assert.equal(probed.status.supportsNewChat, true);
    assert.ok(probed.status.capabilities.includes("open_vault"));
    assert.equal((probed.status.capabilities as string[]).includes("new_chat"), false);
    assert.equal(JSON.stringify(probed).includes("thr-latest_010"), false);

    // Legacy decoder check (strictly 4 stable capability values, optional supportsNewChat)
    const decoded = decodeIntegrationsStatus({
      clients: [probed.details!.client!],
      codexApp: { installed: true },
      obsidian: { installed: false, vaultCount: 0 },
      connectors: [probed.status],
    });
    assert.equal(decoded.connectors?.[0]?.supportsNewChat, true);

    // 10. openVault: default resumes thread, mode="new" opens blank, non-/Applications/ codesign enforced
    const launchedUris: string[] = [];
    const vaultCtx = await verifyVaultDirectory(canonicalVault, "darwin");
    await codexConnector.openVault!(vaultCtx, {
      ...probeCtx,
      launchCodexUri: async (uri, appPath) => {
        assert.equal(appPath, goodCodexBundle);
        launchedUris.push(uri);
      },
    });
    assert.equal(launchedUris[0], "codex://threads/thr-latest_010");

    await codexConnector.openVault!(
      vaultCtx,
      {
        ...probeCtx,
        launchCodexUri: async (uri) => {
          launchedUris.push(uri);
        },
      },
      { mode: "new" },
    );
    assert.equal(launchedUris[1], `codex://new?path=${encodeURIComponent(canonicalVault)}`);

    // Failed codesign check rejects before launch
    await assert.rejects(
      () =>
        codexConnector.openVault!(vaultCtx, {
          ...probeCtx,
          codexApp: { ...probeCtx.codexApp!, verifyCodesign: async () => false },
          launchCodexUri: async () => {},
        }),
      (err) => err instanceof CodexAppNotInstalledError,
    );

    // 11. Overlong final URI (> 4096 even without prompt) safely falls back to launchCodexApp
    // encodeURIComponent expands CJK characters to 9 chars each (%E4%B8%AD), producing a >4096 URI on a real path.
    const fallbackCalls: Array<{ app: string; vault: string }> = [];
    const wideSeg = "中".repeat(50);
    let widePath = tmp;
    for (let i = 0; i < 10; i++) {
      widePath = join(widePath, `${wideSeg}_${i}`);
    }
    await mkdir(widePath, { recursive: true });
    const wideCanonical = await realpath(widePath);
    const wideVaultCtx = {
      vaultRoot: wideCanonical,
      platform: "darwin" as const,
    };
    assert.ok(buildCodexOpenUri(wideCanonical, null, "new").length > MAX_CODEX_URI_LENGTH);
    let uriLaunchedForWide = false;
    await codexConnector.openVault!(
      wideVaultCtx,
      {
        ...probeCtx,
        launchCodexUri: async () => {
          uriLaunchedForWide = true;
        },
        launchCodex: async (app, vault) => {
          fallbackCalls.push({ app, vault });
        },
      },
      { mode: "new" },
    );
    assert.equal(uriLaunchedForWide, false);
    assert.equal(fallbackCalls.length, 1);
    assert.equal(fallbackCalls[0]?.app, goodCodexBundle);
    assert.equal(fallbackCalls[0]?.vault, wideCanonical);

    // 11b. App bundle TOCTOU: replacing Codex.app with symlink/malicious bundle during findThread must abort with 0 launches
    const codexSwapBundle = join(tmp, "CodexToctou.app");
    await createBundle(codexSwapBundle, {
      bundleId: CODEX_MACOS_BUNDLE_IDS[0],
      executableName: "Codex",
    });
    const codexEvilBundle = join(tmp, "CodexEvil.app");
    await createBundle(codexEvilBundle, {
      bundleId: "com.evil.spoof",
      executableName: "Codex",
    });
    let codexBundleToctouLaunches = 0;
    await assert.rejects(
      () =>
        codexConnector.openVault!(vaultCtx, {
          ...probeCtx,
          codexApp: {
            ...probeCtx.codexApp!,
            appPaths: [codexSwapBundle],
            findThread: async () => {
              await rm(codexSwapBundle, { recursive: true, force: true });
              if (!(await trySymlink(codexEvilBundle, codexSwapBundle))) {
                await rename(codexEvilBundle, codexSwapBundle);
              }
              return "thr-latest_010";
            },
          },
          launchCodexUri: async () => {
            codexBundleToctouLaunches++;
          },
        }),
      (err) => err instanceof CodexAppNotInstalledError,
    );
    assert.equal(codexBundleToctouLaunches, 0);

    // 12. TOCTOU: replacing vault directory during findThread aborts via reverifyVaultDirectory before launch
    let toctouLaunches = 0;
    const swappedDir = join(tmp, "vault-codex-swapped");
    await assert.rejects(
      () =>
        codexConnector.openVault!(vaultCtx, {
          ...probeCtx,
          codexApp: {
            ...probeCtx.codexApp!,
            findThread: async () => {
              await rename(vaultDir, swappedDir);
              await mkdir(vaultDir, { recursive: true });
              return "thr-latest_010";
            },
          },
          launchCodexUri: async () => {
            toctouLaunches++;
          },
        }),
      /Vault directory identity changed before launch/,
    );
    assert.equal(toctouLaunches, 0);
  } finally {
    if (prevQbaseDataHome === undefined) delete process.env.QBASE_DATA_HOME;
    else process.env.QBASE_DATA_HOME = prevQbaseDataHome;
    await rm(tmp, { recursive: true, force: true });
  }
});

test("integration clients and probed AI connectors share the canonical assistant order", async () => {
  const status = await getIntegrationsStatus({ clientHomes: {} });
  const expected = ["codex", "agy", "workbuddy", "claude", "pi", "dsh"];
  assert.deepEqual(status.clients.map(client => client.target), expected);
  assert.deepEqual(status.connectors?.map(connector => connector.id), ["folder", "obsidian", ...expected]);
});

test("all six Skill connectors gate uninstall on an installed, unlinked file", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qbase-uninstall-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const targets = ["codex", "agy", "workbuddy", "claude", "pi", "dsh"];
  const clientHomes = Object.fromEntries(targets.map(id => [id, join(root, id)]));
  const check = async (expected: boolean) => {
    const status = decodeIntegrationsStatus(await getIntegrationsStatus({ clientHomes, homeDir: root }));
    for (const id of targets) {
      const connector = status.connectors?.find(c => c.id === id);
      assert.ok(connector, id);
      assert.equal(connector.supportsUninstallSkill, expected ? true : undefined, id);
      const legacy = ["open_vault", "install_skill", "copy_launch_command", "copy_starter_prompt"];
      assert.ok(connector.capabilities.every(cap => legacy.includes(cap)), id);
    }
  };
  for (const home of Object.values(clientHomes)) await mkdir(join(home, "skills", "qbase-vault"), { recursive: true });
  await check(false);
  for (const home of Object.values(clientHomes)) await writeFile(join(home, "skills", "qbase-vault", "SKILL.md"), "skill");
  await check(true);
  if (process.platform !== "win32") {
    for (const home of Object.values(clientHomes)) {
      const file = join(home, "skills", "qbase-vault", "SKILL.md");
      await rename(file, file + ".original");
      await symlink(file + ".original", file);
    }
    await check(false);
  }
});

test("system folder reveal selects the vault where supported", async () => {
  for (const [platform, path, args] of [
    ["darwin", "/notes", ["-R", "/notes"]],
    ["linux", "/notes", ["/notes"]],
    ["win32", "C:\\My Notes", ['/select,"C:\\My Notes"']],
    ["win32", "D:\\", ["D:\\"]],
    ["win32", "C:\\a,b", ["C:\\a,b"]],
  ] as const) {
    await launchSystemDirectory(path, platform, { SystemRoot: "C:\\Windows" }, async (cmd, actual) => {
      assert.match(cmd, platform === "win32" ? /explorer\.exe$/ : platform === "darwin" ? /\/open$/ : /\/xdg-open$/);
      assert.deepEqual(actual, args);
    });
  }
});

test("Windows folder reveal quotes paths with spaces and only uses verbatim arguments when safe", async () => {
  const launches: Array<{ args: string[]; options: import("./connectors/types.js").SpawnDetachedOptions | undefined }> = [];
  const spawnFn = async (_cmd: string, args: string[], options?: import("./connectors/types.js").SpawnDetachedOptions) => {
    launches.push({ args, options });
  };
  await launchSystemDirectory("C:\\Users\\demo\\My Vault", "win32", { SystemRoot: "C:\\Windows" }, spawnFn);
  await launchSystemDirectory("C:\\My Notes\\", "win32", { SystemRoot: "C:\\Windows" }, spawnFn);
  await launchSystemDirectory("C:\\Users\\demo\\My Vault", "win32", { SystemRoot: "C:\\Windows" }, spawnFn, "open");
  await launchSystemDirectory("C:\\", "win32", { SystemRoot: "C:\\Windows" }, spawnFn);
  await launchSystemDirectory("C:\\Users\\demo\\A,B", "win32", { SystemRoot: "C:\\Windows" }, spawnFn);
  assert.deepEqual(launches.map(({ args }) => args), [
    ['/select,"C:\\Users\\demo\\My Vault"'],
    ['/select,"C:\\My Notes"'],
    ["C:\\Users\\demo\\My Vault"],
    ["C:\\"],
    ["C:\\Users\\demo\\A,B"],
  ]);
  assert.equal(launches[0]?.options?.windowsVerbatimArguments, true);
  assert.equal(launches[1]?.options?.windowsVerbatimArguments, true);
  assert.equal(launches[2]?.options?.windowsVerbatimArguments, undefined);
  assert.equal(launches[3]?.options?.windowsVerbatimArguments, undefined);
  assert.equal(launches[4]?.options?.windowsVerbatimArguments, undefined);
});
