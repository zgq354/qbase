import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const source = (path) => readFileSync(new URL("../src/" + path, import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source("components/ModuleSkeleton.tsx"), {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext },
});
const components = {};
new Function("require", "exports", outputText)(createRequire(import.meta.url), components);
const { ModuleSkeleton, DelayedFallback } = components;

test("skeleton presets expose a single labelled status only when revealed", () => {
  const render = (props) => renderToStaticMarkup(React.createElement(ModuleSkeleton, props));
  assert.equal(render({}), "");
  for (const preset of ["overview", "cards", "settings", "onboarding"]) {
    const html = render({ preset, revealDelayMs: 0, label: "读取中" });
    assert.match(html, /role="status" aria-busy="true" aria-label="读取中"/);
    assert.match(html, preset === "onboarding" ? /onboarding-mode-grid/ : /card-head/);
    assert.equal(html.includes("accumulation-card"), preset === "overview");
  }
  assert.match(render({ revealDelayMs: -1 }), /正在加载页面内容/);
  assert.match(source("style.css"), /@media \(prefers-reduced-motion: reduce\)\s*{[^}]*\.skeleton-bar[^}]*animation: none/);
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

test("route start and query prefetch share the overview reveal deadline across boot stages", () => {
  const main = source("surfaces/MainWindowSurface.tsx");
  assert.match(main, /startLazyModule\(loaders\[routeNav\]\)/);
  assert.match(main, /prefetchSectionQueries\(queryClient, client, effectiveVaultKey, routeNav\)/);
  assert.match(main, /startLazyModule\(loaders\[item.key\]\);\s*if \(activeSession\) prefetchSectionQueries\(queryClient, client, key, item.key\)/);
  assert.equal(main.match(/revealDelayMs=\{remainingBootRevealDelayMs\(\)\}/g)?.length, 2);
  assert.match(main, /initialSkeletonDelayMs=\{remainingBootRevealDelayMs\(\)\}/);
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
