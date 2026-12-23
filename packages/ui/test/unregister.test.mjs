import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { Window } from "happy-dom";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";

const dom = new Window({ url: "http://localhost/" });
for (const name of ["window", "document", "self", "location", "history", "HTMLElement", "Element", "Node",
  "scrollTo", "NodeFilter", "HTMLInputElement", "MutationObserver", "ResizeObserver", "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  globalThis[name] = dom[name];
}

// Bundle the real surfaces, router, portals and preview client in one React runtime.
const bundle = buildSync({
  absWorkingDir: fileURLToPath(new URL("..", import.meta.url)),
  stdin: { resolveDir: fileURLToPath(new URL("..", import.meta.url)), contents: `
    export { useAppStore } from "./src/store/app-store";
    export { AppRoot } from "./src/AppRoot";
    export { createAppRouter } from "./src/router";
    export { createRoot } from "react-dom/client";
    export { createElement } from "react";
    export { createMemoryHistory } from "@tanstack/react-router";
    export { createMockClient, createPreviewHost } from "./preview/mocks/mock-client";
    export { DEFAULT_PREVIEW_CONFIG } from "./preview/config";
    export { createDaemonQueryClient, qbaseKeys } from "./src/data/queries";
  ` },
  bundle: true, write: false, format: "cjs", jsx: "automatic", loader: { ".css": "empty" },
  define: { "process.env.NODE_ENV": '"production"' },
});
const mod = {};
new Function("module", bundle.outputFiles[0].text)(mod);
const { AppRoot, createAppRouter, createRoot, createElement, createMemoryHistory, createMockClient,
  createPreviewHost, DEFAULT_PREVIEW_CONFIG, createDaemonQueryClient, qbaseKeys } = mod.exports;
test.after(() => dom.close());

async function until(check) {
  for (let i = 0; i < 250; i++) {
    const result = check();
    if (result) return result;
    await delay(20);
  }
  assert.fail(String(check) + " timed out: " + document.body.textContent.slice(0, 300));
}
const button = label => [...document.querySelectorAll("button")].find(b => b.textContent.trim() === label);
const click = async label => (await until(() => button(label))).click();

async function mount(t, host = "browser-rw", surface = "main", missing = false) {
  const config = { ...DEFAULT_PREVIEW_CONFIG, host, surface };
  const client = createMockClient({ config });
  const read = client.read.bind(client);
  if (missing) client.read = async (path, ...args) => {
    const data = await read(path, ...args);
    if (path === "vaults" && data.length) data[0].status = "missing";
    return data;
  };
  const router = createAppRouter();
  router.update({ history: createMemoryHistory({ initialEntries: ["/"] }) });
  const queryClient = createDaemonQueryClient();
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(AppRoot, {
    runtime: { client, host: createPreviewHost({ config }).host }, router, queryClient,
  }));
  t.after(() => {
    root.unmount();
    queryClient.clear();
    document.body.replaceChildren();
  });
  const list = () => queryClient.getQueryData(qbaseKeys.vaults);
  await until(() => list()?.length === 2);
  return { list, router, client, queryClient };
}

test("switcher cancel preserves both vaults, confirm selects overview, external removal opens welcome", async t => {
  const { list, router, client, queryClient } = await mount(t);
  const [first, second] = list();
  await router.navigate({ to: "/v/$vaultKey/$section", params: { vaultKey: first.vaultKey, section: "versions" } });
  const open = async () => {
    (await until(() => document.querySelector(".switcher-trigger"))).click();
    await click("取消跟踪当前知识库");
  };
  await open();
  await until(() => button("保留跟踪"));
  assert.match(document.body.textContent, /不会删除本地目录、笔记、版本历史或备份/);
  await click("保留跟踪");
  assert.equal(list().length, 2);
  await open();
  await click("确认取消跟踪");
  await until(() => router.state.location.pathname === "/v/" + second.vaultKey + "/overview");
  assert.equal(list().length, 1);
  assert.equal(queryClient.getQueryData(qbaseKeys.snapshots(first.vaultKey)), undefined);
  // Let the initial ready refresh finish so only the change event can drive this transition.
  await delay(300);
  mod.exports.useAppStore.getState().setCheckVisible(second.vaultKey, true);
  await client.unregisterVault(second.vaultKey);
  await until(() => document.querySelector(".welcome-shell") && router.state.location.pathname === "/");
  assert.equal(mod.exports.useAppStore.getState().checkVisibleByVault[second.vaultKey], undefined);
});

test("missing vault can be removed directly from the empty card", async t => {
  const { list } = await mount(t, "browser-rw", "main", true);
  await click("取消跟踪此知识库");
  await click("确认取消跟踪");
  await until(() => list().length === 1);
});

test("standalone settings removes a single registration", async t => {
  const { list } = await mount(t, "desktop", "settings");
  await click("取消跟踪");
  await click("确认取消跟踪");
  await until(() => list().length === 1);
});

test("read-only sessions cannot unregister in settings or switcher", async t => {
  const { router } = await mount(t, "browser-ro", "main", true);
  (await until(() => document.querySelector(".switcher-trigger"))).click();
  await until(() => button("+ 新建或接入知识库"));
  assert.ok(!button("取消跟踪当前知识库") && !button("取消跟踪此知识库"));
  await router.navigate({ to: "/settings" });
  await until(() => document.body.textContent.includes("已跟踪的知识库"));
  assert.ok(!button("取消跟踪"));
});

test("browser settings keeps the remaining vault and clears only removed vault state", async t => {
  const { router, list, queryClient } = await mount(t);
  await router.navigate({ to: "/settings" });
  const [a, b] = list();
  for (const v of list()) {
    queryClient.setQueryData(qbaseKeys.check(v.vaultKey), { ok: true });
    mod.exports.useAppStore.getState().setCheckVisible(v.vaultKey, true);
  }
  await click("取消跟踪");
  await click("确认取消跟踪");
  await until(() => list().length === 1);
  assert.equal(list()[0].vaultKey, b.vaultKey);
  assert.equal(queryClient.getQueryData(qbaseKeys.check(a.vaultKey)), undefined);
  assert.ok(queryClient.getQueryData(qbaseKeys.check(b.vaultKey)));
  const visible = mod.exports.useAppStore.getState().checkVisibleByVault;
  assert.equal(visible[a.vaultKey], undefined);
  assert.equal(visible[b.vaultKey], true);
});
