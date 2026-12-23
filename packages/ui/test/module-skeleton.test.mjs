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
