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
import {
  buildCodexTerminalCommand,
  hasCopyLaunchCommandCapability,
  hasDetectedAiAgent,
  obsidianStatusPillInfo,
  partitionAiAssistantItems,
  resolveOverviewAiLaunchers,
  resolveStarterAction,
  skillVersionSubtitle,
  statusPillInfo,
} from "../src/modules/integrations/integration-clients.ts";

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
      {
        id: "workbuddy",
        kind: "ai_agent",
        label: "WorkBuddy",
        detected: true,
        state: "ready",
        capabilities: ["open_vault", "copy_starter_prompt", "install_skill"],
        supportsNewChat: true,
        supportsUninstallSkill: true,
      },
    ],
  });
  assert.equal(expandedIntegrations.connectors?.length, 2);
  assert.equal(expandedIntegrations.connectors?.[0]?.state, "linked_external");
  assert.equal(expandedIntegrations.connectors?.[1]?.supportsNewChat, true);
  assert.equal(expandedIntegrations.clients[0].linkedExternal, true);

  // Shipped v1 clients ignore optional fields but reject any new capability string.
  assert.equal(expandedIntegrations.connectors[1].supportsUninstallSkill, true);
  assert.throws(() => decodeIntegrationsStatus({
    ...expandedIntegrations,
    connectors: [{ ...expandedIntegrations.connectors[1], supportsUninstallSkill: "yes" }],
  }));
  const legacyCapabilities = ["open_vault", "install_skill", "copy_launch_command", "copy_starter_prompt"];
  const legacyDecodeConnector = (c) =>
    c !== null &&
    typeof c === "object" &&
    !Array.isArray(c) &&
    typeof c.id === "string" &&
    c.id.length > 0 &&
    ["system", "editor", "ai_agent"].includes(c.kind) &&
    typeof c.label === "string" &&
    c.label.length > 0 &&
    typeof c.detected === "boolean" &&
    ["ready", "installed_unregistered", "not_installed", "skill_outdated", "linked_external", "unknown"].includes(c.state) &&
    Array.isArray(c.capabilities) &&
    c.capabilities.every((cap) => typeof cap === "string" && legacyCapabilities.includes(cap));
  assert.equal(expandedIntegrations.connectors?.every(legacyDecodeConnector), true);

  const withCapabilities = (capabilities) => decodeIntegrationsStatus({
    ...expandedIntegrations,
    connectors: [{ ...expandedIntegrations.connectors[1], capabilities }],
  });
  const future = ["open_vault", "future_skill_action", "x".repeat(64)];
  assert.deepEqual(withCapabilities(future).connectors[0].capabilities, future);
  for (const invalid of ["", "x".repeat(65), 42, null, {}, []]) {
    assert.throws(() => withCapabilities(["open_vault", invalid]));
  }
  assert.throws(() => withCapabilities("open_vault"));

  assert.throws(() =>
    decodeIntegrationsStatus({
      clients: [],
      codexApp: { installed: false },
      obsidian: { installed: false, vaultCount: 0 },
      connectors: [
        {
          id: "workbuddy",
          kind: "ai_agent",
          label: "WorkBuddy",
          detected: true,
          state: "ready",
          capabilities: ["open_vault"],
          supportsNewChat: "yes",
        },
      ],
    }),
  );
  const withKind = (kind) => decodeIntegrationsStatus({
    ...expandedIntegrations,
    connectors: [{ ...expandedIntegrations.connectors[1], kind }],
  });
  assert.equal(withKind("future_kind").connectors[0].kind, "future_kind");
  assert.throws(() => withKind(42));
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

  // Verify Codex terminal command helper uses canonicalPath with safe quoting (PowerShell on win32, POSIX sh elsewhere).
  const integrationsSrc = readFileSync(new URL("../src/modules/integrations/integrations.tsx", import.meta.url), "utf8");
  const integrationsHelpersSrc = readFileSync(new URL("../src/modules/integrations/integration-clients.ts", import.meta.url), "utf8");
  const guide = readFileSync(new URL("../src/modules/integrations/obsidian-guide.tsx", import.meta.url), "utf8");
  assert.match(integrationsSrc, /<ObsidianRegisterButton[^>]+label="添加到 Obsidian 并打开"/);
  assert.match(guide, /<DialogHeader title="添加到 Obsidian"/);
  assert.match(guide, /summary.platform === "darwin" \? "在访达中定位" : "打开文件夹"/);
  assert.doesNotMatch(integrationsSrc, /obsidian-guide-inline|<ObsidianGuide/);
  assert.match(guide, /canonicalPath/);
  assert.match(guide.replaceAll("<wbr />", ""), /点击左下角「仓库切换器 → 管理仓库 → 打开本地仓库」，选择目录/);
  for (const pending of ["isInstalling", "isUninstalling"]) {
    assert.ok(integrationsSrc.includes(`aria-busy={${pending} || undefined}`));
    assert.ok(integrationsSrc.includes(`{${pending} && <span className="btn-spinner" aria-hidden="true" />}`));
  }
  assert.match(integrationsSrc, /clientInfo\.skillInstalled \? "更新中…" : "安装中…"/);
  assert.match(integrationsSrc, /isUninstalling \? "卸载中…"/);
  assert.match(guide, /label="复制路径"/);
  assert.doesNotMatch(integrationsSrc, /重新校验|复制命令|同步更新|"其他目录管理"|copyCommand/);
  assert.match(integrationsSrc, /!isLinkedExternal &&\s+isClientAvailable &&\s+\(!clientInfo\?\.skillInstalled \|\| clientInfo\.outdated\)/);
  assert.match(integrationsSrc, /canInstallSkill && clientInfo &&[\s\S]*className="mini-btn btn-primary"[\s\S]*clientInfo\.skillInstalled \? "更新 Skill" : "安装 Skill"/);
  assert.match(integrationsSrc, /integration-row-meta[\s\S]*skillVersionSubtitle\(clientInfo, checkedRemoteSkill, unknown \? "unavailable" : skill\?\.status\)/);
  assert.match(integrationsSrc, /const checkedRemoteSkill = status\.data\?\.skillUpdateCheck !== undefined/);
  assert.match(integrationsHelpersSrc, /export function skillVersionSubtitle\(client: IntegrationClientStatus, checkedRemote = false, state\?: string\)/);
  assert.match(integrationsHelpersSrc, /client\.expectedVersion !== client\.installedVersion[\s\S]*· 可更新至 \$\{client\.expectedVersion\}[\s\S]*· 发现内容更新/);
  assert.match(readFileSync(new URL("../src/data/queries.ts", import.meta.url), "utf8"), /invalidateQueries\(\{ queryKey: qbaseKeys\.updateCheck \}\)/);
  assert.match(integrationsSrc, /hasConnectors && connector\?\.supportsUninstallSkill/);
  assert.match(integrationsSrc, /canUninstallSkill && clientInfo\?\.skillInstalled[\s\S]*disabled=\{!writable \|\| busy\}[\s\S]*卸载中….*卸载 Skill/);
  assert.doesNotMatch(integrationsSrc, /cd "\$\{codexDisplayPath\}"/);
  assert.match(integrationsHelpersSrc, /Set-Location -LiteralPath/);
  assert.doesNotMatch(integrationsHelpersSrc, /cd \/d/);

  // Verify IntegrationsModule provides generic inline open actions for open_vault/supportsNewChat AI connectors,
  // removes the bottom terminal/starter-prompt sub-card, and hides install buttons for undetected clients.
  assert.doesNotMatch(integrationsSrc, /在 Codex 中打开此知识库/);
  assert.doesNotMatch(integrationsSrc, /终端与开场提示词/);
  assert.doesNotMatch(integrationsSrc, /codex-quick-card/);
  assert.match(integrationsSrc, /connector\?\.supportsNewChat/);
  assert.match(integrationsSrc, /const isClientAvailable = item\.detected \|\| Boolean\(clientInfo\?\.skillInstalled\)/);
  assert.match(integrationsSrc, /未检测到本机安装，安装客户端后即可一键接入/);
  assert.match(integrationsSrc, /暂未检测到本机已安装的 AI 助手。Codex、WorkBuddy、Antigravity 等桌面客户端和 Claude Code 等终端工具均可协作；任选一款安装后点击「刷新」，即可一键安装 qbase-vault Skill。/);
  assert.match(integrationsSrc, /disabled=\{status\.isFetching\} onClick=\{\(\) => void status\.refetch\(\)\}[\s\S]*status\.isFetching \? "刷新中…" : "刷新"/);
  const starterChecklistSrc = readFileSync(new URL("../src/modules/overview/starter-checklist.tsx", import.meta.url), "utf8");
  assert.match(starterChecklistSrc, /暂未检测到已安装的 AI 助手。可先安装 Codex、WorkBuddy、Claude Code 或 Antigravity 任意一款，再到「应用接入」刷新一键配置。/);

  // Verify IntegrationsModule removes duplicate open-folder buttons, uses plain Chinese copy for linked_external,
  // and strictly distinguishes connectors !== undefined from legacy daemon fallback.
  assert.doesNotMatch(integrationsSrc, /handleOpen\(\s*["']folder["']\s*\)/);
  assert.doesNotMatch(integrationsSrc, /外部软链|外部符号链接/);
  assert.match(integrationsHelpersSrc, /由其他目录管理/);
  assert.match(integrationsSrc, /status\.data\?\.connectors !== undefined/);
  assert.match(integrationsSrc, /capabilities\.includes\(\s*CAPABILITIES\.OPEN_VAULT\s*\)/);
  assert.match(integrationsSrc, /status\.data\?\.codexApp\.installed/);

  // Verify .status-pill never wraps and .card-head left container stays shrinkable.
  assert.match(css, /\.status-pill\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(css, /\.status-pill\s*\{[^}]*flex-shrink:\s*0/);
  assert.match(css, /\.card-head\s*>\s*div:first-child\s*\{[^}]*min-width:\s*0[^}]*flex:\s*1/);

  // Verify user-facing copy alignment ("本地服务" instead of "受管核心" / "受管 CLI") and zero internal jargon.
  const settingsSrc = readFileSync(new URL("../src/modules/settings/settings.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(settingsSrc, /受管|含本地界面/);

  const userFacingFiles = [
    "../src/modules/onboarding/onboarding.tsx",
    "../src/modules/integrations/integrations.tsx",
    "../src/surfaces/MainWindowSurface.tsx",
    "../src/modules/overview/overview.tsx",
  ];
  const forbiddenInternalJargon = /\b(D1a|D1b|D2a|D2b|D3a|D3b|D4a|D4b|D4c|D4d|Option B)\b|形态\s*A/;
  for (const rel of userFacingFiles) {
    const content = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.doesNotMatch(content, forbiddenInternalJargon, `Forbidden internal jargon in ${rel}`);
  }
});

test("AI assistant groups preserve input order across Skill installs and uninstalls", () => {
  const items = [
    {
      id: "cursor",
      label: "Cursor",
      detected: false,
      client: {
        target: "cursor",
        label: "Cursor",
        detected: false,
        skillInstalled: false,
        expectedVersion: "0.1.0",
        outdated: false,
        installCommand: "qbase skill install --target cursor",
      },
    },
    {
      id: "claude",
      label: "Claude Code",
      detected: true,
      client: {
        target: "claude",
        label: "Claude Code",
        detected: true,
        skillInstalled: false,
        expectedVersion: "0.1.0",
        outdated: false,
        installCommand: "qbase skill install --target claude",
      },
    },
    {
      id: "codex-app-only",
      label: "Codex (App only, no Skill)",
      detected: true,
      connector: {
        id: "codex",
        kind: "ai_agent",
        label: "Codex",
        detected: true,
        state: "ready",
        capabilities: ["open_vault"],
      },
      client: {
        target: "codex",
        label: "Codex",
        detected: true,
        skillInstalled: false,
        expectedVersion: "0.1.0",
        outdated: false,
        installCommand: "qbase skill install --target codex",
      },
    },
    {
      id: "codex-installed",
      label: "Codex",
      detected: true,
      connector: {
        id: "codex",
        kind: "ai_agent",
        label: "Codex",
        detected: true,
        state: "ready",
        capabilities: ["open_vault", "install_skill"],
      },
      client: {
        target: "codex",
        label: "Codex",
        detected: true,
        skillInstalled: true,
        installedVersion: "0.1.0",
        expectedVersion: "0.1.0",
        outdated: false,
        installCommand: "qbase skill install --target codex",
      },
    },
    {
      id: "windsurf",
      label: "Windsurf",
      detected: false,
      client: {
        target: "windsurf",
        label: "Windsurf",
        detected: false,
        skillInstalled: false,
        expectedVersion: "0.1.0",
        outdated: false,
        installCommand: "qbase skill install --target windsurf",
      },
    },
    {
      id: "workbuddy-outdated",
      label: "WorkBuddy",
      detected: true,
      connector: {
        id: "workbuddy",
        kind: "ai_agent",
        label: "WorkBuddy",
        detected: true,
        state: "skill_outdated",
        capabilities: ["install_skill"],
      },
      client: {
        target: "workbuddy",
        label: "WorkBuddy",
        detected: true,
        skillInstalled: true,
        installedVersion: "0.0.9",
        expectedVersion: "0.1.0",
        outdated: true,
        installCommand: "qbase skill install --target workbuddy",
      },
    },
    {
      id: "antigravity",
      label: "Antigravity",
      detected: true,
      client: {
        target: "antigravity",
        label: "Antigravity",
        detected: true,
        skillInstalled: false,
        expectedVersion: "0.1.0",
        outdated: false,
        installCommand: "qbase skill install --target antigravity",
      },
    },
    {
      id: "linked-ext",
      label: "Linked External",
      detected: true,
      connector: {
        id: "pi",
        kind: "ai_agent",
        label: "Pi",
        detected: true,
        state: "linked_external",
        capabilities: [],
      },
    },
    {
      id: "connector-only-ready",
      label: "Connector Only Ready",
      detected: true,
      connector: {
        id: "dsh",
        kind: "ai_agent",
        label: "DSH",
        detected: true,
        state: "ready",
        capabilities: ["open_vault"],
      },
    },
  ];

  // App installed (connector.state === "ready") but client.skillInstalled === false must show "未装 Skill".
  const appOnly = items.find((i) => i.id === "codex-app-only");
  assert.deepEqual(statusPillInfo(appOnly), {
    label: "未装 Skill",
    className: "status-pill status-pill-muted",
  });

  // Connector-only ready (no client) shows "已接入".
  const connectorOnly = items.find((i) => i.id === "connector-only-ready");
  assert.deepEqual(statusPillInfo(connectorOnly), {
    label: "已接入",
    className: "status-pill status-pill-ok",
  });

  const checkOrder = () => {
    const { detectedClients, otherClients } = partitionAiAssistantItems(items);
    assert.deepEqual(detectedClients.map(item => item.id), [
      "claude", "codex-app-only", "codex-installed", "workbuddy-outdated",
      "antigravity", "linked-ext", "connector-only-ready",
    ]);
    assert.deepEqual(otherClients.map(item => item.id), ["cursor", "windsurf"]);
  };
  checkOrder();
  const agy = items.find(item => item.id === "antigravity");
  agy.client.skillInstalled = true;
  checkOrder();
  agy.client.skillInstalled = false;
  checkOrder();
});

test("resolveOverviewAiLaunchers preserves connector order and honors preferredId", () => {
  const status = {
    clients: [
      {
        target: "codex",
        label: "Codex",
        detected: true,
        skillInstalled: false,
        expectedVersion: "0.2.0",
        outdated: false,
        installCommand: "qbase skill install --target codex",
      },
      {
        target: "workbuddy",
        label: "WorkBuddy",
        detected: true,
        skillInstalled: true,
        installedVersion: "0.2.0",
        expectedVersion: "0.2.0",
        outdated: false,
        installCommand: "qbase skill install --target workbuddy",
      },
    ],
    codexApp: { installed: true },
    obsidian: { installed: true, vaultCount: 1 },
    connectors: [
      {
        id: "folder",
        kind: "system",
        label: "访达",
        detected: true,
        state: "ready",
        capabilities: ["open_vault"],
      },
      {
        id: "codex",
        kind: "ai_agent",
        label: "Codex",
        detected: true,
        state: "ready",
        capabilities: ["open_vault", "install_skill"],
      },
      {
        id: "workbuddy",
        kind: "ai_agent",
        label: "WorkBuddy",
        detected: true,
        state: "ready",
        capabilities: ["open_vault", "install_skill"],
        supportsNewChat: true,
      },
      {
        id: "claude",
        kind: "ai_agent",
        label: "Claude Code",
        detected: true,
        state: "ready",
        capabilities: ["install_skill"],
      },
    ],
  };

  // An installed WorkBuddy Skill does not move it ahead of Codex.
  const defaultResolved = resolveOverviewAiLaunchers(status, null);
  assert.deepEqual(defaultResolved.launchers, [
    { id: "codex", label: "Codex", supportsNewChat: false },
    { id: "workbuddy", label: "WorkBuddy", supportsNewChat: true },
  ]);
  assert.equal(defaultResolved.primary?.id, "codex");

  // Preferred launcher overrides default primary when still available.
  const preferred = resolveOverviewAiLaunchers(status, "workbuddy");
  assert.equal(preferred.primary?.id, "workbuddy");
  assert.deepEqual(preferred.launchers, defaultResolved.launchers);

  // Unavailable preferred launcher falls back to first available launcher.
  const stalePreferred = resolveOverviewAiLaunchers(status, "nonexistent");
  assert.equal(stalePreferred.primary?.id, "codex");

  // Legacy daemon (connectors === undefined) falls back to codexApp.installed.
  const legacyResolved = resolveOverviewAiLaunchers(
    {
      clients: status.clients,
      codexApp: { installed: true },
      obsidian: { installed: false, vaultCount: 0 },
    },
    null,
  );
  assert.deepEqual(legacyResolved.launchers, [{ id: "codex", label: "Codex", supportsNewChat: false }]);
  assert.equal(legacyResolved.primary?.id, "codex");

  // buildCodexTerminalCommand quotes safely for POSIX and Windows (including Unicode curly single quotes and ErrorAction Stop)
  assert.equal(
    buildCodexTerminalCommand("/Users/demo/my's vault", "darwin"),
    "cd '/Users/demo/my'\\''s vault' && codex",
  );
  assert.equal(
    buildCodexTerminalCommand("C:\\Users\\demo\\my's vault", "win32"),
    "Set-Location -LiteralPath 'C:\\Users\\demo\\my''s vault' -ErrorAction Stop; if ($?) { codex }",
  );
  assert.equal(
    buildCodexTerminalCommand("C:\\Users\\demo\\a\u2018b\u2019c", "win32"),
    "Set-Location -LiteralPath ('C:\\Users\\demo\\a' + [char]0x2018 + 'b' + [char]0x2019 + 'c') -ErrorAction Stop; if ($?) { codex }",
  );
  assert.equal(hasCopyLaunchCommandCapability(status), false);
  // Undetected Codex connector with copy_launch_command must NOT return true.
  assert.equal(
    hasCopyLaunchCommandCapability({
      ...status,
      connectors: [
        {
          id: "codex",
          kind: "ai_agent",
          label: "Codex",
          detected: false,
          state: "not_installed",
          capabilities: ["copy_launch_command"],
        },
      ],
    }),
    false,
  );
  // Detected Codex connector with copy_launch_command returns true.
  assert.equal(
    hasCopyLaunchCommandCapability({
      ...status,
      connectors: [
        ...status.connectors,
        {
          id: "codex",
          kind: "ai_agent",
          label: "Codex",
          detected: true,
          state: "ready",
          capabilities: ["copy_launch_command"],
        },
      ],
    }),
    true,
  );
  // Legacy daemon (connectors === undefined): requires codexApp.installed or detected/installed codex client.
  assert.equal(
    hasCopyLaunchCommandCapability({
      clients: [
        {
          target: "codex",
          label: "Codex",
          detected: false,
          skillInstalled: false,
          expectedVersion: "0.2.0",
          outdated: false,
          installCommand: "qbase skill install --target codex",
        },
      ],
      codexApp: { installed: false },
      obsidian: { installed: false, vaultCount: 0 },
    }),
    false,
  );
  assert.equal(
    hasCopyLaunchCommandCapability({
      clients: [
        {
          target: "codex",
          label: "Codex",
          detected: true,
          skillInstalled: false,
          expectedVersion: "0.2.0",
          outdated: false,
          installCommand: "qbase skill install --target codex",
        },
      ],
      codexApp: { installed: false },
      obsidian: { installed: false, vaultCount: 0 },
    }),
    true,
  );

  // hasDetectedAiAgent covers undefined, folder/obsidian-only, 0 AI agents, CLI-only agents, and legacy daemon.
  assert.equal(hasDetectedAiAgent(undefined), false);
  assert.equal(
    hasDetectedAiAgent({
      clients: [],
      codexApp: { installed: false },
      obsidian: { installed: true, vaultCount: 2 },
      connectors: [
        { id: "folder", kind: "system", label: "访达", detected: true, state: "ready", capabilities: ["open_vault"] },
        { id: "obsidian", kind: "editor", label: "Obsidian", detected: true, state: "ready", capabilities: ["open_vault"] },
      ],
    }),
    false,
  );
  assert.equal(
    hasDetectedAiAgent({
      clients: [
        {
          target: "codex",
          label: "Codex",
          detected: false,
          skillInstalled: false,
          expectedVersion: "0.2.0",
          outdated: false,
          installCommand: "qbase skill install --target codex",
        },
      ],
      codexApp: { installed: false },
      obsidian: { installed: false, vaultCount: 0 },
      connectors: [
        { id: "codex", kind: "ai_agent", label: "Codex", detected: false, state: "not_installed", capabilities: ["copy_launch_command"] },
      ],
    }),
    false,
  );
  assert.equal(
    hasDetectedAiAgent({
      clients: [
        {
          target: "claude",
          label: "Claude Code",
          detected: true,
          skillInstalled: false,
          expectedVersion: "0.2.0",
          outdated: false,
          installCommand: "qbase skill install --target claude",
        },
      ],
      codexApp: { installed: false },
      obsidian: { installed: false, vaultCount: 0 },
      connectors: [
        { id: "claude", kind: "ai_agent", label: "Claude Code", detected: true, state: "installed_unregistered", capabilities: ["install_skill"] },
      ],
    }),
    true,
  );
  assert.equal(
    hasDetectedAiAgent({
      clients: [],
      codexApp: { installed: true },
      obsidian: { installed: false, vaultCount: 0 },
    }),
    true,
  );
  assert.equal(
    hasDetectedAiAgent({
      clients: [],
      codexApp: { installed: false },
      obsidian: { installed: true, vaultCount: 1 },
    }),
    false,
  );
});

test("Obsidian status pill uses concise symmetric 3-char labels", () => {
  assert.deepEqual(obsidianStatusPillInfo("registered", true), {
    label: "已关联",
    className: "status-pill status-pill-ok",
  });
  assert.deepEqual(obsidianStatusPillInfo("unregistered", true), {
    label: "未关联",
    className: "status-pill status-pill-warn",
  });
  assert.deepEqual(obsidianStatusPillInfo(undefined, true), {
    label: "未关联",
    className: "status-pill status-pill-warn",
  });
  assert.deepEqual(obsidianStatusPillInfo(undefined, false), {
    label: "未安装",
    className: "status-pill status-pill-muted",
  });
});

test("unrecognized connector states take precedence over installation hints", () => {
  for (const state of ["disabled", "future_state", "unknown"]) {
    const connector = { id: "app", label: "App", kind: "ai_agent", detected: true, state, capabilities: [] };
    for (const client of [undefined, { skillInstalled: false }, { skillInstalled: true }]) {
      assert.deepEqual(statusPillInfo({ ...connector, connector, client }), {
        label: "状态未知",
        className: "status-pill status-pill-muted",
      });
    }
  }
});

test("starter actions prioritize direct launchers and switch from install to launch or copy", () => {
  const cli = { target: "agy", label: "Antigravity", detected: true, skillInstalled: false };
  const desktop = { target: "workbuddy", label: "WorkBuddy", detected: true, skillInstalled: false };
  const connector = client => ({
    id: client.target, label: client.label, detected: true, kind: "ai_agent", capabilities: ["install_skill"],
  });
  const status = { clients: [cli, desktop], connectors: [connector(cli), connector(desktop)] };
  status.connectors[1].capabilities.push("open_vault");
  assert.deepEqual(resolveStarterAction(status, null), { kind: "install", target: "workbuddy", label: "WorkBuddy" });
  desktop.skillInstalled = true;
  assert.equal(resolveStarterAction(status, null).kind, "open");
  status.clients.pop();
  status.connectors.pop();
  assert.equal(resolveStarterAction(status, null).kind, "install");
  cli.skillInstalled = true;
  assert.deepEqual(resolveStarterAction(status, null), { kind: "copy", label: "Antigravity" });
  cli.skillInstalled = false;
  cli.linkedExternal = true;
  assert.equal(resolveStarterAction(status, null).kind, "manual");
  assert.equal(resolveStarterAction({ clients: [], connectors: [] }, null).kind, "none");
});

test("skill subtitles distinguish a version bump from same-version content drift", () => {
  const client = (patch) => ({
    target: "codex",
    label: "Codex",
    detected: true,
    skillInstalled: true,
    installedVersion: "0.1.0-dev",
    expectedVersion: "0.1.0-dev",
    outdated: false,
    installCommand: "qbase skill install --target codex",
    ...patch,
  });

  // Version bump: the row names the target version once.
  assert.equal(
    skillVersionSubtitle(client({ installedVersion: "0.1.0", outdated: true })),
    "当前版本 0.1.0 · 可更新至 0.1.0-dev",
  );
  // Same version, different published bytes: never repeat the version as "可更新至".
  assert.equal(
    skillVersionSubtitle(client({ outdated: true })),
    "当前版本 0.1.0-dev · 发现内容更新",
  );
  for (const state of ["requires_cli_update", "installed_skill_incompatible", "unavailable"]) {
    assert.doesNotMatch(skillVersionSubtitle(client({}), true, state), /已是最新/);
  }
  assert.match(skillVersionSubtitle(client({ skillOwnership: "local_changes" }), true), /本地文件已修改/);
  // Current against a known or freshly checked remote reference.
  assert.equal(skillVersionSubtitle(client({})), "当前版本 0.1.0-dev · 已是最新");
  assert.equal(
    skillVersionSubtitle(client({ expectedVersion: null }), true),
    "当前版本 0.1.0-dev · 已是最新",
  );
  // No reference at all: report the local version only.
  assert.equal(skillVersionSubtitle(client({ expectedVersion: null })), "当前版本 0.1.0-dev");
  assert.equal(
    skillVersionSubtitle(client({ installedVersion: undefined, expectedVersion: null })),
    "当前版本 未知",
  );
});
