import * as protocol from "@qbase/core/daemon-protocol";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const nodeRequire = createRequire(import.meta.url);
const jsxRuntime = nodeRequire("react/jsx-runtime");
const source = path => readFileSync(new URL("../src/" + path, import.meta.url), "utf8");

function loadTsx(path, require = nodeRequire) {
  const { outputText } = ts.transpileModule(source(path), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext },
  });
  const exports = {};
  new Function("require", "exports", outputText)(require, exports);
  return exports;
}

const { removableSkills } = loadTsx("modules/settings/uninstall.ts");

// ---------- integration fixtures ----------

function statusOf({ installed = ["codex", "claude"], connectors = true } = {}) {
  const clients = ["codex", "claude", "agy"].map(target => ({
    target,
    label: { codex: "Codex", claude: "Claude Code", agy: "Antigravity" }[target],
    detected: true,
    skillInstalled: installed.includes(target),
    expectedVersion: "0.2.0",
    outdated: false,
    installCommand: `qbase skill install --target ${target}`,
  }));
  const base = { clients, codexApp: { installed: true }, obsidian: { installed: true, vaultCount: 1 } };
  if (!connectors) return base;
  return {
    ...base,
    connectors: [
      {
        id: "codex", kind: "ai_agent", label: "Codex", detected: true, state: "ready",
        capabilities: ["install_skill"], supportsUninstallSkill: true,
      },
      {
        id: "claude", kind: "ai_agent", label: "Claude Code", detected: true, state: "skill_outdated",
        capabilities: ["install_skill"], supportsUninstallSkill: true,
      },
      {
        id: "agy", kind: "ai_agent", label: "Antigravity", detected: true, state: "installed_unregistered",
        capabilities: ["install_skill"],
      },
    ],
  };
}

// ---------- module loading harness ----------

function mountSettings({ status, health = { data: { pid: 42819, release_id: "preview-20261222", channel: "beta" } },
  autostart = { supported: true, enabled: false }, react = React, events = [], toasts = [],
  refetches = [], enabledArgs = [], client: clientOverrides = {}, host: hostOverrides = {} } = {}) {
  const dialogs = [];
  let settleConfirm;
  let resolveConfirm;
  const client = {
    scope: "read_write",
    isActive: () => true,
    async uninstallIntegrationSkill(target) {
      events.push("skill:" + target);
      return statusOf();
    },
    async openLogs() {},
    ...clientOverrides,
  };
  const host = {
    guiVersion: "2.0.0",
    serviceLifecycle: {
      supported: true,
      async run(action) { events.push("run:" + action); return { supported: true }; },
    },
    autostart: {
      supported: true,
      async getStatus() { return autostart; },
      async setEnabled(value) { events.push("autostart:" + value); return { supported: true, enabled: value }; },
    },
    cliLauncher: { supported: false, async getStatus() { return { supported: false }; }, async ensure() { return { supported: false }; } },
    ...hostOverrides,
  };
  const reactStub = react === React ? {
    ...React,
    useRef: current => ({ current }),
    useEffect() {},
    useState: initial => [initial === null ? autostart : initial, () => {}],
  } : react;
  const Settings = loadTsx("modules/settings/settings.tsx", id => ({
    "@qbase/core/daemon-protocol": protocol,
    react: reactStub,
    "react/jsx-runtime": jsxRuntime,
    "@tanstack/react-query": { useQueryClient: () => ({ setQueryData() {} }) },
    "./uninstall": { removableSkills, ...loadTsx("modules/settings/uninstall.ts") },
    "./ReleaseNotesDialog": { ReleaseNotesDialog: () => null },
    "../../platform/runtime": { useHostBridge: () => host },
    "../../components/ActionLabel": { ActionLabel: ({ idle }) => idle },
    "../../components/CopyTextButton": { CopyTextButton: () => null },
    "../../components/ModuleSkeleton": {
      DelayedFallback: ({ children }) => children,
      SkeletonRows: ({ label }) => React.createElement("div", { role: "status" }, label),
    },
    "../../components/StableCopyLabel": { StableCopyLabel: () => null },
    "../../components/Toaster": { toast: { success(message) { toasts.push(["success", message]); }, error(message, options) { toasts.push(["error", message, options]); } } },
    "../../components/Tooltip": { Tooltip: ({ children }) => children },
    "../../components/windows/ConfirmDialog": {
      useConfirmDialog: () => options => {
        dialogs.push(options);
        if (!settleConfirm) settleConfirm = new Promise(resolve => { resolveConfirm = resolve; });
        return { result: settleConfirm };
      },
    },
    "../../data/useUnregisterVault": { useUnregisterVault: () => ({ allowed: false }) },
    "../../data/preferences": { supportsPreferences: () => false, supportsPassiveUpdateCheck: () => false },
    "../../store/app-store": { useAppStore: Object.assign(select => select({ autoCheckUpdates: true }), { getState: () => ({ setAutoCheckUpdates() {} }) }) },
    "../../data/queries": {
      useVaultsQuery: () => ({ data: [] }),
      useDaemonHealthQuery: () => health,
      useUpdateCheckQuery: () => ({ data: undefined, isError: false }),
      useIntegrationsStatusQuery: (_client, enabled) => {
        enabledArgs.push(enabled);
        return { data: status, refetch: async () => { refetches.push(1); return { data: status }; } };
      },
    },
  })[id] ?? {}).default;
  const props = { client, active: true, showHeader: true, theme: "light", onThemeChange() {}, guiUpdate: { state: "unavailable" }, desktop: true };
  return {
    Settings,
    props,
    client,
    host,
    dialogs,
    events,
    toasts,
    refetches,
    enabledArgs,
    confirm: async value => { resolveConfirm?.(value); await settle(); },
  };
}

async function settle(times = 40) {
  for (let i = 0; i < times; i += 1) await new Promise(resolve => setImmediate(resolve));
}

/** Collect the interactive props the settings tree hands to the window system. */
function collectButtons(tree) {
  const buttons = new Map();
  (function visit(node) {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== "object" || !node.props) return;
    if (node.type === "button") buttons.set(node.props["aria-label"] ?? node.props.children, node.props.onClick);
    visit(node.props.children);
  })(tree);
  return buttons;
}

function textOf(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (!node || typeof node !== "object" || !node.props) return "";
  return textOf(node.props.children);
}

function optionCards(content) {
  const cards = [];
  (function visit(node) {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== "object" || !node.props) return;
    if (node.type === "label" && node.props.className === "confirm-option-card") {
      const title = [];
      let input;
      (function scan(child) {
        if (Array.isArray(child)) return child.forEach(scan);
        if (!child || typeof child !== "object" || !child.props) return;
        if (child.props.className === "confirm-option-title") title.push(textOf(child.props.children));
        if (child.props.className === "confirm-option-hint") title.push(textOf(child.props.children));
        if (child.type === "input") input = child;
        scan(child.props.children);
      })(node.props.children);
      cards.push({ title: title[0], hint: title[1], input });
      return;
    }
    visit(node.props.children);
  })(content);
  return cards;
}

const SKILL_OPTION = "同时卸载已安装的 qbase-vault Skill";
const AUTOSTART_OPTION = "同时关闭桌面端开机自动启动";

/** Mount, open the uninstall dialog and return its captured options. */
function openUninstall(harness) {
  const buttons = collectButtons(harness.Settings(harness.props));
  buttons.get("卸载服务…")();
  assert.equal(harness.dialogs.length, 1);
  return harness.dialogs[0];
}

// ---------- 1. service card copy ----------

test("settings service card uses one name for the local service and short action verbs", () => {
  const harness = mountSettings({ status: statusOf() });
  const html = renderToStaticMarkup(React.createElement(harness.Settings, harness.props));
  assert.match(html, /<h2>本地服务<\/h2>/);
  assert.doesNotMatch(html, /运行状态<\/h2>|<dt>服务进程<\/dt>/);
  assert.match(html, /<dt>运行状态<\/dt><dd>运行中 · PID 42819<\/dd>/);
  for (const label of ["重启服务", "修复服务", "卸载服务…"]) {
    assert.ok(html.includes(">" + label + "<"), label);
  }
  assert.doesNotMatch(html, /重启本地服务|修复本地服务|卸载本地服务…/);
  // Confirmations keep the full name so the destructive target stays explicit.
  for (const [label, title] of [["重启服务", "重启本地服务"], ["修复服务", "修复本地服务"], ["卸载服务…", "卸载本地服务"]]) {
    const buttons = collectButtons(harness.Settings(harness.props));
    buttons.get(label)();
    const dialog = harness.dialogs.at(-1);
    assert.equal(dialog.title, title + "？");
    assert.equal(dialog.confirmLabel, title);
  }
});

test("settings skeleton labels the service card instead of a bare run state", () => {
  const harness = mountSettings({ status: statusOf(), health: { data: undefined } });
  const html = renderToStaticMarkup(React.createElement(harness.Settings, harness.props));
  assert.match(html, /正在加载本地服务状态/);
  assert.doesNotMatch(html, /正在加载运行状态/);
});

test("settings renders mounted-volume runtime guidance and preserves mapped update failures", () => {
  const harness = mountSettings({ status: statusOf(), host: { runtimeLocation: "mounted_volume" } });
  const html = renderToStaticMarkup(React.createElement(harness.Settings, harness.props));
  assert.match(html, /当前正从磁盘映像或外置卷运行/);
  assert.match(html, /推出磁盘映像后再从「应用程序」打开/);
  const settingsSource = source("modules/settings/settings.tsx");
  for (const phrase of ["alternate_or_mounted_running", "target_missing", "version_mismatch", "duplicate_app"]) {
    assert.ok(settingsSource.includes(phrase), phrase);
  }
  assert.match(settingsSource, /当前运行在系统临时隔离目录/);
  assert.doesNotMatch(settingsSource, /<style\b/);
});

// ---------- 2. removable Skill negotiation ----------

test("removableSkills requires the modern connector capability before offering removal", () => {
  assert.deepEqual(removableSkills(statusOf()).map(item => item.target), ["codex", "claude"]);
  // Old daemons predate `connectors`; nothing may be claimed as removable.
  assert.deepEqual(removableSkills(statusOf({ connectors: false })), []);
  assert.deepEqual(removableSkills(undefined), []);
  assert.deepEqual(removableSkills(statusOf({ installed: [] })), []);

  const linked = statusOf();
  linked.clients[0].linkedExternal = true;
  linked.connectors[0] = { ...linked.connectors[0], state: "linked_external" };
  assert.deepEqual(removableSkills(linked).map(item => item.target), ["claude"]);

  const unsupported = statusOf();
  delete unsupported.connectors[0].supportsUninstallSkill;
  assert.deepEqual(removableSkills(unsupported).map(item => item.target), ["claude"]);

  const connectorLinked = statusOf();
  connectorLinked.connectors[0] = { ...connectorLinked.connectors[0], state: "linked_external" };
  assert.deepEqual(removableSkills(connectorLinked).map(item => item.target), ["claude"]);

  const missingConnector = statusOf();
  missingConnector.connectors = missingConnector.connectors.filter(item => item.id !== "codex");
  assert.deepEqual(removableSkills(missingConnector).map(item => item.target), ["claude"]);
});

test("uninstall dialog only offers the Skill card when removal is provably safe", () => {
  const withSkills = mountSettings({ status: statusOf() });
  const options = openUninstall(withSkills);
  assert.deepEqual(optionCards(options.content).map(card => card.title), [SKILL_OPTION]);
  assert.equal(optionCards(options.content)[0].hint,
    "将移除 Codex、Claude Code 中的 qbase-vault Skill，不会影响你的知识库或笔记；若有本地改动将安全中止。");
  assert.equal(optionCards(options.content)[0].input.props.checked, undefined);
  assert.equal(optionCards(options.content)[0].input.props.defaultChecked, false);
  assert.match(options.description, /AI 助手 Skill 默认保留，勾选下方选项可一并清理/);
  assert.doesNotMatch(options.description, /Skill 都会完整保留/);

  const withoutSkills = mountSettings({ status: statusOf({ installed: [] }) });
  const plain = openUninstall(withoutSkills);
  assert.equal(plain.content, null);
  assert.match(plain.description, /AI 助手 Skill 都会完整保留/);

  for (const status of [statusOf({ connectors: false }), statusOf({ installed: [] })]) {
    const harness = mountSettings({ status });
    assert.deepEqual(optionCards(openUninstall(harness).content), []);
  }
});

test("Skill removal is only queried for a writable desktop session with a live service", () => {
  for (const [overrides, expected] of [
    [{}, true],
    [{ client: { scope: "read" } }, false],
    [{ desktop: false }, false],
    [{ active: false }, false],
    [{ host: { serviceLifecycle: { supported: false, async run() { return { supported: false }; } } } }, false],
  ]) {
    const harness = mountSettings({ status: statusOf(), ...overrides });
    renderToStaticMarkup(React.createElement(harness.Settings, {
      ...harness.props,
      ...(overrides.desktop === false ? { desktop: false } : {}),
      ...(overrides.active === false ? { active: false } : {}),
    }));
    assert.deepEqual(harness.enabledArgs, [expected], JSON.stringify(Object.keys(overrides)));
  }
});

// ---------- 3. opt-out keeps the Skill ----------

test("confirming without the Skill option never calls the Skill uninstaller", async () => {
  const harness = mountSettings({ status: statusOf() });
  const options = openUninstall(harness);
  assert.equal(optionCards(options.content).length, 1);
  await harness.confirm(true);
  assert.deepEqual(harness.events, ["run:uninstall"]);
  assert.equal(harness.dialogs.length, 1);
});

// ---------- 4. strict order for both options ----------

test("both options run Skills, then autostart, then the service uninstall", async () => {
  const harness = mountSettings({
    status: statusOf(),
    autostart: { supported: true, enabled: true },
    react: {
      ...React,
      useRef: current => ({ current }),
      useEffect() {},
      useState: initial => [initial === null ? { supported: true, enabled: true } : initial, () => {}],
    },
  });
  const options = openUninstall(harness);
  const cards = optionCards(options.content);
  assert.deepEqual(cards.map(card => card.title), [AUTOSTART_OPTION, SKILL_OPTION]);
  for (const card of cards) card.input.props.onChange({ currentTarget: { checked: true } });
  await harness.confirm(true);
  assert.deepEqual(harness.events, ["skill:codex", "skill:claude", "autostart:false", "run:uninstall"]);
});

// ---------- 5. fail-closed on Skill failure ----------

test("a failed Skill removal cancels the whole uninstall and refreshes the list", async () => {
  const harness = mountSettings({
    status: statusOf(),
    autostart: { supported: true, enabled: true },
    react: {
      ...React,
      useRef: current => ({ current }),
      useEffect() {},
      useState: initial => [initial === null ? { supported: true, enabled: true } : initial, () => {}],
    },
    client: {
      scope: "read_write",
      isActive: () => true,
      async uninstallIntegrationSkill(target) {
        harness.events.push("skill:" + target);
        if (target === "claude") throw Error("Skill 目录存在本地改动");
        return statusOf();
      },
      async openLogs() {},
    },
  });
  const options = openUninstall(harness);
  for (const card of optionCards(options.content)) card.input.props.onChange({ currentTarget: { checked: true } });
  await harness.confirm(true);
  assert.deepEqual(harness.events, ["skill:codex", "skill:claude"]);
  assert.equal(harness.refetches.length, 1);
  assert.deepEqual(harness.toasts, [[
    "error",
    "未能卸载 Claude Code 的 qbase-vault Skill，已取消卸载。",
    { description: "Skill 目录存在本地改动" },
  ]]);
});

test("a failed autostart step after successful Skill removal still refreshes the list", async () => {
  const harness = mountSettings({
    status: statusOf(),
    autostart: { supported: true, enabled: true },
    react: {
      ...React,
      useRef: current => ({ current }),
      useEffect() {},
      useState: initial => [initial === null ? { supported: true, enabled: true } : initial, () => {}],
    },
    host: {
      serviceLifecycle: {
        supported: true,
        async run(action) { harness.events.push("run:" + action); return { supported: true }; },
      },
      autostart: {
        supported: true,
        async getStatus() { return { supported: true, enabled: true }; },
        async setEnabled(value) { harness.events.push("autostart:" + value); throw Error("登录项被系统锁定"); },
      },
    },
  });
  const options = openUninstall(harness);
  for (const card of optionCards(options.content)) card.input.props.onChange({ currentTarget: { checked: true } });
  await harness.confirm(true);
  // Skills are gone, the service stays up, and the stale rows are already refetched.
  assert.deepEqual(harness.events, ["skill:codex", "skill:claude", "autostart:false"]);
  assert.equal(harness.refetches.length, 1);
  assert.deepEqual(harness.toasts.map(([level, message]) => [level, message]),
    [["error", "未能关闭开机自动启动，已取消卸载。"]]);
});
