import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CODEX_EMBEDDED_CLI_REL_PATH,
  codexConnector,
  detectCodexApp,
  launchCodexApp,
} from "./connectors/codex.js";
import {
  detectObsidianVault,
  listLocalObsidianVaults,
  obsidianConnector,
} from "./connectors/obsidian.js";
import { launchObsidianUri } from "./connectors/primitives.js";
import { ConnectorRegistry, createDefaultConnectorRegistry } from "./connectors/registry.js";
import type { AppConnector, ConnectorProbeContext, PlistReader } from "./connectors/types.js";

async function createBundle(
  bundleDir: string,
  opts: {
    bundleId: string;
    executableName?: string;
    binaryPlist?: boolean;
    withEmbeddedCli?: boolean;
    cliSymlinkTarget?: string;
  },
): Promise<void> {
  const exeName = opts.executableName ?? "Codex";
  await mkdir(join(bundleDir, "Contents", "MacOS"), { recursive: true });
  const plistPath = join(bundleDir, "Contents", "Info.plist");
  if (opts.binaryPlist) {
    // Simulate a real macOS binary plist header ("bplist00") with embedded metadata for our mock plutil reader.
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

  if (opts.withEmbeddedCli) {
    const cliAbs = join(bundleDir, CODEX_EMBEDDED_CLI_REL_PATH);
    await mkdir(join(bundleDir, "Contents", "Resources", "codex-cli", "bin"), { recursive: true });
    if (opts.cliSymlinkTarget) {
      await symlink(opts.cliSymlinkTarget, cliAbs);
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
  return m?.[1]?.trim() || null;
};

test("codex connector detects ChatGPT.app (XML & binary plist), rejects com.openai.chat, prioritizes Codex.app, and enforces symlink safety", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "qbase-codex-conn-"));
  try {
    const chatGptCodexXml = join(tmp, "ChatGPT-xml.app");
    const chatGptCodexBin = join(tmp, "ChatGPT-bin.app");
    const chatGptPlain = join(tmp, "ChatGPT-plain.app");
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

    await createBundle(chatGptCodexXml, {
      bundleId: "com.openai.codex",
      executableName: "Codex",
      withEmbeddedCli: true,
    });
    await createBundle(chatGptCodexBin, {
      bundleId: "com.openai.codex",
      executableName: "Codex",
      binaryPlist: true,
      withEmbeddedCli: false,
    });
    await createBundle(chatGptPlain, {
      bundleId: "com.openai.chat",
      executableName: "ChatGPT",
    });
    await createBundle(codexStandalone, {
      bundleId: "com.openai.codex",
      executableName: "Codex",
      withEmbeddedCli: true,
    });
    await symlink(codexStandalone, symlinkedBundle);

    // Bundle with symlinked Info.plist
    await mkdir(join(symlinkedPlistBundle, "Contents", "MacOS"), { recursive: true });
    await writeFile(
      externalPlist,
      `<plist><dict><key>CFBundleIdentifier</key><string>com.openai.codex</string><key>CFBundleExecutable</key><string>Codex</string></dict></plist>`,
      "utf8",
    );
    await symlink(externalPlist, join(symlinkedPlistBundle, "Contents", "Info.plist"));
    const lpExe = join(symlinkedPlistBundle, "Contents", "MacOS", "Codex");
    await writeFile(lpExe, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(lpExe, 0o755);

    // Bundle with symlinked embedded CLI
    await createBundle(symlinkedCliBundle, {
      bundleId: "com.openai.codex",
      executableName: "Codex",
      withEmbeddedCli: true,
      cliSymlinkTarget: externalCli,
    });

    // 1. ChatGPT.app with com.openai.codex (XML plist) + embedded CLI
    const xmlDetected = await detectCodexApp({
      platform: "darwin",
      appPaths: [chatGptCodexXml],
      readPlistKey: mockPlutilReader,
    });
    assert.equal(xmlDetected.installed, true);
    assert.equal(xmlDetected.bundleId, "com.openai.codex");
    assert.equal(xmlDetected.appPath, await realpath(chatGptCodexXml));
    assert.equal(xmlDetected.cliPath, await realpath(join(chatGptCodexXml, CODEX_EMBEDDED_CLI_REL_PATH)));

    // 2. ChatGPT.app with com.openai.codex (binary bplist00) without embedded CLI
    const binDetected = await detectCodexApp({
      platform: "darwin",
      appPaths: [chatGptCodexBin],
      readPlistKey: mockPlutilReader,
    });
    assert.equal(binDetected.installed, true);
    assert.equal(binDetected.bundleId, "com.openai.codex");
    assert.equal(binDetected.cliPath, undefined);

    // 3. Rejects com.openai.chat
    const chatRejected = await detectCodexApp({
      platform: "darwin",
      appPaths: [chatGptPlain],
      readPlistKey: mockPlutilReader,
    });
    assert.equal(chatRejected.installed, false);

    // 4. Codex.app prioritized over ChatGPT.app when both present
    const prioritized = await detectCodexApp({
      platform: "darwin",
      appPaths: [codexStandalone, chatGptCodexXml],
      readPlistKey: mockPlutilReader,
    });
    assert.equal(prioritized.installed, true);
    assert.equal(prioritized.appPath, await realpath(codexStandalone));

    // 5. Rejects symlinked .app bundle and symlinked Info.plist
    assert.equal(
      (await detectCodexApp({ platform: "darwin", appPaths: [symlinkedBundle], readPlistKey: mockPlutilReader }))
        .installed,
      false,
    );
    assert.equal(
      (await detectCodexApp({ platform: "darwin", appPaths: [symlinkedPlistBundle], readPlistKey: mockPlutilReader }))
        .installed,
      false,
    );

    // 6. Launch prefers embedded codex-cli/bin/codex app <vaultPath>
    const calls: Array<{ cmd: string; args: string[] }> = [];
    await launchCodexApp(chatGptCodexXml, vaultPath, {
      platform: "darwin",
      readPlistKey: mockPlutilReader,
      spawnDetached: async (cmd, args) => {
        calls.push({ cmd, args });
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.cmd, await realpath(join(chatGptCodexXml, CODEX_EMBEDDED_CLI_REL_PATH)));
    assert.deepEqual(calls[0]!.args, ["app", vaultPath]);

    // 7. Launch falls back to /usr/bin/open -a <verifiedBundle> <vaultPath> when embedded CLI is missing
    calls.length = 0;
    await launchCodexApp(chatGptCodexBin, vaultPath, {
      platform: "darwin",
      readPlistKey: mockPlutilReader,
      spawnDetached: async (cmd, args) => {
        calls.push({ cmd, args });
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.cmd, "/usr/bin/open");
    assert.deepEqual(calls[0]!.args, ["-a", await realpath(chatGptCodexBin), vaultPath]);

    // 8. Symlinked embedded CLI is ignored -> falls back to /usr/bin/open -a
    calls.length = 0;
    const linkedCliDetected = await detectCodexApp({
      platform: "darwin",
      appPaths: [symlinkedCliBundle],
      readPlistKey: mockPlutilReader,
    });
    assert.equal(linkedCliDetected.installed, true);
    assert.equal(linkedCliDetected.cliPath, undefined);
    await launchCodexApp(symlinkedCliBundle, vaultPath, {
      platform: "darwin",
      readPlistKey: mockPlutilReader,
      spawnDetached: async (cmd, args) => {
        calls.push({ cmd, args });
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.cmd, "/usr/bin/open");
    assert.deepEqual(calls[0]!.args, ["-a", await realpath(symlinkedCliBundle), vaultPath]);

    // 9. Windows probe never declares open_vault, keeps install_skill / copy_launch_command / copy_starter_prompt
    const winCtx: ConnectorProbeContext = {
      platform: "win32",
      homeDir: tmp,
      env: {},
      clientHomes: { codex: join(tmp, "missing-codex-home") },
      expectedSkillVersion: null,
      expectedSkillSha256: null,
    };
    const winStatus = await codexConnector.probe(winCtx);
    assert.equal(winStatus.capabilities.includes("open_vault"), false);
    assert.equal(winStatus.capabilities.includes("install_skill"), true);
    assert.equal(winStatus.capabilities.includes("copy_launch_command"), true);
    assert.equal(winStatus.capabilities.includes("copy_starter_prompt"), true);

    // macOS probe with valid bundle declares open_vault
    const macCtx: ConnectorProbeContext = {
      platform: "darwin",
      homeDir: tmp,
      env: {},
      clientHomes: { codex: join(tmp, "missing-codex-home") },
      expectedSkillVersion: null,
      expectedSkillSha256: null,
      codexApp: { platform: "darwin", appPaths: [chatGptCodexXml], readPlistKey: mockPlutilReader },
    };
    const macStatus = await codexConnector.probe(macCtx);
    assert.equal(macStatus.capabilities.includes("open_vault"), true);
    assert.equal(macStatus.detected, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("obsidian connector rejects symlinked obsidian.json, supports 3 states, leaks zero vaultId, and uses fixed absolute launchers", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "qbase-obsidian-conn-"));
  try {
    const vaultDir = join(tmp, "my-vault");
    const otherVault = join(tmp, "other-vault");
    const realConfig = join(tmp, "real-obsidian.json");
    const linkedConfig = join(tmp, "linked-obsidian.json");
    const fakeApp = join(tmp, "Obsidian.app");

    await mkdir(join(vaultDir, ".obsidian"), { recursive: true });
    await mkdir(join(otherVault, ".obsidian"), { recursive: true });
    await writeFile(
      realConfig,
      JSON.stringify({ vaults: { secretVaultId_99: { path: vaultDir } } }),
      "utf8",
    );
    await symlink(realConfig, linkedConfig);

    // 1. Symlinked obsidian.json is rejected by BOTH detectObsidianVault and listLocalObsidianVaults
    const linkedDetect = await detectObsidianVault(await realpath(vaultDir), {
      platform: "darwin",
      configPath: linkedConfig,
      appPaths: [],
    });
    assert.equal(linkedDetect.state, "not_installed");
    assert.equal(linkedDetect.vaultId, undefined);

    const linkedList = await listLocalObsidianVaults({
      platform: "darwin",
      configPath: linkedConfig,
      appPaths: [],
    });
    assert.equal(linkedList.installed, false);
    assert.equal(linkedList.vaults.length, 0);

    // 2. Three states: registered, installed_unregistered, not_installed
    const registered = await detectObsidianVault(await realpath(vaultDir), {
      platform: "darwin",
      configPath: realConfig,
      appPaths: [],
    });
    assert.equal(registered.state, "registered");
    assert.equal(registered.vaultId, "secretVaultId_99");

    const unregisteredViaConfig = await detectObsidianVault(await realpath(otherVault), {
      platform: "darwin",
      configPath: realConfig,
      appPaths: [],
    });
    assert.equal(unregisteredViaConfig.state, "installed_unregistered");
    assert.equal(unregisteredViaConfig.vaultId, undefined);

    await mkdir(fakeApp, { recursive: true });
    const unregisteredViaApp = await detectObsidianVault(await realpath(otherVault), {
      platform: "darwin",
      configPath: join(tmp, "missing.json"),
      appPaths: [fakeApp],
    });
    assert.equal(unregisteredViaApp.state, "installed_unregistered");

    const notInstalled = await detectObsidianVault(await realpath(otherVault), {
      platform: "darwin",
      configPath: join(tmp, "missing.json"),
      appPaths: [join(tmp, "missing.app")],
    });
    assert.equal(notInstalled.state, "not_installed");

    // 3. Zero vaultId leakage in listLocalObsidianVaults and obsidianConnector.probe
    const listed = await listLocalObsidianVaults({
      platform: "darwin",
      configPath: realConfig,
      appPaths: [],
    });
    assert.equal(listed.installed, true);
    assert.equal(listed.vaults.length, 1);
    assert.equal("vaultId" in (listed.vaults[0] as Record<string, unknown>), false);

    const probed = await obsidianConnector.probe({
      platform: "darwin",
      homeDir: tmp,
      env: {},
      obsidian: { platform: "darwin", configPath: realConfig, appPaths: [] },
    });
    assert.equal(probed.detected, true);
    assert.equal(JSON.stringify(probed).includes("secretVaultId_99"), false);

    // 4. Fixed absolute launchers for macOS (/usr/bin/open) and Windows (SystemRoot\System32\rundll32.exe)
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
    assert.deepEqual(launched[1]!.args, ["url.dll,FileProtocolHandler", "obsidian://open?vault=abc123"]);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ConnectorRegistry isolates single-connector probe failures without breaking other connectors", async () => {
  const registry = new ConnectorRegistry();
  const brokenConnector: AppConnector = {
    id: "broken",
    kind: "ai_agent",
    label: "Broken App",
    supportedPlatforms: ["darwin", "win32", "linux"],
    async probe() {
      throw new Error("corrupt config file");
    },
  };
  const healthyConnector: AppConnector = {
    id: "healthy",
    kind: "editor",
    label: "Healthy Editor",
    supportedPlatforms: ["darwin", "win32", "linux"],
    async probe() {
      return {
        id: "healthy",
        kind: "editor",
        label: "Healthy Editor",
        detected: true,
        state: "ready",
        capabilities: ["open_vault"],
      };
    },
  };
  registry.register(brokenConnector);
  registry.register(healthyConnector);

  const results = await registry.probeAll({
    platform: "darwin",
    homeDir: "/tmp",
    env: {},
  });
  assert.equal(results.length, 2);

  const broken = results.find((r) => r.id === "broken")!;
  assert.equal(broken.state, "unknown");
  assert.equal(broken.detected, false);
  assert.deepEqual(broken.capabilities, []);
  assert.match(broken.detail ?? "", /corrupt config file/);

  const healthy = results.find((r) => r.id === "healthy")!;
  assert.equal(healthy.state, "ready");
  assert.equal(healthy.detected, true);
  assert.deepEqual(healthy.capabilities, ["open_vault"]);

  // Default registry registers all 8 connectors (folder, obsidian, codex + 5 skill clients)
  const defaultReg = createDefaultConnectorRegistry();
  assert.deepEqual(
    defaultReg.list().map((c) => c.id),
    ["folder", "obsidian", "codex", "claude", "agy", "pi", "dsh", "workbuddy"],
  );
});
