import { prepareUpgradeReload } from "../src/platform/upgrade-reload.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Window } from "happy-dom";

test("desktop has no reload action and browser grants one reload per verified instance", async (t) => {
  const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, hmr: false } });
  t.after(() => vite.close());
  const { UpgradeScreen } = await vite.ssrLoadModule("/src/components/UpgradeScreen.tsx");
  const window = new Window();
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.sessionStorage = window.sessionStorage;
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.sessionStorage;
    window.close();
  });
  const screen = (desktop, instanceId, target = "ui", canReload = true) =>
    createElement(UpgradeScreen, { desktop, state: { target, reload: instanceId && prepareUpgradeReload(instanceId), canReload, message: "internal" } });
  const desktop = renderToStaticMarkup(screen(true, "a"));
  assert.match(desktop, /系统托盘/);
  assert.doesNotMatch(desktop, /button|重新加载|qbase ui|internal|Daemon|style=/);
  assert.doesNotMatch(renderToStaticMarkup(screen(false)), /button/);
  assert.doesNotMatch(renderToStaticMarkup(screen(false, "a", "service")), /button/);
  const unspecified = renderToStaticMarkup(createElement(UpgradeScreen, {
    desktop: false, state: { reload: prepareUpgradeReload("a"), canReload: true, message: "upgrade" },
  }));
  assert.match(unspecified, /重启/);
  assert.doesNotMatch(unspecified, /button/);
  assert.doesNotMatch(renderToStaticMarkup(screen(false, "a", "ui", false)), /button/);
  const { createRoot } = await import("react-dom/client");
  const { flushSync } = await import("react-dom");
  const root = createRoot(document.body);
  flushSync(() => root.render(screen(false, "a")));
  const button = document.querySelector("button");
  assert.equal(button.textContent, "重新加载页面");
  button.click();
  root.unmount();
  await new Promise(resolve => setImmediate(resolve));
  assert.doesNotMatch(renderToStaticMarkup(screen(false, "a")), /button/);
  assert.match(renderToStaticMarkup(screen(false, "b")), /button/);
});
