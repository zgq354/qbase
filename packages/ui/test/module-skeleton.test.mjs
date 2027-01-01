import * as versionFeedback from "../src/data/update-notice.ts";
import * as protocol from "@qbase/core/daemon-protocol";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const source = (path) => readFileSync(new URL("../src/" + path, import.meta.url), "utf8");
function loadTsx(path, require = createRequire(import.meta.url)) {
  const { outputText } = ts.transpileModule(source(path), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext },
  });
  const exports = {};
  new Function("require", "exports", outputText)(require, exports);
  return exports;
}
const brand = loadTsx("components/Brand.tsx");
const uninstallHelpers = loadTsx("modules/settings/uninstall.ts");
const { BootScreen, ModuleSkeleton, DelayedFallback, SkeletonRows, BOOT_REVEAL_DELAY_MS, remainingBootRevealDelayMs } = loadTsx("components/ModuleSkeleton.tsx", (id) =>
  id === "./Brand" ? brand : createRequire(import.meta.url)(id),
);

test("boot follows the HTML reveal clock and renders only the brand", () => {
  assert.equal(BOOT_REVEAL_DELAY_MS, 200);
  assert.equal(remainingBootRevealDelayMs(0), 200);
  assert.equal(remainingBootRevealDelayMs(120), 80);
  assert.equal(remainingBootRevealDelayMs(200), 0);
  assert.equal(remainingBootRevealDelayMs(350), 0);
  assert.equal(renderToStaticMarkup(React.createElement(BootScreen)), "");
  const fallback = BootScreen({});
  assert.equal(fallback.type, DelayedFallback);
  assert.equal(fallback.props.delayMs, 200);
  const html = renderToStaticMarkup(fallback.props.children);
  assert.match(html, /class="boot-screen" role="status" aria-busy="true" aria-label="正在读取知识库"/);
  assert.match(html, /qbase/);
  assert.doesNotMatch(html, /skeleton-bar/);
  assert.doesNotMatch(html, /desk|sidebar|welcome-shell|topbar|class="card|style=/);
  assert.match(source("style.css"), /\.boot-screen\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;/);
  assert.match(source("style.css"), /\.boot-screen \.brand\s*\{[^}]*padding:\s*0;[^}]*animation:\s*boot-screen-breathe 1\.8s ease-in-out 380ms infinite alternate/);
  assert.match(source("style.css"), /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.boot-screen \.brand\s*\{\s*animation:\s*none/s);

  const immediate = React.createElement(BootScreen, { revealDelayMs: 0 });
  assert.match(renderToStaticMarkup(immediate), /class="boot-screen"/);
});

test("post-welcome vault entry keeps the standard anti-flash delay", () => {
  const mainSurface = source("surfaces/MainWindowSurface.tsx");
  assert.match(mainSurface, /import \{ BootScreen, DEFAULT_SKELETON_REVEAL_DELAY_MS, ModuleSkeleton \} from "\.\.\/components\/ModuleSkeleton"/);
  assert.match(mainSurface, /if \(enteringVault \|\| \(pendingVault\?\.fromWelcome && waitingForVault\)\)\s*\{\s*return <BootScreen label="正在进入知识库…" revealDelayMs=\{DEFAULT_SKELETON_REVEAL_DELAY_MS\} \/>;/);
});

test("skeleton presets expose a single labelled status only when revealed", () => {
  const render = (props) => renderToStaticMarkup(React.createElement(ModuleSkeleton, props));
  assert.equal(render({}), "");
  for (const preset of ["overview", "cards", "settings", "onboarding"]) {
    const html = render({ preset, revealDelayMs: 0, label: "读取中" });
    assert.match(html, /role="status" aria-busy="true" aria-label="读取中"/);
    assert.match(html, preset === "onboarding" ? /onboarding-mode-grid/ : /card-head/);
    assert.equal(html.includes("accumulation-card"), preset === "overview");
  }
  for (const section of ["versions", "backup", "integrations"]) {
    const html = render({ preset: "cards", section, revealDelayMs: 0 });
    assert.ok(html.includes("skeleton-stack skeleton-" + section));
    assert.equal(html.match(/role="status"/g)?.length, 1);
  }
  const settings = render({ preset: "settings", showAutostart: true, revealDelayMs: 0 });
  assert.match(settings, /skeleton-vaults[\s\S]*skeleton-autostart[\s\S]*skeleton-health/);
  assert.doesNotMatch(settings, /<h1>/);
  assert.match(render({ revealDelayMs: -1 }), /正在加载页面内容/);
  assert.match(source("style.css"), /@media \(prefers-reduced-motion: reduce\)\s*{[^}]*\.skeleton-bar[^}]*animation: none/);
});

test("settings initial vault and service rows reveal through the delayed fallback", () => {
  const settings = source("modules/settings/settings.tsx");
  assert.match(settings, /vaults\.isPending && !vaults\.data && \(\s*<DelayedFallback><SkeletonRows layout="vaults"/);
  assert.match(settings, /!health\.error \? \(\s*<DelayedFallback><SkeletonRows layout="health"/);
  assert.match(settings, /import \{ DelayedFallback, SkeletonRows \} from "\.\.\/\.\.\/components\/ModuleSkeleton"/);
});

test("onboarding dialog reserves height without visible bars during the 120ms delay", () => {
  const fallback = React.createElement(DelayedFallback, { placeholder: "reserved" }, "revealed");
  assert.equal(renderToStaticMarkup(fallback), "reserved");
  const render = (mode, revealDelayMs) => renderToStaticMarkup(
    React.createElement(ModuleSkeleton, { preset: "onboarding", mode, revealDelayMs }),
  );
  assert.equal(render("dialog"), '<div class="onboarding-dialog-inner" aria-hidden="true"></div>');
  assert.match(source("style.css"), /\.onboarding-dialog-inner\s*\{[^}]*min-height:\s*368px/);
  assert.equal(render("welcome"), "");
  assert.match(render("dialog", 0), /skeleton-bar/);
});

test("fallback reveals after 120ms and cleans up on early unmount", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reveal = t.mock.fn();
  let cleanup;
  t.mock.method(React, "useState", () => [false, reveal]);
  t.mock.method(React, "useEffect", (effect) => { cleanup = effect(); });
  assert.equal(DelayedFallback({ children: "pending" }), null);
  t.mock.timers.tick(119);
  assert.equal(reveal.mock.callCount(), 0);
  cleanup();
  DelayedFallback({ children: "pending" });
  t.mock.timers.tick(1);
  assert.equal(reveal.mock.callCount(), 0);
  t.mock.timers.tick(119);
  assert.deepEqual(reveal.mock.calls[0].arguments, [true]);
  cleanup();
});

test("navigation preloads on hover and focus and all surfaces use skeletons", () => {
  const main = source("surfaces/MainWindowSurface.tsx");
  for (const target of ["loaders[item.key]", "loaders.settings"]) {
    for (const event of ["onMouseEnter", "onFocus"]) {
      assert.ok(main.includes(`${event}={() => preloadLazyModule(${target})}`));
    }
  }
  for (const file of ["surfaces/MainWindowSurface.tsx", "surfaces/SettingsWindowSurface.tsx", "components/KeepAliveTabs.tsx"]) {
    assert.match(source(file), /<ModuleSkeleton/);
    assert.doesNotMatch(source(file), /正在加载(模块|设置|引导页)…|正在读取知识库…|请稍候…/);
  }
});

test("modules use explicit same-name entries without index barrels", () => {
  const root = new URL("../src/modules/", import.meta.url);
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    assert.doesNotMatch(entry.name, /^index\.tsx?$/);
  }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = `${entry.name}/${entry.name}.tsx`;
    assert.ok(statSync(new URL(path, root)).isFile(), path);
  }
});

test("active start, hover and lazy render share a promise and allow retry after rejection", async () => {
  const { loadLazyModule, startLazyModule, preloadLazyModule } = await import("../src/platform/module-loader.ts");
  let attempts = 0;
  const loader = async () => {
    if (++attempts === 1) throw new Error("chunk unavailable");
    return "ready";
  };
  startLazyModule(loader);
  const first = loadLazyModule(loader);
  assert.equal(first, loadLazyModule(loader));
  await assert.rejects(first, /chunk unavailable/);
  preloadLazyModule(loader);
  const second = loadLazyModule(loader);
  assert.equal(await second, "ready");
  assert.equal(loadLazyModule(loader), second);
  assert.equal(attempts, 2);
});

test("slow preview ignores hover but active start shares one 700ms delay with lazy render", async (t) => {
  globalThis.window = { location: { search: "?slow=1" } };
  t.after(() => { delete globalThis.window; });
  const { startLazyModule, preloadLazyModule, loadLazyModule } = await import("../preview/mocks/preview-module-loader.ts");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const loader = t.mock.fn(async () => "ready");
  preloadLazyModule(loader);
  assert.equal(loader.mock.callCount(), 0);
  startLazyModule(loader);
  await Promise.resolve();
  t.mock.timers.tick(699);
  const pending = loadLazyModule(loader);
  assert.equal(pending, loadLazyModule(loader));
  assert.equal(await Promise.race([pending, Promise.resolve("waiting")]), "waiting");
  t.mock.timers.tick(1);
  assert.equal(await pending, "ready");
  assert.equal(loader.mock.callCount(), 1);
  const failed = () => Promise.reject(new Error("retry"));
  const first = loadLazyModule(failed);
  await assert.rejects(first, /retry/);
  const retry = loadLazyModule(failed);
  assert.notEqual(retry, first);
  await assert.rejects(retry, /retry/);
});

test("route start and query prefetch run in parallel and overview retains its uncached fallback", () => {
  const main = source("surfaces/MainWindowSurface.tsx");
  assert.match(main, /startLazyModule\(loaders\[routeNav\]\)/);
  assert.match(main, /prefetchSectionQueries\(queryClient, client, effectiveVaultKey, target\)/);
  assert.match(main, /startLazyModule\(loaders\[item.key\]\);\s*if \(activeSession\) prefetchSectionQueries\(queryClient, client, key, item.key\)/);
  const overview = source("modules/overview/overview.tsx");
  assert.match(overview, /if \(active && !feedback && !sum && !summaryError && !s && !statusError\) \{\s*return <ModuleSkeleton preset="overview" label="正在加载概览" revealDelayMs=\{initialSkeletonDelayMs\}/);
  const settings = source("surfaces/SettingsWindowSurface.tsx");
  assert.match(settings, /startLazyModule\(loadSettingsModule\);\s*prefetchSectionQueries\(queryClient, client, "", "settings"\)/);
});

test("overview starts independent reads immediately and shares in-flight queries across navigation", async () => {
  const { createDaemonQueryClient, prefetchSectionQueries } = await import("../src/data/queries.ts");
  const qc = createDaemonQueryClient();
  const paths = [];
  const client = {
    read(path) { paths.push(path); return new Promise(() => {}); },
    integrationsStatus() { paths.push("integrations/status"); return new Promise(() => {}); },
    readHealth() { return this.read("health"); },
  };
  try {
    prefetchSectionQueries(qc, client, "", "overview");
    assert.deepEqual(paths, ["integrations/status"]);
    for (const section of ["overview", "versions", "backup", "integrations", "settings", "onboarding"]) {
      prefetchSectionQueries(qc, client, "vk", section);
    }
    assert.deepEqual(paths.sort(), [
      "health", "integrations/status", "onboarding/context", "vaults/vk/backups",
      "vaults/vk/snapshots?limit=50", "vaults/vk/status", "vaults/vk/summary",
    ]);
  } finally {
    qc.clear();
  }
});

test("section prefetch waits for every query even if one rejects", async () => {
  const { prefetchSectionQueries } = await import("../src/data/queries.ts");
  const last = Promise.withResolvers();
  const calls = [];
  const qc = {
    prefetchQuery({ queryKey }) {
      calls.push(queryKey.at(-1));
      if (queryKey.at(-1) === "status") return Promise.reject(new Error("offline"));
      if (queryKey.at(-1) === "summary") return last.promise;
      return Promise.resolve();
    },
  };
  const pending = prefetchSectionQueries(qc, {}, "vk", "overview");
  assert.ok(pending instanceof Promise);
  assert.deepEqual(calls.sort(), ["backups", "integrations-status", "snapshots", "status", "summary"]);
  let settled = false;
  const result = pending.then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  last.resolve();
  await result;
  assert.equal(settled, true);
});

test("workspace header and vault switcher stay quiet when healthy and show exceptions", () => {
  let store;
  const surface = loadTsx("surfaces/MainWindowSurface.tsx", id => ({
    react: React,
    "react/jsx-runtime": createRequire(import.meta.url)("react/jsx-runtime"),
    "@tanstack/react-query": { useQuery: () => ({}), useQueryClient: () => ({}) },
    "../store/app-store": { useAppStore: select => select(store) },
    "../platform/runtime": { useHostBridge: () => ({}) },
    "../components/Brand": brand,
    "../data/useUnregisterVault": { useUnregisterVault: () => ({ allowed: false }) },
    "../data/update-notice": { ...versionFeedback, updateNoticeTarget: (_report, guiUpdate) => guiUpdate?.state === "available" ? "about" : null },
    "../data/preferences": { supportsPreferences: () => false, supportsPassiveUpdateCheck: () => false },
    "../data/queries": {
      qbaseKeys: { passiveUpdateCheck: ["passive"] },
      useDaemonHealthQuery: () => ({}),
      useVaultsQuery: () => ({ data: [
        { vaultKey: "vk", status: "unavailable", name: "Vault", writable: false, warnings: [{ code: "WARN" }] },
        { vaultKey: "ok", status: "ready", name: "Healthy", writable: true, warnings: [] },
        { vaultKey: "ro", status: "ready", name: "Read only", writable: false, warnings: [] },
      ] }),
      useVaultWriteMutation: () => ({}),
    },
    "../components/CopyCommandButton": { CopyCommandButton: () => null },
    "../components/Dialog": { Dialog: () => null },
  })[id] ?? {});
  function workspace(state = {}, scope = "read_write", update = "up_to_date") {
    store = { connection: "已连接", ...state };
    return renderToStaticMarkup(React.createElement(surface.MainWindowSurface, {
      client: { scope, isActive: () => !store.sessionExpired },
      routeNav: "overview", routeVaultKey: "vk", guiUpdate: { state: update }, desktop: false,
    }));
  }
  const items = workspace({ switcherOpen: true });
  assert.deepEqual([...items.matchAll(/<span class="switcher-item-meta">([^<]*)<\/span>/g)].map(m => m[1]),
    ["不可用 · 只读 · WARN", "只读"]);
  function header(...args) {
    return workspace(...args).match(/<header class="page-header">([\s\S]*?)<\/header>/)[1];
  }
  assert.match(header(), /<h1>概览<\/h1>/);
  assert.doesNotMatch(header(), /已连接|刷新|conn-pill|topbar-actions/);
  assert.match(header({}, "read"), /只读模式/);
  assert.doesNotMatch(header({}, "read"), /已连接|刷新/);
  assert.match(header({}, "read_write", "available"), /前往更新/);
  for (const [state, label] of [
    [{ connection: "连接中" }, "连接中"],
    [{ connection: "重新连接中" }, "重新连接中"],
    [{ degraded: true }, "自动监视受限"],
    [{ sseLimited: true, degraded: true }, "手动刷新"],
    [{ sessionExpired: true, sseLimited: true }, "已断开"],
  ]) {
    const html = header(state);
    assert.ok(html.includes(label));
    assert.match(html, />刷新<\/button>/);
    assert.doesNotMatch(html, /服务已连接/);
  }
});

test("cold boot waits for both resources and ignores stale navigation, errors and disconnects", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // 服务端渲染保留真实分支，手动提交布局效果，按指定顺序释放模块和查询。
  const list = {};
  const client = { isActive: () => true };
  const ready = { status: "ready", vaultKey: "vk", name: "Vault" };
  const chunk = Promise.withResolvers();
  const queries = Promise.withResolvers();
  const next = Promise.withResolvers();
  const onboarding = Promise.withResolvers();
  const context = Promise.withResolvers();
  const layoutEffects = [];
  let cleanups = [];
  let index;
  const state = [];
  const mocks = {
    react: {
      ...React,
      useLayoutEffect(effect) { layoutEffects.push(effect); },
      useState(initial) {
        const slot = index++;
        if (!(slot in state)) state[slot] = typeof initial === "function" ? initial() : initial;
        return [state[slot], (value) => { state[slot] = typeof value === "function" ? value(state[slot]) : value; }];
      },
    },
    "react/jsx-runtime": createRequire(import.meta.url)("react/jsx-runtime"),
    "@tanstack/react-query": { useQuery: () => ({}), useQueryClient: () => ({ refetchQueries: () => new Promise(() => {}), invalidateQueries() {} }) },
    "@qbase/core/daemon-protocol": { vaultKeyPattern: /^vk$/ },
    "../store/app-store": {
      useAppStore: Object.assign((select) => select({ connection: "已连接" }), {
        getState: () => ({ setWatchedVault() {}, setOnboardingDialogOpen() {}, markVaultHandoffPending() {} }),
      }),
    },
    "../platform/runtime": { useHostBridge: () => ({}) },
    "../components/Brand": brand,
    "../platform/module-loader": { loadLazyModule: () => chunk.promise },
    "../data/useUnregisterVault": { useUnregisterVault: () => ({ allowed: false }) },
    "../data/update-notice": versionFeedback,
    "../data/preferences": { supportsPreferences: () => false, supportsPassiveUpdateCheck: () => false },
    "../data/queries": {
      qbaseKeys: { vaults: ["vaults"], onboardingContext: ["context"] },
      useDaemonHealthQuery: () => ({}),
      useVaultsQuery: () => list,
      useVaultWriteMutation: () => ({}),
      prefetchSectionQueries(_, __, key, section) {
        if (section === "onboarding") {
          assert.equal(key, "");
          return context.promise;
        }
        return section === "overview" ? queries.promise : next.promise;
      },
    },
    "../components/Dialog": { Dialog: () => null },
    "../components/ModuleSkeleton": { BootScreen: () => "neutral-boot", ModuleSkeleton: () => "extra-skeleton" },
    "../components/KeepAliveTabs": { KeepAliveTabs: () => "tabs-mounted" },
  };
  const surface = loadTsx("surfaces/MainWindowSurface.tsx", (id) => mocks[id] ?? {});
  function render(routeNav = "overview") {
    layoutEffects.length = 0;
    index = 0;
    return renderToStaticMarkup(React.createElement(surface.MainWindowSurface, {
      client, routeNav, routeVaultKey: "", guiUpdate: {}, desktop: true, onNavigate() {},
    }));
  }
  function commit(routeNav) {
    const html = render(routeNav);
    for (const cleanup of cleanups) cleanup?.();
    cleanups = layoutEffects.splice(0).map(effect => effect());
    return html;
  }

  const initial = commit();
  assert.equal(initial, "neutral-boot");
  list.data = [ready];
  assert.equal(commit(), initial);
  queries.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(render(), initial);
  assert.equal(commit("versions"), initial);
  chunk.resolve({ default: () => "workspace-content" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(render("versions"), initial);
  next.reject(new Error("query failed"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(render("versions"), /tabs-mounted/);
  assert.match(render("backup"), /tabs-mounted/);

  // 空列表确定前后都只保留启动页，直到引导模块和上下文都就绪。
  state.length = 0;
  list.data = undefined;
  mocks["../platform/module-loader"].loadLazyModule = () => onboarding.promise;
  assert.equal(commit(), initial);
  list.data = [];
  assert.equal(commit(), initial);
  let complete;
  onboarding.resolve({ default: props => { complete = props.onCompleted; return "welcome-content"; } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(render(), initial);
  context.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  const welcome = render();
  assert.match(welcome, /welcome-shell[\s\S]*welcome-content/);
  assert.doesNotMatch(welcome, /class="desk"|sidebar|extra-skeleton/);

  const entering = complete({ vaultKey: "vk" });
  t.mock.timers.tick(1800);
  await entering;
  assert.equal(render(), initial, "timeout must not remount the welcome form");
  list.data = [{ ...ready, vaultKey: "different" }];
  assert.equal(render(), initial, "another vault is not the created one");
  list.data = [ready];
  assert.match(render(), /tabs-mounted/);
  list.data = [];
  list.error = new Error("list failed");
  assert.match(render(), /读取仓库失败/);

  for (const disconnected of [false, true]) {
    state.length = 0;
    list.data = undefined;
    list.error = null;
    client.isActive = () => true;
    assert.equal(commit(), initial);
    if (disconnected) client.isActive = () => false;
    else list.error = new Error("list failed");
    assert.match(commit(), disconnected ? /已断开连接/ : /读取仓库失败/);
    client.isActive = () => true;
    list.error = null;
    list.data = [ready];
    assert.match(render(), /tabs-mounted/);
  }
});

test("desktop hint starts the welcome or requested workspace module synchronously", () => {
  const started = [];
  const surface = loadTsx("surfaces/MainWindowSurface.tsx", id => ({
    react: React,
    "../platform/module-loader": { startLazyModule: loader => started.push(loader) },
  })[id] ?? {});
  surface.preloadMain("welcome", "versions");
  surface.preloadMain("workspace", "versions");
  assert.match(String(started[0]), /onboarding/);
  assert.match(String(started[1]), /snapshots/);
  assert.match(source("main.tsx"), /preloadMain\(connection\.shellHint[\s\S]*connect\(connection, onExpired/);
});

for (const scenario of ["zero-vault", "active-workspace"]) {
  test("first SSE ready reconciles hydrated queries in the background: " + scenario,
    t => checkReadyRefresh(t, scenario));
}

async function checkReadyRefresh(t, scenario) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { QueryObserver } = await import("@tanstack/react-query");
  const queries = await import("../src/data/queries.ts");
  const { hydrateBootstrap } = await import("../src/data/bootstrap.ts");
  const { DEFAULT_PREVIEW_CONFIG } = await import("../preview/config.ts");
  const { createMockClient } = await import("../preview/mocks/mock-client.ts");
  const { createMockHost } = await import("../preview/mocks/mock-host.ts");
  const config = { ...DEFAULT_PREVIEW_CONFIG, scenario, host: "desktop", surface: "main" };
  const { host } = createMockHost({ config });
  const fixture = createMockClient({ config });
  const cache = queries.createDaemonQueryClient();
  const keys = queries.qbaseKeys;
  await hydrateBootstrap(cache, fixture, fixture.initialHealth, "", t.signal);
  const vaults = cache.getQueryData(keys.vaults);
  const key = vaults[0]?.vaultKey ?? "";
  const refresh = Promise.withResolvers();
  const watched = [];
  function observe(queryKey, updated) {
    const before = cache.getQueryData(queryKey);
    assert.ok(before);
    const observer = new QueryObserver(cache, { queryKey, queryFn: async () => {
      await refresh.promise;
      return updated;
    } });
    t.after(observer.subscribe(() => {}));
    watched.push({ observer, before, updated });
    return observer;
  }
  const registered = { vaultKey: "vk_1234567890abcdef", status: "ready" };
  const membership = observe(keys.vaults, key ? vaults : [registered]);
  observe(keys.integrationsStatus, cache.getQueryData(keys.integrationsStatus));
  if (key) {
    // The active vault keeps its identity and readiness while another client saves a snapshot.
    const status = cache.getQueryData(keys.status(key));
    observe(keys.status(key), { ...status, clean: !status.clean });
    observe(keys.snapshots(key), [{ commit: "new", message: "saved elsewhere", date: "2026-12-23" }]);
    observe(keys.summary(key), cache.getQueryData(keys.summary(key)));
    observe(keys.backups(key), cache.getQueryData(keys.backups(key)));
  }
  globalThis.window = Object.assign(new EventTarget(), { setTimeout });
  t.after(() => { cache.clear(); delete globalThis.window; });
  const effects = [];
  const store = { setWatchedVault() {}, recordDaemonEvent() {} };
  const mocks = {
    react: { ...React, useEffect: effect => effects.push(effect) },
    "react/jsx-runtime": createRequire(import.meta.url)("react/jsx-runtime"),
    "@tanstack/react-query": { useQuery: () => ({}), useQueryClient: () => cache },
    "@qbase/core/daemon-protocol": await import("@qbase/core/daemon-protocol"),
    "../store/app-store": { useAppStore: Object.assign(select => select(store), { getState: () => store }) },
    "../platform/module-loader": { startLazyModule() {} },
    "../platform/runtime": { useHostBridge: () => host },
    "../data/useUnregisterVault": { useUnregisterVault: () => ({ allowed: false }) },
    "../data/update-notice": versionFeedback,
    "../data/preferences": { supportsPreferences: () => false, supportsPassiveUpdateCheck: () => false },
    "../data/queries": {
      ...queries,
      useDaemonHealthQuery: () => ({}),
      useVaultsQuery: () => membership.getCurrentResult(),
      useVaultWriteMutation: () => ({}),
    },
    "../components/ModuleSkeleton": { BootScreen: () => "boot" },
  };
  const { MainWindowSurface } = loadTsx("surfaces/MainWindowSurface.tsx", id => mocks[id] ?? {});
  let emit;
  const client = { isActive: () => true, events: (_key, _signal, onEvent) => { emit = onEvent; } };
  renderToStaticMarkup(React.createElement(MainWindowSurface, {
    client, routeNav: "overview", routeVaultKey: key, guiUpdate: host.guiUpdate, desktop: host.desktop,
  }));
  for (const effect of effects) {
    const cleanup = effect();
    if (cleanup) t.after(cleanup);
  }
  assert.equal(cache.isFetching(), 0);
  emit({ v: 1, type: "ready", ts: 1, payload: { instance_id: "same", watch: key ? "active" : "global" } });
  t.mock.timers.tick(179);
  assert.equal(cache.isFetching(), 0);
  t.mock.timers.tick(1);
  assert.equal(cache.isFetching(), watched.length);
  for (const { observer, before } of watched) {
    const result = observer.getCurrentResult();
    assert.ok(result.isRefetching && !result.isPending);
    assert.equal(result.data, before);
  }
  refresh.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cache.isFetching(), 0);
  for (const { observer, updated } of watched) {
    assert.deepEqual(observer.getCurrentResult().data, updated);
  }
}

test("main focus refresh is throttled for four seconds and resumes afterwards", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 10_000;
  t.mock.method(Date, "now", () => now);
  const { createDaemonQueryClient } = await import("../src/data/queries.ts");
  const cache = createDaemonQueryClient();
  const effects = [];
  let refreshes = 0;
  globalThis.window = Object.assign(new EventTarget(), { setTimeout });
  t.after(() => { cache.clear(); delete globalThis.window; });
  const mocks = {
    react: { ...React, useEffect: effect => effects.push(effect) },
    "react/jsx-runtime": createRequire(import.meta.url)("react/jsx-runtime"),
    "@tanstack/react-query": { useQuery: () => ({}), useQueryClient: () => cache },
    "@qbase/core/daemon-protocol": protocol,
    "../data/update-notice": versionFeedback,
    "../data/preferences": { supportsPreferences: () => false, supportsPassiveUpdateCheck: () => false },
    "../store/app-store": { useAppStore: Object.assign(select => select({}), { getState: () => ({ sessionExpired: false, setWatchedVault() {}, recordDaemonEvent() {} }) }) },
    "../platform/module-loader": { startLazyModule() {} },
    "../platform/runtime": { useHostBridge: () => ({}) },
    "../data/useUnregisterVault": { useUnregisterVault: () => ({ allowed: false }) },
    "../data/queries": {
      createDaemonQueryClient,
      invalidateAllOperational: () => { refreshes++; },
      invalidateForDaemonEvent() {},
      invalidateVaultOperational() {},
      prefetchSectionQueries: async () => {},
      qbaseKeys: { vaults: ["vaults"] },
      refreshPreferences() {},
      useDaemonHealthQuery: () => ({}),
      useVaultsQuery: () => ({ data: [], isPending: false }),
      useVaultWriteMutation: () => ({}),
    },
    "../components/ModuleSkeleton": { BootScreen: () => "boot" },
  };
  const { MainWindowSurface } = loadTsx("surfaces/MainWindowSurface.tsx", id => mocks[id] ?? {});
  const client = { isActive: () => true, events: () => {} };
  renderToStaticMarkup(React.createElement(MainWindowSurface, {
    client, routeNav: "overview", routeVaultKey: "", guiUpdate: {}, desktop: true,
  }));
  for (const effect of effects) {
    const cleanup = effect();
    if (cleanup) t.after(cleanup);
  }
  window.dispatchEvent(new Event("focus"));
  t.mock.timers.tick(180);
  assert.equal(refreshes, 1);
  now += 1_000;
  window.dispatchEvent(new Event("focus"));
  t.mock.timers.tick(180);
  assert.equal(refreshes, 1);
  now += 3_001;
  window.dispatchEvent(new Event("focus"));
  t.mock.timers.tick(180);
  assert.equal(refreshes, 2);
});

test("keep-alive tabs place the header inside the default scroll pane or an opt-in viewport", () => {
  const { KeepAliveTabs } = loadTsx("components/KeepAliveTabs.tsx", id =>
    id === "./ModuleSkeleton" ? { ModuleSkeleton } : createRequire(import.meta.url)(id));
  const render = layout => renderToStaticMarkup(React.createElement(KeepAliveTabs, {
    activeKey: "demo",
    header: React.createElement("header", null, "Title"),
    tabs: [{ key: "demo", layout, render: () => "Content" }],
  }));
  assert.match(render(), /class="tab-pane-scroll"><header>Title<\/header>Content/);
  assert.match(render("viewport"), /class="tab-pane-viewport"><header>Title<\/header>Content/);
  assert.match(source("style.css"), /\.tab-pane-viewport\s*\{[^}]*height: 100%;[^}]*overflow: hidden;/);
});

test("first vault waits for list, overview module and data together, bounded at 1800ms", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const list = Promise.withResolvers();
  const chunk = Promise.withResolvers();
  const data = Promise.withResolvers();
  const calls = [];
  const { prepareFirstOverview } = loadTsx("surfaces/MainWindowSurface.tsx", id => ({
    react: React,
    "../platform/module-loader": { loadLazyModule: () => { calls.push("chunk"); return chunk.promise; } },
    "../data/queries": {
      qbaseKeys: { vaults: ["vaults"] },
      prefetchSectionQueries: (_, client, key, section) => { calls.push([key, section]); return data.promise; },
    },
  })[id] ?? {});
  const cache = { refetchQueries: ({ queryKey }) => { calls.push(queryKey); return list.promise; } };
  let ready = false;
  const pending = prepareFirstOverview(cache, {}, "new").then(value => { ready = true; return value; });
  assert.deepEqual(calls, [["vaults"], "chunk", ["new", "overview"]]);
  list.resolve();
  chunk.resolve({ default: "loaded" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ready, false);
  data.resolve();
  assert.equal(await pending, "loaded");
  const blocked = prepareFirstOverview({ refetchQueries: () => new Promise(() => {}) }, {}, "slow");
  t.mock.timers.tick(1800);
  assert.equal(await blocked, undefined);
});

test("settings reserves pills for exceptions and keeps Skill reminders out of About", () => {
  let vaults = ["ready", "missing", "conflict", "unavailable"].map(status => ({ vaultKey: status, name: status, path: `/vaults/${status}`, status }));
  let health = { channel: "beta" };
  const report = { version: "1.0", available: "1.1", channel: "beta", needsUpdate: false, outdatedSkills: ["codex", "agy"] };
  const check = { data: undefined, isError: false };
  let guiVersion = "2.0";
  let hint = {};
  let supportsUpdateAll = false;
  const { default: Settings } = loadTsx("modules/settings/settings.tsx", id => ({
    "@qbase/core/daemon-protocol": protocol,
    "./uninstall": uninstallHelpers,
    react: React,
    "react/jsx-runtime": createRequire(import.meta.url)("react/jsx-runtime"),
    "@tanstack/react-query": { useQueryClient: () => ({ setQueryData() {} }) },
    "../../platform/runtime": { useHostBridge: () => ({ guiVersion, serviceLifecycle: { supported: true, supportsUpdateAll } }) },
    "../../components/Tooltip": { Tooltip: ({children}) => children },
    "../../components/windows/ConfirmDialog": { useConfirmDialog: () => () => {} },
    "../../data/useUnregisterVault": { useUnregisterVault: () => ({ allowed: false }) },
    "../../data/update-notice": versionFeedback,
    "../../data/preferences": { supportsPreferences: () => false, supportsPassiveUpdateCheck: () => false },
    "../../store/app-store": { useAppStore: Object.assign(select => select({ autoCheckUpdates: true }), { getState: () => ({ setAutoCheckUpdates() {} }) }) },
    "../../data/queries": {
      useVaultsQuery: () => ({ data: vaults, isPending: !vaults }),
      useDaemonHealthQuery: () => ({ data: health }),
      useUpdateCheckQuery: () => check,
      useIntegrationsStatusQuery: () => ({ data: undefined }),
    },
    "../../components/ActionLabel": { ActionLabel: ({ idle }) => idle },
    "../../components/CopyTextButton": { CopyTextButton: ({ label }) => label },
    "../../components/ModuleSkeleton": { SkeletonRows, DelayedFallback: ({ children }) => children },
    "../../components/StableCopyLabel": { StableCopyLabel: () => null },
  })[id] ?? {});
  function render(state, desktop = true, scope = "read_write") {
    const html = renderToStaticMarkup(React.createElement(Settings, {
      desktop, client: { scope }, guiUpdate: { state, channel: "beta", ...hint }, active: true, theme: "light",
    }));
    assert.doesNotMatch(html, /就绪|可读写会话|桌面壳|原子替换|偏好设置|自动同步|codex|agy/);
    return html;
  }
  health.daemon_version = "1.0";
  for (const state of ["available", "not_published_on_channel", "unavailable", "up_to_date"]) {
    const initial = render(state);
    assert.match(initial, /版本 1.0[\s\S]*版本 2.0/);
    assert.doesNotMatch(initial, /尚未检查|已是最新|当前版本暂未提供|暂无法检查|立即更新|qbase gui update/);
  }
  guiVersion = undefined;
  assert.match(render("available"), /aria-label="桌面端"[\s\S]*桌面应用/);
  guiVersion = "2.0";
  check.data = report;
  const current = render("not_published_on_channel");
  assert.deepEqual([...current.matchAll(/class="pill">([^<]+)/g)].map(m => m[1]), ["目录不可达", "配置冲突", "暂不可用", "内测版"]);
  assert.doesNotMatch(current, /宿主模式|打开方式|浏览器模式/);
  assert.match(current, /版本 1.0/);
  assert.match(current, /class="pill">内测版/);
  assert.match(current, /class="muted-copy about-footnote"/);
  assert.match(current, /已是最新/);
  assert.match(current, /当前版本暂未提供/);
  assert.equal(current.match(/内测版/g).length, 1);
  for (const [channel, label] of [["stable", "稳定版"], ["canary", "开发版"], ["future", "future"]]) {
    health.channel = channel;
    assert.ok(render("unavailable").includes(`class="pill">${label}</span>`));
  }
  health.channel = "beta";
  assert.ok(current.includes("/vaults/missing") && current.includes("/vaults/conflict"));
  assert.doesNotMatch(current, /status-banner|UI 版本|本地服务版本/);
  assert.match(render("unavailable"), /暂无法检查/);
  report.needsUpdate = true;
  const updates = render("available");
  assert.equal(updates.match(/>立即更新</g).length, 2);
  assert.equal(updates.match(/或使用命令行更新/g).length, 2);
  assert.doesNotMatch(render("up_to_date", false), /立即更新|重启服务|<details/);
  assert.match(updates, /1.0 → 1.1/);
  assert.match(updates, /版本 2.0/);
  assert.doesNotMatch(updates, /更新说明/);
  report.releaseNotes = { summary: "说明" };
  guiVersion = "2.0.0";
  report.gui = { published: true, version: "2.1.0", releaseNotes: report.releaseNotes };
  assert.match(render("up_to_date"), /2.1.0/);
  assert.match(render("up_to_date"), /2\.0\.0 → 2\.1\.0/);
  assert.match(render("up_to_date"), /aria-label="立即更新"/);
  assert.match(render("up_to_date"), /更新说明/);
  supportsUpdateAll = true;
  const unified = render("up_to_date");
  assert.equal(unified.match(/>全部更新</g).length, 1);
  assert.equal(unified.match(/>立即更新</g)?.length ?? 0, 0);
  assert.equal(unified.match(/更新说明/g).length, 2);
  assert.match(unified, /1\.0 → 1\.1/);
  assert.match(unified, /2\.0\.0 → 2\.1\.0/);
  report.gui = { published: true, version: "2.2.0", delivery: "manual", downloadUrl: "https://dl-qbase.zgq.me/installers/beta/win32-x64/qbase-setup-2.2.0.exe", releaseNotes: report.releaseNotes };
  const manualGui = render("up_to_date");
  assert.match(manualGui, /下载新版安装包/);
  assert.match(manualGui, /下载后双击安装包即可覆盖更新，不影响本地知识库。/);
  assert.match(manualGui, /若遇 Windows SmartScreen 拦截，下载时在浏览器选「保留 → 仍然保留」，运行时点「更多信息 → 仍要运行」。/);
  assert.match(manualGui, /无法直接打开下载？/);
  assert.match(manualGui, /复制下载链接/);
  assert.doesNotMatch(manualGui, /全部更新/);
  assert.equal(manualGui.match(/或使用命令行更新/g).length, 1);
  assert.equal(manualGui.match(/aria-label="立即更新"/g).length, 1);
  assert.match(manualGui, /更新说明/);
  report.gui = { published: true, version: "2.1.0", releaseNotes: report.releaseNotes };
  supportsUpdateAll = false;
  assert.equal(render("up_to_date").match(/>立即更新</g).length, 2);
  supportsUpdateAll = true;
  report.needsUpdate = false;
  assert.equal(render("up_to_date").match(/>全部更新</g)?.length ?? 0, 0);
  assert.equal(render("up_to_date").match(/>立即更新</g).length, 1);
  report.needsUpdate = true;
  delete report.gui;
  hint = {};
  assert.equal(render("up_to_date").match(/>全部更新</g)?.length ?? 0, 0);
  assert.equal(render("up_to_date").match(/>立即更新</g).length, 1);
  guiVersion = "2.0";
  hint = { available: "2.1", releaseNotes: report.releaseNotes };
  assert.match(render("available"), /2.0 → 2.1/);
  assert.equal(render("available").match(/更新说明/g).length, 2);
  assert.match(render("up_to_date", false, "read"), /更新说明/);
  delete report.releaseNotes;
  hint = {};
  assert.doesNotMatch(current, /Skill|应用接入/);
  assert.doesNotMatch(updates, /Skill|应用接入/);
  assert.doesNotMatch(current + updates, /一键更新/);
  check.isError = true;
  assert.doesNotMatch(render("available"), /Skill|1.0 → 1.1/);
  check.isError = false;
  report.outdatedSkills = [];
  vaults = [];
  const browser = render("up_to_date", false, "read");
  assert.match(browser, /暂无正在跟踪的知识库/);
  assert.match(browser, /本地服务<\/h2><span class="pill">只读<\/span>/);
  assert.match(browser, /<dt>运行状态<\/dt>/);
  assert.doesNotMatch(browser, /<dt>服务进程<\/dt>/);
  assert.match(browser, /<dt>打开方式<\/dt><dd>浏览器<\/dd>/);
  assert.doesNotMatch(browser, /宿主模式|浏览器模式/);
  assert.match(render("up_to_date", false), /<dt>打开方式<\/dt><dd>浏览器<\/dd>/);
  assert.doesNotMatch(browser, /Skill/);
  health = vaults = undefined;
  const pending = render("up_to_date");
  assert.match(pending, /skeleton-stack skeleton-vaults/);
  assert.match(pending, /skeleton-stack skeleton-health/);
  assert.doesNotMatch(pending, /暂无正在跟踪|正在读取服务信息/);
  const surface = source("surfaces/SettingsWindowSurface.tsx");
  assert.match(surface, /<h1>设置<\/h1>[\s\S]*<Suspense[\s\S]*<SettingsModule\s+showHeader=\{false\}/);
  assert.doesNotMatch(surface, /浏览器工作台 · 设置/);
});

test("settings serializes same-render mutations and restart never queries /v1/update/check", async () => {
  const calls = [];
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const dialogs = [];
  const host = {
    serviceLifecycle: { supported: true, async run(action) { calls.push(action); return { supported: true }; } },
    autostart: { async setEnabled() { calls.push("autostart"); await waiting; return { enabled: true }; } },
    cliLauncher: { async ensure() { calls.push("cli"); return { supported: false }; } },
  };
  const { default: Settings } = loadTsx("modules/settings/settings.tsx", id => ({
    "@qbase/core/daemon-protocol": protocol,
    "./uninstall": uninstallHelpers,
    react: {
      useRef: current => ({ current }), useEffect() {},
      useState: v => [v === null ? { supported: true, enabled: false } : v?.supported === false ?
        { supported: true, state: "disabled" } : v, () => {}],
    },
    "react/jsx-runtime": createRequire(import.meta.url)("react/jsx-runtime"),
    "@tanstack/react-query": { useQueryClient: () => ({ setQueryData() {} }) },
    "../../platform/runtime": { useHostBridge: () => host },
    "../../data/update-notice": versionFeedback,
    "../../data/preferences": { supportsPreferences: () => false, supportsPassiveUpdateCheck: () => false },
    "../../store/app-store": { useAppStore: Object.assign(select => select({ autoCheckUpdates: true }), { getState: () => ({ setAutoCheckUpdates() {} }) }) },
    "../../components/windows/ConfirmDialog": {
      useConfirmDialog: () => options => {
        dialogs.push(options);
        return { result: Promise.resolve(true) };
      },
    },
    "../../components/Toaster": { toast: { success() {} } },
    "../../components/Tooltip": { Tooltip: "span" },
    "../../components/StableCopyLabel": { StableCopyLabel: "span" },
    "../../data/useUnregisterVault": { useUnregisterVault: () => ({ allowed: false }) },
    "../../data/queries": {
      useVaultsQuery: () => ({ data: [] }),
      useDaemonHealthQuery: () => ({ data: {}, refetch: () => calls.push("health") }),
      useUpdateCheckQuery: () => ({
        data: { needsUpdate: true, outdatedSkills: [] }, refetch: () => calls.push("/v1/update/check"),
      }),
      useIntegrationsStatusQuery: () => ({ data: undefined, refetch: () => calls.push("integrations") }),
    },
  })[id] ?? {});
  const tree = Settings({ active: true, desktop: true, client: { isActive: () => true }, guiUpdate: {} });
  const buttons = new Map();
  function visit(node) {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node?.props) return;
    if (node.type === "button") buttons.set(node.props["aria-label"] ?? node.props.children, node.props.onClick);
    visit(node.props.children);
  }
  visit(tree);
  const click = label => buttons.get(label)();
  click("开机自动启动");
  for (const label of ["补齐命令行入口", "重启服务", "修复服务", "卸载服务…", "立即更新"]) click(label);
  assert.deepEqual(calls, ["autostart"]);
  // Actions serialized behind the in-flight one never reach their confirmation dialog.
  assert.deepEqual(dialogs, []);
  release();
  await new Promise(setImmediate);
  click("重启服务");
  await new Promise(setImmediate);
  assert.deepEqual(calls, ["autostart", "restart", "health"]);
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].title, "重启本地服务？");
  assert.equal(dialogs[0].confirmLabel, "重启本地服务");
  assert.equal(dialogs[0].destructive, false);
  assert.equal(dialogs[0].size, "sm");
  assert.match(dialogs[0].description, /将短暂关闭所有已打开的窗口并重新启动本地服务/);
  click("立即更新");
  await new Promise(setImmediate);
  assert.deepEqual(calls.slice(3), ["update_core", "health", "/v1/update/check"]);
});

test("settings rechecks updates after core and GUI failure recovery results", async () => {
  for (const [serviceResult, delivery] of [
    ["update_core", "legacy"], ["update_all_gui_failed", "legacy"],
    ["update_all_gui_failed", "main"], ["update_all_gui_target_missing", "settings"],
  ]) {
    const messages = [];
    let requests = 0;
    const client = {
      scope: "read_write", isActive: () => true,
      initialHealth: { capabilities: delivery === "legacy" ? [] : ["update.version_notice"] },
      async versionNotice() {
        requests++;
        return delivery === "main" ? { serviceNoticeDelivered: true, notice: null }
          : { notice: { scope: "service", kind: "upgraded", serviceVersion: "2.0.0" } };
      },
    };
    let refetches = 0;
    const host = {
      cliLauncher: { supported: false }, autostart: { supported: false },
      serviceLifecycle: { supported: true, result: serviceResult },
    };
    const { default: Settings } = loadTsx("modules/settings/settings.tsx", id => ({
      "@qbase/core/daemon-protocol": protocol,
      "./uninstall": uninstallHelpers,
      react: {
        useRef: current => ({ current }), useEffect: effect => effect(),
        useState: value => [value, () => {}],
      },
      "react/jsx-runtime": createRequire(import.meta.url)("react/jsx-runtime"),
      "@tanstack/react-query": { useQueryClient: () => ({ setQueryData() {} }) },
      "../../platform/runtime": { useHostBridge: () => host },
      "../../data/update-notice": versionFeedback,
      "../../data/preferences": { supportsPreferences: () => false, supportsPassiveUpdateCheck: () => false },
      "../../store/app-store": { useAppStore: Object.assign(select => select({ autoCheckUpdates: true }), { getState: () => ({ setAutoCheckUpdates() {} }) }) },
      "../../components/windows/ConfirmDialog": { useConfirmDialog: () => () => ({ result: Promise.resolve(false) }) },
      "../../components/Toaster": { toast: { success: text => messages.push(text), error: text => messages.push(text) } },
      "../../components/Tooltip": { Tooltip: "span" },
      "../../components/ActionLabel": { ActionLabel: ({ idle }) => idle },
      "../../components/StableCopyLabel": { StableCopyLabel: "span" },
      "../../data/useUnregisterVault": { useUnregisterVault: () => ({ allowed: false }) },
      "../../data/queries": {
        useVaultsQuery: () => ({ data: [] }), useDaemonHealthQuery: () => ({ data: {} }),
        useUpdateCheckQuery: () => ({ data: undefined, refetch: () => { refetches++; } }),
        useIntegrationsStatusQuery: () => ({ data: undefined }),
      },
    })[id] ?? {});
    Settings({ active: true, desktop: true, client, guiUpdate: {} });
    await new Promise(setImmediate);
    assert.equal(requests, delivery === "legacy" ? 0 : 1);
    if (delivery === "settings") {
      assert.equal(messages.length, 2);
      assert.equal(messages[0], "本地服务已更新至 2.0.0");
      assert.match(messages[1], /^未在「应用程序」目录找到 qbase。.*再试。$/);
    } else if (delivery === "main") assert.deepEqual(messages, ["桌面端更新失败，请稍后重试。"]);
    else if (serviceResult === "update_core") assert.deepEqual(messages, ["本地服务已更新"]);
    else assert.deepEqual(messages, ["本地服务已更新。桌面端更新失败，请稍后重试。"]);
    assert.equal(refetches, 1, `${serviceResult} should trigger one automatic check`);
  }
});

test("settings about anchor scrolls, highlights, and checks once; invalid anchors are ignored", async () => {
  const scrollCalls = [];
  let highlights = 0;
  let refetches = 0;
  let finishRefetch;
  globalThis.window = { addEventListener() {}, removeEventListener() {}, setTimeout() {} };
  globalThis.document = { getElementById() { return { scrollIntoView(opts) { scrollCalls.push(opts); } }; } };
  globalThis.location = { href: "http://localhost/#/settings?section=about", hash: "#/settings?section=about" };
  globalThis.history = { replaceState() {} };
  globalThis.requestAnimationFrame = callback => callback();
  globalThis.matchMedia = () => ({ matches: false });
  const host = { cliLauncher: { supported: false }, autostart: { supported: false }, serviceLifecycle: { supported: false } };
  const { default: Settings } = loadTsx("modules/settings/settings.tsx", id => ({
    "@qbase/core/daemon-protocol": protocol,
    "./uninstall": uninstallHelpers,
    react: { useRef: current => ({ current }), useEffect: effect => effect(), useState: value => [value, next => { if (next) highlights++; }] },
    "react/jsx-runtime": createRequire(import.meta.url)("react/jsx-runtime"),
    "@tanstack/react-query": { useQueryClient: () => ({ setQueryData() {} }) },
    "../../platform/runtime": { useHostBridge: () => host },
    "../../data/update-notice": versionFeedback,
    "../../data/preferences": { supportsPreferences: () => false, supportsPassiveUpdateCheck: () => false },
    "../../store/app-store": { useAppStore: Object.assign(select => select({ autoCheckUpdates: true }), { getState: () => ({ setAutoCheckUpdates() {} }) }) },
    "../../components/windows/ConfirmDialog": { useConfirmDialog: () => () => ({ result: Promise.resolve(false) }) },
    "../../components/Toaster": { toast: { success() { assert.fail("anchor checks must stay silent"); }, error() {} } },
    "../../components/Tooltip": { Tooltip: "span" },
    "../../components/ActionLabel": { ActionLabel: ({ idle }) => idle },
    "../../components/StableCopyLabel": { StableCopyLabel: "span" },
    "../../data/useUnregisterVault": { useUnregisterVault: () => ({ allowed: false }) },
    "../../data/queries": {
      useVaultsQuery: () => ({ data: [] }), useDaemonHealthQuery: () => ({ data: {} }),
      useUpdateCheckQuery: () => ({
        data: undefined,
        isFetching: false,
        refetch: () => {
          refetches++;
          return new Promise(resolve => { finishRefetch = resolve; });
        },
      }),
      useIntegrationsStatusQuery: () => ({ data: undefined }),
    },
  })[id] ?? {});
  const client = { isActive: () => true, scope: "read" };
  Settings({ active: true, desktop: false, client, guiUpdate: {}, sectionRequest: { section: "about", nonce: 1 } });
  assert.equal(scrollCalls.length, 0);
  assert.equal(highlights, 0);
  assert.equal(refetches, 1);
  finishRefetch({ isSuccess: true, data: { needsUpdate: false } });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(scrollCalls.length, 1);
  assert.equal(scrollCalls[0]?.block, "end");
  assert.equal(highlights, 1);
  scrollCalls.length = 0;
  refetches = 0;
  Settings({ active: true, desktop: false, client, guiUpdate: {}, sectionRequest: { section: "settings", nonce: 2 } });
  assert.equal(scrollCalls.length, 0);
  assert.equal(refetches, 0);
  delete globalThis.window;
  delete globalThis.document;
  delete globalThis.location;
  delete globalThis.history;
  delete globalThis.requestAnimationFrame;
  delete globalThis.matchMedia;
});

test("release notes render as text and only official links reach the dialog footer", () => {
  const require = createRequire(import.meta.url);
  const { ReleaseNotesDialog } = loadTsx("modules/settings/ReleaseNotesDialog.tsx", id =>
    id === "../../components/Dialog" ? {
      Dialog: ({ children }) => children, DialogHeader: "header", DialogBody: "main", DialogFooter: "footer",
    } : require(id));
  const render = notes => renderToStaticMarkup(React.createElement(ReleaseNotesDialog, {
    title: "本地服务更新说明", description: "新版 2.0 · 内测版", notes,
  }));
  const html = render({ summary: "<script>bad</script>", items: ["<img>"], url: "https://github.com/other/repo" });
  assert.match(html, /&lt;script&gt;bad/);
  assert.match(html, /<li>&lt;img&gt;<\/li>/);
  assert.doesNotMatch(html, /<a |<script|<img/);
  const onlyLink = render({ url: "https://qbase.zgq.me/changelog.md" });
  assert.match(onlyLink, /可前往完整更新日志/);
  assert.match(onlyLink, /target="_blank" rel="noopener noreferrer"/);
});
