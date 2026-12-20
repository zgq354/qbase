import test from "node:test";
import assert from "node:assert/strict";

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
