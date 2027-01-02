import ts from "typescript";
import { readFileSync } from "node:fs";
import { prepareUpgradeReload } from "../src/platform/host/upgrade-reload.ts";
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
  const reloads = [];
  const prepare = id => prepareUpgradeReload(id, () => reloads.push([id, sessionStorage.getItem("qbase:upgrade-reload:" + id)]));
  const screen = (desktop, instanceId, target = "ui", canReload = true) =>
    createElement(UpgradeScreen, { desktop, state: { target, reload: instanceId && prepare(instanceId), canReload, message: "internal" } });
  const prepared = screen(false, "a");
  sessionStorage.setItem("qbase:upgrade-reload:a", "1");
  assert.doesNotMatch(renderToStaticMarkup(prepared), /button/);
  sessionStorage.clear();
  assert.match(renderToStaticMarkup(prepared), /button/);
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
  assert.deepEqual(reloads, []);
  button.click();
  root.unmount();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reloads, [["a", "1"]]);
  assert.doesNotMatch(renderToStaticMarkup(screen(false, "a")), /button/);
  assert.match(renderToStaticMarkup(screen(false, "b")), /button/);
  prepared.props.state.reload.run();
  prepare("b").run();
  assert.deepEqual(reloads, [["a", "1"], ["b", "1"]]);
});

test("failed storage reads and writes never reload, even after a positive render check", t => {
  let calls = 0;
  let failure = "read";
  globalThis.sessionStorage = {
    getItem() {
      if (failure === "read") throw Error("blocked");
      return null;
    },
    setItem() { throw Error("full"); },
  };
  t.after(() => { delete globalThis.sessionStorage; });
  const action = prepareUpgradeReload("id", () => calls++);
  assert.equal(action.available(), false);
  action.run();
  failure = "write";
  assert.equal(action.available(), true);
  action.run();
  assert.equal(calls, 0);
});

test("preview prepares reload only for a browser UI upgrade", () => {
  const { outputText } = ts.transpileModule(readFileSync(new URL("../preview/shell/app-main.tsx", import.meta.url), "utf8"), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext },
  });
  for (const host of ["desktop", "browser-ro", "browser-rw"]) {
    for (const upgradeTarget of ["daemon", "ui"]) {
      let calls = 0, state;
      const modules = {
        "../config": { parsePreviewConfig: () => ({ host, upgradeTarget, scenario: "upgrade-required" }) },
        "../../src/platform/host/upgrade-reload": { prepareUpgradeReload() { calls++; return {}; } },
        "../../src/store/app-store": { useAppStore: {
          getState: () => ({ resetForTest() {} }),
          setState(next) { state = next.upgradeRequired; },
        } },
      };
      new Function("require", "exports", "window", "document", "localStorage", outputText)(
        id => modules[id] ?? {}, {}, { location: {} }, { getElementById() {} }, { setItem() {} },
      );
      const allowed = host !== "desktop" && upgradeTarget === "ui";
      assert.equal(calls, Number(allowed));
      assert.equal("reload" in state, allowed);
      assert.equal(state.canReload, allowed);
    }
  }
});
