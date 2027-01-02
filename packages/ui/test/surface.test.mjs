import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { initializeHostSession, createHostSession, parseSettingsSection } from "../src/platform/host/host-session.ts";
import { createProductionHost } from "../src/platform/host/production-host.ts";

const uiRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("browser mode strips one-time ticket while preserving settings surface hash", async (t) => {
  let replacedUrl = "";
  const listeners = new Map();
  globalThis.window = {
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type) {
      listeners.delete(type);
    },
  };
  globalThis.location = {
    hash: "#ticket=" + "b".repeat(64) + "&surface=settings",
    origin: "http://127.0.0.1:4321",
  };
  globalThis.history = {
    replaceState(_state, _title, url) {
      replacedUrl = String(url);
    },
  };
  t.after(() => {
    delete globalThis.window;
    delete globalThis.location;
    delete globalThis.history;
  });

  const { presentation, subscribeBrowserSurface } = createHostSession();
  const mod = createProductionHost(presentation);
  assert.equal(mod.desktop, false);
  assert.equal(mod.initialSurface, "settings");
  assert.equal(replacedUrl, "#/settings");

  let observed = "";
  const unsub = subscribeBrowserSurface((surface) => {
    observed = surface;
  });
  mod.openSurface("main");
  assert.equal(globalThis.location.hash, "");
  listeners.get("hashchange")?.();
  assert.equal(observed, "main");

  mod.openSurface("settings");
  assert.equal(globalThis.location.hash, "#/settings");
  listeners.get("hashchange")?.();
  assert.equal(observed, "settings");
  mod.openSurface("settings", { section: "cli" });
  assert.equal(globalThis.location.hash, "#/settings?section=cli");
  assert.equal(parseSettingsSection("about"), "about");
  assert.equal(parseSettingsSection("settings"), undefined);
  unsub();
});

test("settings anchors connect the update CTA, integration CTA, and update refresh", () => {
  const main = readFileSync(resolve(uiRoot, "src/surfaces/MainWindowSurface.tsx"), "utf8");
  const integrations = readFileSync(resolve(uiRoot, "src/modules/integrations/integrations.tsx"), "utf8");
  const settings = readFileSync(resolve(uiRoot, "src/modules/settings/settings.tsx"), "utf8");
  assert.match(main, /update-hint update-hint-btn[^>]*onClick=\{\(\) => noticeTarget === "integrations"\s*\? onNavigate\([^)]+, "integrations"\)\s*: onOpenSettings\("about"\)\}/);
  assert.match(integrations, /openSurface\("settings", \{ section: "about" \}\)/);
  assert.match(integrations, /openSurface\("settings", \{ section: "cli" \}\)/);
  assert.match(settings, /id="settings-cli"/);
  assert.match(settings, /id="settings-about"/);
  const settingsSurface = readFileSync(resolve(uiRoot, "src/surfaces/SettingsWindowSurface.tsx"), "utf8");
  assert.match(settingsSurface, /host\.subscribeSettingsSection/);
  assert.match(settingsSurface, /sectionRequest=\{requestedSection\}/);
  assert.match(settings, /selected === "about"[\s\S]*?updateCheck\.refetch\(\)/);
});

test("settings surface retains section events before its lazy module mounts", () => {
  const surface = readFileSync(resolve(uiRoot, "src/surfaces/SettingsWindowSurface.tsx"), "utf8");
  const settings = readFileSync(resolve(uiRoot, "src/modules/settings/settings.tsx"), "utf8");
  assert.match(surface, /host\.subscribeSettingsSection\?\.\(/);
  assert.match(surface, /setRequestedSection\(\{ section: value, nonce: \+\+sectionNonce\.current \}\)/);
  assert.match(surface, /sectionRequest=\{requestedSection\}/);
  assert.doesNotMatch(surface, /window as any|postMessage|__qbasePendingSettingsSection|qbase:settings-section/);
  assert.match(settings, /sectionRequest\.nonce === handledSectionNonce\.current/);
  assert.match(settings, /focusSettingsSection\(sectionRequest\.section\)/);
});

test("a retained CLI request wins over an initial About prop under StrictMode effects", t => {
  const surfaceSource = readFileSync(resolve(uiRoot, "src/surfaces/SettingsWindowSurface.tsx"), "utf8");
  const { outputText } = ts.transpileModule(surfaceSource, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext },
  });
  const consumed = [];
  const eventListeners = new Map();
  const fakeWindow = {
    parent: null,
    location: { origin: "http://localhost" },
    addEventListener(type, listener) { eventListeners.set(type, listener); },
    removeEventListener(type) { eventListeners.delete(type); },
  };
  fakeWindow.parent = fakeWindow;
  fakeWindow.__qbasePendingSettingsSection = "cli";
  globalThis.window = fakeWindow;
  t.after(() => { delete globalThis.window; });
  const host = createProductionHost({ desktop: true, initialSurface: "settings", hostCapabilities: {} });
  const cleanups = [];
  const react = {
    Suspense: "suspense",
    lazy: () => function LazySettings() {},
    useRef: current => ({ current }),
    useState: initial => [initial, request => consumed.push(request)],
    useEffect: effect => { effect()?.(); cleanups.push(effect()); },
  };
  const mocks = {
    "../data/preferences": { supportsPreferences: () => false },
    "../components/ModuleSkeleton": { ModuleSkeleton: "skeleton" },
    "@tanstack/react-query": { useQueryClient: () => ({ invalidateQueries: async () => {} }) },
    "../data/queries": { prefetchSectionQueries() {}, qbaseKeys: { vaults: [] }, refreshPreferences() {} },
    "../platform/module-loader": { loadLazyModule: async () => ({}), startLazyModule() {} },
    react,
    "../client": {},
    "@qbase/core/daemon-protocol": {},
    "../platform/runtime": { useHostBridge: () => host },
    "../components/CopyCommandButton": { CopyCommandButton: "copy" },
    "../store/app-store": { useAppStore: selector => selector({ sessionExpired: false }) },
    "react/jsx-runtime": createRequire(import.meta.url)("react/jsx-runtime"),
  };
  const exports = {};
  new Function("require", "exports", outputText)(id => mocks[id] ?? {}, exports);
  exports.SettingsWindowSurface({
    client: { isActive: () => true, events: async () => {} },
    theme: "system",
    onThemeChange() {},
    guiUpdate: { state: "unavailable" },
    section: "about",
    desktop: true,
    expiredMessage: "expired",
  });
  assert.deepEqual(consumed, [{ section: "cli", nonce: 1 }]);
  assert.equal(fakeWindow.__qbasePendingSettingsSection, undefined);
  assert.equal(eventListeners.has("qbase:settings-section"), true);
  for (const section of ["invalid", "about", "cli", "cli"]) {
    fakeWindow.__qbasePendingSettingsSection = section;
    eventListeners.get("qbase:settings-section")(new CustomEvent("qbase:settings-section", { detail: { section } }));
    assert.equal("__qbasePendingSettingsSection" in fakeWindow, false);
  }
  assert.deepEqual(consumed, [
    { section: "cli", nonce: 1 }, { section: "about", nonce: 2 },
    { section: "cli", nonce: 3 }, { section: "cli", nonce: 4 },
  ]);
  for (const cleanup of cleanups) cleanup?.();
  assert.equal(eventListeners.has("qbase:settings-section"), false);
});

test("browser mode preserves hash route path when no one-time ticket is present", async (t) => {
  let replacedUrl = "";
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.location = {
    hash: "#/v/vault-demo/versions",
    origin: "http://127.0.0.1:4321",
  };
  globalThis.history = {
    replaceState(_state, _title, url) {
      replacedUrl = String(url);
    },
  };
  t.after(() => {
    delete globalThis.window;
    delete globalThis.location;
    delete globalThis.history;
  });

  const mod = createProductionHost(createHostSession().presentation);
  assert.equal(mod.desktop, false);
  assert.equal(mod.initialSurface, "main");
  assert.equal(replacedUrl, "#/v/vault-demo/versions");
});

test("desktop settings anchors fall back when an older shell lacks the capability", async (t) => {
  let opened = "";
  globalThis.window = { qbaseSession: { token: "old-shell", scope: "read", surface: "main" }, open(url) { opened = String(url); } };
  globalThis.location = { hash: "", origin: "http://127.0.0.1:4321" };
  globalThis.history = { replaceState() {} };
  t.after(() => { delete globalThis.window; delete globalThis.location; delete globalThis.history; });
  const mod = createProductionHost(createHostSession().presentation);
  mod.openSurface("settings", { section: "about" });
  assert.equal(opened, "http://127.0.0.1:4321/#surface=settings");
});

test("desktop settings anchors use the advertised whitelist capability", async (t) => {
  let opened = "";
  globalThis.window = { qbaseSession: { token: "new-shell", scope: "read", surface: "main", host_capabilities: { settings_section_anchor: true } }, open(url) { opened = String(url); } };
  globalThis.location = { hash: "", origin: "http://127.0.0.1:4321" };
  globalThis.history = { replaceState() {} };
  t.after(() => { delete globalThis.window; delete globalThis.location; delete globalThis.history; });
  const mod = createProductionHost(createHostSession().presentation);
  mod.openSurface("settings", { section: "cli" });
  assert.equal(opened, "http://127.0.0.1:4321/#surface=settings&section=cli");
});

test("scroll containers stay flush with pane boundaries without shell padding", () => {
  const html = readFileSync(resolve(uiRoot, "index.html"), "utf8");
  const css = readFileSync(resolve(uiRoot, "src/style.css"), "utf8");
  const settingsTsx = readFileSync(resolve(uiRoot, "src/surfaces/SettingsWindowSurface.tsx"), "utf8");

  assert.doesNotMatch(html, /<aside\b|正在读取本地仓库|class="ghost"/);
  assert.match(html, /class="boot-shell"/);
  assert.match(html, /viewBox="3 5\.5 18 14"/);
  assert.doesNotMatch(html, /boot-shell-bar/);
  assert.match(html, /opacity:0;animation:[^}]*200ms/);
  assert.match(html, /\.boot-shell-brand\{[^}]*animation:boot-shell-breathe 1\.8s ease-in-out 380ms infinite alternate/);
  assert.match(html, /@keyframes boot-shell-breathe\{to\{opacity:\.58\}\}/);
  assert.match(html, /prefers-reduced-motion:reduce[^}]*\.boot-shell\{animation-duration:0s;animation-delay:200ms\}\.boot-shell-brand\{animation:none\}/s);
  const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)];
  assert.equal(scriptTags.filter(([, attributes, body]) => !/(?:^|\s)src\s*=/i.test(attributes) || body.trim()).length, 0);
  assert.ok(scriptTags.length > 0);
  for (const [, attributes, body] of scriptTags) {
    assert.match(attributes, /(?:^|\s)src\s*=/i);
    assert.equal(body.trim(), "");
  }
  assert.match(html, /color-scheme:light dark/);
  assert.match(html, /background:#f5f7fa/);
  assert.match(html, /background:#101419/);

  // Every scroll container / host boundary must remain edge-to-edge (padding: 0); inner content owns padding.
  for (const selector of [".sidebar", ".content-scroll", ".content-region", ".keep-alive-host", ".tab-pane-scroll"]) {
    const escaped = selector.replace(".", "\\.");
    const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
    assert.ok(match, `Expected CSS rule for ${selector}`);
    assert.match(match[1], /\bpadding:\s*0\s*;/, `${selector} must keep padding: 0 so scrollbars hug pane edges`);
  }

  // Settings window scrollport must remain full-width while centering inner content wrapper.
  assert.doesNotMatch(settingsTsx, /className="[^"]*content-scroll[^"]*settings-content/);
  assert.match(settingsTsx, /<main className="content-scroll">[\s\S]*<div className="settings-content">/);
});

test("platform scrollbars stay narrow off macOS and preserve native macOS behavior", () => {
  const css = readFileSync(resolve(uiRoot, "src/style.css"), "utf8");
  assert.match(css, /--scrollbar-thumb:/);
  assert.match(css, /--scrollbar-thumb-hover:/);
  assert.match(css, /@media \(prefers-contrast: more\)/);
  assert.match(css, /:root\[data-platform="windows"\][\s\S]*::-webkit-scrollbar/);
  assert.match(css, /:root\[data-platform="other"\][\s\S]*::-webkit-scrollbar/);
  assert.match(css, /::-webkit-scrollbar-button\s*\{\s*display:\s*none/);
  assert.match(css, /::-webkit-scrollbar-track[\s\S]*background:\s*transparent/);
  assert.match(css, /::-webkit-scrollbar-thumb\s*\{[^}]*border-radius:\s*999px;[^}]*border:\s*4px solid transparent;[^}]*background-clip:\s*content-box/s);
  assert.match(css, /::-webkit-scrollbar-thumb:hover\s*\{[^}]*background-color:\s*var\(--scrollbar-thumb-hover\);[^}]*border:\s*3px solid transparent;/s);
  assert.match(css, /width:\s*12px;\s*height:\s*12px;/);
  assert.match(css, /@supports not selector\(::-webkit-scrollbar\)[\s\S]*scrollbar-width:\s*thin;[\s\S]*scrollbar-color:\s*var\(--scrollbar-thumb\) transparent/);
  assert.doesNotMatch(css, /data-platform="mac"[^{}]*::-webkit-scrollbar/);
  assert.doesNotMatch(css, /scrollbar-(?:color|width)[^;]*transition|transition[^;]*scrollbar-(?:color|width)/);
  const welcome = css.match(/\.welcome-shell\s*\{([^}]*)\}/)?.[1];
  assert.ok(welcome);
  assert.match(welcome, /scrollbar-gutter:\s*stable both-edges;/);
  assert.doesNotMatch(css, /:root\[data-platform="(?:windows|other)"\]\s*\*\s*\{[^}]*scrollbar-gutter:\s*auto;/s);
  for (const selector of [".sidebar", ".content-scroll", ".content-region", ".keep-alive-host", ".tab-pane-scroll", ".welcome-shell"]) {
    const escaped = selector.replace(".", "\\.");
    const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
    assert.ok(match, `Expected CSS rule for ${selector}`);
    assert.match(match[1], /\bpadding:\s*0\s*;/, `${selector} must keep padding: 0`);
  }
});

test("settings surface preloads its lazy module while connect starts", () => {
  const main = readFileSync(resolve(uiRoot, "src/main.tsx"), "utf8");
  assert.match(main, /else if \(host\.initialSurface === "settings"\)\s*\{\s*startLazyModule\(loadSettingsModule\);/);
  assert.match(main, /import \{ loadSettingsModule \} from "\.\/surfaces\/SettingsWindowSurface"/);
});

test("AppRoot synchronizes platform marker for production and preview surfaces", () => {
  const appRoot = readFileSync(resolve(uiRoot, "src/AppRoot.tsx"), "utf8");
  const preview = readFileSync(resolve(uiRoot, "preview/shell/PreviewApp.tsx"), "utf8");
  assert.match(appRoot, /runtime\?\.host\.platform \?\? detectHostPlatform\(\)/);
  assert.match(appRoot, /dataset\.platform = hostPlatform === "macos"\s*\? "mac"\s*:\s*hostPlatform === "windows" \? "windows" : "other"/);
  assert.match(preview, /host: previewHost\.host/);
  assert.match(preview, /\[client, previewHost\]/);
});

test("brand mark uses tight-cropped staggered bedrock SVG and C2 color tokens", () => {
  const html = readFileSync(resolve(uiRoot, "index.html"), "utf8");
  const css = readFileSync(resolve(uiRoot, "src/style.css"), "utf8");
  const mainTsx = readFileSync(resolve(uiRoot, "src/surfaces/MainWindowSurface.tsx"), "utf8");

  assert.match(html, /viewBox="3 5\.5 18 14"/);
  assert.match(mainTsx, /<Brand \/>/);
  const brand = readFileSync(resolve(uiRoot, "src/components/Brand.tsx"), "utf8");
  assert.match(brand, /viewBox="3 5\.5 18 14"/);
  assert.doesNotMatch(html, /aside strong:before/);
  assert.match(css, /--bg:\s*#f5f7fa;/i);
  assert.match(css, /--bg:\s*#101419;/i);
  assert.match(css, /--primary:\s*#1f6e82;/i);
  assert.match(css, /--primary:\s*#64b6ca;/i);
});

test("base button hover is zero-specificity (:where) and primary buttons / switches preserve high-contrast hover states", () => {
  const css = readFileSync(resolve(uiRoot, "src/style.css"), "utf8");

  assert.doesNotMatch(css, /^button:hover:enabled\s*\{/m, "Bare button:hover:enabled must not outrank component classes");
  assert.match(css, /:where\(button\)\s*\{/);
  assert.match(css, /:where\(button:hover:enabled\)\s*\{/);
  assert.match(
    css,
    /\.btn-primary:hover:enabled\s*\{[^}]*background:\s*var\(--primary-hover\);[^}]*color:\s*var\(--primary-foreground\);/s,
  );
  assert.match(
    css,
    /\.primary:hover:enabled\s*\{[^}]*background:\s*var\(--primary-hover\);[^}]*color:\s*var\(--primary-foreground\);/s,
  );
  assert.match(
    css,
    /\.switch-btn\.checked:hover:enabled,\s*\.switch-btn\[aria-checked="true"\]:hover:enabled\s*\{[^}]*background:\s*var\(--primary-hover\);/s,
  );
});

test("drawer controls override shared button display rules only at the narrow breakpoint", () => {
  const css = readFileSync(resolve(uiRoot, "src/style.css"), "utf8");
  const surface = readFileSync(resolve(uiRoot, "src/surfaces/MainWindowSurface.tsx"), "utf8");
  const [desktop, narrow] = css.split("@media (max-width: 720px)");
  assert.ok(narrow);
  for (const classes of ["drawer-toggle mini-btn", "drawer-close icon-btn"]) {
    assert.ok(surface.includes(`className="${classes}"`));
    // Two classes outrank a later single-class display declaration.
    const selector = "\\." + classes.replace(" ", "\\.");
    assert.match(desktop, new RegExp(selector + "[^{}]*\\{[^}]*display:\\s*none;"));
    assert.match(narrow, new RegExp(selector + "[^{}]*\\{[^}]*display:\\s*inline-flex;"));
  }
});

test("workspace header shares the cards' column without a fixed strip or a Windows spacer", () => {
  const css = readFileSync(resolve(uiRoot, "src/style.css"), "utf8");
  const html = readFileSync(resolve(uiRoot, "index.html"), "utf8");
  assert.match(css, /\.page-header,\s*\.module-stack\s*\{[^}]*max-width:[^}]*padding-inline:/);
  const header = css.match(/\.page-header\s*\{([^}]*)\}/)[1];
  assert.match(header, /flex-wrap:\s*wrap/);
  assert.doesNotMatch(header, /height:|border|background/);
  assert.doesNotMatch(html, /class="topbar"/);
  assert.doesNotMatch(css, /\.sidebar-switcher-slot\s*\{[^}]*height:/);
  assert.match(css, /\.sidebar-switcher-slot \.vault-switcher\s*\{\s*width:\s*100%/);
  const narrow = css.split("@media (max-width: 720px)")[1];
  assert.match(narrow, /\.brand-row-drawer-only\s*\{[^}]*display:\s*flex/);
  assert.match(narrow, /\.sidebar\s*\{[^}]*visibility:\s*hidden/);
  assert.match(narrow, /\.sidebar\.open\s*\{[^}]*visibility:\s*visible/);
});

test("desktop titlebar seams align across main, welcome, and settings surfaces", () => {
  const css = readFileSync(resolve(uiRoot, "src/style.css"), "utf8");
  const main = readFileSync(resolve(uiRoot, "src/surfaces/MainWindowSurface.tsx"), "utf8");
  const settings = readFileSync(resolve(uiRoot, "src/surfaces/SettingsWindowSurface.tsx"), "utf8");
  assert.match(main, /const hideSidebarBrand = host\.desktop && host\.platform === "windows";/);
  assert.match(main, /host\.desktop \? "desk desk-desktop" : "desk"/);
  assert.match(main, /host\.desktop \? "welcome-shell surface-desktop" : "welcome-shell"/);
  assert.match(settings, /desktop \? "settings-shell surface-desktop" : "settings-shell"/);
  assert.match(css, /\.desk\.desk-desktop\s*\{[^}]*border-top:\s*1px solid var\(--line\);/);
  assert.match(css, /\.workspace-pane\s*\{[^}]*height:\s*100%;[^}]*min-height:\s*0;/);
  assert.match(css, /\.settings-shell\s*\{[^}]*height:\s*100vh;/);
  assert.match(css, /:root\[data-platform="windows"\] \.settings-shell\.surface-desktop,\s*:root\[data-platform="windows"\] \.welcome-shell\.surface-desktop\s*\{[^}]*border-top:\s*1px solid var\(--line\);/);
  assert.doesNotMatch(css, /:root\[data-platform="macos"\] \.settings-shell\.surface-desktop[^{}]*\{[^}]*border-top:/);
  assert.doesNotMatch(css, /:root\[data-platform="macos"\] \.welcome-shell\.surface-desktop[^{}]*\{[^}]*border-top:/);
  assert.match(css.split("@media (max-width: 720px)")[1], /\.desk\.desk-desktop \.sidebar\s*\{[^}]*top:\s*1px;/);
  assert.match(css, /:root\[data-platform="windows"\] \.desk\.desk-desktop \.sidebar-inner\s*\{[^}]*padding-top:\s*17px;/);
});

for (const [scenario, hash, normalized] of [
  ["desktop", "#surface=settings", "/"],
  ["browser ticket", "#ticket=once&surface=settings&section=about", "#/settings?section=about"],
  ["settings anchor", "#/settings?section=about", "#/settings?section=about"],
  ["vault route", "#/v/vault-demo/versions", "#/v/vault-demo/versions"],
  ["nested ticket", "#/v/x/versions?ticket=once", "#/v/x/versions"],
  ["mixed query", "#/v/x/versions?x=1&ticket=a&ticket=b", "#/v/x/versions?x=1"],
  ["encoded key", "#/v/x/versions?%74icket=once&q=a%20b&surface=settings", "#/v/x/versions?q=a%20b&surface=settings"],
  ["untouched", "#/vaults/a/b?q=a%20b", "#/vaults/a/b?q=a%20b"],
  ["replace failure", "#ticket=once", null],
]) {
  test("main consumes credentials synchronously before router creation: " + scenario, t => {
    const grant = { token: "a".repeat(64), scope: "read", surface: "settings", settings_section: "about" };
    const desktop = scenario === "desktop";
    const calls = [];
    globalThis.window = desktop ? { qbaseSession: grant } : {};
    globalThis.location = { hash };
    globalThis.history = {
      replaceState(_state, _title, url) {
        calls.push("replace");
        if (normalized === null) throw new DOMException("blocked", "SecurityError");
        location.hash = url === "/" ? "" : url;
      },
    };
    globalThis.document = { getElementById() {} };
    t.after(() => {
      for (const key of ["window", "document", "location", "history"]) delete globalThis[key];
    });
    const modules = {
      "./platform/host/host-session": { initializeHostSession },
      "./router": { createAppRouter() {
        calls.push("router");
        assert.equal("qbaseSession" in window, false);
        assert.equal(location.hash || "/", normalized);
        return { history: { location: { pathname: location.hash.slice(1) } } };
      } },
      "./platform/host/production-host": { createProductionHost(presentation) {
        calls.push("host");
        const host = createProductionHost(presentation);
        assert.equal(host.desktop, desktop);
        if (desktop || normalized.startsWith("#/settings")) assert.equal(host.initialSettingsSection, "about");
        else assert.equal(host.initialSurface, "main");
        assert.equal("takeCredentials" in host, false);
        assert.doesNotMatch(JSON.stringify(host), /once|a{64}/);
        return host;
      } },
      "./client": { connect(connection) {
        calls.push("connect");
        const credentials = connection.takeCredentials();
        assert.equal(credentials.grant?.token, desktop ? grant.token : undefined);
        assert.equal(credentials.ticket, scenario === "browser ticket" ? "once" : null);
        assert.deepEqual(connection.takeCredentials(), { grant: undefined, ticket: null });
        return Promise.resolve({ isActive: () => false });
      } },
      "./data/queries": { createDaemonQueryClient() {} },
      "./platform/module-loader": { startLazyModule() {} },
      "./surfaces/MainWindowSurface": { isNavKey: () => true, preloadMain() {} },
      "react-dom/client": { createRoot() {} },
    };
    const { outputText } = ts.transpileModule(readFileSync(resolve(uiRoot, "src/main.tsx"), "utf8"), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext },
    });
    const start = () => new Function("require", "exports", outputText)(id => modules[id] ?? {}, {});
    if (normalized === null) {
      assert.throws(start, { name: "SecurityError" });
      assert.deepEqual(calls, ["replace"]);
      assert.throws(start, /已初始化/);
      return;
    }
    start();
    assert.throws(start, /已初始化/);
    assert.deepEqual(calls, ["replace", "router", "host", "connect"]);
  });
}
