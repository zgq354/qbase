import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { Window } from "happy-dom";
import { buildTestApp } from "./app-bundle.mjs";

const dom = new Window({ url: "http://localhost/" });
for (const name of ["window", "document", "self", "location", "history", "HTMLElement", "Element", "Node",
  "scrollTo", "NodeFilter", "HTMLInputElement", "MutationObserver", "ResizeObserver", "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  globalThis[name] = dom[name];
}

const { AppRoot, createAppRouter, createRoot, createElement, createMemoryHistory, createMockClient,
  createMockHost, DEFAULT_PREVIEW_CONFIG, createDaemonQueryClient, qbaseKeys, useAppStore, toast,
  publishSkills, QueryObserver, decodeVaults, createMockRegistry } = buildTestApp();
test.after(() => dom.close());

async function until(check) {
  for (let i = 0; i < 250; i++) {
    const result = check();
    if (result) return result;
    await delay(20);
  }
  assert.fail(String(check) + " timed out: " + document.body.textContent.slice(0, 300));
}
const buttonLabel = el => (el.querySelector(".action-label > span:not([aria-hidden])") ?? el).textContent.trim();
const button = label => [...document.querySelectorAll("button")].find(b => buttonLabel(b) === label);
const dialogOption = title => [...document.querySelectorAll('[role="dialog"] .confirm-option-card')]
  .find(card => card.textContent.includes(title));
const click = async label => (await until(() => button(label))).click();

async function mount(t, host = "browser-rw", surface = "main", missing = false, configureClient, overrides = {}, registry) {
  useAppStore.getState().resetForTest();
  const config = { ...DEFAULT_PREVIEW_CONFIG, host, surface, ...overrides };
  const client = createMockClient({ config, registry });
  configureClient?.(client);
  const read = client.read.bind(client);
  if (missing) client.read = async (path, ...args) => {
    const data = await read(path, ...args);
    if (path === "vaults" && data.length) data[0].status = "missing";
    return data;
  };
  const router = createAppRouter();
  router.update({ history: createMemoryHistory({ initialEntries: ["/"] }) });
  const queryClient = createDaemonQueryClient();
  const bridge = createMockHost({ config }).host;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(AppRoot, {
    runtime: { client, host: bridge }, router, queryClient,
  }));
  t.after(() => {
    root.unmount();
    queryClient.clear();
    document.body.replaceChildren();
  });
  const list = () => queryClient.getQueryData(qbaseKeys.vaults);
  if (surface === "settings") {
    await until(() => document.querySelector(".settings-content h1") && button("检查更新"));
  } else {
    await until(() => list() && document.querySelector(".switcher-trigger, .welcome-shell"));
  }
  return { list, router, client, queryClient, bridge };
}

test("switcher cancel preserves both vaults, confirm selects overview, external removal opens welcome", async t => {
  const { list, router, client, queryClient } = await mount(t);
  const [first, second] = list();
  await router.navigate({ to: "/v/$vaultKey/$section", params: { vaultKey: first.vaultKey, section: "versions" } });
  const open = async () => {
    (await until(() => document.querySelector(".switcher-trigger"))).click();
    await until(() => button("取消跟踪当前知识库"));
    for (const [label, strokes] of [["新建或接入知识库", 2], ["取消跟踪当前知识库", 1]]) {
      const icon = button(label).querySelector('svg.switcher-action-icon[aria-hidden="true"]');
      assert.ok(icon, label);
      assert.equal(icon.querySelectorAll("path").length, strokes);
    }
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
  useAppStore.getState().setCheckVisible(second.vaultKey, true);
  await client.unregisterVault(second.vaultKey);
  await until(() => document.querySelector(".welcome-shell") && router.state.location.pathname === "/");
  assert.equal(useAppStore.getState().checkVisibleByVault[second.vaultKey], undefined);
});

test("missing vault can be removed directly from the empty card", async t => {
  const { list } = await mount(t, "browser-rw", "main", true);
  await click("取消跟踪此知识库");
  await click("确认取消跟踪");
  await until(() => list().length === 1);
});

test("desktop settings becomes interactive with an empty registry", async t => {
  await mount(t, "desktop", "settings", false, undefined, { scenario: "zero-vault" });
  assert.ok(button("检查更新"));
  assert.equal(button("取消跟踪"), undefined);
});

test("independent mock subscriptions reconcile only the settings cache on focus and resumed ready", async t => {
  const config = { ...DEFAULT_PREVIEW_CONFIG, host: "desktop", surface: "main" };
  const registry = createMockRegistry();
  const mainClient = createMockClient({ config, registry });
  const main = createDaemonQueryClient();
  const mainStream = new AbortController();
  const mainEvents = [];
  const observer = new QueryObserver(main, {
    queryKey: qbaseKeys.vaults,
    queryFn: ({ signal }) => mainClient.read("vaults", decodeVaults, signal),
  });
  const unsubscribe = observer.subscribe(() => {});
  const watching = mainClient.events("", mainStream.signal, event => {
    mainEvents.push(event.type);
    if (event.type === "vaults.changed") void main.invalidateQueries({ queryKey: qbaseKeys.vaults });
  }, () => assert.fail("main stream interrupted"));
  t.after(async () => { mainStream.abort(); await watching; unsubscribe(); main.clear(); });
  const [first, second] = (await observer.refetch()).data;

  // Exercise the real settings surface and its cache. We control mock delivery here,
  // not HTTP retry timing (covered by browser-session.test.mjs).
  const outage = new AbortController();
  const resume = Promise.withResolvers();
  t.after(() => resume.resolve());
  const settingsEvents = [];
  let reconnect;
  const settings = await mount(t, "desktop", "settings", false, client => {
    const events = client.events.bind(client);
    client.events = async (key, signal, emit, onReconnect) => {
      reconnect = t.mock.fn(onReconnect);
      const deliver = event => { settingsEvents.push(event.type); emit(event); };
      await events(key, AbortSignal.any([signal, outage.signal]), event => {
        if (event.type === "vaults.changed") settingsEvents.push("dropped");
        else deliver(event);
      }, reconnect);
      if (signal.aborted) return;
      reconnect();
      await resume.promise;
      return events(key, signal, deliver, reconnect);
    };
  }, {}, registry);
  assert.notEqual(mainClient, settings.client);
  assert.notEqual(main, settings.queryClient);
  await until(() => settings.list() && !settings.queryClient.isFetching());
  assert.deepEqual(settings.list(), [first, second]);
  const mainList = () => observer.getCurrentResult().data;
  const updates = cache => cache.getQueryState(qbaseKeys.vaults).dataUpdateCount;

  await mainClient.unregisterVault(first.vaultKey);
  await until(() => mainList().length === 1);
  assert.deepEqual(mainList(), [second]);
  assert.deepEqual(settingsEvents, ["ready", "dropped"]);
  assert.deepEqual(settings.list(), [first, second]);
  window.dispatchEvent(new Event("focus"));
  await until(() => settings.list().length === 1);
  assert.deepEqual(settings.list(), [second]);

  outage.abort();
  await until(() => reconnect.mock.callCount() === 1);
  const before = updates(settings.queryClient);
  await mainClient.unregisterVault(second.vaultKey);
  await until(() => mainList().length === 0);
  assert.deepEqual(mainEvents, ["ready", "vaults.changed", "vaults.changed"]);
  assert.deepEqual(settingsEvents, ["ready", "dropped"]);
  assert.deepEqual(settings.list(), [second]);
  const mainBeforeResume = updates(main);
  resume.resolve();
  await until(() => settings.list().length === 0);
  assert.deepEqual(settingsEvents, ["ready", "dropped", "ready"]);
  assert.equal(updates(settings.queryClient), before + 1);
  assert.equal(updates(main), mainBeforeResume);
  assert.equal(main.isFetching(), 0);
  assert.equal(reconnect.mock.callCount(), 1);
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
  await until(() => button("新建或接入知识库"));
  assert.ok(!button("取消跟踪当前知识库") && !button("取消跟踪此知识库"));
  await router.navigate({ to: "/settings" });
  await until(() => document.body.textContent.includes("正在跟踪的知识库"));
  assert.ok(!button("取消跟踪"));
});

test("browser settings keeps the remaining vault and clears only removed vault state", async t => {
  const { router, list, queryClient } = await mount(t);
  await router.navigate({ to: "/settings" });
  const [a, b] = list();
  for (const v of list()) {
    queryClient.setQueryData(qbaseKeys.check(v.vaultKey), { ok: true });
    useAppStore.getState().setCheckVisible(v.vaultKey, true);
  }
  await click("取消跟踪");
  await click("确认取消跟踪");
  await until(() => list().length === 1);
  assert.equal(list()[0].vaultKey, b.vaultKey);
  assert.equal(queryClient.getQueryData(qbaseKeys.check(a.vaultKey)), undefined);
  assert.ok(queryClient.getQueryData(qbaseKeys.check(b.vaultKey)));
  const visible = useAppStore.getState().checkVisibleByVault;
  assert.equal(visible[a.vaultKey], undefined);
  assert.equal(visible[b.vaultKey], true);
});

test("standalone settings observes external removal and retries a failed focus refresh", async t => {
  const { client, list } = await mount(t, "desktop", "settings");
  await until(() => button("取消跟踪"));
  const [a, b] = list();
  await client.unregisterVault(a.vaultKey);
  await until(() => list().length === 1 && !document.body.textContent.includes(a.name) &&
    document.body.textContent.includes(b.name));
  assert.equal(document.querySelectorAll(".setting-row .pill").length, 0);
  const read = client.read;
  client.read = async (path, ...args) => {
    if (path === "vaults") throw new Error("offline");
    return read(path, ...args);
  };
  window.dispatchEvent(new Event("focus"));
  await until(() => button("重试"));
  client.read = read;
  await click("重试");
  await until(() => !button("重试") && document.body.textContent.includes(b.name));
});

test("browser settings reconciles NOT_FOUND even without an event", async t => {
  const { client, router, list } = await mount(t);
  await router.navigate({ to: "/settings" });
  await click("取消跟踪");
  const read = client.read;
  client.unregisterVault = async key => {
    client.read = async (path, ...args) => {
      const data = await read(path, ...args);
      return path === "vaults" ? data.filter(v => v.vaultKey !== key) : data;
    };
    throw Object.assign(new Error("Vault not registered"), { code: "NOT_FOUND" });
  };
  await click("确认取消跟踪");
  await until(() => list().length === 1);
  assert.doesNotMatch(document.body.textContent, /取消跟踪失败/);
});

test("an event before a lost unregister response still clears the removed vault", async t => {
  const { client, list, queryClient } = await mount(t);
  const [a] = list();
  const store = useAppStore;
  const response = Promise.withResolvers();
  const unregister = client.unregisterVault;
  client.unregisterVault = async key => {
    await unregister(key);
    return response.promise;
  };
  queryClient.setQueryData(qbaseKeys.snapshots(a.vaultKey), []);
  store.getState().setCheckVisible(a.vaultKey, true);
  (await until(() => document.querySelector(".switcher-trigger"))).click();
  await click("取消跟踪当前知识库");
  await click("确认取消跟踪");
  await until(() => list().length === 1);
  await delay(50);
  response.reject(new Error("connection closed"));
  await until(() => !queryClient.isMutating());
  assert.equal(store.getState().checkVisibleByVault[a.vaultKey], undefined);
  assert.equal(queryClient.getQueryData(qbaseKeys.snapshots(a.vaultKey)), undefined);
});

test("a removed vault's late write cannot block or overwrite a surviving vault's write", async t => {
  const { client, list, queryClient } = await mount(t);
  const [a, b] = list();
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const calls = [];
  client.write = async key => {
    calls.push(key);
    return key === a.vaultKey ? first.promise : second.promise;
  };
  const read = client.read;
  client.read = async (path, ...args) => {
    const data = await read(path, ...args);
    return path.endsWith("/status") ? { ...data, clean: false, entries: [{ path: "note.md", status: "M" }] } : data;
  };
  await click("保存版本");
  await until(() => calls.length === 1);
  await client.unregisterVault(a.vaultKey);
  await until(() => document.querySelector(".switcher-name")?.textContent === b.name);
  await click("保存版本");
  await until(() => calls.length === 2);
  assert.deepEqual(calls, [a.vaultKey, b.vaultKey]);
  first.resolve({ outcome: "failed", code: "NOT_FOUND" });
  await until(() => queryClient.isMutating() === 1);
  assert.ok(button("保存中…"));
  assert.equal(useAppStore.getState().feedbacksByVault[a.vaultKey], undefined);
  second.resolve({ outcome: "failed", code: "FORBIDDEN" });
  await until(() => useAppStore.getState().feedbacksByVault[b.vaultKey]);
});

test("registry refresh invalidates operational data for a changed surviving identity", async t => {
  const { client, list, queryClient } = await mount(t);
  const [a, b] = list();
  await until(() => button("保存版本"));
  await delay(300);
  const read = client.read;
  client.read = async (path, ...args) => {
    const data = await read(path, ...args);
    if (path === "vaults") data[0].vaultFingerprint = b.vaultFingerprint;
    return data;
  };
  const status = qbaseKeys.status(a.vaultKey);
  const before = queryClient.getQueryState(status).dataUpdateCount;
  await client.unregisterVault(b.vaultKey);
  await until(() => list()[0].vaultFingerprint === b.vaultFingerprint);
  await until(() => queryClient.getQueryState(status).dataUpdateCount > before);
});

test("a status-only change marks cached operations stale when the vault becomes unavailable", async t => {
  const { client, list, queryClient } = await mount(t);
  const [a, b] = list();
  await until(() => button("保存版本"));
  await delay(300);
  const read = client.read;
  client.read = async (path, ...args) => {
    const data = await read(path, ...args);
    if (path === "vaults") data[0].status = "unavailable";
    return data;
  };
  const status = qbaseKeys.status(a.vaultKey);
  assert.equal(queryClient.getQueryState(status).isInvalidated, false);
  await client.unregisterVault(b.vaultKey);
  await until(() => button("取消跟踪此知识库"));
  await until(() => queryClient.getQueryState(status)?.isInvalidated);
});

test("older authenticated services hide all unregister controls but keep onboarding", async t => {
  const { router, queryClient } = await mount(t, "browser-rw", "main", true, client => {
    const readHealth = client.readHealth;
    client.readHealth = async signal => {
      const health = await readHealth(signal);
      return { ...health, capabilities: ["vaults", "integrations.skill_uninstall"] };
    };
  });
  await until(() => queryClient.getQueryData(qbaseKeys.health));
  (await until(() => document.querySelector(".switcher-trigger"))).click();
  await until(() => button("新建或接入知识库") && document.querySelector(".empty-card"));
  assert.ok(!button("取消跟踪当前知识库"));
  assert.ok(!button("取消跟踪此知识库"));
  await router.navigate({ to: "/settings" });
  await until(() => document.querySelector(".setting-row .pill"));
  assert.ok(!button("取消跟踪"));
});

test("publishing Skill results cancels a manual check without confirming cached data", async t => {
  const messages = [];
  t.mock.method(toast, "success", title => messages.push(title));
  let pending;
  const { queryClient } = await mount(t, "desktop", "settings", false, client => {
    client.checkUpdates = signal => new Promise(resolve => { pending = { signal, resolve }; });
  });
  await until(() => button("检查更新"));
  const cached = { needsUpdate: false, channel: "beta", gui: { published: false }, outdatedSkills: ["codex"] };
  queryClient.setQueryData(qbaseKeys.updateCheck, cached);
  await until(() => document.body.textContent.includes("已是最新"));
  await click("检查更新");
  await until(() => pending);
  publishSkills(queryClient, { clients: [] });
  assert.ok(pending.signal.aborted);
  pending.resolve(cached);
  await delay(0);
  assert.deepEqual(queryClient.getQueryData(qbaseKeys.updateCheck).outdatedSkills, []);
  assert.deepEqual(messages, []);
});

test("only successful manual checks confirm the current version, including repeat clicks", async t => {
  const messages = [];
  t.mock.method(toast, "success", (title, options) => messages.push([title, options?.description]));
  const current = { needsUpdate: false, channel: "beta", gui: { published: false } };
  let report = current;
  const { queryClient, bridge } = await mount(t, "desktop", "settings", false, client => {
    client.checkUpdates = async () => {
      if (!report) throw Error("offline");
      return report;
    };
  });
  const key = qbaseKeys.updateCheck;
  const check = async () => {
    const counter = report ? "dataUpdateCount" : "errorUpdateCount";
    const before = queryClient.getQueryState(key)[counter];
    await click("检查更新");
    await until(() => queryClient.getQueryState(key)[counter] > before);
    await until(() => button("检查更新") && !button("检查更新").disabled);
  };
  await until(() => button("检查更新"));
  await check();
  report = { ...current, gui: { published: true, version: bridge.guiVersion } };
  await check();
  report = { ...current, skillUpdate: { status: "update_available" } };
  await check();
  report = null; // A failed refetch still has the last successful data.
  await check();
  report = { ...current, needsUpdate: true, available: "3.0.0" };
  await check();
  report = { ...current, gui: { published: true, version: "3.0.0" } };
  await check();
  report = { ...current, gui: { published: true, version: "invalid" } };
  await check();
  assert.deepEqual(messages, [
    ["当前已是最新版本", undefined],
    ["当前已是最新版本", undefined],
    ["当前已是最新版本", "另有新版 Skill，可在「应用接入」中更新。"],
  ]);
});

test("settings derives notes from the target channel and restores focus when the update disappears", async t => {
  const { queryClient } = await mount(t, "desktop", "settings", false, undefined,
    { scenario: "channel-skew", channelSkewMode: "available" });
  const setReport = patch => queryClient.setQueryData(qbaseKeys.updateCheck, old => ({ ...old, ...patch }));
  const dialog = () => document.querySelector('[role="dialog"]');
  const trigger = title => [...document.querySelectorAll(`.service-update[aria-label="${title}"] button`)]
    .find(button => button.textContent === "更新说明");
  const check = await until(() => button("检查更新"));
  check.click();
  await until(() => trigger("本地服务"));
  assert.equal(queryClient.getQueryData(qbaseKeys.health).channel, "beta");
  setReport({ channel: "canary" });
  trigger("本地服务").click();
  await until(() => dialog()?.textContent.includes("开发版"));
  setReport({ releaseNotes: { summary: "刷新后的说明" }, available: "2.1" });
  await until(() => dialog()?.textContent.includes("刷新后的说明"));
  assert.match(dialog().textContent, /→ 2.1 · 开发版/);
  const detached = trigger("本地服务");
  detached.focus = () => assert.fail("focused detached trigger");
  setReport({ needsUpdate: false });
  await until(() => !dialog() && document.activeElement === check);
  assert.equal(detached.isConnected, false);

  queryClient.setQueryData(qbaseKeys.health, old => ({ ...old, channel: undefined }));
  setReport({ needsUpdate: true });
  await until(() => trigger("本地服务"));
  assert.equal(dialog(), null);
  trigger("桌面端").click();
  await until(() => dialog()?.textContent.includes("内测版"));
  assert.doesNotMatch(dialog().textContent, /开发版/);
  queryClient.setQueryData(qbaseKeys.health, old => ({ ...old, channel: "stable" }));
  await until(() => !dialog() && document.activeElement === check);
  trigger("本地服务").click();
  await until(() => dialog()?.textContent.includes("开发版"));
  setReport({ releaseNotes: undefined });
  await until(() => !dialog() && document.activeElement === check);
});

for (const mode of ["disabled", "unchecked", "checked", "pending_approval", "failure", "still-enabled", "cancel", "escape"]) {
  test("uninstall confirmation and autostart: " + mode, async t => {
    const { bridge } = await mount(t, "desktop", "settings", false, undefined,
      { autostart: ["disabled", "pending_approval"].includes(mode) ? mode : "enabled" });
    const calls = [];
    bridge.autostart.setEnabled = async enabled => {
      calls.push(enabled);
      await delay(10);
      if (mode === "still-enabled") return { supported: true, enabled: true };
      if (mode === "failure") throw Error("failed");
      return { supported: true, enabled };
    };
    bridge.serviceLifecycle.run = async action => {
      calls.push(action);
      return { supported: true };
    };
    await until(() => document.querySelector('[role="switch"]'));
    const trigger = await until(() => button("卸载服务…"));
    trigger.focus();
    trigger.click();
    await until(() => button("卸载本地服务"));
    const box = dialogOption("同时关闭桌面端开机自动启动")?.querySelector('input[type="checkbox"]');
    assert.equal(!!box, mode !== "disabled");
    assert.ok(!box?.checked);
    if (mode === "cancel" || mode === "escape") {
      button("取消").focus();
      if (mode === "cancel") await click("取消");
      else document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await until(() => !button("卸载本地服务") && document.activeElement === trigger);
      assert.deepEqual(calls, []);
      return;
    }
    const checked = ["checked", "pending_approval", "failure", "still-enabled"].includes(mode);
    if (checked) box.click();
    button("卸载本地服务").focus();
    await click("卸载本地服务");
    if (mode === "failure" || mode === "still-enabled") {
      await until(() => document.body.textContent.includes("已取消卸载"));
      await until(() => document.activeElement === trigger);
      assert.deepEqual(calls, [false]);
    } else {
      await until(() => calls.includes("uninstall"));
      assert.deepEqual(calls, checked ? [false, "uninstall"] : ["uninstall"]);
    }
  });
}

test("uninstall removes installed Skills before the service stops", async t => {
  const { client, bridge, queryClient } = await mount(t, "desktop", "settings");
  const calls = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const uninstallSkill = client.uninstallIntegrationSkill.bind(client);
  client.uninstallIntegrationSkill = async target => {
    calls.push(target);
    await gate;
    return uninstallSkill(target);
  };
  bridge.autostart.setEnabled = async enabled => {
    calls.push("autostart:" + enabled);
    return { supported: true, enabled };
  };
  bridge.serviceLifecycle.run = async action => {
    calls.push("run:" + action);
    return { supported: true };
  };
  await until(() => queryClient.getQueryData(qbaseKeys.integrationsStatus));
  const trigger = await until(() => button("卸载服务…"));
  await until(() => !trigger.disabled && trigger.getAttribute("aria-disabled") !== "true");
  trigger.click();
  const skillCard = await until(() => dialogOption("同时卸载已安装的 qbase-vault Skill"));
  assert.match(skillCard.textContent, /Codex、WorkBuddy、Claude Code/);
  const box = skillCard.querySelector('input[type="checkbox"]');
  assert.equal(box.checked, false);
  box.click();
  dialogOption("同时关闭桌面端开机自动启动").querySelector('input[type="checkbox"]').click();
  await click("卸载本地服务");
  // The executing state lands before the first Skill call returns.
  await until(() => document.querySelector('button[aria-label="卸载中…"]'));
  assert.deepEqual(calls, ["codex"]);
  release();
  await until(() => calls.includes("run:uninstall"));
  assert.deepEqual(calls, ["codex", "workbuddy", "claude", "autostart:false", "run:uninstall"]);
});

test("uninstall reads newly cached Skills before React flushes", async t => {
  const { queryClient } = await mount(t, "desktop", "settings");
  const trigger = await until(() => button("卸载服务…"));
  queryClient.setQueryData(qbaseKeys.integrationsStatus, {
    clients: [
      { target: "codex", label: "Codex", skillInstalled: true },
      { target: "claude", label: "Claude Code", skillInstalled: true },
    ],
    connectors: [
      { id: "codex", supportsUninstallSkill: true, state: "ready" },
      { id: "claude", supportsUninstallSkill: true, state: "ready" },
    ],
  });
  // Deliberately click in the same stack as the cache write. React has not
  // rendered the updated query result yet, so the action must read the cache.
  trigger.click();
  const card = await until(() => dialogOption("同时卸载已安装的 qbase-vault Skill"));
  assert.match(card.textContent, /Codex、Claude Code/);
});

test("a failed Skill removal keeps the service running and returns focus", async t => {
  const { client, bridge, queryClient } = await mount(t, "desktop", "settings");
  const calls = [];
  let statusReads = 0;
  const readStatus = client.integrationsStatus.bind(client);
  client.integrationsStatus = async (...args) => {
    statusReads += 1;
    return readStatus(...args);
  };
  bridge.autostart.setEnabled = async enabled => {
    calls.push("autostart:" + enabled);
    return { supported: true, enabled };
  };
  bridge.serviceLifecycle.run = async action => {
    calls.push("run:" + action);
    return { supported: true };
  };
  client.uninstallIntegrationSkill = async target => {
    calls.push(target);
    throw Error("Skill 目录存在本地改动");
  };
  await until(() => queryClient.getQueryData(qbaseKeys.integrationsStatus));
  const trigger = await until(() => button("卸载服务…"));
  await until(() => !trigger.disabled && trigger.getAttribute("aria-disabled") !== "true");
  trigger.focus();
  trigger.click();
  const skillCard = await until(() => dialogOption("同时卸载已安装的 qbase-vault Skill"));
  skillCard.querySelector('input[type="checkbox"]').click();
  const before = statusReads;
  await click("卸载本地服务");
  await until(() => document.body.textContent.includes("未能卸载 Codex 的 qbase-vault Skill，已取消卸载。"));
  await until(() => document.body.textContent.includes("Skill 目录存在本地改动"));
  // Nothing after the failed Skill may run, and the uninstall button takes focus back.
  await until(() => document.activeElement === trigger);
  assert.deepEqual(calls, ["codex"]);
  assert.ok(statusReads > before, "integrations status is refreshed after a partial removal");
  assert.ok(button("卸载服务…"));
});

for (const mode of ["cancel", "confirm"]) {
  test("restart asks for confirmation before touching the local service: " + mode, async t => {
    const { bridge } = await mount(t, "desktop", "settings");
    const calls = [];
    bridge.serviceLifecycle.run = async action => {
      calls.push(action);
      return { supported: true };
    };
    const trigger = await until(() => button("重启服务"));
    trigger.focus();
    trigger.click();
    const dialog = await until(() => document.querySelector('[role="dialog"]'));
    assert.match(dialog.textContent, /将短暂关闭所有已打开的窗口并重新启动本地服务/);
    assert.match(dialog.textContent, /你的知识库、笔记与备份均不受影响/);
    assert.doesNotMatch(dialog.textContent, /同时关闭桌面端开机自动启动/);
    const confirm = [...dialog.querySelectorAll("button")].find(node => buttonLabel(node) === "重启本地服务");
    assert.ok(confirm, "confirmation keeps the 重启本地服务 label");
    if (mode === "cancel") {
      await click("取消");
      await until(() => !document.querySelector('[role="dialog"]'));
      assert.deepEqual(calls, []);
      // Cancelling leaves the service untouched and the trigger idle.
      assert.equal(button("重启中…"), undefined);
      assert.ok(button("重启服务"));
      return;
    }
    confirm.click();
    await until(() => calls.includes("restart"));
    assert.deepEqual(calls, ["restart"]);
    await until(() => document.body.textContent.includes("本地服务已重启"));
  });
}

test("settings persists theme and follows remote preference changes", async t => {
  const { client, queryClient } = await mount(t, "desktop", "settings");
  await click("深色");
  await until(() => queryClient.getQueryData(qbaseKeys.preferences)?.theme === "dark");
  const signal = new AbortController().signal;
  assert.equal((await client.preferences(signal)).theme, "dark");
  await client.preferences(signal, { theme: "light", preferredAiLauncher: "codex" });
  await until(() => useAppStore.getState().preferredAiLauncher === "codex");
  assert.equal(document.documentElement.dataset.theme, "light");
  useAppStore.getState().setPreferredAiLauncher("claude");
  await until(() => queryClient.getQueryData(qbaseKeys.preferences)?.preferredAiLauncher === "claude");
});

for (const mode of ["legacy", "read", "failed"]) {
  test("preferences fallback: " + mode, async t => {
    let writes = 0;
    await mount(t, "desktop", "settings", false, client => {
      if (mode === "legacy") client.initialHealth.capabilities = [];
      if (mode === "read") client.scope = "read";
      const request = client.preferences;
      client.preferences = async (signal, patch) => {
        assert.notEqual(mode, "legacy");
        if (!patch) return request(signal);
        writes++;
        throw Error("write failed");
      };
    });
    await click("深色");
    if (mode === "failed") {
      await until(() => document.body.textContent.includes("界面偏好保存失败"));
      assert.equal(document.documentElement.dataset.theme, "light");
      assert.equal(writes, 1);
    } else {
      await until(() => document.documentElement.dataset.theme === "dark");
      assert.equal(writes, 0);
    }
  });
}

for (const surface of ["settings", "main"]) {
  test(surface + " refreshes preferences on focus without an SSE stream", async t => {
    let stored = { theme: "light", preferredAiLauncher: null };
    let watches = 0;
    await mount(t, "desktop", surface, false, client => {
      client.events = async (_key, _signal, _event, _retry, limit) => {
        watches++;
        limit?.();
      };
      client.preferences = async () => stored;
    });
    await until(() => watches && document.documentElement.dataset.theme === "light");
    stored = { theme: "dark", preferredAiLauncher: "codex" };
    window.dispatchEvent(new Event("focus"));
    await until(() => document.documentElement.dataset.theme === "dark");
    assert.equal(useAppStore.getState().preferredAiLauncher, "codex");
  });
}

test("legacy service accepts same-origin theme storage events without preferences HTTP", async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: dom.localStorage });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  });
  localStorage.setItem("qbase.theme", "light");
  let calls = 0;
  await mount(t, "desktop", "settings", false, client => {
    client.initialHealth.capabilities = [];
    client.preferences = async () => { calls++; throw Error(); };
  });
  await until(() => document.documentElement.dataset.theme === "light");
  localStorage.setItem("qbase.theme", "dark");
  window.dispatchEvent(new dom.StorageEvent("storage", { key: "qbase.theme", newValue: "dark" }));
  window.dispatchEvent(new Event("focus"));
  await until(() => document.documentElement.dataset.theme === "dark");
  assert.equal(calls, 0);
});

for (const host of ["browser-ro", "browser-rw", "desktop", "legacy"]) {
  test("settings log action " + host, async t => {
    let calls = 0;
    const { router } = await mount(t, host === "legacy" ? "browser-rw" : host,
      host === "desktop" ? "settings" : "main", false, client => {
        if (host === "legacy") client.initialHealth.capabilities = [];
        client.openLogs = async () => { calls++; };
      });
    if (host !== "desktop") await router.navigate({ to: "/settings" });
    await until(() => document.body.textContent.includes("运行中"));
    if (host === "browser-ro" || host === "legacy") assert.equal(button("打开日志目录"), undefined);
    else {
      await until(() => button("打开日志目录"));
      const actions = [...document.querySelectorAll(".service-actions button")].map(buttonLabel);
      assert.deepEqual(actions, host === "desktop"
        ? ["重启服务", "修复服务", "卸载服务…", "打开日志目录"]
        : ["打开日志目录"]);
      await click("打开日志目录");
      assert.equal(calls, 1);
    }
  });
}
