import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  decodeIntegrationsStatus,
  decodeOnboardingContext,
  decodeVaultAttach,
  decodeVaultCreate,
  decodeVaultProbe,
} from "@qbase/core/daemon-protocol";

test("daemon-protocol onboarding and integrations decoders validate shapes strictly", () => {
  const ctx = decodeOnboardingContext({
    defaultRoot: "/Users/demo/qbase",
    sessionKind: "desktop",
    obsidianInstalled: true,
    obsidianVaults: [{ name: "Notes", path: "/Users/demo/Notes", registered: false, isQbase: false }],
  });
  assert.equal(ctx.sessionKind, "desktop");
  assert.throws(() => decodeOnboardingContext({ defaultRoot: "/x", sessionKind: "evil", obsidianInstalled: false, obsidianVaults: [] }));

  const probe = decodeVaultProbe({
    kind: "code_repo_warning",
    exists: true,
    alreadyRegistered: false,
    hasObsidian: false,
    codeSignals: [".git", "package.json"],
    cloudSyncWarning: { provider: "icloud", message: "iCloud warning" },
  });
  assert.equal(probe.kind, "code_repo_warning");
  assert.throws(() => decodeVaultProbe({ kind: "unknown", exists: true, alreadyRegistered: false, hasObsidian: false }));

  const created = decodeVaultCreate({
    vaultKey: "vk_0123456789abcdef",
    name: "my-qbase",
    path: "/Users/demo/qbase/my-qbase",
  });
  assert.equal(created.vaultKey, "vk_0123456789abcdef");

  const attached = decodeVaultAttach({
    vaultKey: "vk_0123456789abcdef",
    name: "Notes",
    path: "/Users/demo/Notes",
    mode: "initialized",
  });
  assert.equal(attached.mode, "initialized");

  const integrations = decodeIntegrationsStatus({
    clients: [
      {
        target: "codex",
        label: "Codex",
        detected: true,
        skillInstalled: true,
        installedVersion: "0.1.0",
        expectedVersion: null,
        outdated: false,
        installCommand: "qbase skill install --target codex",
      },
    ],
    codexApp: { installed: true },
    obsidian: { installed: true, vaultCount: 2 },
  });
  assert.equal(integrations.clients[0].target, "codex");
  assert.equal(integrations.clients[0].expectedVersion, null);
  assert.equal(integrations.connectors, undefined);

  // Expand-and-Contract: connectors present with full schema + guidance + detail + linkedExternal
  const expandedIntegrations = decodeIntegrationsStatus({
    clients: [
      {
        target: "codex",
        label: "Codex",
        detected: true,
        skillInstalled: true,
        installedVersion: "0.2.0",
        expectedVersion: "0.2.0",
        outdated: false,
        linkedExternal: true,
        installCommand: "qbase skill install --target codex",
      },
    ],
    codexApp: { installed: true },
    obsidian: { installed: true, vaultCount: 1 },
    connectors: [
      {
        id: "codex",
        kind: "ai_agent",
        label: "Codex",
        detected: true,
        state: "linked_external",
        capabilities: ["open_vault", "copy_launch_command", "copy_starter_prompt"],
        guidance: { summary: "请更新源仓库", steps: ["步骤 1"], command: "qbase skill install --target codex" },
        detail: "com.openai.codex",
      },
    ],
  });
  assert.equal(expandedIntegrations.connectors?.length, 1);
  assert.equal(expandedIntegrations.connectors?.[0]?.state, "linked_external");
  assert.equal(expandedIntegrations.clients[0].linkedExternal, true);

  // Reject invalid connector payload
  assert.throws(() =>
    decodeIntegrationsStatus({
      clients: [],
      codexApp: { installed: false },
      obsidian: { installed: false, vaultCount: 0 },
      connectors: [
        {
          id: "codex",
          kind: "invalid_kind",
          label: "Codex",
          detected: true,
          state: "ready",
          capabilities: [],
        },
      ],
    }),
  );
  assert.throws(() =>
    decodeIntegrationsStatus({
      clients: [],
      codexApp: { installed: false },
      obsidian: { installed: false, vaultCount: 0 },
      connectors: [
        {
          id: "codex",
          kind: "ai_agent",
          label: "Codex",
          detected: true,
          state: "ready",
          capabilities: ["unknown_cap"],
        },
      ],
    }),
  );
  assert.throws(() =>
    decodeIntegrationsStatus({
      clients: [
        {
          target: "unknown_tool",
          label: "X",
          detected: false,
          skillInstalled: false,
          expectedVersion: "0.1.0",
          outdated: false,
          installCommand: "x",
        },
      ],
      codexApp: { installed: false },
      obsidian: { installed: false, vaultCount: 0 },
    }),
  );
});

test("UI dialog CSS, zero runtime <style> CSP across dist, safe quoting, and public copy guardrails hold", () => {
  const css = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");
  assert.match(css, /--dialog-width-lg:\s*576px/);
  assert.match(css, /body\.ds-dialog-open\s*\{[^}]*overflow:\s*hidden/);
  assert.match(css, /\.ds-dialog-overlay/);
  assert.match(css, /\.ds-dialog-content/);

  const dialogSrc = readFileSync(new URL("../src/components/Dialog.tsx", import.meta.url), "utf8");
  assert.match(dialogSrc, /@radix-ui\/react-dialog/);
  assert.match(dialogSrc, /modal=\{false\}/);
  assert.match(dialogSrc, /ds-dialog-open/);
  assert.doesNotMatch(dialogSrc, /<style/);

  // Verify emitted dist JS assets contain zero runtime document.createElement("style") injection
  // (excluding React 19's internal `<style precedence>` host renderer which is never invoked by qbase UI).
  const assetsDir = fileURLToPath(new URL("../dist/assets", import.meta.url));
  for (const name of readdirSync(assetsDir)) {
    if (!name.endsWith(".js")) continue;
    const js = readFileSync(join(assetsDir, name), "utf8");
    const matches = [...js.matchAll(/.{0,60}createElement\s*\(\s*["']style["']\s*\).{0,60}/g)];
    for (const m of matches) {
      assert.match(
        m[0],
        /precedence/,
        `Unexpected runtime <style> injection detected in built asset ${name}: ${m[0]}`,
      );
    }
  }

  // Verify Codex terminal command uses canonicalPath with safe quoting (PowerShell on win32, POSIX sh elsewhere).
  const integrationsSrc = readFileSync(new URL("../src/modules/IntegrationsModule.tsx", import.meta.url), "utf8");
  assert.match(integrationsSrc, /canonicalPath/);
  assert.doesNotMatch(integrationsSrc, /cd "\$\{codexDisplayPath\}"/);
  assert.match(integrationsSrc, /Set-Location -LiteralPath/);
  assert.doesNotMatch(integrationsSrc, /cd \/d/);

  // Verify IntegrationsModule removes duplicate open-folder buttons, uses plain Chinese copy for linked_external,
  // and strictly distinguishes connectors !== undefined from legacy daemon fallback.
  assert.doesNotMatch(integrationsSrc, /handleOpen\(\s*["']folder["']\s*\)/);
  assert.doesNotMatch(integrationsSrc, /外部软链|外部符号链接/);
  assert.match(integrationsSrc, /由其他目录管理/);
  assert.match(integrationsSrc, /status\.data\?\.connectors !== undefined/);
  assert.match(integrationsSrc, /capabilities\.includes\(\s*["']open_vault["']\s*\)/);
  assert.match(integrationsSrc, /status\.data\?\.codexApp\.installed/);

  // Verify user-facing copy alignment ("本地服务" instead of "受管核心" / "受管 CLI") and zero internal jargon.
  const settingsSrc = readFileSync(new URL("../src/modules/SettingsModule.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(settingsSrc, /受管核心|受管 CLI/);

  const userFacingFiles = [
    "../src/modules/OnboardingPanel.tsx",
    "../src/modules/IntegrationsModule.tsx",
    "../src/surfaces/MainWindowSurface.tsx",
    "../src/modules/OverviewHealthModule.tsx",
  ];
  const forbiddenInternalJargon = /\b(D1a|D1b|D2a|D2b|D3a|D3b|D4a|D4b|D4c|D4d|Option B)\b|形态\s*A/;
  for (const rel of userFacingFiles) {
    const content = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.doesNotMatch(content, forbiddenInternalJargon, `Forbidden internal jargon in ${rel}`);
  }
});
