import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { Window } from "happy-dom";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";

const dom = new Window({ url: "http://localhost/" });
for (const name of ["window", "document", "self", "location", "history", "HTMLElement", "Element", "Node",
  "scrollTo", "NodeFilter", "HTMLInputElement", "MutationObserver", "ResizeObserver", "CustomEvent", "Event",
  "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  globalThis[name] = dom[name];
}

// Bundle the real router, AppRoot and preview client in one React runtime.
const bundle = buildSync({
  absWorkingDir: fileURLToPath(new URL("..", import.meta.url)),
  stdin: { resolveDir: fileURLToPath(new URL("..", import.meta.url)), contents: `
    export { AppRoot } from "./src/AppRoot";
    export { createAppRouter, setRouteErrorReporter } from "./src/router";
    export { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
    export { createRoot } from "react-dom/client";
    export { flushSync } from "react-dom";
    export { createElement, useEffect } from "react";
    export { useWindows } from "./src/platform/windows/WindowProvider";
    export { createMockClient, createPreviewHost } from "./preview/mocks/mock-client";
    export { DEFAULT_PREVIEW_CONFIG } from "./preview/config";
    export { createDaemonQueryClient } from "./src/data/queries";
    export { useAppStore } from "./src/store/app-store";
  ` },
  bundle: true, write: false, format: "cjs", jsx: "automatic", loader: { ".css": "empty" },
  define: { "process.env.NODE_ENV": '"production"' },
});
const mod = {};
new Function("module", bundle.outputFiles[0].text)(mod);
const { AppRoot, createAppRouter, setRouteErrorReporter, RouterProvider, createMemoryHistory, createRoot,
  createElement, useEffect, useWindows, createMockClient, createPreviewHost, DEFAULT_PREVIEW_CONFIG,
  createDaemonQueryClient, useAppStore, flushSync } = mod.exports;
test.after(() => dom.close());

const cardText = () => document.body.textContent;
async function until(check) {
  for (let i = 0; i < 250; i++) {
    const result = check();
    if (result) return result;
    await delay(20);
  }
  assert.fail("timed out: " + String(document.body.textContent).slice(0, 300));
}
const buttonLabels = () => [...document.querySelectorAll("button")].map((button) => button.textContent);

test("a render throw inside the routed settings surface shows the recovery card and reports it", async (t) => {
  t.mock.method(console, "error", () => {});
  useAppStore.getState().resetForTest();
  const config = { ...DEFAULT_PREVIEW_CONFIG, host: "desktop", surface: "settings" };
  const nativeActions = [];
  const client = createMockClient({ config, onNativeAction: (event) => nativeActions.push(event.kind) });
  // A render-phase failure inside the routed surface: the inner route boundary must own it.
  client.isActive = () => {
    throw new Error("渲染失败 /Users/alice/Vault/私人日记.md");
  };
  const router = createAppRouter();
  router.update({ history: createMemoryHistory({ initialEntries: ["/"] }) });
  const queryClient = createDaemonQueryClient();
  await router.load();
  const host = createPreviewHost({ config }).host;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  t.after(() => {
    root.unmount();
    setRouteErrorReporter(undefined);
    queryClient.clear();
    document.body.replaceChildren();
  });
  flushSync(() => root.render(createElement(AppRoot, { runtime: { client, host }, router, queryClient })));

  await until(() => cardText().includes("页面显示遇到异常"));
  assert.match(cardText(), /你的本地知识库与笔记均不受影响/);
  assert.doesNotMatch(cardText(), /渲染失败|\/Users|私人日记|Something went wrong/);
  assert.deepEqual(buttonLabels(), ["重新加载", "打开日志目录"]);
  await until(() => client.reportedClientErrors.length === 1);
  const report = client.reportedClientErrors[0];
  assert.equal(report.kind, "react_boundary");
  assert.equal(report.surface, "settings");
  assert.equal(report.module, "settings");
  assert.match(report.message ?? "", /渲染失败/);
  assert.doesNotMatch(report.message ?? "", /\/Users|私人日记|私人日记\.md/);

  // 打开日志目录 comes from the recovery context that only AppRoot can supply.
  [...document.querySelectorAll("button")].find((button) => button.textContent === "打开日志目录").click();
  assert.deepEqual(nativeActions, ["open-logs"]);

  // 重新加载 resets the route match, so the surface renders and fails again behind the same card.
  [...document.querySelectorAll("button")].find((button) => button.textContent === "重新加载").click();
  await until(() => cardText().includes("页面显示遇到异常"));
  assert.doesNotMatch(cardText(), /渲染失败|\/Users|Something went wrong/);
});

test("the route error boundary reports and recovers without the outer boundary", async (t) => {
  t.mock.method(console, "error", () => {});
  const reports = [];
  setRouteErrorReporter({ report: (input) => reports.push(input) });
  const router = createAppRouter();
  router.update({ history: createMemoryHistory({ initialEntries: ["/"] }) });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  t.after(() => {
    root.unmount();
    setRouteErrorReporter(undefined);
    document.body.replaceChildren();
  });
  // Without AppRoot there is no runtime context, so RootShell throws on its first render.
  flushSync(() => root.render(createElement(RouterProvider, { router })));
  await until(() => cardText().includes("页面显示遇到异常"));
  assert.doesNotMatch(cardText(), /Something went wrong|useAppRuntime/);
  await until(() => reports.length === 1);
  assert.equal(reports[0].kind, "react_boundary");
  assert.match(reports[0].message ?? "", /useAppRuntime/);
  [...document.querySelectorAll("button")].find((button) => button.textContent === "重新加载").click();
  await until(() => cardText().includes("页面显示遇到异常"));
  assert.doesNotMatch(cardText(), /useAppRuntime/);
});

test("a render throw inside an imperative WindowSlot window is caught by the recovery boundary", async (t) => {
  t.mock.method(console, "error", () => {});
  useAppStore.getState().resetForTest();
  const config = { ...DEFAULT_PREVIEW_CONFIG, host: "browser-rw", surface: "main" };
  const client = createMockClient({ config });
  const router = createAppRouter();
  router.update({ history: createMemoryHistory({ initialEntries: ["/"] }) });
  await router.load();
  const queryClient = createDaemonQueryClient();
  const host = createPreviewHost({ config }).host;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  t.after(() => {
    root.unmount();
    setRouteErrorReporter(undefined);
    queryClient.clear();
    document.body.replaceChildren();
  });
  function Boom() {
    throw new Error("对话框渲染失败 /Users/alice/Private Vault/私人 计划.md");
  }
  // 命令式窗口由 WindowSlot 渲染：它必须在恢复边界内，抛错才不会掀掉整个应用。
  function Opener() {
    const windows = useWindows();
    useEffect(() => {
      windows.open(() => createElement(Boom), "boom");
    }, [windows]);
    return null;
  }
  flushSync(() =>
    root.render(createElement(AppRoot, { runtime: { client, host }, router, queryClient }, createElement(Opener))),
  );

  await until(() => cardText().includes("页面显示遇到异常"));
  assert.match(cardText(), /你的本地知识库与笔记均不受影响/);
  assert.doesNotMatch(cardText(), /对话框渲染失败|alice|Private|Vault|私人|计划\.md|Something went wrong/);
  assert.deepEqual(buttonLabels(), ["重新加载", "打开日志目录"]);
  await until(() => client.reportedClientErrors.length === 1);
  const report = client.reportedClientErrors[0];
  assert.equal(report.kind, "react_boundary");
  assert.equal(report.surface, "browser");
  assert.match(report.message ?? "", /对话框渲染失败/);
  assert.doesNotMatch(report.message ?? "", /\/Users|alice|Private|Vault|私人/);

  // 重新加载 复位边界：仍挂在窗口栈里的失败窗口会再次被同一边界接住。
  [...document.querySelectorAll("button")].find((button) => button.textContent === "重新加载").click();
  await until(() => cardText().includes("页面显示遇到异常"));
  assert.doesNotMatch(cardText(), /对话框渲染失败|Something went wrong/);
});
