import { members } from "./client-members.mjs";
import test from "node:test";
import assert from "node:assert/strict";

import { connect as connectClient } from "../src/client.ts";
import { createHostSession } from "../src/platform/host/host-session.ts";
import { createProductionHost } from "../src/platform/host/production-host.ts";

function createSession() {
  const { connection, presentation } = createHostSession();
  return {
    host: createProductionHost(presentation),
    shellHint: connection.shellHint,
    connect: (...args) => connectClient(connection, ...args),
  };
}

const VALID_TOKEN = "a".repeat(64);
const OTHER_TOKEN = "b".repeat(64);
const STORAGE_KEY = "qbase:browser-session:v1";

function createMockStorage() {
  const store = new Map();
  const calls = [];
  return {
    store,
    calls,
    api: {
      getItem(key) {
        calls.push(["getItem", key]);
        return store.has(key) ? store.get(key) : null;
      },
      setItem(key, value) {
        calls.push(["setItem", key, value]);
        store.set(key, String(value));
      },
      removeItem(key) {
        calls.push(["removeItem", key]);
        store.delete(key);
      },
      clear() {
        calls.push(["clear"]);
        store.clear();
      },
    },
  };
}

function setupBrowserEnv(t, { hash = "", desktopSession = undefined, tauriInvoke = undefined } = {}) {
  const storage = createMockStorage();
  const listeners = new Map();
  let replacedUrl = "";
  globalThis.window = {
    ...(desktopSession ? { qbaseSession: desktopSession } : {}),
    ...(tauriInvoke ? { __TAURI_INTERNALS__: { invoke: tauriInvoke } } : {}),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
  };
  globalThis.location = {
    hash,
    origin: "http://127.0.0.1:4321",
  };
  globalThis.history = {
    replaceState(_state, _title, url) {
      replacedUrl = String(url);
    },
  };
  globalThis.localStorage = storage.api;
  const origFetch = globalThis.fetch;
  t.after(() => {
    delete globalThis.window;
    delete globalThis.location;
    delete globalThis.history;
    delete globalThis.localStorage;
    globalThis.fetch = origFetch;
  });
  return {
    storage,
    listeners,
    getReplacedUrl: () => replacedUrl,
    dispatchStorage(event) {
      for (const fn of [...(listeners.get("storage") ?? [])]) fn(event);
    },
  };
}

test("browser ticket exchange persists real scope and expires_at in localStorage and strips hash", async (t) => {
  const env = setupBrowserEnv(t, { hash: "#ticket=" + "c".repeat(64) });
  const expiresAt = Date.now() + 12 * 60 * 60 * 1000;
  globalThis.fetch = async (url, init) => {
    if (url === "/v1/health") {
      return Response.json({ ok: true, exitCode: 0, data: { instance_id: "inst-1" } });
    }
    if (url === "/v1/auth/exchange") {
      assert.equal(init.method, "POST");
      return Response.json({
        ok: true,
        data: { session_token: VALID_TOKEN, scope: "read_write", expires_at: expiresAt },
      });
    }
    throw Error("Unexpected fetch: " + url);
  };

  const mod = createSession();
  assert.equal(env.getReplacedUrl(), "/");
  let stopped = false;
  const client = await mod.connect(() => {
    stopped = true;
  });
  assert.deepEqual(Object.keys(client).sort(), [...members].sort());
  assert.equal(stopped, false);
  assert.equal(client.scope, "read_write");
  assert.equal(client.isActive(), true);

  const saved = JSON.parse(env.storage.store.get(STORAGE_KEY));
  assert.deepEqual(saved, {
    instanceId: "inst-1",
    token: VALID_TOKEN,
    scope: "read_write",
    expiresAt,
  });
});

test("browser reload rehydrates valid session and rejects mismatched instance_id or expired session without sending Bearer", async (t) => {
  const future = Date.now() + 60_000;
  for (const scenario of ["mismatch", "expired", "bad-token"]) {
    const env = setupBrowserEnv(t, { hash: "" });
    env.storage.store.set(
      STORAGE_KEY,
      JSON.stringify({
        instanceId: scenario === "mismatch" ? "old-inst" : "inst-2",
        token: scenario === "bad-token" ? "not-hex" : VALID_TOKEN,
        scope: "read_write",
        expiresAt: scenario === "expired" ? Date.now() - 1000 : future,
      }),
    );
    const seenAuth = [];
    globalThis.fetch = async (url, init) => {
      const auth = init?.headers?.Authorization;
      if (auth) seenAuth.push(auth);
      if (url === "/v1/health") {
        return Response.json({ ok: true, exitCode: 0, data: { instance_id: "inst-2" } });
      }
      throw Error("Unexpected fetch: " + url);
    };
    const mod = createSession();
    await assert.rejects(() => mod.connect(() => {}));
    assert.equal(seenAuth.length, 0, `${scenario} must never send old Bearer token`);
    assert.equal(env.storage.store.has(STORAGE_KEY), false, `${scenario} must clear localStorage`);
  }

  // Valid stored session rehydrates cleanly.
  const env = setupBrowserEnv(t, { hash: "" });
  env.storage.store.set(
    STORAGE_KEY,
    JSON.stringify({
      instanceId: "inst-ok",
      token: VALID_TOKEN,
      scope: "read_write",
      expiresAt: future,
    }),
  );
  globalThis.fetch = async (url) => {
    if (url === "/v1/health") return Response.json({ ok: true, exitCode: 0, data: { instance_id: "inst-ok" } });
    throw Error("Unexpected fetch: " + url);
  };
  const mod = createSession();
  const client = await mod.connect(() => {});
  assert.equal(client.scope, "read_write");
  assert.equal(client.isActive(), true);
});

test("storage event disconnects tab on clear or token replacement without wiping newer valid session", async (t) => {
  const future = Date.now() + 60_000;
  // Case 1: cleared by another tab -> stop immediately.
  {
    const env = setupBrowserEnv(t, { hash: "" });
    env.storage.store.set(
      STORAGE_KEY,
      JSON.stringify({ instanceId: "inst-s", token: VALID_TOKEN, scope: "read_write", expiresAt: future }),
    );
    globalThis.fetch = async (url) => {
      if (url === "/v1/health") return Response.json({ ok: true, exitCode: 0, data: { instance_id: "inst-s" } });
      throw Error("Unexpected fetch: " + url);
    };
    const mod = createSession();
    let stopped = 0;
    const client = await mod.connect(() => {
      stopped++;
    });
    env.storage.store.delete(STORAGE_KEY);
    env.dispatchStorage({ key: STORAGE_KEY, newValue: null });
    assert.equal(stopped, 1);
    assert.equal(client.isActive(), false);
  }

  // Case 2: another tab writes a new valid session for same instanceId -> stop this tab, keep new storage intact.
  {
    const env = setupBrowserEnv(t, { hash: "" });
    env.storage.store.set(
      STORAGE_KEY,
      JSON.stringify({ instanceId: "inst-s", token: VALID_TOKEN, scope: "read_write", expiresAt: future }),
    );
    globalThis.fetch = async (url) => {
      if (url === "/v1/health") return Response.json({ ok: true, exitCode: 0, data: { instance_id: "inst-s" } });
      throw Error("Unexpected fetch: " + url);
    };
    const mod = createSession();
    let stopped = 0;
    const client = await mod.connect(() => {
      stopped++;
    });
    const newer = JSON.stringify({
      instanceId: "inst-s",
      token: OTHER_TOKEN,
      scope: "read_write",
      expiresAt: future + 1000,
    });
    env.storage.store.set(STORAGE_KEY, newer);
    env.dispatchStorage({ key: STORAGE_KEY, newValue: newer });
    assert.equal(stopped, 1);
    assert.equal(client.isActive(), false);
    assert.equal(env.storage.store.get(STORAGE_KEY), newer);
  }
});

test("SSE 429 LIMIT degrades gracefully without expiring session or clearing localStorage", async (t) => {
  const env = setupBrowserEnv(t, { hash: "" });
  const stored = JSON.stringify({
    instanceId: "inst-429",
    token: VALID_TOKEN,
    scope: "read_write",
    expiresAt: Date.now() + 60_000,
  });
  env.storage.store.set(STORAGE_KEY, stored);
  globalThis.fetch = async (url) => {
    if (url === "/v1/health") return Response.json({ ok: true, exitCode: 0, data: { instance_id: "inst-429" } });
    if (url === "/v1/events") return new Response(JSON.stringify({ ok: false, code: "LIMIT" }), { status: 429 });
    throw Error("Unexpected fetch: " + url);
  };
  const mod = createSession();
  let stopped = false;
  let limited = 0;
  let reconnected = 0;
  const client = await mod.connect(() => {
    stopped = true;
  });
  const ac = new AbortController();
  await client.events(
    "",
    ac.signal,
    () => {},
    () => {
      reconnected++;
    },
    () => {
      limited++;
    },
  );
  assert.equal(limited, 1);
  assert.equal(reconnected, 0);
  assert.equal(stopped, false);
  assert.equal(client.isActive(), true);
  assert.equal(env.storage.store.get(STORAGE_KEY), stored);
});

test("disconnect posts /v1/auth/logout, clears localStorage and stops client", async (t) => {
  const env = setupBrowserEnv(t, { hash: "" });
  env.storage.store.set(
    STORAGE_KEY,
    JSON.stringify({
      instanceId: "inst-out",
      token: VALID_TOKEN,
      scope: "read_write",
      expiresAt: Date.now() + 60_000,
    }),
  );
  let logoutCalled = false;
  globalThis.fetch = async (url, init) => {
    if (url === "/v1/health") return Response.json({ ok: true, exitCode: 0, data: { instance_id: "inst-out" } });
    if (url === "/v1/auth/logout") {
      logoutCalled = true;
      assert.equal(init.method, "POST");
      assert.equal(init.body, "{}");
      assert.equal(init.headers.Authorization, "Bearer " + VALID_TOKEN);
      return Response.json({ ok: true, data: null });
    }
    throw Error("Unexpected fetch: " + url);
  };
  const mod = createSession();
  let stopped = 0;
  const client = await mod.connect(() => {
    stopped++;
  });
  await client.disconnect();
  assert.equal(logoutCalled, true);
  assert.equal(stopped, 1);
  assert.equal(client.isActive(), false);
  assert.equal(env.storage.store.has(STORAGE_KEY), false);
});

test("disconnect verifies instance_id before sending /v1/auth/logout and never leaks Bearer on port reuse", async (t) => {
  const env = setupBrowserEnv(t, { hash: "" });
  env.storage.store.set(
    STORAGE_KEY,
    JSON.stringify({
      instanceId: "inst-orig",
      token: VALID_TOKEN,
      scope: "read_write",
      expiresAt: Date.now() + 60_000,
    }),
  );
  let reused = false;
  let logoutCalled = false;
  const seenBearer = [];
  globalThis.fetch = async (url, init) => {
    if (init?.headers?.Authorization) seenBearer.push(init.headers.Authorization);
    if (url === "/v1/health") {
      return Response.json({ ok: true, exitCode: 0, data: { instance_id: reused ? "inst-reused" : "inst-orig" } });
    }
    if (url === "/v1/auth/logout") {
      logoutCalled = true;
      return Response.json({ ok: true, data: null });
    }
    throw Error("Unexpected fetch: " + url);
  };
  const mod = createSession();
  let stopped = 0;
  const client = await mod.connect(() => {
    stopped++;
  });
  reused = true;
  await client.disconnect();
  assert.equal(logoutCalled, false);
  assert.deepEqual(seenBearer, ["Bearer " + VALID_TOKEN]);
  assert.equal(stopped, 1);
  assert.equal(client.isActive(), false);
  assert.equal(env.storage.store.has(STORAGE_KEY), false);
});

test("delayed 401 on an old tab never deletes a newer session written by another tab", async (t) => {
  const env = setupBrowserEnv(t, { hash: "" });
  const future = Date.now() + 60_000;
  env.storage.store.set(
    STORAGE_KEY,
    JSON.stringify({ instanceId: "inst-race", token: VALID_TOKEN, scope: "read_write", expiresAt: future }),
  );
  let otherTab;
  const newer = JSON.stringify({
    instanceId: "inst-race",
    token: OTHER_TOKEN,
    scope: "read_write",
    expiresAt: future + 60_000,
  });
  globalThis.fetch = async (url) => {
    if (url === "/v1/health") return Response.json({ ok: true, exitCode: 0, data: { instance_id: "inst-race" } });
    if (url === "/v1/auth/exchange") return Response.json({
      data: { session_token: OTHER_TOKEN, scope: "read_write", expires_at: future + 60_000 },
    });
    if (url === "/v1/vaults") {
      // Delay the old response until a second connection has exchanged its own ticket.
      location.hash = "#ticket=second";
      otherTab = await createSession().connect(() => assert.fail("new tab stopped"));
      return new Response(JSON.stringify({ ok: false, code: "UNAUTHORIZED" }), { status: 401 });
    }
    throw Error("Unexpected fetch: " + url);
  };
  const mod = createSession();
  let stopped = 0;
  const client = await mod.connect(() => {
    stopped++;
  });
  await assert.rejects(() => client.read("vaults", (x) => x, new AbortController().signal));
  assert.equal(stopped, 1);
  assert.equal(client.isActive(), false);
  assert.equal(otherTab.isActive(), true);
  assert.equal(env.storage.store.get(STORAGE_KEY), newer);
});

test("in-memory expiresAt check stops expired browser session before sending Bearer and rejects invalid exchange expires_at", async (t) => {
  // Reject missing/expired expires_at from /v1/auth/exchange.
  {
    const env = setupBrowserEnv(t, { hash: "#ticket=" + "d".repeat(64) });
    globalThis.fetch = async (url) => {
      if (url === "/v1/health") return Response.json({ ok: true, exitCode: 0, data: { instance_id: "inst-exp" } });
      if (url === "/v1/auth/exchange") {
        return Response.json({ ok: true, data: { session_token: VALID_TOKEN, scope: "read_write" } });
      }
      throw Error("Unexpected fetch: " + url);
    };
    const mod = createSession();
    await assert.rejects(() => mod.connect(() => {}));
    assert.equal(env.storage.store.has(STORAGE_KEY), false);
  }

  // Expire while active -> next request stops locally without sending Bearer.
  {
    const env = setupBrowserEnv(t, { hash: "" });
    // Load the module before stamping expiresAt so the dynamic import cost cannot
    // eat the short lifetime this case is asserting on.
    const mod = createSession();
    env.storage.store.set(
      STORAGE_KEY,
      JSON.stringify({
        instanceId: "inst-exp2",
        token: VALID_TOKEN,
        scope: "read_write",
        expiresAt: Date.now() + 120,
      }),
    );
    const seenBearer = [];
    globalThis.fetch = async (url, init) => {
      if (init?.headers?.Authorization) seenBearer.push(init.headers.Authorization);
      if (url === "/v1/health") return Response.json({ ok: true, exitCode: 0, data: { instance_id: "inst-exp2" } });
      throw Error("Unexpected fetch: " + url);
    };
    let stopped = 0;
    const client = await mod.connect(() => {
      stopped++;
    });
    await new Promise((r) => setTimeout(r, 150));
    await assert.rejects(() => client.read("vaults", (x) => x, new AbortController().signal));
    assert.deepEqual(seenBearer, ["Bearer " + VALID_TOKEN]);
    assert.equal(stopped, 1);
    assert.equal(client.isActive(), false);
    assert.equal(env.storage.store.has(STORAGE_KEY), false);
  }
});

test("desktop mode never touches localStorage or attaches storage listeners", async (t) => {
  const env = setupBrowserEnv(t, {
    desktopSession: { token: VALID_TOKEN, scope: "read_write", surface: "main" },
  });
  globalThis.fetch = async (url) => {
    if (url === "/v1/health") return Response.json({ ok: true, exitCode: 0, data: { instance_id: "inst-desk" } });
    if (url === "/v1/vaults") return new Response(JSON.stringify({ ok: false, code: "UNAUTHORIZED" }), { status: 401 });
    throw Error("Unexpected fetch: " + url);
  };
  const mod = createSession();
  assert.equal(mod.host.desktop, true);
  let stopped = 0;
  const client = await mod.connect(() => {
    stopped++;
  });
  assert.equal(env.listeners.get("storage")?.size ?? 0, 0);
  await assert.rejects(() => client.read("vaults", (x) => x, new AbortController().signal));
  assert.equal(stopped, 1);
  await client.disconnect();
  assert.deepEqual(env.storage.calls, []);
});

test("unregister posts only an empty object and decodes additive response fields", async (t) => {
  setupBrowserEnv(t, { desktopSession: { token: VALID_TOKEN, scope: "read_write", surface: "main" } });
  const vaultKey = "vk_1234567890abcdef";
  globalThis.fetch = async (url, init) => {
    if (url === "/v1/health") return Response.json({ ok: true, exitCode: 0, data: { instance_id: "desk" } });
    assert.equal(url, "/v1/vaults/" + vaultKey + "/unregister");
    assert.equal(init.method, "POST");
    assert.equal(init.body, "{}");
    return Response.json({ ok: true, exitCode: 0, data: { vaultKey, removed: true, future: 1 } });
  };
  const { connect } = createSession();
  const client = await connect(() => {});
  assert.equal((await client.unregisterVault(vaultKey)).removed, true);
  const { decodeVaultUnregister } = await import("@qbase/core/daemon-protocol");
  assert.throws(() => decodeVaultUnregister({ vaultKey, removed: "true" }));
  assert.throws(() => decodeVaultUnregister({ vaultKey: "bad", removed: true }));
});

test("unknown SSE without vaultKey skips full refresh and preserves the next event", async (t) => {
  const env = setupBrowserEnv(t, { hash: "" });
  env.storage.store.set(STORAGE_KEY, JSON.stringify({
    instanceId: "inst-events", token: VALID_TOKEN, scope: "read", expiresAt: Date.now() + 60_000,
  }));
  const key = "vk_0123456789abcdef";
  const frames = [{ type: "future.notice" }, { type: "vault.dirty", vaultKey: key }]
    .map(event => "data: " + JSON.stringify({ v: 1, ts: 1, payload: {}, ...event }) + "\n\n");
  globalThis.fetch = async url => {
    if (url === "/v1/health") return Response.json({ ok: true, exitCode: 0, data: { instance_id: "inst-events" } });
    if (url === "/v1/events") return new Response(frames.join(""));
    throw Error("Unexpected fetch: " + url);
  };
  const { connect } = createSession();
  const { createDaemonQueryClient, invalidateAllOperational, invalidateForDaemonEvent, qbaseKeys } =
    await import("../src/data/queries.ts");
  const qc = createDaemonQueryClient();
  qc.setQueryData(qbaseKeys.vaults, []);
  qc.setQueryData(qbaseKeys.status(key), { clean: true });
  const client = await connect(() => {});
  const ac = new AbortController();
  await client.events("", ac.signal, event => {
    if (!event.vaultKey) invalidateAllOperational(qc, key);
    else {
      invalidateForDaemonEvent(qc, event, key);
      ac.abort();
    }
  }, () => assert.fail("unexpected reconnect"));
  assert.equal(qc.getQueryState(qbaseKeys.vaults).isInvalidated, false);
  assert.equal(qc.getQueryState(qbaseKeys.status(key)).isInvalidated, true);
  qc.clear();
});

for (const route of ["events", "vaults/demo/snapshot", "health", "vaults", "bootstrap"]) {
  test("upgrade refusal halts " + route + " without retry, receipt lookup or credential loss", async (t) => {
    const env = setupBrowserEnv(t, { hash: "#/settings" });
    const actions = [];
    window.location = { reload() { actions.push("reload"); } };
    globalThis.sessionStorage = {
      getItem: () => actions.length ? "1" : null,
      setItem(key, value) { actions.push([key, value]); },
    };
    t.after(() => { delete globalThis.sessionStorage; });
    const stored = JSON.stringify({
      instanceId: "same", token: VALID_TOKEN, scope: "read_write", expiresAt: Date.now() + 60000,
    });
    env.storage.store.set(STORAGE_KEY, stored);
    const calls = [];
    const headers = [];
    globalThis.fetch = async (url, init) => {
      const data = { instance_id: "same" };
      if (!init.headers?.Authorization) return Response.json({ data });
      headers.push(init.headers["X-Qbase-Api-Rev"]);
      calls.push(url);
      if (url === "/v1/health") {
        if (route === "health") Object.assign(data, { api_rev: 2, min_ui_rev: 2 });
        return Response.json({ ok: true, exitCode: 0, data });
      }
      return Response.json({
        ok: false, code: "UPGRADE_REQUIRED", error: "upgrade", target: "ui", min_ui_rev: 2,
      }, { status: 409 });
    };
    const { connect } = createSession();
    let upgrade, expired = 0, retries = 0;
    const connecting = connect(() => expired++, (state) => { upgrade = state; });
    if (route === "health") {
      await assert.rejects(connecting);
    } else {
      const client = await connecting;
      assert.equal(client.initialHealth.instance_id, "same");
      const signal = AbortSignal.timeout(2000);
      if (route === "events") {
        await client.events("", signal, () => {}, () => retries++);
      } else if (route === "bootstrap") {
        await assert.rejects(client.readBootstrap(undefined, signal), { name: "UpgradeRefusal" });
      } else if (route === "vaults") {
        await assert.rejects(client.read(route, x => x, signal));
      } else {
        assert.deepEqual(await client.write("demo", "snapshot", "fp", {}), {
          outcome: "failed", code: "UPGRADE_REQUIRED", error: "upgrade",
        });
      }
      assert.equal(client.isActive(), false);
      await assert.rejects(client.read("vaults", x => x, signal));
    }
    assert.equal("instanceId" in upgrade, false);
    assert.equal("token" in upgrade, false);
    assert.equal(upgrade.reload.available(), true);
    upgrade.reload.run();
    upgrade.reload.run();
    assert.deepEqual(actions, [["qbase:upgrade-reload:same", "1"], "reload"]);
    assert.equal(upgrade.target, "ui");
    assert.equal(upgrade.canReload, true);
    assert.equal(upgrade.minUiRev, 2);
    assert.equal(expired, 0);
    assert.equal(retries, 0);
    assert.deepEqual(calls, route === "health" ? ["/v1/health"] : ["/v1/health", "/v1/" + route]);
    assert.deepEqual(headers, calls.map(() => "1"));
    assert.equal(env.storage.store.get(STORAGE_KEY), stored);
  });
}

for (const hash of ["", "#/settings"]) {
  test("authenticated health must confirm the instance before mounting " + (hash || "main"), async (t) => {
    const env = setupBrowserEnv(t, { hash });
    const { connect } = createSession();
    for (const data of [{}, { instance_id: "" }, { instance_id: "other" }]) {
      env.storage.store.set(STORAGE_KEY, JSON.stringify({
        instanceId: "same", token: VALID_TOKEN, scope: "read", expiresAt: Date.now() + 60000,
      }));
      let authenticated = 0;
      globalThis.fetch = async (_url, init) => {
        if (!init.headers?.Authorization) return Response.json({ data: { instance_id: "same" } });
        authenticated++;
        return Response.json({ ok: true, exitCode: 0, data });
      };
      await assert.rejects(connect(() => {}), /会话失效/);
      assert.equal(authenticated, 1);
    }
  });
}

test("ticket exchange with failed persistence cannot offer reload", async (t) => {
  const env = setupBrowserEnv(t, { hash: "#ticket=" + "c".repeat(64) });
  // Even a coincidentally matching prior record does not prove this publication worked.
  env.storage.store.set(STORAGE_KEY, JSON.stringify({
    instanceId: "same", token: VALID_TOKEN, scope: "read", expiresAt: Date.now() + 60000,
  }));
  let attempts = 0;
  env.storage.api.setItem = () => {
    attempts++;
    throw new DOMException("full", "QuotaExceededError");
  };
  globalThis.fetch = async (url, init) => {
    if (url === "/v1/auth/exchange") return Response.json({
      data: { session_token: VALID_TOKEN, scope: "read", expires_at: Date.now() + 60000 },
    });
    const data = { instance_id: "same" };
    if (init.headers?.Authorization) Object.assign(data, { api_rev: 2, min_ui_rev: 2 });
    return Response.json({ ok: true, exitCode: 0, data });
  };
  const { connect } = createSession();
  let upgrade;
  await assert.rejects(connect(() => {}, state => { upgrade = state; }));
  assert.equal(attempts, 1);
  assert.equal(upgrade.target, "ui");
  assert.equal(upgrade.canReload, false);
});

for (const reason of ["upgrade", "expired"]) {
  test("manual vault check aborts on " + reason, async (t) => {
    const env = setupBrowserEnv(t);
    env.storage.store.set(STORAGE_KEY, JSON.stringify({
      instanceId: "same", token: VALID_TOKEN, scope: "read", expiresAt: Date.now() + 60000,
    }));
    const started = Promise.withResolvers();
    globalThis.fetch = async (url, init) => {
      if (url === "/v1/health") return Response.json({ ok: true, exitCode: 0, data: { instance_id: "same" } });
      if (url === "/v1/vaults/demo/check") {
        started.resolve(init.signal);
        return new Promise((_, reject) => {
          init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
        });
      }
      return Response.json({ ok: false, code: "UPGRADE_REQUIRED", error: "upgrade" }, { status: 409 });
    };
    const { connect } = createSession();
    let upgrade;
    const client = await connect(() => {}, state => { upgrade = state; });
    const caller = AbortSignal.timeout(30000);
    const checked = assert.rejects(client.read("vaults/demo/check", x => x, caller), { name: "AbortError" });
    const signal = await started.promise;
    assert.equal(signal.aborted, false);
    if (reason === "upgrade") {
      await assert.rejects(client.read("vaults", x => x, caller));
      assert.equal(upgrade.target, undefined);
      assert.equal(upgrade.canReload, false);
    } else {
      env.dispatchStorage({ key: STORAGE_KEY, newValue: null });
    }
    assert.equal(signal.aborted, true);
    assert.equal(caller.aborted, false);
    await checked;
  });
}

for (const status of [200, 404, 409, 503]) {
  test("cold main performs one request after authenticated health, bootstrap " + status, async (t) => {
    setupBrowserEnv(t, { desktopSession: {
      token: VALID_TOKEN, scope: "read", surface: "main", shell_hint: "welcome",
    } });
    const { connect, shellHint } = createSession();
    const { hydrateBootstrap } = await import("../src/data/bootstrap.ts");
    const { createDaemonQueryClient, qbaseKeys } = await import("../src/data/queries.ts");
    const cache = createDaemonQueryClient();
    t.after(() => cache.clear());
    assert.equal(shellHint, "welcome");
    const calls = [];
    const key = "vk_1234567890abcdef";
    globalThis.fetch = async (url, init) => {
      const auth = init.headers?.Authorization;
      calls.push([url, !!auth]);
      if (url === "/v1/health") return Response.json({
        ok: true, exitCode: 0, data: { instance_id: "same", capabilities: ["http.bootstrap.v1"] },
      });
      assert.equal(auth, "Bearer " + VALID_TOKEN);
      assert.equal(init.headers["X-Qbase-Api-Rev"], "1");
      if (status === 200) return Response.json({ ok: true, exitCode: 0, data: { bootstrap_version: 1, vaults: [] } });
      const code = status === 409 ? "UPGRADE_REQUIRED" : status === 404 ? "NOT_FOUND" : "DRAINING";
      return Response.json({ ok: false, code, error: code }, { status });
    };
    let upgrade;
    const connecting = connect(() => assert.fail("unexpected disconnect"), state => { upgrade = state; },
      (reader, health, signal) => hydrateBootstrap(cache, reader, health, key, signal));
    if (status === 409) {
      await assert.rejects(connecting, { name: "UpgradeRefusal" });
      assert.equal(upgrade.message, "UPGRADE_REQUIRED");
    } else {
      assert.ok((await connecting).isActive());
    }
    assert.deepEqual(cache.getQueryData(qbaseKeys.vaults), status === 200 ? [] : undefined);
    assert.deepEqual(calls.slice(calls.findIndex(([, auth]) => auth)), [
      ["/v1/health", true], ["/v1/bootstrap?vaultKey=" + key, true],
    ]);
  });
}

test("a vault unregistered during bootstrap causes a membership refresh and a global SSE watch", { timeout: 3000 }, async (t) => {
  setupBrowserEnv(t, { desktopSession: { token: VALID_TOKEN, scope: "read", surface: "main" } });
  const { createDaemonQueryClient, qbaseKeys } = await import("../src/data/queries.ts");
  const { hydrateBootstrap } = await import("../src/data/bootstrap.ts");
  const { connect } = createSession();
  const key = "vk_1234567890abcdef";
  const vault = { vaultKey: key, name: "demo", writable: false, status: "ready", warnings: [], vaultFingerprint: null };
  const cache = createDaemonQueryClient();
  t.after(() => cache.clear());
  const watches = [];
  const ok = data => Response.json({ ok: true, exitCode: 0, data });
  globalThis.fetch = async url => {
    if (url === "/v1/health") return ok({ instance_id: "same", capabilities: ["http.bootstrap.v1"] });
    if (url === "/v1/bootstrap") return ok({ bootstrap_version: 1, vaults: [vault], activeVaultKey: key });
    watches.push(url);
    if (url === "/v1/events?vaultKey=" + key) {
      return Response.json({ ok: false, code: "CONFLICT", error: "CONFLICT" }, { status: 409 });
    }
    const ready = { v: 1, type: "ready", ts: 1, payload: { instance_id: "same", watch: "global" } };
    return new Response("data: " + JSON.stringify(ready) + "\n\n");
  };
  const client = await connect(() => {}, undefined,
    (reader, health, signal) => hydrateBootstrap(cache, reader, health, "", signal));
  assert.deepEqual(cache.getQueryData(qbaseKeys.vaults), [vault]);
  const controller = new AbortController();
  const events = [];
  await client.events(key, controller.signal, event => {
    events.push(event.type);
    if (event.type === "ready") controller.abort();
  }, () => controller.abort());
  assert.deepEqual(events, ["vaults.changed", "ready"]);
  assert.deepEqual(watches, [...Array(4).fill("/v1/events?vaultKey=" + key), "/v1/events"]);
  assert.ok(client.isActive());
});

for (const phase of ["headers", "body", "cache commit"]) {
  test("browser expiry while awaiting bootstrap " + phase + " ends the session before cache writes", async (t) => {
    const env = setupBrowserEnv(t);
    const { createDaemonQueryClient } = await import("../src/data/queries.ts");
    const { hydrateBootstrap } = await import("../src/data/bootstrap.ts");
    const { connect } = createSession();
    const cache = createDaemonQueryClient();
    t.after(() => cache.clear());
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const expiresAt = now + 1000;
    env.storage.store.set(STORAGE_KEY, JSON.stringify({ instanceId: "same", token: VALID_TOKEN, scope: "read", expiresAt }));
    globalThis.fetch = async url => {
      if (url === "/v1/health") return Response.json({
        ok: true, exitCode: 0, data: { instance_id: "same", capabilities: ["http.bootstrap.v1"] },
      });
      assert.equal(url, "/v1/bootstrap");
      if (phase === "headers") now = expiresAt;
      return {
        status: 200,
        async text() {
          if (phase === "body") now = expiresAt;
          return JSON.stringify({ ok: true, exitCode: 0, data: { bootstrap_version: 1, vaults: [] } });
        },
      };
    };
    let stopped = 0;
    const connecting = connect(() => stopped++, undefined, (reader, health, signal) =>
      hydrateBootstrap(cache, {
        ...reader,
        async readBootstrap(...args) {
          const payload = await reader.readBootstrap(...args);
          if (phase === "cache commit") now = expiresAt;
          return payload;
        },
      }, health, "", signal));
    await assert.rejects(connecting, /会话失效/);
    assert.equal(stopped, 1);
    assert.equal(env.storage.store.has(STORAGE_KEY), false);
    assert.equal(cache.getQueryCache().getAll().length, 0);
  });
}

for (const changed of [false, true]) {
  test("SSE conflict " + (changed ? "stops retries when selection changes" : "recovers a ready same-key watch"),
    { timeout: 3000 }, async (t) => {
      setupBrowserEnv(t, { desktopSession: { token: VALID_TOKEN, scope: "read", surface: "main" } });
      const { connect } = createSession();
      const key = "vk_1234567890abcdef";
      const watches = [];
      const controller = new AbortController();
      globalThis.fetch = async url => {
        if (url === "/v1/health") return Response.json({ ok: true, exitCode: 0, data: { instance_id: "same" } });
        watches.push(url);
        if (watches.length === 1) {
          return Response.json({ ok: false, code: "CONFLICT", error: "CONFLICT" }, { status: 409 });
        }
        const frames = [
          { type: "ready", payload: { instance_id: "same", watch: "active" } },
          { type: "vault.mutated", payload: {} },
        ];
        return new Response(frames.map(event =>
          "data: " + JSON.stringify({ v: 1, ts: 1, vaultKey: key, ...event }) + "\n\n").join(""));
      };
      const client = await connect(() => {});
      const events = [];
      await client.events(key, controller.signal, event => {
        events.push(event.type);
        if (changed) queueMicrotask(() => controller.abort());
        if (event.type === "vault.mutated") controller.abort();
      }, () => controller.abort());
      assert.deepEqual(events, changed ? ["vaults.changed"] : ["vaults.changed", "ready", "vault.mutated"]);
      assert.deepEqual(watches, Array(changed ? 1 : 2).fill("/v1/events?vaultKey=" + key));
    });
}

for (const phase of ["health", "bootstrap-error", "fallback", "connect-return"]) {
  test("browser expiry during " + phase + " terminates the session", async (t) => {
    const env = setupBrowserEnv(t);
    const { connect } = createSession();
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const expiresAt = now + 1000;
    env.storage.store.set(STORAGE_KEY, JSON.stringify({ instanceId: "same", token: VALID_TOKEN, scope: "read", expiresAt }));
    globalThis.fetch = async (url, init) => {
      if (!init.headers?.Authorization) return Response.json({ data: { instance_id: "same" } });
      const health = url === "/v1/health";
      const error = url === "/v1/bootstrap";
      return {
        ok: !error,
        status: error ? 404 : 200,
        async text() {
          if (!health || phase === "health") now = expiresAt;
          return JSON.stringify(error ? { ok: false, code: "NOT_FOUND", error: "missing" }
            : { ok: true, exitCode: 0, data: health ? { instance_id: "same" } : [] });
        },
      };
    };
    let stopped = 0;
    const connecting = connect(() => stopped++, undefined, async () => {
      if (phase === "connect-return") now = expiresAt;
    });
    if (phase === "health" || phase === "connect-return") {
      await assert.rejects(connecting, /会话失效/);
    } else {
      const client = await connecting;
      const reading = phase === "bootstrap-error"
        ? client.readBootstrap(undefined, t.signal)
        : client.read("vaults", value => value, t.signal);
      await assert.rejects(reading, /会话失效/);
      assert.equal(client.isActive(), false);
    }
    assert.equal(stopped, 1);
    assert.equal(env.storage.store.has(STORAGE_KEY), false);
  });
}

test("legacy settings grants do not invoke maintenance commands", async t => {
  setupBrowserEnv(t, { desktopSession: {
    token: VALID_TOKEN, scope: "read_write", surface: "settings", host_capabilities: { autostart: true },
  } });
  window.__TAURI_INTERNALS__ = { invoke: () => assert.fail("legacy command") };
  const { host: client } = createSession();
  assert.equal(client.guiVersion, undefined);
  assert.deepEqual(await client.cliLauncher.getStatus(), { supported: false });
  assert.deepEqual(await client.cliLauncher.ensure(), { supported: false });
  assert.deepEqual(await client.serviceLifecycle.run("repair"), { supported: false });
});

test("settings sends only the parameterless launcher repair and service action", async t => {
  setupBrowserEnv(t, { desktopSession: {
    token: VALID_TOKEN, scope: "read_write", surface: "settings",
    gui_version: "0.2.0-preview.3",
    host_capabilities: { cli_launcher: true, service_lifecycle: true },
  } });
  const calls = [];
  window.__TAURI_INTERNALS__ = { async invoke(cmd, args) {
    calls.push([cmd, args]);
    return cmd === "run_service_action" ? { completed: true } :
      { supported: true, state: cmd === "ensure_cli_launcher" ? "enabled" : "disabled", path: "qbase" };
  } };
  const { host: client } = createSession();
  assert.equal(client.guiVersion, "0.2.0-preview.3");
  assert.equal((await client.cliLauncher.getStatus()).state, "disabled");
  assert.equal((await client.cliLauncher.ensure()).state, "enabled");
  assert.equal((await client.serviceLifecycle.run("restart")).supported, true);
  assert.deepEqual(calls, [
    ["get_cli_launcher_status", {}],
    ["ensure_cli_launcher", {}],
    ["run_service_action", { request: { action: "restart" } }],
  ]);
});

for (const key of ["release_notes", "releaseNotes"]) {
  test("desktop update preserves version and safe text from " + key, async t => {
    const gui_update = { state: "available", available: " 2.1 ", [key]: { summary: "更新", url: "javascript:bad" } };
    setupBrowserEnv(t, { desktopSession: { gui_update } });
    const { guiUpdate } = createSession().host;
    assert.deepEqual(guiUpdate, { state: "available", available: "2.1", releaseNotes: { summary: "更新" } });
  });
}

test("desktop manual GUI hints retain only an allowed download URL", async t => {
  const downloadUrl = "https://dl-qbase.zgq.me/installers/beta/win32-x64/qbase-setup-2.1.exe";
  setupBrowserEnv(t, { desktopSession: { gui_update: { state: "available", available: "2.1", delivery: "manual", download_url: downloadUrl } } });
  const { guiUpdate } = createSession().host;
  assert.deepEqual(guiUpdate, { state: "available", available: "2.1", delivery: "manual", downloadUrl });
});

test("desktop manual GUI hint with an invalid URL becomes unavailable", async t => {
  setupBrowserEnv(t, { desktopSession: { gui_update: { state: "available", available: "2.1", delivery: "manual", download_url: "https://bad.example/setup.exe" } } });
  const { guiUpdate } = createSession().host;
  assert.deepEqual(guiUpdate, { state: "unavailable" });
});

for (const wake of ["focus", "visible", "watchdog", "retry"]) {
  test("SSE keeps a healthy stream and resumes immediately on " + wake, { timeout: 3000 }, async t => {
    const env = setupBrowserEnv(t);
    globalThis.document = { ...window, visibilityState: "hidden" };
    t.after(() => { delete globalThis.document; });
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    env.storage.store.set(STORAGE_KEY, JSON.stringify({
      instanceId: "wake", token: VALID_TOKEN, scope: "read", expiresAt: Date.now() + 600_000,
    }));
    const streams = [];
    const flush = () => new Promise(resolve => setImmediate(resolve));
    const dispatch = type => {
      for (const callback of [...(env.listeners.get(type) ?? [])]) callback();
    };
    globalThis.fetch = async (url, init) => {
      if (url === "/v1/health") return Response.json({ ok: true, exitCode: 0, data: { instance_id: "wake" } });
      assert.equal(url, "/v1/events");
      return new Response(new ReadableStream({
        start(controller) { streams.push({ controller, signal: init.signal }); },
      }));
    };
    const { connect } = createSession();
    const client = await connect(() => {});
    const abort = new AbortController();
    t.after(() => abort.abort());
    let reconnects = 0;
    const running = client.events("", abort.signal, () => {}, () => reconnects++);
    await flush();
    assert.equal(streams.length, 1);
    const first = streams[0];
    t.mock.timers.tick(30_000);
    first.controller.enqueue(new TextEncoder().encode(": heartbeat\n\n"));
    await flush();
    t.mock.timers.tick(35_000);
    dispatch("focus");
    await flush();
    assert.equal(first.signal.aborted, false);
    assert.equal(streams.length, 1);
    t.mock.timers.tick(1);
    dispatch("visibilitychange");
    assert.equal(first.signal.aborted, false);
    if (wake === "visible") {
      document.visibilityState = "visible";
      dispatch("visibilitychange");
    } else if (wake === "watchdog") {
      t.mock.timers.tick(10_000);
    } else {
      if (wake === "retry") {
        first.controller.close();
        await flush();
        assert.equal(reconnects, 1);
      }
      dispatch("focus");
    }
    await flush();
    if (wake !== "retry") assert.equal(first.signal.aborted, true);
    assert.equal(reconnects, 1);
    assert.equal(streams.length, 2);
    abort.abort();
    await running;
    assert.equal(env.listeners.get("focus").size, 0);
    assert.equal(env.listeners.get("visibilitychange").size, 0);
    t.mock.timers.tick(90_000);
    assert.equal(streams.length, 2);
  });
}

test("SSE wake and watchdog interrupt stalled response headers before ready", { timeout: 3000 }, async t => {
  const env = setupBrowserEnv(t);
  globalThis.document = { ...window, visibilityState: "visible" };
  t.after(() => { delete globalThis.document; });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  env.storage.store.set(STORAGE_KEY, JSON.stringify({
    instanceId: "headers", token: VALID_TOKEN, scope: "read", expiresAt: Date.now() + 600_000,
  }));
  const attempts = [];
  const ready = { v: 1, type: "ready", ts: 1, payload: { instance_id: "headers", watch: "ok" } };
  globalThis.fetch = async (url, { signal }) => {
    if (url === "/v1/health") return Response.json({ ok: true, exitCode: 0, data: { instance_id: "headers" } });
    assert.equal(url, "/v1/events");
    attempts.push(signal);
    if (attempts.length === 4) return new Response("data: " + JSON.stringify(ready) + "\n\n");
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  const { connect } = createSession();
  const client = await connect(() => {});
  const abort = new AbortController();
  t.after(() => abort.abort());
  const received = [];
  const running = client.events("", abort.signal, event => {
    received.push(event);
    abort.abort();
  }, () => {});
  await new Promise(resolve => setImmediate(resolve));
  for (const wake of ["focus", "visibilitychange", "watchdog"]) {
    const count = attempts.length;
    t.mock.timers.tick(wake === "watchdog" ? 45_001 : 35_001);
    for (const listener of [...(env.listeners.get(wake) ?? [])]) listener();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(attempts[count - 1].aborted, true, wake);
    assert.equal(attempts.length, count + 1, wake);
  }
  await running;
  assert.deepEqual(received, [ready]);
  assert.equal(env.listeners.get("focus").size, 0);
  assert.equal(env.listeners.get("visibilitychange").size, 0);
});

test("open logs posts only an empty object to the authenticated endpoint", async t => {
  setupBrowserEnv(t, { desktopSession: { token: VALID_TOKEN, scope: "read_write", surface: "settings" } });
  let opened = false;
  globalThis.fetch = async (url, init) => {
    if (url === "/v1/health") return Response.json({ ok: true, exitCode: 0, data: { instance_id: "desk" } });
    assert.equal(url, "/v1/diagnostics/open-logs");
    assert.equal(init.method, "POST");
    assert.equal(init.body, "{}");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer " + VALID_TOKEN);
    opened = true;
    return Response.json({ ok: true, exitCode: 0, data: null });
  };
  const { connect } = createSession();
  await (await connect(() => {})).openLogs();
  assert.ok(opened);
});

test("external GUI requests yield foreground first in desktop sessions and gracefully degrade", async t => {
  const order = [];
  setupBrowserEnv(t, {
    desktopSession: { token: VALID_TOKEN, scope: "read_write", surface: "main" },
    tauriInvoke: async (command, args) => {
      order.push(["invoke", command, args]);
      throw Error("old shell command unavailable");
    },
  });
  globalThis.fetch = async (url, init) => {
    if (url === "/v1/health") return Response.json({ ok: true, exitCode: 0, data: { instance_id: "foreground" } });
    order.push(["http", url]);
    if (url.endsWith("/obsidian/register")) {
      return Response.json({ ok: true, exitCode: 0, data: { status: "registered", opened: true } });
    }
    return Response.json({ ok: true, exitCode: 0, data: null });
  };
  const { connect } = createSession();
  const client = await connect(() => {});
  await client.openVault("v1");
  await client.openBackupDir("v1", "backup");
  await client.openLogs();
  await client.registerObsidianVault("v1", { open: true });
  await client.registerObsidianVault("v1");
  await client.registerObsidianVault("v1", { open: false });

  const expectedHttp = [
    "/v1/vaults/v1/open",
    "/v1/vaults/v1/backup/open",
    "/v1/diagnostics/open-logs",
    "/v1/vaults/v1/obsidian/register",
    "/v1/vaults/v1/obsidian/register",
    "/v1/vaults/v1/obsidian/register",
  ];
  assert.deepEqual(order.filter(([kind]) => kind === "http").map(([, url]) => url), expectedHttp);
  const yields = order.filter(([kind]) => kind === "invoke");
  assert.equal(yields.length, 5);
  assert.ok(yields.every(([, command, args]) => command === "yield_foreground" && Object.keys(args).length === 0));
  assert.deepEqual(order.slice(-11), [
    ["invoke", "yield_foreground", {}], ["http", expectedHttp[0]],
    ["invoke", "yield_foreground", {}], ["http", expectedHttp[1]],
    ["invoke", "yield_foreground", {}], ["http", expectedHttp[2]],
    ["invoke", "yield_foreground", {}], ["http", expectedHttp[3]],
    ["invoke", "yield_foreground", {}], ["http", expectedHttp[4]],
    ["http", expectedHttp[5]],
  ]);

  // Browser sessions do not have a native host command.
  const browserCalls = [];
  const browserEnv = setupBrowserEnv(t, { tauriInvoke: async (...args) => browserCalls.push(args) });
  browserEnv.storage.store.set(STORAGE_KEY, JSON.stringify({
    instanceId: "browser",
    token: VALID_TOKEN,
    scope: "read_write",
    expiresAt: Date.now() + 60_000,
  }));
  globalThis.fetch = async url => {
    if (url === "/v1/health") return Response.json({ ok: true, exitCode: 0, data: { instance_id: "browser" } });
    if (url.endsWith("/obsidian/register")) {
      return Response.json({ ok: true, exitCode: 0, data: { status: "registered", opened: true } });
    }
    return Response.json({ ok: true, exitCode: 0, data: null });
  };
  const browserMod = createSession();
  const browserClient = await browserMod.connect(() => {});
  await browserClient.openVault("v1");
  await browserClient.openBackupDir("v1", "backup");
  await browserClient.openLogs();
  await browserClient.registerObsidianVault("v1");
  assert.deepEqual(browserCalls, []);
});

test("startup timeout aborts identity without reusing the captured desktop grant", async t => {
  setupBrowserEnv(t, { desktopSession: VALID_TOKEN });
  const { connection } = createHostSession();
  const timeout = new AbortController();
  t.mock.method(AbortSignal, "timeout", ms => {
    assert.equal(ms, 5000);
    return timeout.signal;
  });
  let calls = 0;
  globalThis.fetch = async (path, { signal }) => {
    calls++;
    assert.equal(path, "/v1/health");
    assert.equal(signal, timeout.signal);
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  };
  const starting = connectClient(connection, () => {});
  timeout.abort(new DOMException("timeout", "TimeoutError"));
  await assert.rejects(starting, { name: "TimeoutError" });
  assert.equal(calls, 1);
  assert.deepEqual(connection.takeCredentials(), { grant: undefined, ticket: null });
});

for (const phase of ["health", "exchange"]) {
  test("late startup " + phase + " cannot remove or replace a connected successor", async t => {
    const env = setupBrowserEnv(t, { hash: phase === "exchange" ? "#ticket=A" : "" });
    const expiresAt = Date.now() + 60_000;
    const record = (instanceId, token) => JSON.stringify({ instanceId, token, scope: "read", expiresAt });
    env.storage.store.set(STORAGE_KEY, record("old", VALID_TOKEN));
    const pending = Promise.withResolvers();
    const release = Promise.withResolvers();
    let instance = "A";
    const authorized = [];
    globalThis.fetch = async (url, init) => {
      const serving = instance;
      const bearer = init.headers?.Authorization;
      if (bearer) authorized.push([serving, url, bearer]);
      if (serving === "A" && url.endsWith("/" + phase)) {
        pending.resolve();
        await release.promise;
      }
      if (url === "/v1/health") return Response.json({
        ok: true, exitCode: 0, data: { instance_id: serving },
      });
      if (url === "/v1/auth/exchange") {
        assert.equal(JSON.parse(init.body).ticket, serving);
        return Response.json({ data: {
          session_token: serving === "B" ? OTHER_TOKEN : VALID_TOKEN, scope: "read", expires_at: expiresAt,
        } });
      }
      throw Error("unexpected request");
    };
    const old = createSession().connect(() => {});
    await pending.promise;
    instance = "B";
    location.hash = "#ticket=B";
    const successor = await createSession().connect(() => {});
    const expected = record("B", OTHER_TOKEN);
    assert.equal(env.storage.store.get(STORAGE_KEY), expected);
    const before = env.storage.calls.length;
    release.resolve();
    await assert.rejects(old);
    // Deliver every mutation by the old tab, including transient writes before cleanup.
    const mutations = env.storage.calls.slice(before).filter(([op]) => op !== "getItem");
    for (const [, key, value] of mutations) {
      await Promise.resolve();
      env.dispatchStorage({ key, newValue: value ?? null });
    }
    assert.equal(env.storage.store.get(STORAGE_KEY), expected);
    assert.equal(successor.isActive(), true);
    assert.deepEqual(mutations, []);
    assert.deepEqual(authorized, [["B", "/v1/health", "Bearer " + OTHER_TOKEN]]);
  });
}

for (const field of ["token", "scope"]) {
  test("credential slots are consumed before a throwing " + field + " getter", t => {
    const desktopSession = { token: VALID_TOKEN, scope: "read" };
    Object.defineProperty(desktopSession, field, { get() { throw Error("projection failed"); } });
    setupBrowserEnv(t, { desktopSession, hash: "#ticket=once" });
    const { connection } = createHostSession();
    assert.throws(() => connection.takeCredentials(), /projection failed/);
    assert.deepEqual(connection.takeCredentials(), { grant: undefined, ticket: null });
  });
}

test("desktop UI upgrade neither touches storage nor offers a reload action", async t => {
  const env = setupBrowserEnv(t, { desktopSession: VALID_TOKEN });
  const actions = [];
  window.location = { reload: () => actions.push("reload") };
  globalThis.sessionStorage = {
    getItem() { actions.push("read"); return null; },
    setItem() { actions.push("write"); },
  };
  t.after(() => { delete globalThis.sessionStorage; });
  globalThis.fetch = async () => Response.json({
    ok: true, exitCode: 0, data: { instance_id: "desktop", api_rev: 2, min_ui_rev: 2 },
  });
  let upgrade;
  await assert.rejects(createSession().connect(() => {}, state => { upgrade = state; }), { name: "UpgradeRefusal" });
  assert.equal(upgrade.target, "ui");
  assert.equal(upgrade.canReload, false);
  assert.equal(upgrade.reload, undefined);
  assert.deepEqual(actions, []);
  assert.deepEqual(env.storage.calls, []);
});
