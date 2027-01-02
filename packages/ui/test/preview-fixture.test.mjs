import { hasDetectedAiAgent, overviewSkillActions, resolveOverviewAiLaunchers, statusPillInfo } from "../src/modules/integrations/integration-clients.ts";
import assert from "node:assert/strict";
import { initialTrayVaults, updateTrayVaults } from "../preview/tray-vaults.ts";
import { createDesktopWindowStore } from "../preview/desktop/desktop-window-store.ts";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  decodeBackups,
  decodeCheck,
  decodeHistory,
  decodeIntegrationsStatus,
  decodeOnboardingContext,
  decodeStatus,
  decodeVaultSummary,
  decodeVaults,
} from "@qbase/core/daemon-protocol";
import {
  DEFAULT_PREVIEW_CONFIG,
  VIEWPORT_PRESETS,
  isDirectoryRequest,
  matchesDirectoryResult,
  parsePreviewConfig,
  parsePreviewSettingsSection,
  resolveGuiUpdateForConfig,
  serializePreviewConfig,
} from "../preview/config.ts";
import {
  createMockAutostartController,
  createMockHost,
  getMockDirectoryPresets,
} from "../preview/mocks/mock-host.ts";
import { createMockClient } from "../preview/mocks/mock-client.ts";
import { detectHostPlatform } from "../src/platform/runtime.ts";

const FIXED_NOW = () => new Date("2026-12-22T08:00:00.000Z");

test("preview release notes point to the published changelog", () => {
  const config = parsePreviewConfig("?host=desktop&scenario=channel-skew&channelSkewMode=available");
  const url = resolveGuiUpdateForConfig(config).releaseNotes.url;
  assert.equal(url, "https://qbase.zgq.me/changelog.md");
  assert.ok(readFileSync(new URL("../../../site/changelog.md", import.meta.url)).length);
});

test("preview config parsing normalizes platform-specific autostart and resolves channel-skew guiUpdate", () => {
  const parsedWin = parsePreviewConfig("?platform=windows&host=desktop&surface=settings&autostart=pending_approval");
  assert.equal(parsedWin.platform, "windows");
  assert.equal(parsedWin.autostart, "enabled");

  const parsedSkew = parsePreviewConfig("?platform=macos&host=desktop&scenario=channel-skew&channelSkewMode=unavailable");
  assert.deepEqual(resolveGuiUpdateForConfig(parsedSkew), { state: "unavailable", channel: "beta" });

  const defaultSkew = parsePreviewConfig("?platform=macos&host=desktop&scenario=channel-skew");
  assert.deepEqual(resolveGuiUpdateForConfig(defaultSkew), {
    state: "not_published_on_channel",
    channel: "beta",
  });

  const serialized = serializePreviewConfig(defaultSkew);
  assert.deepEqual(parsePreviewConfig(serialized), defaultSkew);
  assert.equal(defaultSkew.frame, true);

  const frameless = parsePreviewConfig("?platform=macos&frame=0");
  assert.equal(frameless.frame, false);
  assert.match(serializePreviewConfig(frameless), /frame=0/);
  assert.deepEqual(parsePreviewConfig(serializePreviewConfig(frameless)), frameless);
});

test("macOS active-workspace MockClient supports snapshot, backup, skill install, and native open actions", async () => {
  const nativeEvents = [];
  const client = createMockClient({
    config: { ...DEFAULT_PREVIEW_CONFIG, platform: "macos", host: "desktop", scenario: "active-workspace" },
    now: FIXED_NOW,
    onNativeAction: (ev) => nativeEvents.push(ev),
  });
  const signal = new AbortController().signal;

  const vaults = await client.read("vaults", decodeVaults, signal);
  assert.equal(vaults.length, 2);
  const mainVault = vaults[0];

  const summary = await client.read(`vaults/${mainVault.vaultKey}/summary`, decodeVaultSummary, signal);
  assert.equal(summary.platform, "darwin");
  assert.equal(summary.displayPath, "~/qbase/my-qbase");
  assert.equal(summary.canonicalPath, "/Users/demo/qbase/my-qbase");
  assert.equal(summary.obsidian.state, "registered");

  const statusBefore = await client.read(`vaults/${mainVault.vaultKey}/status`, decodeStatus, signal);
  assert.equal(statusBefore.clean, false);
  assert(statusBefore.entries.length > 0);

  const snapOutcome = await client.write(mainVault.vaultKey, "snapshot", mainVault.vaultFingerprint, {
    message: "测试快照",
  });
  assert.equal(snapOutcome.outcome, "succeeded");
  assert.equal(snapOutcome.data.created, true);

  const statusAfter = await client.read(`vaults/${mainVault.vaultKey}/status`, decodeStatus, signal);
  assert.equal(statusAfter.clean, true);
  assert.equal(statusAfter.entries.length, 0);

  const history = await client.read(`vaults/${mainVault.vaultKey}/snapshots?limit=50`, decodeHistory, signal);
  assert.equal(history[0].message, "测试快照");

  const backupOutcome = await client.write(mainVault.vaultKey, "backup/sync", mainVault.vaultFingerprint, {});
  assert.equal(backupOutcome.outcome, "succeeded");
  const backups = await client.read(`vaults/${mainVault.vaultKey}/backups`, decodeBackups, signal);
  assert.equal(backups.length, 2);
  assert.equal(backups[0].stats.lastBackupAt, FIXED_NOW().toISOString());

  const check = await client.read(`vaults/${mainVault.vaultKey}/check`, decodeCheck, signal);
  assert.equal(check.report.ok, true);

  const integrationsBefore = await client.read("integrations/status", decodeIntegrationsStatus, signal);
  const expectedOrder = ["codex", "agy", "workbuddy", "claude", "pi", "dsh"];
  assert.deepEqual(integrationsBefore.clients.map(c => c.target), expectedOrder);
  assert.deepEqual(integrationsBefore.connectors.map(c => c.id), ["folder", "obsidian", ...expectedOrder]);
  assert.equal(integrationsBefore.codexApp.installed, true);
  const macCodex = integrationsBefore.connectors?.find((c) => c.id === "codex");
  assert.equal(macCodex?.capabilities.includes("open_vault"), true);
  assert.equal(macCodex?.supportsNewChat, true);
  assert.equal(macCodex?.capabilities.includes("new_chat"), false);
  const macWorkbuddy = integrationsBefore.connectors?.find((c) => c.id === "workbuddy");
  assert.equal(macWorkbuddy?.capabilities.includes("open_vault"), true);
  assert.equal(macWorkbuddy?.supportsNewChat, true);
  assert.equal(macWorkbuddy?.capabilities.includes("new_chat"), false);
  assert.equal(macWorkbuddy?.capabilities.includes("install_skill"), true);
  // Undetected clients in preview mock must not advertise install_skill.
  const macPi = integrationsBefore.connectors?.find((c) => c.id === "pi");
  const macDsh = integrationsBefore.connectors?.find((c) => c.id === "dsh");
  assert.equal(macPi?.detected, false);
  assert.equal(macPi?.capabilities.includes("install_skill"), false);
  assert.equal(macDsh?.detected, false);
  assert.equal(macDsh?.capabilities.includes("install_skill"), false);
  const agyBefore = integrationsBefore.clients.find((c) => c.target === "agy");
  assert.equal(agyBefore.skillInstalled, false);

  const integrationsAfter = await client.installIntegrationSkill("pi");
  const piAfter = integrationsAfter.clients.find((c) => c.target === "pi");
  assert.equal(piAfter.detected, true);
  assert.equal(piAfter.skillInstalled, true);
  assert.equal(piAfter.outdated, false);
  const canUninstall = (status) => status.connectors.find((c) => c.id === "pi").supportsUninstallSkill;
  assert.equal(canUninstall(integrationsAfter), true);
  const removed = await client.uninstallIntegrationSkill("pi");
  assert.equal(canUninstall(removed), undefined);
  assert.equal(removed.clients.find((c) => c.target === "pi").skillInstalled, false);
  const persisted = await client.read("integrations/status", decodeIntegrationsStatus, signal);
  assert.equal(persisted.clients.find(c => c.target === "pi").skillInstalled, false);
  assert.equal(canUninstall(persisted), undefined);
  assert.equal(canUninstall(await client.installIntegrationSkill("pi")), true);

  const agyAfterRes = await client.installIntegrationSkill("agy");
  const agyAfter = agyAfterRes.clients.find((c) => c.target === "agy");
  assert.equal(agyAfter.skillInstalled, true);
  assert.equal(agyAfter.outdated, false);

  await client.openVault(mainVault.vaultKey, "folder");
  await client.openVault(mainVault.vaultKey, "obsidian");
  await client.openVault(mainVault.vaultKey, "codex");
  await client.openVault(mainVault.vaultKey, "codex", { mode: "new" });
  await client.openVault(mainVault.vaultKey, "workbuddy");
  await client.openVault(mainVault.vaultKey, "workbuddy", { mode: "new" });
  assert.equal(nativeEvents.length, 6);
  assert.match(nativeEvents[0].message, /访达/);
  assert.match(nativeEvents[2].message, /Codex Desktop App/);
  assert.match(nativeEvents[3].message, /Codex Desktop App 中新建对话/);
  assert.match(nativeEvents[4].message, /WorkBuddy/);
  assert.match(nativeEvents[5].message, /WorkBuddy 中新建对话/);
});

test("Windows MockClient uses win32 paths, Explorer copy, no Codex Desktop App, and HKCU autostart without pending_approval", async () => {
  const nativeEvents = [];
  const client = createMockClient({
    config: { ...DEFAULT_PREVIEW_CONFIG, platform: "windows", host: "desktop", scenario: "active-workspace" },
    now: FIXED_NOW,
    onNativeAction: (ev) => nativeEvents.push(ev),
  });
  const signal = new AbortController().signal;

  const vaults = await client.read("vaults", decodeVaults, signal);
  const summary = await client.read(`vaults/${vaults[0].vaultKey}/summary`, decodeVaultSummary, signal);
  assert.equal(summary.platform, "win32");
  assert.equal(summary.displayPath, "C:\\Users\\demo\\qbase\\my-qbase");
  assert.equal(summary.canonicalPath, "C:\\Users\\demo\\qbase\\my-qbase");

  const integrations = await client.read("integrations/status", decodeIntegrationsStatus, signal);
  assert.equal(integrations.codexApp.installed, false);
  assert.equal(
    integrations.connectors?.find((c) => c.id === "codex")?.capabilities.includes("open_vault"),
    false,
  );
  assert.equal(
    integrations.connectors?.find((c) => c.id === "codex")?.capabilities.includes("copy_launch_command"),
    true,
  );
  const winWorkbuddy = integrations.connectors?.find((c) => c.id === "workbuddy");
  assert.equal(winWorkbuddy?.capabilities.includes("open_vault"), true);
  assert.equal(winWorkbuddy?.supportsNewChat, true);
  assert.equal(winWorkbuddy?.capabilities.includes("new_chat"), false);

  await client.openVault(vaults[0].vaultKey, "folder");
  assert.match(nativeEvents[0].message, /文件资源管理器/);
  await client.openVault(vaults[0].vaultKey, "workbuddy", { mode: "new" });
  assert.match(nativeEvents[1].message, /WorkBuddy 中新建对话/);
  // Invalid mode on folder/obsidian must return BAD_REQUEST before CONFLICT; codex mode="new" hits CONFLICT on Windows.
  await assert.rejects(
    () => client.openVault(vaults[0].vaultKey, "folder", { mode: "new" }),
    (err) => err?.code === "BAD_REQUEST",
  );
  await assert.rejects(
    () => client.openVault(vaults[0].vaultKey, "obsidian", { mode: "new" }),
    (err) => err?.code === "BAD_REQUEST",
  );
  await assert.rejects(
    () => client.openVault(vaults[0].vaultKey, "codex", { mode: "new" }),
    (err) => err?.code === "CONFLICT",
  );
  await assert.rejects(
    () => client.openVault(vaults[0].vaultKey, "codex"),
    (err) => err?.code === "CONFLICT",
  );

  const winAutostart = createMockAutostartController("windows", "pending_approval");
  assert.equal(winAutostart.getStatus().pending_approval, undefined);
  assert.equal(winAutostart.getStatus().enabled, true);

  const macAutostart = createMockAutostartController("macos", "pending_approval");
  assert.equal(macAutostart.getStatus().pending_approval, true);
  assert.equal(macAutostart.getStatus().enabled, false);
});

test("probeVault, createVault, and attachVault handle macOS/Windows cloud-sync warnings and code-repo confirmation", async () => {
  const macClient = createMockClient({
    config: { ...DEFAULT_PREVIEW_CONFIG, platform: "macos", host: "desktop", scenario: "zero-vault" },
    now: FIXED_NOW,
  });
  const signal = new AbortController().signal;

  const initialVaults = await macClient.read("vaults", decodeVaults, signal);
  assert.equal(initialVaults.length, 0);
  const onboardingCtx = await macClient.read("onboarding/context", decodeOnboardingContext, signal);
  assert.equal(onboardingCtx.obsidianVaults.length, 2);

  const icloudProbe = await macClient.probeVault("~/Library/Mobile Documents/com~apple~CloudDocs/Notes");
  assert.equal(icloudProbe.cloudSyncWarning?.provider, "icloud");

  const desktopProbe = await macClient.probeVault("~/Desktop/TempNotes");
  assert.equal(desktopProbe.cloudSyncWarning?.provider, "desktop_documents");

  const created = await macClient.createVault({ name: "personal-kb", layout: "standard" });
  assert.equal(created.path, "/Users/demo/qbase/personal-kb");
  const afterCreate = await macClient.read("vaults", decodeVaults, signal);
  assert.equal(afterCreate.length, 1);

  const winClient = createMockClient({
    config: { ...DEFAULT_PREVIEW_CONFIG, platform: "windows", host: "desktop", scenario: "onboarding-edge" },
    now: FIXED_NOW,
  });
  assert.equal(getMockDirectoryPresets("windows").length, 4);
  assert.equal(getMockDirectoryPresets("macos").length, 4);

  const oneDriveProbe = await winClient.probeVault("C:\\Users\\demo\\OneDrive\\Notes");
  assert.equal(oneDriveProbe.cloudSyncWarning?.provider, "onedrive");

  const child = await winClient.probeVault("C:\\Users\\demo\\OneDrive\\Notes\\new-vault");
  assert.equal(child.cloudSyncWarning?.provider, "onedrive");
  assert.equal(child.exists, false);

  const codeProbe = await winClient.probeVault("C:\\Users\\demo\\code\\app");
  assert.equal(codeProbe.kind, "code_repo_warning");
  assert.deepEqual(codeProbe.codeSignals, [".git", "package.json"]);

  await assert.rejects(
    () => winClient.attachVault({ path: "C:\\Users\\demo\\code\\app" }),
    (err) => err?.code === "CODE_REPO_CONFIRM_REQUIRED",
  );

  const attachedCode = await winClient.attachVault({
    path: "C:\\Users\\demo\\code\\app",
    confirmCodeRepo: true,
  });
  assert.equal(attachedCode.mode, "initialized");

  const attachedExisting = await winClient.attachVault({
    path: "C:\\Users\\demo\\qbase-archive\\existing-qbase",
  });
  assert.equal(attachedExisting.mode, "attached");
});

test("channel-skew and disconnected SSE 429 scenarios behave as expected", async () => {
  const signal = new AbortController().signal;
  const skewClient = createMockClient({
    config: { ...DEFAULT_PREVIEW_CONFIG, platform: "macos", host: "desktop", scenario: "channel-skew" },
    now: FIXED_NOW,
  });
  const report = await skewClient.checkUpdates(signal);
  assert.equal(report.channel, "beta");
  assert.equal(report.needsUpdate, true);
  assert(report.outdatedSkills.includes("claude"));

  const sseClient = createMockClient({
    config: {
      ...DEFAULT_PREVIEW_CONFIG,
      platform: "macos",
      host: "browser-rw",
      scenario: "disconnected",
      disconnectMode: "sse-429",
    },
    now: FIXED_NOW,
  });
  let limited = false;
  await sseClient.events(
    "",
    signal,
    () => {},
    () => {},
    () => {
      limited = true;
    },
  );
  assert.equal(limited, true);
});

test("desktop main can pick a directory and open settings but cannot change autostart", async () => {
  let openedSettings = false;

  const macDesktop = createMockHost({
    config: {
      ...DEFAULT_PREVIEW_CONFIG,
      platform: "macos",
      host: "desktop",
      surface: "main",
      scenario: "channel-skew",
      autostart: "pending_approval",
    },
    onOpenSettings: () => {
      openedSettings = true;
    },
    onAutostartChanged: (next) => {
      assert.fail("unexpected main autostart change " + next);
    },
    onPickDirectory: async () => "/Users/demo/Obsidian/ReadingNotes",
  });

  assert.equal(macDesktop.host.desktop, true);
  assert.equal(macDesktop.host.platform, "macos");
  assert.deepEqual(macDesktop.host.guiUpdate, { state: "not_published_on_channel", channel: "beta" });
  assert.equal(macDesktop.host.autostart.supported, false);
  assert.deepEqual(await macDesktop.host.autostart.getStatus(), { supported: false, enabled: false });
  assert.deepEqual(await macDesktop.host.autostart.setEnabled(true), { supported: false, enabled: false });
  assert.equal(macDesktop.host.directoryPicker.supported, true);
  assert.equal(await macDesktop.host.directoryPicker.pick(), "/Users/demo/Obsidian/ReadingNotes");
  macDesktop.host.openSurface("settings");
  assert.equal(openedSettings, true);
});

test("desktop settings can manage autostart and maintenance but cannot pick directories", async () => {
  const changes = [];
  const { host } = createMockHost({
    config: { ...DEFAULT_PREVIEW_CONFIG, platform: "macos", host: "desktop", surface: "settings",
      cli: "disabled", autostart: "pending_approval" },
    onAutostartChanged: next => changes.push(next),
    onPickDirectory: async () => assert.fail("unexpected settings picker"),
  });
  assert.equal(host.autostart.supported, true);
  assert.equal((await host.autostart.getStatus()).pending_approval, true);
  assert.equal((await host.autostart.setEnabled(false)).enabled, false);
  assert.deepEqual(changes, ["disabled"]);
  assert.equal(host.cliLauncher.supported, true);
  assert.equal(host.serviceLifecycle.supported, true);
  assert.equal(host.directoryPicker.supported, false);
  assert.equal(await host.directoryPicker.pick(), null);
});

test("browser surfaces refuse every native action", async () => {
  for (const browser of ["browser-ro", "browser-rw"]) {
    for (const surface of ["main", "settings"]) {
      const fail = () => assert.fail("unexpected native action");
      const { host } = createMockHost({
        config: { ...DEFAULT_PREVIEW_CONFIG, host: browser, surface, platform: "windows", cli: "disabled" },
        onAutostartChanged: fail, onPickDirectory: fail, onCliReady: fail, onInstall: fail,
      });
      assert.equal(host.desktop, false);
      assert.equal(host.platform, "windows");
      for (const capability of [host.directoryPicker, host.autostart, host.cliLauncher, host.serviceLifecycle]) {
        assert.equal(capability.supported, false);
      }
      assert.equal(await host.directoryPicker.pick(), null);
      assert.deepEqual(await host.autostart.getStatus(), { supported: false, enabled: false });
      assert.deepEqual(await host.autostart.setEnabled(true), { supported: false, enabled: false });
      assert.deepEqual(await host.cliLauncher.ensure(), { supported: false });
      assert.deepEqual(await host.serviceLifecycle.run("repair"), { supported: false });
    }
  }
});

test("host platform detection and desktop sidebar brand suppression", () => {
  assert.equal(detectHostPlatform({ userAgentData: { platform: "Windows" } }), "windows");
  assert.equal(detectHostPlatform({ platform: "MacIntel" }), "macos");
  assert.equal(detectHostPlatform({ userAgent: "Mozilla/5.0 (X11; Linux x86_64)" }), "linux");
  assert.equal(detectHostPlatform({}), "unknown");

  const mainSurfaceSrc = readFileSync(new URL("../src/surfaces/MainWindowSurface.tsx", import.meta.url), "utf8");
  assert.match(mainSurfaceSrc, /const hideSidebarBrand = host\.desktop && host\.platform === "windows";/);
  assert.match(mainSurfaceSrc, /host\.desktop \? "desk desk-desktop" : "desk"/);
  assert.match(mainSurfaceSrc, /host\.desktop \? "welcome-shell surface-desktop" : "welcome-shell"/);
  assert.match(mainSurfaceSrc, /brand-row-drawer-only/);
  assert.match(mainSurfaceSrc, /sidebar-switcher-slot/);

  const previewCss = readFileSync(new URL("../preview/shell/preview.css", import.meta.url), "utf8");
  assert.match(previewCss, /\.os-window:not\(\.browser-window\) \.os-title\s*\{\s*border-bottom:\s*0;/);

  const manualConfig = parsePreviewConfig("?scenario=manual-gui-update&platform=windows&surface=settings&viewport=settings");
  assert.equal(manualConfig.scenario, "manual-gui-update");
  assert.equal(manualConfig.platform, "windows");
  const manualGui = resolveGuiUpdateForConfig(manualConfig);
  assert.equal(manualGui.state, "available");
  assert.equal(manualGui.delivery, "manual");
  assert.equal(manualGui.downloadUrl, "https://dl-qbase.zgq.me/installers/beta/win32-x64/qbase-setup-0.2.0-preview.6.exe");
});

test("production dist contains zero preview/mock contamination and preview copy obeys public guardrails", () => {
  const outputs = ["../dist/", "../../../site/"];
  const forbiddenInProd =
    /shell-pages|preview-shell-shim|window-fit\.js|invoke\(["']set_window_content_size["']|shellInstallOutcome|qbase 预览|qbase Fixture|PreviewShell|MockDirectoryPicker|createMockClient|createMockHost|createMockAutostartController|skill-batch|skill-blocked|新增整理笔记和保存快照的使用示例|qbase-preview:|preview-chrome-macos|preview-chrome-windows|preview-chrome-browser|preview-module-loader|慢加载模拟|slow=1|["']slow["']/;
  for (const output of outputs) {
    const assetsDir = fileURLToPath(new URL(output, import.meta.url));
    for (const entry of readdirSync(assetsDir, { recursive: true, withFileTypes: true })) {
      assert.doesNotMatch(entry.name, /shell-pages|preview-shell-shim|window-fit\.js|dist-preview|mock-client|mock-host/);
      if (!entry.isFile()) continue;
      const name = join(entry.parentPath, entry.name);
      assert.doesNotMatch(readFileSync(name, "utf8"), forbiddenInProd, `Preview/mock code leaked into ${name}`);
    }
  }

  const shellSrc = ["shell/PreviewShell.tsx", "desktop/DesktopWindow.tsx"]
    .map(file => readFileSync(new URL("../preview/" + file, import.meta.url), "utf8")).join("\n");
  assert.match(shellSrc, /preview-chrome-macos/);
  assert.match(shellSrc, /preview-chrome-windows/);
  assert.match(shellSrc, /preview-chrome-browser/);
  assert.match(shellSrc, /http:\/\/127\.0\.0\.1:54321\//);
  assert.match(shellSrc, /显示窗口框/);

  // Regression guard: fixed-viewport iframe must not use flex: 1 (flex-basis: 0%) which collapses height
  const previewCss = readFileSync(new URL("../preview/shell/preview.css", import.meta.url), "utf8");
  assert.match(previewCss, /\.preview-iframe\s*\{[^}]*flex:\s*0\s+0\s+auto;/);
  assert.match(previewCss, /\.preview-frame-fluid\s*>\s*\.preview-iframe\s*\{[^}]*flex:\s*1\s+1\s+0%;[^}]*height:\s*100%;/);

  // Static isolation guard: src/ must contain zero preview/mock files and zero reverse imports to ../preview/
  const srcDir = fileURLToPath(new URL("../src", import.meta.url));
  for (const entry of readdirSync(srcDir, { recursive: true, withFileTypes: true })) {
    assert.doesNotMatch(entry.name, /preview|mock/i, `Unexpected preview/mock entry inside src/: ${entry.name}`);
    if (entry.isFile()) {
      const srcContent = readFileSync(join(entry.parentPath, entry.name), "utf8");
      assert.doesNotMatch(
        srcContent,
        /(?:from\s+|import\s*\(\s*)["'][^"']*preview\//,
        `Reverse import from src/ into preview/ detected in ${entry.name}`,
      );
    }
  }

  const previewDir = fileURLToPath(new URL("../preview", import.meta.url));
  const forbiddenJargon = /\b(D1a|D1b|D2a|D2b|D3a|D3b|D4a|D4b|D4c|D4d|Option B)\b|形态\s*A|受管核心|受管 CLI/;
  for (const entry of readdirSync(previewDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const content = readFileSync(join(entry.parentPath, entry.name), "utf8");
    assert.doesNotMatch(content, forbiddenJargon, `Forbidden internal jargon in preview/${entry.name}`);
    assert.doesNotMatch(
      content,
      entry.name === "preview-shell-shim.js" ? /window\.qbaseSession/ : /window\.qbaseSession|__TAURI_INTERNALS__/,
      `Global monkey-patch detected in preview/${entry.name}; use HostBridge DI instead`,
    );
  }

  // Ensure business modules consume HostBridge instead of client.ts host globals or __TAURI_INTERNALS__
  const modulesDir = fileURLToPath(new URL("../src/modules", import.meta.url));
  for (const entry of readdirSync(modulesDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue;
    const content = readFileSync(join(entry.parentPath, entry.name), "utf8");
    assert.doesNotMatch(
      content,
      /getAutostartStatus|setAutostartEnabled|pickVaultDirectory|hostCapabilities|__TAURI_INTERNALS__/,
      `Module src/modules/${entry.name} must use HostBridge from src/platform/runtime instead of host globals`,
    );
  }

  // Nested dialog guard: opening MockDirectoryPicker must not dismiss underlying onboarding Dialog
  const pickerSrc = readFileSync(new URL("../preview/mocks/MockDirectoryPicker.tsx", import.meta.url), "utf8");
  const dialogSrc = readFileSync(new URL("../src/components/Dialog.tsx", import.meta.url), "utf8");
  assert.match(pickerSrc, /<Dialog\b[^\n]*\bnested\b/);
  assert.match(dialogSrc, /data-nested-dialog=/);
  assert.match(dialogSrc, /closest\(['"]\[role="dialog"\],\s*\[data-nested-dialog="true"\]['"]\)/);
  assert.match(dialogSrc, /onPointerDownOutside=\{guardOutside\}/);
  assert.match(dialogSrc, /onFocusOutside=\{guardOutside\}/);
  assert.match(dialogSrc, /onInteractOutside=\{guardOutside\}/);
});

test("preview update checks stay cancellable through the default and slow delays", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [slow, duration] of [[false, 400], [true, 700]]) {
    const config = { ...DEFAULT_PREVIEW_CONFIG, slow };
    const client = createMockClient({ config, now: FIXED_NOW });
    const controller = new AbortController();
    const pending = client.checkUpdates(controller.signal);
    t.mock.timers.tick(duration - 1);
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    await assert.rejects(client.checkUpdates(controller.signal), { name: "AbortError" });

    const result = client.checkUpdates(new AbortController().signal);
    t.mock.timers.tick(duration);
    await result;
  }
});

test("slow preview survives sharing and cancels pending vault reads", async () => {
  assert.equal(parsePreviewConfig("").slow, false);
  assert.doesNotMatch(serializePreviewConfig(DEFAULT_PREVIEW_CONFIG), /slow=/);
  const config = parsePreviewConfig("?slow=1");
  assert.equal(config.slow, true);
  assert.match(serializePreviewConfig(config), /slow=1/);
  assert.deepEqual(parsePreviewConfig(serializePreviewConfig(config)), config);
  const client = createMockClient({ config, now: FIXED_NOW, onNativeAction() {} });
  const controller = new AbortController();
  const result = client.read("vaults", decodeVaults, controller.signal);
  controller.abort();
  await assert.rejects(result, { name: "AbortError" });
});

test("mock client exposes the initial health and respects terminal upgrade state", async () => {
  let upgrade = null;
  const client = createMockClient({ config: DEFAULT_PREVIEW_CONFIG, getUpgradeRequired: () => upgrade });
  const signal = new AbortController().signal;
  assert.deepEqual(await client.readHealth(signal), client.initialHealth);
  upgrade = { target: "service", message: "update" };
  assert.equal(client.isActive(), false);
  await assert.rejects(client.readHealth(signal), /UPGRADE_REQUIRED/);
  assert.equal((await client.write("demo", "snapshot", "fp", {})).code, "UPGRADE_REQUIRED");
});

test("shell pages preserve the native sources except for the isolated preview transformations", async t => {
  // Vite sets NODE_ENV during build. Keep React and the DOM renderer in the same mode.
  const mode = process.env.NODE_ENV;
  t.after(() => {
    if (mode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = mode;
  });
  const output = new URL("../dist-preview/", import.meta.url);
  const { build } = await import("vite");
  await build({
    configFile: fileURLToPath(new URL("../vite.preview.config.ts", import.meta.url)),
    logLevel: "error",
  });
  const native = file => readFileSync(new URL("../../shell-tauri/pages/" + file, import.meta.url), "utf8");
  const emitted = file => readFileSync(new URL("shell-pages/" + file, output), "utf8");
  for (const file of ["install.html", "wait.html", "retry.html", "upgrade.html"]) {
    const source = native(file);
    const html = emitted(file);
    if (file === "install.html") {
      assert.ok(source.includes("首次打开需要下载并配置本地服务组件，完成后即可开始使用；若此前已有笔记、备份或 Skill，均会完整保留。"));
    }
    assert.match(source, /default-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; style-src 'self';/);
    assert.doesNotMatch(source, /<style| style=|<script(?! src="(?:install|window-fit)\.js")|桌面壳|视图层|Tauri|Loopback Web/);
    assert.match(source, /<svg class="brand-mark"/);
    assert.match(source, /script-src 'self'; connect-src ipc: http:\/\/ipc\.localhost;/);
    assert.ok(source.includes('<script src="window-fit.js"></script>'));
    const tag = '<script src="./preview-shell-shim.js"></script>\n';
    assert.ok(html.includes(tag));
    const restored = html.replace(tag, "");
    assert.equal(restored, source);
  }
  assert.equal(emitted("local.css"), native("local.css"));
  assert.match(native("window-fit.js"), /window !== window.top \|\|/);
  assert.equal(emitted("window-fit.js"), native("window-fit.js").replace("window !== window.top || ", ""));
  assert.match(native("install.js"), /window !== window.top \|\| button.disabled/);
  assert.equal(emitted("install.js"), native("install.js").replace("window !== window.top || ", ""));
  assert.equal(emitted("preview-shell-shim.js"),
    readFileSync(new URL("../preview/preview-shell-shim.js", import.meta.url), "utf8"));
});

test("shell and upgrade links preserve presets, overrides and outcomes", () => {
  for (const surface of ["shell-install", "shell-wait", "shell-retry", "shell-upgrade"]) {
    const config = parsePreviewConfig("surface=" + surface);
    assert.equal(config.surface, surface);
    assert.equal(config.viewport, surface === "shell-wait" ? "aux-notice" : surface.replace("shell-", "aux-"));
    assert.deepEqual(parsePreviewConfig(serializePreviewConfig(config)), config);
  }
  for (const shellInstallOutcome of ["success", "error", "slow"]) {
    const config = { ...DEFAULT_PREVIEW_CONFIG, surface: "shell-install", viewport: "fluid", shellInstallOutcome };
    assert.deepEqual(parsePreviewConfig(serializePreviewConfig(config)), config);
  }
  for (const upgradeTarget of ["ui", "daemon"]) {
    const config = { ...DEFAULT_PREVIEW_CONFIG, scenario: "upgrade-required", upgradeTarget };
    assert.deepEqual(parsePreviewConfig(serializePreviewConfig(config)), config);
  }
});

test("unregister emits vaults.changed after each removal through the empty state", async () => {
  const client = createMockClient({ config: DEFAULT_PREVIEW_CONFIG });
  const controller = new AbortController();
  const { signal } = controller;
  const read = () => client.read("vaults", decodeVaults, signal);
  const vaults = await read();
  assert.ok(vaults.length);
  const changes = [];
  const stream = client.events(vaults[0].vaultKey, signal, event => {
    if (event.type === "vaults.changed") changes.push(event);
  }, () => {});
  for (const [index, { vaultKey }] of vaults.entries()) {
    assert.deepEqual(await client.unregisterVault(vaultKey), { vaultKey, removed: true });
    assert.deepEqual(await read(), vaults.slice(index + 1));
    assert.equal(changes.length, index + 1);
  }
  await assert.rejects(client.unregisterVault(vaults[0].vaultKey), /NOT_FOUND/);
  assert.equal(changes.length, vaults.length);
  controller.abort();
  await stream;
});

test("desktop preserves iframe order while focusing, minimizing, closing and reopening", () => {
  const store = createDesktopWindowStore();
  store.setBounds(2048, 1000);
  const current = surface => store.getSnapshot().find(w => w.surface === surface);
  store.open("main");
  store.open("settings");
  const { rect } = current("settings");
  assert.equal(rect.width, 680);
  assert.equal(rect.height, 560);
  assert.ok(rect.x > current("main").rect.x);
  assert.ok(store.z("settings") > store.z("main"));
  store.open("main");
  assert.deepEqual(store.getSnapshot().map(w => w.surface), ["main", "settings"]);
  const layers = ["wallpaper", "bar", "settings", "main", "dock", "backdrop", "menu", "directory", "toast"].map(store.z);
  assert.ok(layers.every((z, i) => z > (layers[i - 1] ?? 0)));
  store.toggleMaximize("settings");
  assert.deepEqual(current("settings").rect, { x: 0, y: 0, width: 2048, height: 1000 });
  store.minimize("settings");
  assert.ok(current("settings").minimized);
  store.setBounds(2200, 1100);
  store.open("settings");
  assert.equal(current("settings").minimized, false);
  assert.equal(current("settings").rect.width, 2200);
  store.toggleMaximize("settings");
  assert.deepEqual(current("settings").rect, rect);
  store.close("settings");
  store.close("main");
  assert.deepEqual(store.getSnapshot(), []);
  assert.equal(store.z("main"), 0);
  assert.ok(store.z("bar") > 0);
  store.open("main", "standard");
  assert.equal(current("main").rect.width, 1040);
  store.open("main", "narrow");
  assert.equal(current("main").rect.width, 430);
});

test("auxiliary height fitting preserves position and respects work area and manual sizing", () => {
  const store = createDesktopWindowStore();
  store.setBounds(1200, 900);
  const surface = "shell-install";
  const rect = () => store.getSnapshot()[0].rect;
  const fit = height => store.fitContentHeight(surface, height);
  store.open(surface);
  const initial = rect();
  fit(477);
  assert.deepEqual(rect(), { ...initial, height: 512 });
  fit(332);
  assert.deepEqual(rect(), initial);
  fit(900);
  assert.deepEqual(rect(), { ...initial, height: 900 - initial.y });
  store.transform(surface, rect(), "move", 30, -500);
  const moved = rect();
  fit(900);
  assert.deepEqual(rect(), { ...moved, height: 765 });
  fit(100);
  assert.deepEqual(rect(), { ...moved, height: 235 });
  for (const invalid of [NaN, Infinity, -1, 0]) fit(invalid);
  assert.equal(rect().height, 235);
  store.toggleMaximize(surface);
  fit(500);
  store.toggleMaximize(surface);
  store.minimize(surface);
  fit(500);
  store.open(surface);
  assert.equal(rect().height, 235);
  for (const edge of ["e", "s", "se"]) {
    store.reset(surface);
    store.transform(surface, rect(), edge, 40, 60);
    const manual = rect();
    fit(500);
    assert.deepEqual(rect(), manual);
    store.toggleMaximize(surface);
    fit(300);
    assert.deepEqual(rect(), { x: 0, y: 0, width: 1200, height: 900 });
    store.toggleMaximize(surface);
    fit(477);
    assert.deepEqual(rect(), manual);
  }
  store.reset(surface);
  store.transform(surface, rect(), "move", 0, 5000);
  fit(477);
  assert.deepEqual(rect(), { ...initial, y: 864, height: 512 });
  fit(332);
  assert.deepEqual(rect(), { ...initial, y: 864 });
  store.reset("main");
  const main = rect();
  store.fitContentHeight("main", 200);
  assert.deepEqual(rect(), main);
});

test("desktop clamps drag and all eight resize handles with anchored opposite edges", () => {
  const store = createDesktopWindowStore();
  store.setBounds(1600, 1000);
  for (const [surface, width, height, minW, minH] of [
    ["main", 1200, 780, 380, 480],
    ["settings", 680, 560, 520, 440],
    ["shell-install", 520, 332 + 35, 320, 235],
    ["shell-wait", 520, 252 + 35, 320, 235],
    ["shell-retry", 520, 441 + 35, 320, 235],
    ["shell-upgrade", 520, 441 + 35, 320, 235],
  ]) {
    store.open(surface);
    const rect = () => store.getSnapshot()[0].rect;
    const start = rect();
    assert.deepEqual([start.width, start.height], [width, height]);
    store.transform(surface, start, "move", -5000, 5000);
    assert.deepEqual(rect(), { x: 120 - width, y: 964, width, height });
    store.transform(surface, start, "move", 5000, -5000);
    assert.deepEqual(rect(), { x: 1480, y: 0, width, height });
    store.reset(surface);
    assert.deepEqual(rect(), start);
    for (const dir of ["n", "ne", "e", "se", "s", "sw", "w", "nw"]) {
      const west = dir.includes("w"), east = dir.includes("e");
      const north = dir.includes("n"), south = dir.includes("s");
      for (const delta of [-5000, 5000]) {
        store.transform(surface, start, dir, west ? -delta : delta, north ? -delta : delta);
        const w = delta < 0 ? minW : 1600 - start.x;
        const h = delta < 0 ? minH : 1000 - start.y;
        assert.deepEqual(rect(), {
          x: west ? start.x + width - w : start.x,
          y: north ? start.y + height - h : start.y,
          width: west || east ? w : width,
          height: north || south ? h : height,
        }, surface + " " + dir);
      }
    }
    store.setBounds(300, 210);
    assert.deepEqual(rect(), { x: 0, y: 0, width: 300, height: 210 });
    store.close(surface);
    store.setBounds(1600, 1000);
  }
});

test("directory IPC validates request IDs and only accepts matching paths or cancellation", () => {
  const request = { type: "qbase-preview:pick-directory-request", requestId: "main-1" };
  const result = { type: "qbase-preview:pick-directory-result", requestId: "main-1", path: "/demo" };
  assert.ok(isDirectoryRequest(request));
  assert.equal(isDirectoryRequest(result), false);
  for (const requestId of [undefined, null, "", 42]) {
    assert.equal(isDirectoryRequest({ ...request, requestId }), false);
  }
  assert.ok(matchesDirectoryResult(result, request.requestId));
  assert.ok(matchesDirectoryResult({ ...result, path: null }, request.requestId));
  assert.equal(matchesDirectoryResult(request, request.requestId), false);
  assert.equal(matchesDirectoryResult(result, "other-window"), false);
  assert.equal(matchesDirectoryResult({ ...result, path: {} }, request.requestId), false);
});

test("directory dialog stays above OS chrome and popovers when a window regains focus", () => {
  const store = createDesktopWindowStore();
  store.setBounds(1440, 920);
  store.open("main");
  store.open("settings");
  store.open("main");
  for (const id of ["main", "settings", "bar", "dock", "backdrop", "menu"]) {
    assert.ok(store.z(id) > 0 && store.z(id) < store.z("directory"), id);
  }
  assert.ok(store.z("directory") < store.z("toast"));
});

test("tray follows creation, attachment, active vault changes and unregister through empty state", async () => {
  const config = { ...DEFAULT_PREVIEW_CONFIG, scenario: "zero-vault" };
  let tray = initialTrayVaults(config.scenario);
  const client = createMockClient({
    config,
    onVaultChange(change) {
      tray = updateTrayVaults(tray, change);
    },
  });
  assert.deepEqual(tray, []);
  const first = await client.createVault({ name: "my-qbase", layout: "standard" });
  assert.deepEqual(tray, [{ vaultKey: first.vaultKey, name: first.name }]);
  const second = await client.attachVault({ path: getMockDirectoryPresets(config.platform)[1].path });
  assert.deepEqual(tray.map(v => v.name), [second.name, first.name]);
  tray = updateTrayVaults(tray, { action: "activate", vaultKey: first.vaultKey });
  assert.deepEqual(tray.map(v => v.name), [first.name, second.name]);
  await client.unregisterVault(first.vaultKey);
  assert.deepEqual(tray, [{ vaultKey: second.vaultKey, name: second.name }]);
  await client.unregisterVault(second.vaultKey);
  assert.deepEqual(tray, []);
  assert.equal(initialTrayVaults("active-workspace").length, 2);
  assert.deepEqual(initialTrayVaults("zero-vault"), []);
});

test("settings removals preserve main additions and stale activation cannot revive removed vaults", async () => {
  let tray = initialTrayVaults("active-workspace");
  const onVaultChange = change => { tray = updateTrayVaults(tray, change); };
  const main = createMockClient({ config: DEFAULT_PREVIEW_CONFIG, onVaultChange });
  const settings = createMockClient({ config: { ...DEFAULT_PREVIEW_CONFIG, surface: "settings" }, onVaultChange });
  const [removed, remaining] = tray;
  const created = await main.createVault({ name: "personal", layout: "standard" });
  await settings.unregisterVault(removed.vaultKey);
  assert.deepEqual(tray.map(v => v.vaultKey), [created.vaultKey, remaining.vaultKey]);
  assert.equal(updateTrayVaults(tray, { action: "activate", vaultKey: removed.vaultKey }), tray);
  assert.equal(updateTrayVaults(tray, { action: "register", vaultKey: "bad", name: {} }), tray);
  assert.equal(updateTrayVaults(tray, null), tray);
});

test("resizing settings with main presets keeps focus and respects the settings minimum", () => {
  const store = createDesktopWindowStore();
  store.setBounds(1500, 900);
  store.open("main");
  store.open("settings");
  const main = store.getSnapshot()[0].rect;
  for (const [preset, width] of [["standard", 1040], ["desktop", 1200], ["narrow", 520]]) {
    store.applyPreset(preset, "main");
    const [background, active] = store.getSnapshot();
    assert.deepEqual(background.rect, main);
    assert.equal(active.rect.width, width);
    assert.equal(active.surface, "settings");
    assert.ok(active.zIndex > background.zIndex);
  }
});

async function mountPreviewDom(t) {
  const { createServer } = await import("vite");
  const { Window } = await import("happy-dom");
  const { createElement } = await import("react");
  const vite = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, hmr: false },
  });
  t.after(() => vite.close());
  const dom = new Window({ url: "http://localhost/", settings: { disableIframePageLoading: true } });
  globalThis.window = dom;
  globalThis.document = dom.document;
  globalThis.ResizeObserver = dom.ResizeObserver;
  const { createRoot } = await import("react-dom/client");
  const { flushSync } = await import("react-dom");
  const root = createRoot(document.body);
  t.after(async () => {
    root.unmount();
    await new Promise(resolve => setImmediate(resolve));
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.ResizeObserver;
    dom.close();
  });

  return { vite, dom, root, createElement, flushSync };
}

test("desktop placeholder apps and contextual tray menus dispatch distinct actions on both platforms", async t => {
  const { vite, dom, root, createElement, flushSync } = await mountPreviewDom(t);
  const { OsDesktopChrome } = await vite.ssrLoadModule("/preview/desktop/OsDesktopChrome.tsx");
  const find = selector => document.querySelector(selector);
  const click = label => flushSync(() =>
    [...document.querySelectorAll(".os-menu button")].find(button => button.textContent === label).click());
  function rightClick(selector) {
    const event = new dom.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    flushSync(() => find(selector).dispatchEvent(event));
    assert.ok(event.defaultPrevented);
    assert.equal(document.querySelectorAll(".os-menu").length, 1);
    const buttons = document.querySelectorAll(".os-menu button");
    buttons[0].focus();
    for (const shiftKey of [true, false]) {
      const tab = new dom.KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
      flushSync(() => document.activeElement.dispatchEvent(tab));
      assert.ok(tab.defaultPrevented);
      assert.ok(document.activeElement === buttons[shiftKey ? buttons.length - 1 : 0]);
    }
  }

  for (const [platform, names, simulated] of [
    ["macos", ["访达", "Safari", "终端", "备忘录"], "控制中心"],
    ["windows", ["文件资源管理器", "Edge", "终端", "记事本"], "任务栏设置"],
  ]) {
    const opened = [];
    const store = createDesktopWindowStore();
    store.open("main");
    flushSync(() => root.render(createElement(OsDesktopChrome, {
      key: platform, config: { ...DEFAULT_PREVIEW_CONFIG, platform },
      store, windows: store.getSnapshot(), vaults: initialTrayVaults("active-workspace"),
      open: surface => opened.push(surface),
    })));
    const apps = [...document.querySelectorAll(".placeholder-app")];
    assert.deepEqual(apps.map(app => app.title), names);
    for (const app of apps) {
      assert.equal(app.getAttribute("aria-label"), app.title);
      assert.ok(app.querySelector("svg"));
      flushSync(() => app.click());
      assert.equal(find(".os-toast").textContent, "模拟应用：" + app.title + "（仅占位）");
    }
    assert.deepEqual(opened, []);
    flushSync(() => find(".tray-icon").click());
    if (platform === "windows") {
      assert.deepEqual(opened, ["main"]);
      assert.equal(find(".os-menu"), null);
    } else {
      assert.deepEqual(opened, []);
      assert.ok(find(".tray-menu"));
    }
    rightClick(".tray-icon");
    assert.ok(find(".tray-menu"));
    assert.equal(Number(find(".menu-bar, .taskbar").style.zIndex), store.z("bar"));
    if (platform === "macos") assert.equal(Number(find(".dock").style.zIndex), store.z("dock"));
    assert.equal(Number(find(".tray-backdrop").style.zIndex), store.z("backdrop"));
    assert.doesNotMatch(find(".tray-menu").textContent, /桌面壳窗口|首次安装|等待连接|连接重试|升级指引/);
    rightClick(".system-status");
    assert.ok(find(".notification-menu"));
    click("显示 qbase 托盘菜单");
    assert.ok(find(".tray-menu"));
    assert.equal(find(".notification-menu"), null);
    rightClick(".notification-area time");
    flushSync(() => document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape" })));
    assert.equal(find(".os-menu"), null);
    rightClick(".notification-area");
    flushSync(() => document.body.dispatchEvent(new dom.PointerEvent("pointerdown", { bubbles: true })));
    assert.equal(find(".os-menu"), null);
    rightClick(".system-status");
    click(simulated + "（模拟）");
    assert.equal(find(".os-toast").textContent, "模拟打开" + simulated);
    rightClick(".notification-area");
    click("打开 qbase 主窗口");
    rightClick(".notification-area");
    click("打开设置...");
    assert.deepEqual(opened, platform === "windows" ? ["main", "main", "settings"] : ["main", "settings"]);
    assert.equal(find(".os-menu"), null);
  }
});

test("Windows tray left click opens upgrade guidance in the upgrade-required scenario", async t => {
  const { vite, root, createElement, flushSync } = await mountPreviewDom(t);
  const { OsDesktopChrome } = await vite.ssrLoadModule("/preview/desktop/OsDesktopChrome.tsx");
  const opened = [];
  const store = createDesktopWindowStore();
  flushSync(() => root.render(createElement(OsDesktopChrome, {
    config: { ...DEFAULT_PREVIEW_CONFIG, platform: "windows", scenario: "upgrade-required" },
    store, windows: store.getSnapshot(), vaults: [], open: surface => opened.push(surface),
  })));
  flushSync(() => document.querySelector(".tray-icon").click());
  assert.deepEqual(opened, ["shell-upgrade"]);
  assert.equal(document.querySelector(".os-menu"), null);
});

test("reset drops auxiliary layers and restores a single centered, unminimized surface", () => {
  const store = createDesktopWindowStore();
  store.setBounds(1600, 1000);
  store.open("main");
  store.open("settings");
  store.open("shell-install");
  store.toggleMaximize("settings");
  store.minimize("settings");
  store.reset("settings");
  assert.equal(store.z("main"), 0);
  assert.equal(store.z("shell-install"), 0);
  assert.equal(store.getSnapshot().length, 1);
  const [entry] = store.getSnapshot();
  assert.deepEqual(entry.rect, { x: 460, y: 220, width: 680, height: 560 });
  assert.equal(entry.maximized, false);
  assert.equal(entry.minimized, false);
  assert.ok(store.z("bar") < entry.zIndex && entry.zIndex < store.z("dock"));
  store.reset("shell-retry");
  assert.deepEqual(store.getSnapshot()[0].rect, { x: 540, y: 262, width: 520, height: 476 });
});

test("toolbar resets moved and resized Chrome windows, reloads only the frame and launches shell pages", async t => {
  const { vite, dom, root, createElement, flushSync } = await mountPreviewDom(t);
  const { PreviewShell } = await vite.ssrLoadModule("/preview/shell/PreviewShell.tsx");
  const find = selector => document.querySelector(selector);
  dom.history.replaceState(null, "", "/?host=browser-ro&viewport=standard");
  // Happy DOM has no layout engine. Supply work-area dimensions before the first measure.
  t.mock.getter(dom.HTMLElement.prototype, "clientWidth", () => 1600);
  t.mock.getter(dom.HTMLElement.prototype, "clientHeight", () => 1000);
  flushSync(() => root.render(createElement(PreviewShell)));
  const win = find(".browser-window");
  assert.equal(find(".chrome-tab-strip .chrome-tab span").textContent, "qbase");
  assert.equal(find(".chrome-omnibox .chrome-address").textContent, "http://127.0.0.1:54321/");
  assert.equal(find(".chrome-mode").textContent, "只读");
  const iframe = find("iframe");
  const reload = t.mock.fn();
  Object.defineProperty(iframe, "contentWindow", { value: { location: { reload } }, configurable: true });
  flushSync(() => find('button[aria-label="重新加载"]').click());
  assert.equal(reload.mock.callCount(), 1);
  assert.equal(find("iframe"), iframe);

  function drag(selector, clientX, clientY) {
    const target = find(selector);
    target.setPointerCapture = () => {};
    for (const type of ["pointerdown", "pointermove", "pointerup"]) {
      const coords = type === "pointerdown" ? {} : { clientX, clientY };
      flushSync(() => target.dispatchEvent(new dom.PointerEvent(type, {
        bubbles: true, button: 0, pointerId: 1, isPrimary: true, ...coords,
      })));
    }
  }
  const rect = () => [win.style.left, win.style.top, win.style.width, win.style.height];
  drag(".chrome-tab-strip", 40, 50);
  drag('[data-edge="se"]', -80, -60);
  assert.deepEqual(rect(), ["320px", "190px", "960px", "660px"]);
  flushSync(() => [...document.querySelectorAll(".preview-toolbar button")]
    .find(button => button.textContent === "重置场景").click());
  assert.deepEqual(rect(), ["200px", "110px", "1200px", "780px"]);
  assert.notEqual(find("iframe"), iframe);
  assert.equal(new URL(dom.location.href).searchParams.get("viewport"), "desktop");

  const select = find('.preview-toolbar option[value="shell-install"]').closest("select");
  for (const surface of ["shell-install", "shell-wait", "shell-retry", "shell-upgrade"]) {
    select.value = surface;
    flushSync(() => select.dispatchEvent(new dom.Event("change", { bubbles: true })));
    const active = find('.os-window[data-active="true"]');
    assert.equal(active.dataset.surface, surface);
    assert.equal(active.querySelector(".chrome-tab-strip"), null);
    assert.ok(active.querySelector("iframe").src.includes("/shell-pages/"));
  }
});

test("main client snapshots replace stale tray entries, including after reload into an empty fixture", async () => {
  let tray = initialTrayVaults("active-workspace");
  const config = { ...DEFAULT_PREVIEW_CONFIG, scenario: "zero-vault", slow: true };
  const onVaultChange = change => { tray = updateTrayVaults(tray, change); };
  const first = createMockClient({ config, onVaultChange });
  first.publishVaultSnapshot();
  assert.deepEqual(tray, []);
  const { vaultKey } = await first.createVault({ name: "temporary", layout: "standard" });
  first.publishVaultSnapshot();
  assert.deepEqual(tray, [{ vaultKey, name: "temporary" }]);
  createMockClient({ config: { ...config, surface: "settings" }, onVaultChange }).publishVaultSnapshot();
  assert.equal(tray[0].vaultKey, vaultKey);
  createMockClient({ config, onVaultChange }).publishVaultSnapshot();
  assert.deepEqual(tray, []);
  createMockClient({ config: DEFAULT_PREVIEW_CONFIG, onVaultChange }).publishVaultSnapshot();
  assert.deepEqual(tray, initialTrayVaults("active-workspace"));
  assert.equal(updateTrayVaults(tray, { action: "snapshot", vaults: [null] }), tray);
  assert.equal(updateTrayVaults(tray, { action: "snapshot", vaults: [tray[0], tray[0]] }), tray);
});

test("preview settings subscribes before ready, replays the latest pending anchor and reuses its frame", async t => {
  const { vite, dom, root, createElement, flushSync } = await mountPreviewDom(t);
  const { PreviewShell } = await vite.ssrLoadModule("/preview/shell/PreviewShell.tsx");
  flushSync(() => root.render(createElement(PreviewShell)));
  const origin = dom.location.origin;
  const find = surface => document.querySelector(`[data-preview-surface="${surface}"]`);
  const send = (source, data) => flushSync(() =>
    dom.dispatchEvent(new dom.MessageEvent("message", { source, origin, data })));
  const main = new dom.EventTarget();
  Object.defineProperty(find("main"), "contentWindow", { value: main });
  const open = section => send(main, { type: "qbase-preview:open-settings", section });
  open("about");
  const frame = find("settings");
  assert.equal(new URL(frame.src).searchParams.get("section"), "about");
  const child = new dom.EventTarget();
  Object.defineProperty(frame, "contentWindow", { value: child });
  child.location = { origin };
  const handshake = [];
  child.parent = { postMessage(data, target) {
    handshake.push([data, target]);
    send(child, data);
  } };
  const receive = (section, source = child.parent, from = origin) =>
    child.dispatchEvent(new dom.MessageEvent("message", {
      source, origin: from, data: { type: "qbase-preview:settings-section", section },
    }));
  child.postMessage = (data, target) => {
    assert.equal(target, origin);
    assert.equal(data.type, "qbase-preview:settings-section");
    receive(data.section);
  };
  const { host } = createMockHost({
    config: { ...DEFAULT_PREVIEW_CONFIG, host: "desktop", surface: "settings" }, frame: child,
  });
  open("about");
  open("cli");
  const delivered = [];
  const stop = host.subscribeSettingsSection(section => delivered.push(section));
  assert.deepEqual(handshake, [[{ type: "qbase:settings-surface-ready" }, origin]]);
  assert.deepEqual(delivered, ["cli"]);
  receive("about", main);
  receive("about", child.parent, "https://example.invalid");
  receive("invalid");
  for (const section of ["about", "cli", "cli"]) open(section);
  assert.equal(find("settings"), frame);
  assert.deepEqual(delivered, ["cli", "about", "cli", "cli"]);
  stop();
  open("about");
  assert.equal(delivered.length, 4);
});

test("shell accepts main snapshots, isolates modal focus and resets hidden windows while unframed", async t => {
  const { vite, dom, root, createElement, flushSync } = await mountPreviewDom(t);
  const { PreviewShell } = await vite.ssrLoadModule("/preview/shell/PreviewShell.tsx");
  flushSync(() => root.render(createElement(PreviewShell)));
  const find = selector => document.querySelector(selector);
  const click = node => flushSync(() => node.click());
  const control = label => [...document.querySelectorAll(".preview-toolbar label")]
    .find(node => node.textContent.includes(label)).querySelector("input");
  const select = find('option[value="settings"]').closest("select");
  select.value = "settings";
  flushSync(() => select.dispatchEvent(new dom.Event("change", { bubbles: true })));
  assert.equal(document.querySelectorAll(".os-window").length, 2);
  function sender(surface) {
    const iframe = find('[data-preview-surface="' + surface + '"]');
    const source = new dom.EventTarget();
    source.postMessage = t.mock.fn();
    Object.defineProperty(iframe, "contentWindow", { value: source, configurable: true });
    return (data, origin = dom.location.origin) => flushSync(() =>
      dom.dispatchEvent(new dom.MessageEvent("message", { source, origin, data })));
  }
  const main = sender("main");
  const change = (surface, detail) => flushSync(() =>
    find(`[data-preview-surface="${surface}"]`).dispatchEvent(
      new dom.CustomEvent("qbase-preview:vaults-changed", { bubbles: true, detail })));
  const empty = { action: "snapshot", vaults: [] };
  click(find(".tray-icon"));
  const items = () => [...find(".tray-scroll").children].map(node =>
    node.tagName === "HR" ? "|" : node.textContent);
  assert.deepEqual(items(), [
    "打开 qbase", "|", "my-qbase", "Obsidian 打开", "Codex 打开", "WorkBuddy 打开",
    "其他知识库▸", "|", "设置...", "退出桌面端",
  ]);
  change("settings", empty);
  assert.equal(find(".tray-menu small").textContent, "my-qbase");
  change("main", { action: "activate", vaultKey: initialTrayVaults("active-workspace")[1].vaultKey });
  assert.equal(find(".tray-menu small").textContent, "work-notes");
  click(find(".submenu button"));
  click(find(".flyout button"));
  click(find(".tray-icon"));
  assert.equal(find(".tray-menu small").textContent, "my-qbase");
  change("main", empty);
  assert.deepEqual(items(), ["打开 qbase", "设置...", "退出桌面端"]);
  click(find(".tray-icon"));
  main({ type: "qbase-preview:pick-directory-request", requestId: "picker" });
  assert.ok(find(".directory-picker"));
  assert.ok(find(".work-area").hasAttribute("inert"));
  for (const frame of document.querySelectorAll("iframe")) {
    assert.ok(frame.hasAttribute("inert"));
    assert.equal(frame.tabIndex, -1);
  }
  control("慢加载模拟").focus();
  flushSync(() => dom.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape" })));
  assert.equal(find(".directory-picker"), null);
  assert.equal(find(".work-area").hasAttribute("inert"), false);
  assert.equal(find('[data-preview-surface="settings"]').tabIndex, 0);
  click(control("慢加载模拟"));
  click(find(".tray-icon"));
  assert.equal(find(".tray-menu small").textContent, "my-qbase");
  click(find(".tray-icon"));
  click(control("显示窗口框"));
  assert.ok(find(".preview-frame-fixed"));
  dom.localStorage.setItem("qbase:vault-handoff:v1:test", "1");
  dom.localStorage.setItem("unrelated", "keep");
  click([...document.querySelectorAll(".preview-toolbar button")].find(node => node.textContent === "重置场景"));
  assert.equal(dom.localStorage.getItem("qbase:vault-handoff:v1:test"), null);
  assert.equal(dom.localStorage.getItem("unrelated"), "keep");
  click(control("显示窗口框"));
  assert.equal(document.querySelectorAll(".os-window").length, 1);
  assert.equal(find(".os-window").dataset.surface, "settings");
});

test("only install hands wait off to main, and navigation or reset cancels it", async t => {
  const { vite, dom, root, createElement, flushSync } = await mountPreviewDom(t);
  const { PreviewShell } = await vite.ssrLoadModule("/preview/shell/PreviewShell.tsx");
  flushSync(() => root.render(createElement(PreviewShell)));
  const select = document.querySelector('option[value="shell-install"]').closest("select");
  function choose(surface) {
    select.value = surface;
    flushSync(() => select.dispatchEvent(new dom.Event("change", { bubbles: true })));
  }
  function finishInstall() {
    choose("shell-install");
    const frame = document.querySelector('[data-preview-surface="shell-install"]');
    const source = new dom.EventTarget();
    Object.defineProperty(frame, "contentWindow", { value: source, configurable: true });
    flushSync(() => dom.dispatchEvent(new dom.MessageEvent("message", {
      source, origin: dom.location.origin,
      data: { type: "qbase-preview:navigate-surface", surface: "shell-wait" },
    })));
    assert.equal(select.value, "shell-wait");
  }

  choose("shell-wait");
  await new Promise(resolve => setTimeout(resolve, 850));
  assert.equal(select.value, "shell-wait");
  finishInstall();
  await t.waitFor(() => assert.equal(select.value, "main"), { timeout: 2000 });
  assert.equal(document.querySelector('[data-preview-surface="shell-wait"]'), null);

  finishInstall();
  choose("settings");
  const scenario = document.querySelector('option[value="disconnected"]').closest("select");
  scenario.value = "disconnected";
  flushSync(() => scenario.dispatchEvent(new dom.Event("change", { bubbles: true })));
  choose("shell-wait");
  await new Promise(resolve => setTimeout(resolve, 850));
  assert.equal(select.value, "shell-wait");

  finishInstall();
  flushSync(() => [...document.querySelectorAll(".preview-toolbar button")]
    .find(button => button.textContent === "重置场景").click());
  await new Promise(resolve => setTimeout(resolve, 850));
  assert.equal(select.value, "shell-wait");
});

test("frame=0 keeps fixed viewport dimensions and switches to fluid without reloading", async t => {
  const { vite, dom, root, createElement, flushSync } = await mountPreviewDom(t);
  const { PreviewShell } = await vite.ssrLoadModule("/preview/shell/PreviewShell.tsx");
  dom.history.replaceState(null, "", "/?frame=0&viewport=narrow");
  flushSync(() => root.render(createElement(PreviewShell)));
  const iframe = document.querySelector(".preview-frame-fixed > iframe");
  assert.ok(iframe);
  assert.equal(document.querySelector(".os-desktop, .os-title"), null);
  assert.deepEqual([iframe.style.width, iframe.style.height], ["430px", "780px"]);

  const select = document.querySelector('option[value="narrow"]').closest("select");
  function choose(viewport) {
    select.value = viewport;
    flushSync(() => select.dispatchEvent(new dom.Event("change", { bubbles: true })));
    assert.ok(document.querySelector("iframe") === iframe);
  }
  choose("standard");
  assert.deepEqual([iframe.style.width, iframe.style.height], ["1040px", "720px"]);
  choose("fluid");
  assert.ok(iframe.parentElement.classList.contains("preview-frame-fluid"));
  assert.deepEqual([iframe.style.width, iframe.style.height], ["", ""]);
});

async function assertDisclosurePanels(container) {
  const panels = await container.locator("details[open] > :not(summary)").evaluateAll(nodes =>
    nodes.map(panel => {
      const style = getComputedStyle(panel);
      const button = panel.querySelector("button");
      const inset = button && panel.getBoundingClientRect().right - button.getBoundingClientRect().right;
      return {
        margin: style.marginTop, padding: style.padding, radius: style.borderRadius,
        border: style.borderTopWidth, fits: panel.scrollWidth <= panel.clientWidth, inset,
      };
    }));
  assert.ok(panels.length);
  for (const { inset, ...box } of panels) {
    assert.deepEqual(box, { margin: "8px", padding: "10px 12px", radius: "8px", border: "1px", fits: true });
    if (inset !== null) assert.equal(Math.round(inset), 13);
  }
}

// Set QBASE_PREVIEW_URL to the running preview and QBASE_PLAYWRIGHT to the
// Playwright module entry when using an external browser installation.
if (process.env.QBASE_PREVIEW_URL) {
  for (const engine of ["chromium", "firefox"]) {
    test(`${engine} settings iframe handshake forwards pending and repeated anchors`, async t => {
      const playwright = await import(process.env.QBASE_PLAYWRIGHT || "playwright");
      const browser = await playwright[engine].launch();
      t.after(() => browser.close());
      const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
      page.setDefaultTimeout(6000);
      const url = new URL(process.env.QBASE_PREVIEW_URL);
      url.search = "?host=desktop&surface=main&frame=1&env=skill-blocked&cli=disabled";
      const resume = Promise.withResolvers();
      t.after(() => resume.resolve());
      await page.route("**/app.html?*", async route => {
        if (new URL(route.request().url()).searchParams.get("surface") === "settings") await resume.promise;
        await route.continue();
      });
      await page.goto(url.href);
      const main = page.frameLocator('[data-preview-surface="main"]');
      await main.getByText("应用接入", { exact: true }).first().click();
      const cli = main.getByText("前往设置补齐", { exact: true });
      const about = main.getByText("更新本地服务", { exact: true });
      await about.waitFor();
      await cli.click();
      const settings = page.locator('[data-preview-surface="settings"]');
      await settings.waitFor();
      assert.equal(new URL(await settings.getAttribute("src"), url).searchParams.get("section"), "cli");
      // Keep the settings document pending while the mounted main window sends a newer intent.
      await about.dispatchEvent("click");
      resume.resolve();
      const frame = settings.contentFrame();
      await frame.locator("#settings-about.settings-anchor-highlight").waitFor();
      await cli.dispatchEvent("click");
      await frame.locator("#settings-cli.settings-anchor-highlight").waitFor();
      await about.dispatchEvent("click");
      await frame.locator("#settings-about.settings-anchor-highlight").waitFor();
      assert.equal(await settings.count(), 1);
      assert.equal(new URL(await settings.getAttribute("src"), url).searchParams.get("section"), "cli");
    });

    test(`${engine} contains overflow across consecutive viewport resizes`, async t => {
      const playwright = await import(process.env.QBASE_PLAYWRIGHT || "playwright");
      const browser = await playwright[engine].launch();
      t.after(() => browser.close());
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      const failures = [];
      async function sweep(name, ready) {
        await page.locator(ready).first().waitFor();
        for (const [width, height] of [[1280, 800], [721, 540], [720, 539], [420, 640],
          [381, 407], [380, 900], [499, 573], [781, 601], [1280, 960]]) {
          await page.setViewportSize({ width, height });
          const issues = await page.evaluate(async () => {
            await new Promise(resolve => requestAnimationFrame(resolve));
            const shells = "html, body, #app, .desk, .workspace-pane, .settings-shell, .content-region, .keep-alive-host";
            const scrolls = ".sidebar, .switcher-popover, .content-scroll, .tab-pane-scroll, .file-list, .ds-dialog-body, .welcome-shell, .expired-screen";
            const issues = [];
            for (const el of document.querySelectorAll(shells + ", " + scrolls)) {
              if (!el.clientWidth || !el.clientHeight) continue;
              const style = getComputedStyle(el);
              const dx = el.scrollWidth - el.clientWidth;
              const dy = el.scrollHeight - el.clientHeight;
              const scroll = el.matches(scrolls);
              if (dx > 0 || (scroll ? dy === 1 : dy > 0) ||
                  (scroll && (style.overflowX !== "hidden" || style.overflowY !== "auto")) ||
                  (el.matches(".workspace-pane, .settings-shell") && style.overflow !== "hidden")) {
                issues.push([el.className || el.tagName, dx, dy, style.overflow]);
              }
            }
            return issues;
          });
          if (issues.length) failures.push({ name, width, issues });
        }
      }
      const url = new URL("app.html", process.env.QBASE_PREVIEW_URL);
      await page.goto(url.href);
      for (const title of ["概览", "版本历史", "应用接入"]) {
        await page.locator(".sidebar-nav").getByText(title, { exact: true }).click();
        await page.locator(".tab-pane-scroll:visible").getByRole("heading", { name: title, level: 1 }).waitFor();
        await sweep(title, ".tab-pane-scroll:visible .module-stack");
      }
      url.search = "surface=settings&host=desktop&scenario=channel-skew";
      await page.goto(url.href);
      await sweep("设置", ".remove-service");
      url.search = "scenario=zero-vault";
      await page.goto(url.href);
      await sweep("欢迎", ".welcome-main");
      assert.deepEqual(failures, []);
    });

    test(`${engine} maintains destructive contrast in system and explicit dark themes`, async t => {
      const playwright = await import(process.env.QBASE_PLAYWRIGHT || "playwright");
      const browser = await playwright[engine].launch();
      t.after(() => browser.close());
      const page = await browser.newPage();
      for (const [theme, colorScheme] of [["system", "dark"], ["dark", "light"]]) {
        await page.emulateMedia({ colorScheme });
        await page.goto(new URL(`app.html?surface=settings&host=desktop&theme=${theme}`, process.env.QBASE_PREVIEW_URL).href);
        await page.locator(".remove-service").click();
        const button = page.getByRole("dialog").locator(".btn-destructive");
        const [foreground, background] = await button.evaluate(el => {
          const style = getComputedStyle(el);
          return [style.color, style.backgroundColor];
        });
        const luminance = rgb => {
          const [r, g, b] = rgb.match(/\d+/g).map(value => {
            const channel = Number(value) / 255;
            return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const [dark, light] = [foreground, background].map(luminance).sort((a, b) => a - b);
        const ratio = (light + 0.05) / (dark + 0.05);
        assert.ok(ratio >= 4.5, `${theme}: ${foreground} on ${background} has contrast ${ratio}`);
        assert.equal(background, "rgb(185, 28, 28)");
      }
    });

    test(`${engine} aligns uninstall options and applies autostart changes only on confirmation`, async t => {
      const playwright = await import(process.env.QBASE_PLAYWRIGHT || "playwright");
      const browser = await playwright[engine].launch();
      t.after(() => browser.close());
      const page = await browser.newPage({ viewport: { width: 380, height: 640 } });
      page.setDefaultTimeout(5000);
      await page.goto(new URL("app.html?surface=settings&host=desktop&autostart=enabled&slow=1", process.env.QBASE_PREVIEW_URL).href);
      const toggle = page.locator('[aria-label="开机自动启动"]');
      const open = page.locator(".remove-service");
      const dialog = page.getByRole("dialog");
      const card = dialog.locator("label.confirm-option-card", { hasText: "同时关闭桌面端开机自动启动" });
      const box = card.getByRole("checkbox");
      // The optional Skill card needs the integrations read to resolve first.
      const openWithSkills = async () => {
        for (let attempt = 0; attempt < 30; attempt += 1) {
          const cancel = dialog.getByRole("button", { name: "取消" });
          if (await cancel.isVisible()) {
            await cancel.click();
            await dialog.waitFor({ state: "hidden" });
          }
          await open.click();
          await dialog.waitFor();
          if (await dialog.locator("label.confirm-option-card").count() === 2) return;
        }
        assert.fail("installed Skills never reached the uninstall dialog");
      };
      await openWithSkills();
      assert.equal(await toggle.getAttribute("aria-checked"), "true");
      assert.equal(await box.isChecked(), false);
      await dialog.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
      const layout = await dialog.evaluate(el => {
        const style = selector => getComputedStyle(el.querySelector(selector));
        const size = selector => parseFloat(style(selector).fontSize);
        const title = el.querySelector(".confirm-option-title").getBoundingClientRect();
        const check = el.querySelector("input").getBoundingClientRect();
        const firstLine = title.top + parseFloat(style(".confirm-option-title").lineHeight) / 2;
        return [size(".ds-dialog-title"), size(".ds-dialog-description"), size(".confirm-option-title"),
          size(".confirm-option-hint"), title.left - check.right, Math.abs(check.top + check.height / 2 - firstLine) < 1];
      });
      assert.deepEqual(layout, [16, 13, 13, 12, 10, true]);
      assert.ok(await dialog.locator(".ds-dialog-body").evaluate(el =>
        el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight));
      // Installed Skills in the preview are removable, so both options stack on one rhythm.
      assert.deepEqual(await dialog.locator(".confirm-options").evaluate(el => {
        const style = getComputedStyle(el);
        const [first, second] = [...el.querySelectorAll("label.confirm-option-card")].map(node => node.getBoundingClientRect());
        return [style.display, style.flexDirection, style.gap, second.top - first.bottom];
      }), ["flex", "column", "10px", 10]);
      await card.click({ position: { x: 4, y: 4 } });
      assert.equal(await box.isChecked(), true);
      await dialog.getByRole("button", { name: "取消" }).click();
      await dialog.waitFor({ state: "hidden" });
      assert.equal(await toggle.getAttribute("aria-checked"), "true");
      await openWithSkills();
      assert.equal(await box.isChecked(), false);
      await card.locator(".confirm-option-hint").click();
      assert.equal(await box.isChecked(), true);
      await dialog.getByRole("button", { name: "卸载本地服务", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "卸载中…" }).waitFor();
      await t.waitFor(async () => assert.equal(await toggle.getAttribute("aria-checked"), "false"));
    });

    test(`${engine} fits fractional auxiliary padding and scrolls in short windows`, async t => {
      const playwright = await import(process.env.QBASE_PLAYWRIGHT || "playwright");
      const browser = await playwright[engine].launch();
      t.after(() => browser.close());
      // 5vw at 413px gives 20.65px padding. Capture the native page's first size request.
      const width = 413;
      const page = await browser.newPage({ viewport: { width, height: 640 } });
      await page.addInitScript(() => {
        window.__TAURI_INTERNALS__ = {
          async invoke(command, payload) {
            if (command === "set_window_content_size") window.firstHeight ??= payload.request.height;
          },
        };
      });
      for (const name of ["install", "wait", "retry", "upgrade"]) {
        await page.goto(new URL(`../../shell-tauri/pages/${name}.html`, import.meta.url).href);
        const height = await page.evaluate(() => window.firstHeight);
        assert.ok(Number.isInteger(height) && height > 120, name);
        await page.setViewportSize({ width, height });
        assert.deepEqual(await page.evaluate(() => {
          const root = document.documentElement;
          const bottom = document.querySelector("main").getBoundingClientRect().bottom;
          return [root.scrollWidth - innerWidth, root.scrollHeight - innerHeight,
            innerHeight === Math.ceil(bottom + parseFloat(getComputedStyle(document.body).paddingBottom))];
        }), [0, 0, true], name);
        await page.setViewportSize({ width, height: 120 });
        assert.ok(await page.evaluate(() => {
          window.scrollTo(0, document.documentElement.scrollHeight);
          return scrollY > 0 && document.querySelector("main").getBoundingClientRect().bottom <= innerHeight;
        }), name);
      }
    });

    test(`${engine} exposes local log recovery only on failure and retry pages`, async t => {
      const playwright = await import(process.env.QBASE_PLAYWRIGHT || "playwright");
      const browser = await playwright[engine].launch();
      t.after(() => browser.close());
      const { width, height } = VIEWPORT_PRESETS["aux-retry"];
      const page = await browser.newPage({ viewport: { width, height } });
      for (const name of ["install", "retry"]) {
        await page.goto(new URL(`shell-pages/${name}.html?shellInstallOutcome=error`, process.env.QBASE_PREVIEW_URL).href);
        const link = page.locator('a[href="open-logs"]');
        if (name === "install") {
          assert.equal(await link.isVisible(), false);
          await page.locator("button").click();
          await page.locator("output.error").waitFor();
        } else {
          const fitted = await page.locator("main").evaluate(main => {
            const style = getComputedStyle(document.body);
            return Math.ceil(main.getBoundingClientRect().height + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom));
          });
          assert.equal(fitted, height, "retry window should fit without an initial resize");
        }
        await link.click();
        assert.match(await link.innerText(), /预览模式.*日志目录/);
        assert.equal(await page.evaluate(() => document.body.scrollWidth), 520);
      }
    });

    test(`${engine} tracks installation stages, window geometry and keyboard retry`, async t => {
      const playwright = await import(process.env.QBASE_PLAYWRIGHT || "playwright");
      const browser = await playwright[engine].launch();
      t.after(() => browser.close());
      const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
      page.setDefaultTimeout(12000);
      const url = new URL(process.env.QBASE_PREVIEW_URL);
      url.search = "surface=shell-install&host=desktop&platform=macos&shellInstallOutcome=slow";
      await page.goto(url.href);
      const frame = page.frameLocator('[data-preview-surface="shell-install"]');
      const card = frame.locator("main");
      const margins = () => card.evaluate(el => {
        const r = el.getBoundingClientRect();
        return [innerWidth, innerHeight, r.left, r.top, innerWidth - r.right, innerHeight - r.bottom];
      });
      assert.deepEqual(await margins(), [520, 332, 20, 20, 20, 20]);
      await frame.locator("summary").click();
      await frame.locator("select").selectOption("canary");
      assert.equal(await frame.locator("#current").innerText(), "开发版");
      await frame.locator("summary").click();
      await page.waitForTimeout(300);
      await page.evaluate(() => {
        const frame = document.querySelector('[data-preview-surface="shell-install"]');
        window.samples = [];
        function sample() {
          const doc = frame.contentDocument;
          const rect = frame.getBoundingClientRect();
          window.samples.push({
            y: rect.top, height: rect.height,
            top: doc.querySelector("main").getBoundingClientRect().top,
            stage: doc.querySelector('[data-state="进行中"]')?.dataset.stage,
            amount: doc.querySelector("#amount").textContent,
          });
          if (!doc.querySelector("form").hidden || window.samples.at(-1).height >= 332)
            requestAnimationFrame(sample);
        }
        sample();
      });
      await frame.locator("button").click();
      await frame.getByText("打开 qbase").waitFor();
      await page.waitForTimeout(350);
      const samples = await page.evaluate(() => window.samples);
      assert.deepEqual([...new Set(samples.map(s => s.stage).filter(Boolean))],
        ["manifest", "download", "unpack", "verify", "publish"]);
      assert.ok(samples.some(s => s.amount === "41% · 18.4 / 45.2 MB"));
      assert.ok(samples.some(s => s.amount === "100% · 45.2 / 45.2 MB"));
      assert.ok(new Set(samples.map(s => s.height)).size > 5);
      assert.ok(samples.every(s => s.y === samples[0].y && s.top === 20));
      const [width, height, ...padding] = await margins();
      assert.equal(width, 520);
      assert.ok(height < 332);
      assert.deepEqual(padding, [20, 20, 20, 20]);

      await page.setViewportSize({ width: 320, height: 420 });
      await page.goto(new URL("shell-pages/install.html?shellInstallOutcome=error", url).href);
      const retry = page.locator("button");
      await retry.focus();
      await page.keyboard.press("Enter");
      await page.locator('li[data-stage="download"][data-state="失败"]').waitFor();
      assert.match(await page.locator("output").innerText(), /下载本地服务.*网络/);
      assert.equal(await retry.getAttribute("aria-describedby"), "install-status");
      assert.ok(await retry.evaluate(el => el === document.activeElement &&
        el.getBoundingClientRect().top >= 0 && el.getBoundingClientRect().bottom <= innerHeight));
      await page.evaluate(() => window.postMessage({
        type: "qbase-preview:set-shell-install-outcome", outcome: "success",
      }, location.origin));
      await page.keyboard.press("Enter");
      await page.getByText("打开 qbase").waitFor();
    });

    test(`${engine} keeps terminal help collapsed and the restart spinner round`, async t => {
      const playwright = await import(process.env.QBASE_PLAYWRIGHT || "playwright");
      const browser = await playwright[engine].launch();
      t.after(() => browser.close());
      const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
      const url = new URL(process.env.QBASE_PREVIEW_URL);
      url.search = "surface=settings&host=desktop&platform=macos";
      await page.goto(url.href);
      const frame = page.frameLocator('[data-preview-surface="settings"]');
      const cli = frame.locator(".cli-setting");
      const color = title => frame.getByText(title, { exact: true }).evaluate(el => getComputedStyle(el).color);
      assert.equal(await color("qbase 命令行"), await color("开机自动启动"));
      assert.doesNotMatch(await cli.innerText(), /export PATH/);
      const summary = cli.locator("summary");
      await summary.evaluate(el => el.scrollIntoView({ block: "center" }));
      const row = cli.locator(".setting-row");
      const before = await row.boundingBox();
      await summary.click();
      await assertDisclosurePanels(cli);
      assert.equal(await cli.locator("code").innerText(), 'export PATH="$HOME/.local/bin:$PATH"');
      assert.deepEqual(await row.boundingBox(), before);
      await summary.click();
      assert.deepEqual(await row.boundingBox(), before);
      const restart = frame.getByRole("button", { name: "重启服务", exact: true });
      const idleHeight = await restart.evaluate(el => el.getBoundingClientRect().height);
      await restart.click();
      await frame.getByRole("dialog").getByRole("button", { name: "重启本地服务", exact: true }).click();
      assert.deepEqual(await frame.locator(".btn-spinner").evaluate(el => {
        const ring = el.getBoundingClientRect();
        const button = el.closest("button").getBoundingClientRect();
        const { gap, alignItems } = getComputedStyle(el.parentElement);
        const offset = (ring.top + ring.bottom - button.top - button.bottom) / 2;
        return [ring.width, ring.height, gap, alignItems, button.height, Math.abs(offset) < 0.1];
      }), [12, 12, "6px", "center", idleHeight, true]);
    });

    test(`${engine} keeps settings actions fixed during loading`, async t => {
      const playwright = await import(process.env.QBASE_PLAYWRIGHT || "playwright");
      const browser = await playwright[engine].launch();
      t.after(() => browser.close());
      const url = new URL("app.html", process.env.QBASE_PREVIEW_URL);
      url.search = "surface=settings&host=desktop&scenario=channel-skew&channelSkewMode=available&slow=1";
      for (const width of [494, 500, 680, 380]) {
        const page = await browser.newPage({ viewport: { width, height: 1600 } });
        page.setDefaultTimeout(5000);
        await page.goto(url.href);
        const service = page.locator(".service-actions");
        const about = page.locator(".about-card .card-head");
        const core = page.getByRole("group", { name: "本地服务", exact: true }).locator(".update-action-row");
        await service.getByRole("button", { name: "打开日志目录" }).waitFor();
        const geometry = row => row.evaluate(el => [el, ...el.querySelectorAll("button")].map(node => {
          const { x, y, width, height } = node.getBoundingClientRect();
          return [x, y, width, height];
        }));
        for (const [row, label, pending, confirm] of [
          [about, "检查更新", "检查中…"],
          [service, "重启服务", "重启中…", "重启本地服务"],
          [service, "修复服务", "修复中…", "修复本地服务"],
          [service, "卸载服务…", "卸载中…", "卸载本地服务"],
          [core, "立即更新", "更新中…"],
        ]) {
          const idle = row.getByRole("button", { name: label, exact: true });
          await idle.waitFor();
          assert.equal(await row.locator(".btn-spinner").count(), 0);
          const before = await geometry(row);
          await idle.click();
          if (confirm) await page.getByRole("dialog").getByRole("button", { name: confirm, exact: true }).click();
          const loading = row.getByRole("button", { name: pending, exact: true });
          const spinner = loading.locator(".btn-spinner");
          await spinner.waitFor();
          assert.deepEqual(await geometry(row), before, `${width}px ${label}`);
          assert.deepEqual(await spinner.evaluate(el => {
            const ring = el.getBoundingClientRect();
            const button = el.closest("button").getBoundingClientRect();
            const offset = (ring.top + ring.bottom - button.top - button.bottom) / 2;
            return [ring.width, ring.height, Math.abs(offset) < 0.1];
          }), [12, 12, true]);
          await idle.waitFor();
        }
        await page.close();
      }
    });

    test(`${engine} reveals both update results together after a manual check`, async t => {
      const playwright = await import(process.env.QBASE_PLAYWRIGHT || "playwright");
      const browser = await playwright[engine].launch();
      t.after(() => browser.close());
      const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
      const url = new URL(process.env.QBASE_PREVIEW_URL);
      for (const [scenario, guiStatus] of [
        ["active-workspace", "已是最新"],
        ["channel-skew", "当前版本暂未提供"],
        ["channel-skew&channelSkewMode=unavailable", "暂无法检查"],
        ["channel-skew&channelSkewMode=available", "立即更新"],
      ]) {
        url.search = "surface=settings&host=desktop&scenario=" + scenario;
        await page.goto(url.href);
        const frame = page.frameLocator('[data-preview-surface="settings"]');
        const core = frame.getByRole("group", { name: "本地服务", exact: true });
        const gui = frame.getByRole("group", { name: "桌面端", exact: true });
        const current = scenario === "active-workspace";
        const version = current ? "0.2.0-preview.5" : "0.2.0-preview.3";
        await core.getByText("版本 " + version, { exact: true }).waitFor();
        assert.equal((await core.innerText()).replace(/\s+/g, " "), `本地服务 版本 ${version}`);
        const guiVersion = current ? "0.2.0-preview.3" : "0.2.0";
        assert.equal((await gui.innerText()).replace(/\s+/g, " "), "桌面端 版本 " + guiVersion);
        assert.equal(await frame.locator(".service-update details").count(), 0);
        const check = frame.getByRole("button", { name: "检查更新" });
        // Capture the short pending state in-page, before Playwright makes another round trip.
        const pending = await check.evaluateHandle(button => {
          const snapshot = {};
          const observer = new MutationObserver(() => {
            if (!button.querySelector(".btn-spinner")) return;
            snapshot.label = button.innerText.trim();
            snapshot.rows = [...document.querySelectorAll(".service-update")].map(row => row.innerText.replace(/\s+/g, " "));
            observer.disconnect();
          });
          observer.observe(button, { attributes: true, childList: true, subtree: true });
          return snapshot;
        });
        await check.click();
        await core.getByText(current ? "已是最新" : "立即更新", { exact: true }).waitFor();
        assert.deepEqual(await pending.jsonValue(), {
          label: "检查中…",
          rows: [`本地服务 版本 ${version}`, "桌面端 版本 " + guiVersion],
        });
        await pending.dispose();
        assert.ok(await gui.getByText(guiStatus, { exact: true }).isVisible());
        const available = guiStatus === "立即更新";
        assert.ok(await gui.getByText(available ? "0.2.0 → 0.2.1" : "版本 " + guiVersion, { exact: true }).isVisible());
        if (available) {
          // Firefox DOMRect heights can differ by a few millionths of a pixel across rows.
          const height = button => button.evaluate(el => [getComputedStyle(el).height, el.offsetHeight]);
          const button = name => frame.getByRole("button", { name, exact: true });
          const miniHeight = await height(button("打开日志目录"));
          assert.ok(miniHeight[1] > 0 && miniHeight[1] < 30);
          for (const name of ["重启服务", "修复服务", "卸载服务…", "检查更新"]) {
            assert.deepEqual(await height(button(name)), miniHeight, name);
          }
          for (const [row, title, versions] of [[gui, "桌面端", "0.2.0 → 0.2.1"], [core, "本地服务", "0.2.0-preview.3 → 0.2.0-preview.5"]]) {
            const trigger = row.getByRole("button", { name: "更新说明" });
            const update = row.getByRole("button", { name: "立即更新" });
            assert.deepEqual(await height(trigger), miniHeight, title + "更新说明");
            assert.deepEqual(await height(update), miniHeight, title + "立即更新");
            await trigger.click();
            const dialog = frame.getByRole("dialog", { name: title + "更新说明" });
            await dialog.getByText(versions + " · 内测版").waitFor();
            assert.equal(await dialog.locator("li").count(), 2);
            assert.equal(await dialog.locator("a").getAttribute("href"), "https://qbase.zgq.me/changelog.md");
            await page.keyboard.press("Escape");
            await dialog.waitFor({ state: "hidden" });
            await trigger.and(row.locator(":focus")).waitFor();
          }
        }
      }
      assert.deepEqual(errors, []);
    });

    test(`${engine} keeps component titles and actions fixed when toggling update commands`, async t => {
      const playwright = await import(process.env.QBASE_PLAYWRIGHT || "playwright");
      const browser = await playwright[engine].launch();
      t.after(() => browser.close());
      const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
      const url = new URL(process.env.QBASE_PREVIEW_URL);
      url.search = "surface=settings&host=desktop&scenario=channel-skew&channelSkewMode=available";
      for (const narrow of [false, true]) {
        if (narrow) url.search += "&frame=0&viewport=fluid";
        await page.goto(url.href);
        const frame = page.frameLocator('[data-preview-surface="settings"]');
        await frame.getByRole("group", { name: "桌面端", exact: true }).waitFor();
        assert.doesNotMatch(await frame.locator(".about-card").innerText(), /尚未检查|已是最新|当前版本暂未提供|暂无法检查|立即更新/);
        if (narrow) {
          await page.locator("iframe").evaluate(el => {
            el.style.flex = "none";
            el.style.width = "340px";
          });
          assert.equal(await frame.locator("body").evaluate(() => innerWidth), 340);
        }
        assert.doesNotMatch(await frame.locator("body").innerText(), /受管|含本地界面/);
        await frame.getByRole("button", { name: "检查更新" }).click();
        for (const title of ["本地服务", "桌面端"]) {
          const group = frame.getByRole("group", { name: title, exact: true });
          const summary = group.locator("summary");
          await summary.evaluate(el => el.scrollIntoView({ block: "center" }));
          const positions = () => group.evaluate(el =>
            [...el.querySelectorAll(".list-title, .update-action-row p, button.primary")].map(node => {
              const { x, y } = node.getBoundingClientRect();
              return [x, y];
            }));
          const before = await positions();
          assert.equal(before.length, 3);
          for (const open of [true, false]) {
            await summary.click();
            assert.equal(await group.locator("details").evaluate(el => el.open), open);
            if (open) await assertDisclosurePanels(group);
            assert.deepEqual(await positions(), before);
            assert.ok(await group.evaluate(el => el.scrollWidth <= el.clientWidth));
          }
        }
      }
    });

    test(`${engine} fits auxiliary cards below a fixed title bar`, { timeout: 30000 }, async t => {
      const playwright = await import(process.env.QBASE_PLAYWRIGHT || "playwright");
      const browser = await playwright[engine].launch();
      t.after(() => browser.close());
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
      for (const platform of ["macos", "windows"]) {
        for (const name of ["install", "wait", "retry", "upgrade"]) {
          const surface = "shell-" + name;
          const url = new URL(process.env.QBASE_PREVIEW_URL);
          url.search = new URLSearchParams({ platform, surface, shellInstallOutcome: "error" });
          await page.goto(url.href);
          const frame = page.frameLocator("iframe");
          const main = frame.locator("main");
          await main.waitFor();
          const win = page.locator(".os-window");
          const { x, y } = await win.boundingBox();
          async function check() {
            await t.waitFor(async () => {
              assert.deepEqual(await main.evaluate(el => {
                const r = el.getBoundingClientRect();
                return [innerWidth, r.left, r.top, innerWidth - r.right, innerHeight - r.bottom,
                  document.documentElement.scrollWidth - innerWidth];
              }), [520, 20, 20, 20, 20, 0]);
            });
            const box = await win.boundingBox();
            assert.deepEqual([box.x, box.y], [x, y]);
            return box.height;
          }
          const initial = await check();
          assert.equal(initial, VIEWPORT_PRESETS[parsePreviewConfig(url.search).viewport].height + 35);
          if (name === "wait") continue;
          await frame.locator("summary").click();
          assert.ok(await check() > initial);
          await assertDisclosurePanels(main);
          await frame.locator("summary").click();
          assert.equal(await check(), initial);
          if (name !== "install") continue;
          await frame.locator("button").click();
          await frame.locator(".progress").waitFor();
          assert.ok(await check() > initial);
          await frame.locator("output.error").waitFor();
          assert.ok(await check() > initial);
          await page.locator('select:has(option[value="success"])').selectOption("success");
          await frame.locator("button").click();
          await frame.getByRole("link", { name: "打开 qbase", exact: true }).waitFor();
          assert.ok(await check() < initial);
        }
      }
    });

    test(`${engine} keeps install failure visible and keyboard retry focused at 320x420`, { timeout: 30000 }, async t => {
      const playwright = await import(process.env.QBASE_PLAYWRIGHT || "playwright");
      const browser = await playwright[engine].launch();
      t.after(() => browser.close());
      const page = await browser.newPage({ viewport: { width: 320, height: 420 } });
      await page.goto(new URL("shell-pages/install.html?shellInstallOutcome=error", process.env.QBASE_PREVIEW_URL).href);
      const button = page.locator("button");
      await button.focus();
      for (let attempt = 0; attempt < 2; attempt++) {
        await page.keyboard.press("Enter");
        await page.locator("button:disabled").waitFor();
        await page.locator("output.error").waitFor();
        assert.equal(await button.evaluate(el => el === document.activeElement), true);
        assert.equal(await button.evaluate(el => {
          const output = document.getElementById(el.getAttribute("aria-describedby"));
          if (!output?.matches("output.error")) return false;
          return [el, output].every(node => {
            const r = node.getBoundingClientRect();
            return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth;
          });
        }), true);
      }
    });

    test(`${engine} scrolls workspace headings with content and restores each tab`, { timeout: 30000 }, async t => {
      const playwright = await import(process.env.QBASE_PLAYWRIGHT || "playwright");
      const browser = await playwright[engine].launch();
      t.after(() => browser.close());
      const page = await browser.newPage({ viewport: { width: 1040, height: 360 } });
      await page.goto(new URL("app.html", process.env.QBASE_PREVIEW_URL).href);
      const pane = page.locator(".tab-pane-scroll:visible");
      const offsets = [["概览", 96], ["版本历史", 112], ["应用接入", 128]];
      async function select(title) {
        await page.locator(".sidebar-nav").getByText(title, { exact: true }).click();
        await pane.getByRole("heading", { name: title, level: 1, exact: true }).waitFor();
        await pane.locator(".module-stack").first().waitFor();
        await t.waitFor(async () => assert.ok(await pane.evaluate(node => node.scrollHeight - node.clientHeight >= 128)));
      }
      for (const [title, offset] of offsets) {
        await select(title);
        const delta = await pane.evaluate(async (node, top) => {
          const positions = () => [".page-header", ".module-stack"].map(selector =>
            node.querySelector(selector).getBoundingClientRect().top);
          const before = positions();
          node.scrollTop = top;
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          return positions().map((y, i) => before[i] - y);
        }, offset);
        assert.deepEqual(delta, [offset, offset], title);
      }
      for (const [title, offset] of offsets) {
        await select(title);
        assert.equal(await pane.evaluate(node => node.scrollTop), offset, title);
      }
    });

    test(`${engine} keeps the workspace inert only while the narrow drawer is open`, { timeout: 30000 }, async t => {
      const playwright = await import(process.env.QBASE_PLAYWRIGHT || "playwright");
      const browser = await playwright[engine].launch();
      t.after(() => browser.close());
      const page = await browser.newPage({ viewport: { width: 430, height: 720 } });
      await page.goto(new URL("app.html", process.env.QBASE_PREVIEW_URL).href);
      const toggle = page.locator(".drawer-toggle");
      await toggle.click();
      await page.locator(".drawer-close:focus").waitFor();
      assert.equal(await page.locator(".workspace-pane").evaluate(node => node.inert), true);
      for (let i = 0; i < 12; i++) {
        await page.keyboard.press("Tab");
        assert.equal(await page.locator(".workspace-pane:focus-within").count(), 0);
      }
      await page.keyboard.press("Escape");
      await page.locator(".drawer-toggle:focus").waitFor();
      await toggle.click();
      await page.setViewportSize({ width: 1040, height: 720 });
      await page.locator(".workspace-pane:not([inert])").waitFor();
    });

    test(`${engine} shows the selected vault on the first tray paint`, { timeout: 30000 }, async t => {
      const playwright = await import(process.env.QBASE_PLAYWRIGHT || "playwright");
      const browser = await playwright[engine].launch();
      t.after(() => browser.close());
      const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
      await page.goto(process.env.QBASE_PREVIEW_URL);
      const main = page.frameLocator('[data-preview-surface="main"]');
      for (const name of ["work-notes", "my-qbase"]) {
        await main.locator(".switcher-name").click();
        // Open in the same turn as the sidebar commit, before queued messages arrive.
        await page.evaluate(expected => {
          const doc = document.querySelector('[data-preview-surface="main"]').contentDocument;
          window.firstTrayPaint = new Promise(resolve => {
            const observer = new MutationObserver(() => {
              if (doc.querySelector(".switcher-name")?.textContent !== expected) return;
              observer.disconnect();
              document.querySelector(".tray-icon").click();
              requestAnimationFrame(() => resolve([
                document.querySelector(".tray-scroll > :first-child")?.textContent,
                document.querySelector(".tray-scroll > small")?.textContent,
              ]));
            });
            observer.observe(doc.body, { subtree: true, childList: true, characterData: true });
          });
        }, name);
        await main.getByRole("option", { name: new RegExp(name) }).click();
        assert.deepEqual(await page.evaluate(() => window.firstTrayPaint), ["打开 qbase", name]);
        await page.locator(".tray-icon").click();
      }
      await page.locator(".tray-icon").click();
      await page.locator(".submenu > button").hover();
      await page.locator(".flyout button").first().click();
      await page.locator(".tray-icon").click();
      assert.equal(await page.locator(".tray-scroll > small").textContent(), "work-notes");
    });
  }
}

test("preview registration waits for Obsidian to exit, updates summary and opens idempotently", async () => {
  let running = true;
  const launches = [];
  const client = createMockClient({
    config: { ...DEFAULT_PREVIEW_CONFIG, scenario: "zero-vault" },
    isObsidianRunning: () => running,
    onNativeAction: event => launches.push(event.target),
  });
  assert.ok(client.initialHealth.capabilities.includes("obsidian.register"));
  const { vaultKey } = await client.createVault({ name: "notes", layout: "standard" });
  const summary = () => client.read(`vaults/${vaultKey}/summary`, decodeVaultSummary, new AbortController().signal);
  assert.deepEqual(await client.registerObsidianVault(vaultKey), { status: "obsidian_running", opened: false });
  assert.equal((await summary()).obsidian.state, "installed_unregistered");
  running = false;
  assert.deepEqual(await client.registerObsidianVault(vaultKey), { status: "registered", opened: true });
  assert.equal((await summary()).obsidian.state, "registered");
  running = true;
  assert.deepEqual(await client.registerObsidianVault(vaultKey, { open: false }), { status: "already_registered", opened: false });
  assert.deepEqual(launches, ["obsidian"]);
});

test("Obsidian guide supports manual-only services and safe retry, then invalidates cached views", async t => {
  const { vite, root, createElement, flushSync } = await mountPreviewDom(t);
  const { QueryClientProvider, QueryClient } = await import("@tanstack/react-query");
  for (const key of ["HTMLElement", "HTMLInputElement", "Element", "Node", "NodeFilter", "MutationObserver", "CustomEvent", "getComputedStyle"]) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  const { LayerProvider } = await vite.ssrLoadModule("/src/platform/layers/LayerProvider.tsx");
  const { ObsidianRegisterButton } = await vite.ssrLoadModule("/src/modules/integrations/obsidian-guide.tsx");
  const { qbaseKeys } = await vite.ssrLoadModule("/src/data/queries.ts");
  const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity }, mutations: { gcTime: Infinity } } });
  let running = true;
  const client = createMockClient({
    config: { ...DEFAULT_PREVIEW_CONFIG, scenario: "zero-vault" },
    isObsidianRunning: () => running,
  });
  const { vaultKey } = await client.createVault({ name: "demo", layout: "standard" });
  const summary = await client.read(`vaults/${vaultKey}/summary`, decodeVaultSummary, new AbortController().signal);
  const add = "添加到 Obsidian 并打开";
  const register = t.mock.method(client, "registerObsidianVault");
  const manual = "点击左下角「仓库切换器 → 管理仓库 → 打开本地仓库」，选择目录：";
  function render(capabilities) {
    qc.setQueryData(qbaseKeys.health, { ...client.initialHealth, capabilities });
    flushSync(() => root.render(createElement(QueryClientProvider, { client: qc },
      createElement(LayerProvider, null, createElement(ObsidianRegisterButton, {
        client, vaultKey, summary, canOpen: true, className: "mini-btn", label: add, key: capabilities.length,
      })))));
  }
  const button = label => [...document.querySelectorAll("button")].find(b => b.textContent === label);
  const dialog = () => document.querySelector('[role="dialog"]');
  const retry = "已退出，立即添加";
  render([]);
  assert.equal(dialog(), null);
  flushSync(() => button(add).click());
  assert.ok(dialog().textContent.includes(manual));
  assert.equal(dialog().querySelector("code").textContent, summary.displayPath);
  assert.equal(button(retry), undefined);
  assert.equal(register.mock.callCount(), 0);
  render(["obsidian.register"]);
  const keys = [qbaseKeys.summary(vaultKey), qbaseKeys.integrationsStatus, qbaseKeys.onboardingContext];
  for (const key of keys) qc.setQueryData(key, {});
  button(add).click();
  await t.waitFor(() => assert.ok(button(retry)));
  assert.ok(dialog().textContent.includes(manual));
  assert.ok(button("在访达中定位"));
  assert.equal(qc.getQueryState(keys[0]).isInvalidated, false);
  button(retry).click();
  await t.waitFor(() => assert.match(dialog().textContent, /仍检测到 Obsidian 正在运行，请完全退出后重试/));
  running = false;
  button(retry).click();
  await t.waitFor(() => assert.ok(keys.every(key => qc.getQueryState(key).isInvalidated)));
  await t.waitFor(() => assert.equal(dialog(), null));
  button(add).click();
  await t.waitFor(() => assert.equal(register.mock.callCount(), 4));
  assert.equal(dialog(), null);
  await t.waitFor(() => assert.ok(button(add) && !button(add).disabled));
  register.mock.mockImplementationOnce(async () => { throw Error("EXEC_FAILED"); });
  button(add).click();
  await t.waitFor(() => assert.ok(dialog()?.textContent.includes(manual)));
  assert.equal(button(retry), undefined);
  assert.ok(button("在访达中定位"));
  assert.ok(dialog().textContent.includes("复制路径"));
});

test("starter checklist installs inline and continues into a new desktop conversation", async t => {
  const { vite, root, createElement, flushSync } = await mountPreviewDom(t);
  const { QueryClientProvider, QueryClient } = await import("@tanstack/react-query");
  const { StarterChecklist } = await vite.ssrLoadModule("/src/modules/overview/starter-checklist.tsx");
  const { qbaseKeys, useIntegrationsStatusQuery } = await vite.ssrLoadModule("/src/data/queries.ts");
  const { useAppStore } = await vite.ssrLoadModule("/src/store/app-store.ts");
  const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity }, mutations: { gcTime: Infinity } } });
  const launches = [];
  const client = createMockClient({
    config: DEFAULT_PREVIEW_CONFIG,
    onNativeAction: event => launches.push(event.target),
  });
  const { vaultKey } = initialTrayVaults("active-workspace")[0];
  const summary = await client.read(`vaults/${vaultKey}/summary`, decodeVaultSummary, new AbortController().signal);
  qc.setQueryData(qbaseKeys.integrationsStatus, await client.uninstallIntegrationSkill("codex"));
  useAppStore.getState().markVaultHandoffPending(vaultKey);
  function Harness() {
    const integrations = useIntegrationsStatusQuery(client, true);
    return createElement(StarterChecklist, { client, vaultKey, summary, integrations: integrations.data, canOpen: true });
  }
  flushSync(() => root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness))));
  const button = label => [...document.querySelectorAll("button")].find(b => b.textContent === label);
  assert.doesNotMatch(document.body.textContent, /Obsidian 浏览/);
  assert.equal(document.querySelector(".starter-pill").textContent, "0 / 1");
  qc.setQueryData(qbaseKeys.health, client.initialHealth);
  summary.obsidian = { state: "installed_unregistered" };
  flushSync(() => root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness, { key: "new" }))));
  assert.equal(document.querySelector(".starter-pill").textContent, "0 / 2");
  assert.equal(document.querySelectorAll(".starter-step-row").length, 2);
  assert.equal(document.querySelectorAll(".starter-checklist .btn-primary").length, 1);
  assert.ok(button("添加并打开").matches(".mini-btn:not(.btn-primary)"));
  summary.obsidian = { state: "registered" };
  assert.ok(button("为 Codex 安装 Skill"), document.body.textContent);
  button("为 Codex 安装 Skill").click();
  const start = "用 Codex 开始首次对话";
  const copyButton = label => [...document.querySelectorAll("button")].find(
    b => [...b.querySelectorAll(".copy-label")].some(el => el.textContent === label),
  );
  await t.waitFor(() => assert.ok(button(start)));
  assert.ok(copyButton("复制破冰首句"), "open state should offer the starter sentence beside the launch action");
  assert.match(document.body.textContent, /已装好 Skill；若助手正在运行且未立即识别，新开一次会话即可。/);
  copyButton("复制破冰首句").click();
  await t.waitFor(() => assert.ok(button(start), "copying the starter prompt before launching should keep the launch action visible"));
  assert.ok(!useAppStore.getState().aiStartedByVault[vaultKey], "copying starter prompt in open state should not prematurely hide launch");
  button(start).click();
  await t.waitFor(() => assert.ok(button("收起引导")));
  assert.ok(copyButton("复制破冰首句"), "starter sentence should remain available after opening the assistant");
  assert.equal(document.querySelector(".starter-pill").textContent, "2 / 2");
  assert.equal(document.querySelectorAll(".starter-badge.done").length, 2);
  assert.deepEqual(launches, ["codex:new"]);
  assert.match(document.body.textContent, /已完成起步配置/);
  button("收起引导").click();
  assert.equal(useAppStore.getState().handoffByVault[vaultKey], false);
});

test("preview rejects duplicate creates and recognizes registered paths across platforms", async () => {
  for (const platform of ["macos", "windows"]) {
    const client = createMockClient({ config: { ...DEFAULT_PREVIEW_CONFIG, platform, scenario: "zero-vault" } });
    const first = await client.createVault({ name: "my-qbase", layout: "standard" });
    const alias = platform === "macos" ? "~/qbase/MY-QBASE/" : "c:/users/demo/qbase/MY-QBASE/";
    const probe = await client.probeVault(alias);
    assert.equal(probe.alreadyRegistered, true);
    assert.equal(probe.exists, true);
    await assert.rejects(client.createVault({ name: "My-Qbase", layout: "standard" }), {
      code: "CONFLICT", message: "目标目录已存在且不为空，请更换名称或切换至「接入已有文件夹」",
    });
    assert.equal((await client.attachVault({ path: alias })).vaultKey, first.vaultKey);
  }
});

test("onboarding suggests free names, blocks duplicate creation and switches registered folders", async t => {
  const { vite, root, createElement, flushSync, dom } = await mountPreviewDom(t);
  const { QueryClientProvider, QueryClient } = await import("@tanstack/react-query");
  const { AppRuntimeContext } = await vite.ssrLoadModule("/src/platform/runtime.ts");
  const { default: Panel } = await vite.ssrLoadModule("/src/modules/onboarding/onboarding.tsx");
  const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity }, mutations: { gcTime: Infinity } } });
  const client = createMockClient({ config: DEFAULT_PREVIEW_CONFIG });
  const existing = await client.createVault({ name: "MY-QBASE-2", layout: "standard" });
  const host = { directoryPicker: { supported: true, pick: async () => existing.path } };
  let completed;
  flushSync(() => root.render(createElement(QueryClientProvider, { client: qc },
    createElement(AppRuntimeContext.Provider, { value: { client, host } },
      createElement(Panel, { client, mode: "dialog", onCompleted: result => { completed = result; } })))));
  const button = label => [...document.querySelectorAll("button")].find(b => b.textContent.includes(label));
  const input = () => document.querySelector("input.text-input");
  await t.waitFor(() => assert.equal(input()?.value, "my-qbase-3"));
  const fill = name => flushSync(() => {
    Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value").set.call(input(), name);
    input().dispatchEvent(new dom.Event("input", { bubbles: true }));
  });
  fill(" my-qbase ");
  await t.waitFor(() => assert.match(document.body.textContent, /该目录已在知识库列表中/));
  assert.ok(button("创建知识库").disabled);
  fill("existing-qbase");
  await t.waitFor(() => assert.match(document.body.textContent, /目标目录已存在且不为空/));
  assert.ok(button("创建知识库").disabled);
  fill("  new   notes ");
  assert.equal(button("创建知识库").disabled, false);
  flushSync(() => button("改为短横线").click());
  assert.equal(input().value, "new-notes");
  flushSync(() => button("接入已有文件夹").click());
  button("选择其他文件夹").click();
  await t.waitFor(() => assert.match(document.body.textContent, /该知识库已在本地列表中/));
  button("切换到该知识库").click();
  await t.waitFor(() => assert.equal(completed?.alreadyRegistered, true));
  assert.equal(completed.vaultKey, existing.vaultKey);
});

test("shared tool presets retain launcher, Skill actions and Obsidian registration behavior", async () => {
  const signal = new AbortController().signal;
  assert.equal(parsePreviewConfig("?env=unknown").env, "full");
  for (const env of ["full", "no-skill", "cli-only", "no-ai", "obsidian-running"]) {
    const config = parsePreviewConfig(serializePreviewConfig({ ...DEFAULT_PREVIEW_CONFIG, env }));
    assert.equal(config.env, env);
    const client = createMockClient({ config });
    const status = await client.read("integrations/status", decodeIntegrationsStatus, signal);
    const { primary } = resolveOverviewAiLaunchers(status);
    const actions = overviewSkillActions(status, primary);
    assert.equal(hasDetectedAiAgent(status), env !== "no-ai");
    assert.equal(primary?.id, ["no-ai", "cli-only"].includes(env) ? undefined : "codex");
    for (const c of status.clients) {
      const connector = status.connectors.find(item => item.id === c.target);
      const pill = statusPillInfo({ ...connector, connector, client: c });
      assert.equal(pill.label, !c.detected ? "未安装" : c.outdated ? "待更新" : c.skillInstalled ? "已接入" : "未装 Skill");
    }
    if (env === "no-skill") {
      for (const id of ["codex", "workbuddy"]) {
        const selected = resolveOverviewAiLaunchers(status, id).primary;
        const action = overviewSkillActions(status, selected)[0];
        assert.equal(action.success, `已为 ${selected.label} 安装 qbase-vault Skill`);
        assert.equal(action.failure, `为 ${selected.label} 安装 qbase-vault Skill 失败`);
        assert.equal(action.title, `为 ${selected.label} 安装 Skill`);
      }
      const installed = await client.installIntegrationSkill("codex");
      assert.deepEqual(overviewSkillActions(installed, primary), []);
      installed.clients.find(c => c.target === "codex").outdated = true;
      const update = overviewSkillActions(installed, primary)[0];
      assert.equal(update.success, "已更新 Codex 的 qbase-vault Skill");
      assert.equal(update.failure, "更新 Codex 的 qbase-vault Skill 失败");
      assert.equal(update.title, "更新 Codex Skill");
    } else if (env === "cli-only") {
      assert.deepEqual(actions.map(a => a.title), ["为 Antigravity 安装 Skill", "更新 Claude Code Skill"]);
      const updated = await client.installIntegrationSkill("claude");
      assert.deepEqual(overviewSkillActions(updated).map(a => a.target), ["agy"]);
    } else {
      assert.deepEqual(actions, []);
    }
    if (env === "obsidian-running") {
      const [vault] = await client.read("vaults", decodeVaults, signal);
      assert.equal((await client.registerObsidianVault(vault.vaultKey)).status, "obsidian_running");
    }
  }
});

test("settings maintenance respects launcher conflicts, legacy hosts and browser isolation", async () => {
  let installs = 0;
  const make = query => createMockHost({
    config: parsePreviewConfig("?surface=settings&" + query),
    onInstall: () => { installs++; },
  }).host;
  for (const query of ["host=browser-ro", "host=browser-rw", "host=desktop&cli=legacy"]) {
    const host = make(query);
    assert.equal(host.serviceLifecycle.supported, false);
    assert.deepEqual(await host.cliLauncher.getStatus(), { supported: false });
    assert.deepEqual(await host.serviceLifecycle.run("uninstall"), { supported: false });
  }
  assert.equal(installs, 0);
  const conflict = make("host=desktop&cli=conflict");
  assert.equal((await conflict.cliLauncher.ensure()).state, "conflict");
  const host = make("host=desktop&cli=disabled");
  assert.equal((await host.cliLauncher.ensure()).state, "enabled");
  assert.equal(host.cliLauncher.setEnabled, undefined);
  for (const action of ["repair", "uninstall"]) await host.serviceLifecycle.run(action);
  assert.equal(installs, 2);
});

test("preview maintenance is exclusive to the desktop settings surface", async () => {
  for (const surface of ["main", "shell-install", "shell-retry", "shell-upgrade", "shell-wait"]) {
    const { host } = createMockHost({
      config: parsePreviewConfig("?host=desktop&surface=" + surface),
      onInstall: () => assert.fail("unexpected handoff"),
    });
    assert.equal(host.cliLauncher.supported, false);
    assert.deepEqual(await host.cliLauncher.ensure(), { supported: false });
    assert.equal(host.serviceLifecycle.supported, false);
    assert.deepEqual(await host.serviceLifecycle.run("repair"), { supported: false });
  }
});

test("integration status and vault paths decode across preview and legacy responses", async () => {
  const signal = new AbortController().signal;
  for (const cli of ["disabled", "conflict", "enabled", "legacy"]) {
    const client = createMockClient({ config: { ...DEFAULT_PREVIEW_CONFIG, cli } });
    const status = await client.read("integrations/status", decodeIntegrationsStatus, signal);
    assert.equal(status.cliLauncherState, cli === "legacy" ? undefined : cli);
    assert.throws(() => decodeIntegrationsStatus({ ...status, cliLauncherState: "unknown" }));
    const [vault] = await client.read("vaults", decodeVaults, signal);
    assert.ok(vault.path);
    assert.throws(() => decodeVaults([{ ...vault, path: null }]));
    delete vault.path;
    assert.equal(decodeVaults([vault])[0].path, undefined);
  }
});

test("preview logs action reports a simulated directory and enforces scope", async () => {
  const events = [];
  for (const host of ["desktop", "browser-rw", "browser-ro"]) {
    const client = createMockClient({
      config: { ...DEFAULT_PREVIEW_CONFIG, host },
      onNativeAction: event => events.push(event),
    });
    assert.ok(client.initialHealth.capabilities.includes("diagnostics.open_logs"));
    if (host === "browser-ro") await assert.rejects(client.openLogs());
    else await client.openLogs();
  }
  assert.deepEqual(events.map(e => e.kind), ["open-logs", "open-logs"]);
  assert.match(events[0].message, /模拟动作.*日志目录/);
});

test("preview integrations check stays offline until asked and then caches the remote Skill reference", async () => {
  const client = createMockClient({
    config: { ...DEFAULT_PREVIEW_CONFIG, platform: "macos", host: "desktop", scenario: "active-workspace" },
    now: FIXED_NOW,
  });
  const signal = new AbortController().signal;

  const plain = await client.integrationsStatus(signal);
  assert.equal(plain.skillUpdateCheck, undefined);
  assert.equal(plain.clients.find((c) => c.target === "codex")?.outdated, false);
  assert.equal(plain.connectors.find((c) => c.id === "claude")?.state, "skill_outdated");

  const checked = await client.integrationsStatus(signal, { checkSkillUpdates: true });
  assert.ok(checked.skillUpdateCheck);
  assert.equal(checked.skillUpdateCheck.checkedAt, FIXED_NOW().toISOString());
  assert.match(checked.skillUpdateCheck.latestSha256, /^[a-f0-9]{64}$/);
  // Same version as the installed copy: the drift is detected by content, not by version.
  assert.equal(checked.skillUpdateCheck.latestVersion, "0.2.0");
  for (const item of checked.clients.filter((c) => c.skillInstalled)) {
    assert.equal(item.outdated, true, item.target);
  }
  assert.equal(checked.connectors.find((c) => c.id === "codex")?.state, "skill_outdated");

  const cached = await client.integrationsStatus(signal);
  assert.deepEqual(cached.skillUpdateCheck, checked.skillUpdateCheck);

  const updated = await client.installIntegrationSkill("codex");
  assert.equal(updated.clients.find((c) => c.target === "codex")?.outdated, false);
  assert.equal(updated.clients.find((c) => c.target === "claude")?.outdated, true);
  assert.equal(updated.connectors.find((c) => c.id === "codex")?.state, "ready");

  // A second check keeps the synced copy current and still flags the untouched one.
  const rechecked = await client.integrationsStatus(signal, { checkSkillUpdates: true });
  assert.equal(rechecked.clients.find((c) => c.target === "codex")?.outdated, false);
  assert.equal(rechecked.connectors.find((c) => c.id === "codex")?.state, "ready");
  assert.equal(rechecked.clients.find((c) => c.target === "claude")?.outdated, true);

  // Uninstalling drops the sync marker, so a reinstall after a new check drifts again.
  await client.uninstallIntegrationSkill("codex");
  const afterReinstall = await client.installIntegrationSkill("codex");
  assert.equal(afterReinstall.clients.find((c) => c.target === "codex")?.outdated, false);
  const checkedAgain = await client.integrationsStatus(signal, { checkSkillUpdates: true });
  assert.equal(checkedAgain.clients.find((c) => c.target === "codex")?.outdated, false);

  // The simulated remote round trip is abortable, so a hanging check cannot wedge the card.
  const abort = new AbortController();
  const pending = client.integrationsStatus(abort.signal, { checkSkillUpdates: true });
  abort.abort();
  await assert.rejects(pending);
});


test("preview settings section URL parsing is strictly allowlisted", () => {
  assert.equal(parsePreviewSettingsSection("?section=about"), "about");
  assert.equal(parsePreviewSettingsSection("?section=cli"), "cli");
  for (const query of ["?section=other", "?section=about&section=cli", "?section=cli/", ""]) {
    assert.equal(parsePreviewSettingsSection(query), undefined);
  }
});
