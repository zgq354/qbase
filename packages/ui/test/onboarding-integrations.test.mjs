import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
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
        expectedVersion: "0.1.0",
        outdated: false,
        installCommand: "qbase skill install --target codex",
      },
    ],
    codexApp: { installed: true },
    obsidian: { installed: true, vaultCount: 2 },
  });
  assert.equal(integrations.clients[0].target, "codex");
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

test("UI dialog CSS, CSP discipline, and public copy guardrails hold", () => {
  const css = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");
  assert.match(css, /--dialog-width-lg:\s*576px/);
  assert.match(css, /\.ds-dialog-overlay/);
  assert.match(css, /\.ds-dialog-content/);

  const dialogSrc = readFileSync(new URL("../src/components/Dialog.tsx", import.meta.url), "utf8");
  assert.match(dialogSrc, /@radix-ui\/react-dialog/);
  assert.doesNotMatch(dialogSrc, /<style/);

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
