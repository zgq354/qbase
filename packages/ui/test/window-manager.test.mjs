import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createLayerStore } from "../src/platform/layers/LayerStore.ts";
import { createWindowStore } from "../src/platform/windows/WindowStore.ts";
import { consumeDesktopSession, hasDesktopInvoke, invokeDesktopCommand } from "../src/platform/host/desktop-shell.ts";
import { createProductionHost } from "../src/platform/host/production-host.ts";

test("layer order uses rank, explicit order and registration order, then compacts on cleanup", () => {
  const layers = createLayerStore();
  let updates = 0;
  const unsubscribe = layers.subscribe(() => updates++);
  layers.register("toast", "toast", 0);
  layers.register("last", "dialog", 1);
  layers.register("first", "dialog", 0);
  layers.register("second", "dialog", 0);
  layers.register("drawer", "drawer", 99);
  assert.deepEqual(["drawer", "first", "second", "last", "toast"].map(layers.getZIndex), [10, 20, 30, 40, 50]);
  assert.equal(layers.hasLayer("dialog"), true);
  unsubscribe();
  for (const id of ["first", "last", "second"]) layers.unregister(id);
  assert.equal(updates, 5);
  assert.equal(layers.getZIndex("first"), null);
  assert.equal(layers.hasLayer("dialog"), false);
  assert.equal(layers.getZIndex("toast"), 20);
});

function escape(store) {
  const event = new Event("keydown", { cancelable: true });
  store.onKeyDown(Object.assign(event, { key: "Escape" }));
  return event.defaultPrevented;
}

test("WindowProvider store keeps duplicate labels independent and Escape dismisses only the top", async () => {
  const store = createWindowStore();
  const { open } = store.actions;
  const first = open(() => null, "confirm");
  const second = open(() => null, "confirm");
  const [bottom, top] = store.getSnapshot();
  assert.equal(first.id, second.id);
  assert.notEqual(bottom.occurrenceId, top.occurrenceId);
  assert.equal(escape(store), true);
  await assert.rejects(second.result, reason => reason === "Escape");
  assert.deepEqual(store.getSnapshot(), [bottom]);
  assert.equal(top.ctx.signal.aborted, true);
  assert.equal(bottom.ctx.signal.aborted, false);
  first.close(false);
  first.dismiss("late");
  assert.equal(await first.result, false);
  assert.equal(bottom.ctx.signal.aborted, true);
  assert.equal(escape(store), false);
});

test("guards prevent re-entry and closeAll skips guarded occurrences unless forced", async () => {
  const store = createWindowStore();
  const first = store.actions.open(() => null, "same");
  const second = store.actions.open(() => null, "same");
  const { ctx } = store.getSnapshot()[1];
  const attempts = [];
  ctx.setBeforeClose(async kind => {
    attempts.push(kind);
    return false;
  });
  assert.equal(store.getGuardedSize(), 1);
  escape(store);
  escape(store);
  await Promise.resolve();
  assert.deepEqual(attempts, ["dismiss"]);
  assert.equal(ctx.signal.aborted, false);
  store.actions.closeAll();
  await assert.rejects(first.result, reason => reason === "closeAll");
  assert.equal(store.getSnapshot().length, 1);
  store.actions.closeAll({ force: true });
  await assert.rejects(second.result, reason => reason === "closeAll(force)");
  assert.equal(store.getGuardedSize(), 0);
});

test("provider unmount settles pending guards and fire-and-forget dismissals safely", async () => {
  const store = createWindowStore();
  const handle = store.actions.open(() => null);
  const { ctx } = store.getSnapshot()[0];
  const guard = Promise.withResolvers();
  ctx.setBeforeClose(() => guard.promise);
  handle.close(true);
  store.actions.open(() => null).dismiss();
  store.unmount();
  guard.resolve(true);
  await assert.rejects(handle.result, reason => reason === "provider-unmount");
  assert.equal(ctx.signal.aborted, true);
  assert.equal(store.getSnapshot().length, 0);
  assert.equal(store.getGuardedSize(), 0);
});

const source = path => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

test("the root mounts one platform slot inside the recovery boundary and a shell-independent window provider", () => {
  const root = source("AppRoot.tsx");
  assert.match(root, /<LayerProvider>\s*<WindowProvider>\s*<AppTooltipProvider>[\s\S]*<ErrorBoundary[\s\S]*<WindowSlot \/>\s*<\/ErrorBoundary>\s*<AppToaster/);
  const provider = source("platform/windows/WindowProvider.tsx");
  assert.doesNotMatch(provider, /components\/|modules\/|windows\/ConfirmDialog/);
  assert.match(provider, /key=\{entry.occurrenceId\}/);
  assert.match(provider, /store\.unmount\(\)/);
  for (const method of ["addEventListener", "removeEventListener"]) {
    assert.ok(provider.includes(`document.${method}("keydown", store.onKeyDown, true)`));
    assert.ok(provider.includes(`window.${method}("beforeunload", beforeUnload)`));
  }
});

test("Skill uninstall requires an affirmative destructive confirmation", () => {
  const dialog = source("components/windows/ConfirmDialog.tsx");
  assert.match(dialog, /closeOnBackdrop = true/);
  assert.match(dialog, /closeOnBackdrop=\{closeOnBackdrop\}/);
  assert.match(dialog, /onOpenChange=\{open => !open && ctx\.dismiss\(\)\}/);
  assert.match(source("components/Dialog.tsx"), /onClick=\{closeOnBackdrop \? \(\) => onOpenChange\(false\) : undefined\}/);
  assert.match(dialog, /closeOnEscape=\{false\}/);
  assert.match(dialog, /showClose=\{!destructive\}/);
  assert.match(dialog, /onCancel=\{\(\) => ctx.close\(false\)\}/);
  assert.match(dialog, /onConfirm=\{\(\) => ctx.close\(true\)\}/);
  const ui = source("modules/integrations/integrations.tsx");
  assert.match(ui, /const confirm = useConfirmDialog\(\)/);
  assert.match(ui, /if \(uninstall\) \{\s*const handle = confirm\([\s\S]*确认卸载[\s\S]*destructive: true/);
  const gate = ui.indexOf("if (!(await handle.result.catch(() => false))) return;");
  assert.ok(gate > 0 && gate < ui.indexOf("await uninstallMutation.mutateAsync(item.target)"));
});

test("production theme sync is fire-and-forget, tolerates older shells and skips browsers", async t => {
  const calls = [];
  globalThis.window = { __TAURI_INTERNALS__: { invoke(command, args) {
    calls.push([command, args]);
    return Promise.reject(Error("older shell"));
  } } };
  t.after(() => { delete globalThis.window; });
  const options = { initialSurface: "main", hostCapabilities: {} };
  const desktop = createProductionHost({ ...options, desktop: true });
  const browser = createProductionHost({ ...options, desktop: false });
  assert.equal(desktop.syncWindowTheme("dark"), undefined);
  browser.syncWindowTheme?.("light");
  assert.equal(browser.subscribeSettingsSection, undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [["set_window_theme", { theme: "dark" }]]);
  delete window.__TAURI_INTERNALS__;
  assert.equal(hasDesktopInvoke(), false);
  assert.doesNotThrow(() => desktop.syncWindowTheme("light"));
  await assert.rejects(invokeDesktopCommand("yield_foreground", {}));
  const root = source("AppRoot.tsx");
  assert.match(root, /runtime\?\.host\.syncWindowTheme\?\.\(theme\)/);
  assert.match(root, /\[runtime, theme\]/);
});

test("the desktop session slot is deleted even if the shell getter throws", t => {
  globalThis.window = { get qbaseSession() { throw Error("bad injection"); } };
  t.after(() => { delete globalThis.window; });
  assert.throws(consumeDesktopSession, /bad injection/);
  assert.equal("qbaseSession" in window, false);
  assert.equal(consumeDesktopSession(), undefined);
});

test("desktop settings and main preserve native autostart and picker payloads", async t => {
  const calls = [];
  globalThis.window = { __TAURI_INTERNALS__: { async invoke(command, args) {
    calls.push([command, args]);
    if (command === "pick_vault_directory") return "chosen";
    return { supported: true, enabled: args.enabled ?? false };
  } } };
  t.after(() => { delete globalThis.window; });
  assert.equal(hasDesktopInvoke(), true);
  const settings = createProductionHost({ desktop: true, initialSurface: "settings", hostCapabilities: { autostart: true } });
  const main = createProductionHost({ desktop: true, initialSurface: "main", hostCapabilities: { directory_picker: true } });
  assert.deepEqual(await settings.autostart.getStatus(), { supported: true, enabled: false });
  assert.deepEqual(await settings.autostart.setEnabled(true), { supported: true, enabled: true });
  assert.equal(await main.directoryPicker.pick(), "chosen");
  assert.equal(await settings.directoryPicker.pick(), null);
  assert.equal((await main.autostart.getStatus()).supported, false);
  assert.deepEqual(calls, [
    ["get_autostart_status", {}], ["set_autostart_enabled", { enabled: true }], ["pick_vault_directory", {}],
  ]);
});
