import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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

  const mod = await import("../src/client.ts?browser-settings-test=" + Date.now());
  assert.equal(mod.desktop, false);
  assert.equal(mod.initialSurface, "settings");
  assert.equal(replacedUrl, "#/settings");

  let observed = "";
  const unsub = mod.subscribeBrowserSurface((surface) => {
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
  unsub();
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

  const mod = await import("../src/client.ts?browser-hash-route-test=" + Date.now());
  assert.equal(mod.desktop, false);
  assert.equal(mod.initialSurface, "main");
  assert.equal(replacedUrl, "#/v/vault-demo/versions");
});

test("scroll containers stay flush with pane boundaries without shell padding", () => {
  const html = readFileSync(resolve(uiRoot, "index.html"), "utf8");
  const css = readFileSync(resolve(uiRoot, "src/style.css"), "utf8");
  const settingsTsx = readFileSync(resolve(uiRoot, "src/surfaces/SettingsWindowSurface.tsx"), "utf8");

  // Initial document shell skeleton must not leak padding onto mounted <main> or <aside class="sidebar">.
  assert.match(html, /main\{[^}]*padding:0[^}]*\}/);
  assert.match(html, /main\[aria-busy="true"\]\{[^}]*padding:/);
  assert.match(html, /aside:not\(\.sidebar\)\{[^}]*padding:/);
  assert.match(html, /aside:not\(\.sidebar\)\{display:none\}/);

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
