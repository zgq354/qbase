import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { createServer } from "vite";
import { Window } from "happy-dom";
import {
  buildClientErrorPayload,
  createClientErrorGate,
  createClientErrorReporter,
  installGlobalErrorReporting,
} from "../src/platform/error-reporting.ts";

test("client error payloads keep only sanitized summary fields", () => {
  assert.deepEqual(
    buildClientErrorPayload("browser", {
      kind: "window_error",
      module: "overview",
      name: "Type Error!",
      message: "读取 /Users/alice/Vault/secret note.md 失败 http://127.0.0.1:8080/assets/x.js?v=1#frag",
      filename: "http://127.0.0.1:8080/assets/overview-NLotJC1j.js?v=1",
      lineno: 12,
      colno: 34,
    }),
    {
      kind: "window_error",
      surface: "browser",
      module: "overview",
      name: "TypeError",
      location: "overview-NLotJC1j.js:12:34",
      message: "读取 [路径] 失败 http://127.0.0.1:8080/assets/x.js",
    },
  );
  // Bare Unicode note names (no path, no ASCII) must be redacted too.
  const unicode = buildClientErrorPayload("main", {
    kind: "window_error",
    message: "无法读取 私人日记.md 与 年度总结.markdown",
  });
  assert.equal(unicode.message, "无法读取 [文件] 与 [文件]");
  assert.doesNotMatch(unicode.message, /私人日记|年度总结|\.md/);
  // Quoted and unquoted private spans with spaces must be redacted whole, quotes preserved.
  for (const [raw, expected] of [
    ["ENOENT: open '/Users/alice/Private Vault/Secret Plan.md'", "ENOENT: open '[路径]'"],
    ['cannot open "Secret Merger Plan.md"', 'cannot open "[文件]"'],
    ["无法读取 「2026 私人 计划.md」", "无法读取 「[文件]」"],
    ["ENOENT: open `/Users/alice/Private Vault/Secret Plan.md`", "ENOENT: open `[路径]`"],
    ["open /Users/alice/Private Vault/notes failed", "open [路径] failed"],
    ["打开 /home/bob/我的 笔记/清单.md 失败", "打开 [路径] 失败"],
  ]) {
    assert.equal(buildClientErrorPayload("main", { kind: "window_error", message: raw }).message, expected, raw);
  }
  for (const raw of [
    "ENOENT: open '/Users/alice/Private Vault/Secret Plan.md'",
    'Failed to read "Secret Merger Plan.md"',
    "无法读取 「2026 私人 计划.md」",
  ]) {
    const scrubbed = buildClientErrorPayload("main", { kind: "window_error", message: raw }).message;
    assert.doesNotMatch(scrubbed, /alice|Private|Vault|Secret|Merger|Plan|私人|计划/, raw);
  }
  // Structural path forms are redacted without a hardcoded root allowlist, in every shape.
  for (const [raw, expected] of [
    ["ENOENT: open /media/alice/PrivateVault/Secret.md", "ENOENT: open [路径]"],
    ["ENOENT: open /data/vaults/work/a.md failed", "ENOENT: open [路径] failed"],
    ["读取 /mnt/backup/我的 笔记/清单.md 失败", "读取 [路径] 失败"],
    ["ENOENT: open C:\\Users\\bob\\My Vault\\Secret.md", "ENOENT: open [路径]"],
    ["ENOENT: open \\\\fileserver\\PrivateShare\\My Vault\\Secret.md", "ENOENT: open [路径]"],
    ["ENOENT: open \\\\fileserver\\PrivateShare\\notes failed", "ENOENT: open [路径] failed"],
    ['ENOENT: open "/media/alice/Private Vault/Secret.md"', 'ENOENT: open "[路径]"'],
    ['ENOENT: open "\\\\fileserver\\Private Share\\My Vault\\Secret.md"', 'ENOENT: open "[路径]"'],
    ["无法读取 「/media/alice/私人 计划.md」", "无法读取 「[路径]」"],
    ["POST /v1/diagnostics/client-error failed", "POST /v1/diagnostics/client-error failed"],
    ["GET /v1/vaults 与 /v1/health 失败", "GET /v1/vaults 与 /v1/health 失败"],
    ["fetch http://127.0.0.1:8080/v1/vaults failed", "fetch http://127.0.0.1:8080/v1/vaults failed"],
    ["//cdn.example.com/a/b.js failed", "//cdn.example.com/a/b.js failed"],
  ]) {
    assert.equal(buildClientErrorPayload("main", { kind: "window_error", message: raw }).message, expected, raw);
  }
  for (const [raw, pattern] of [
    ["ENOENT: open /media/alice/PrivateVault/Secret.md", /media|alice|PrivateVault|Secret/],
    ["ENOENT: open \\\\fileserver\\PrivateShare\\My Vault\\Secret.md", /fileserver|PrivateShare|Vault|Secret/],
  ]) {
    assert.doesNotMatch(buildClientErrorPayload("main", { kind: "window_error", message: raw }).message, pattern, raw);
  }
  // Windows paths, bare note names and oversized text never survive.
  const scrubbed = buildClientErrorPayload("main", {
    kind: "unhandled_rejection",
    message: "C:\\Users\\bob\\Vault\\日记.md " + "x".repeat(400),
  });
  assert.equal(scrubbed.message.startsWith("C:\\"), false);
  assert.equal(scrubbed.message.includes("日记.md"), false);
  assert.equal([...scrubbed.message].length, 240);
  // Unknown module names, page URLs and empty fields are dropped instead of guessed.
  assert.deepEqual(
    buildClientErrorPayload("settings", { kind: "react_boundary", module: "Bad Module", name: "!!!" }),
    { kind: "react_boundary", surface: "settings" },
  );
  assert.deepEqual(
    buildClientErrorPayload("settings", { kind: "react_boundary", filename: "http://127.0.0.1:8080/#/settings" }),
    { kind: "react_boundary", surface: "settings" },
  );
  // The top stack frame supplies the asset and position when the event has none.
  assert.equal(
    buildClientErrorPayload("main", {
      kind: "react_boundary",
      stack: "TypeError: boom\n    at Overview (http://127.0.0.1:8080/assets/overview-NLotJC1j.js:3:7)",
    }).location,
    "overview-NLotJC1j.js:3:7",
  );
});

test("one fingerprint is suppressed for ten seconds and each page load stops at twenty reports", () => {
  const gate = createClientErrorGate({ dedupeMs: 10_000, limit: 3 });
  const sent = [];
  let now = 0;
  const reporter = createClientErrorReporter({
    surface: "main",
    getModule: () => "overview",
    report: (payload) => sent.push(payload),
    now: () => now,
    gate,
  });
  reporter.report({ kind: "window_error", name: "TypeError" });
  reporter.report({ kind: "window_error", name: "TypeError" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].module, "overview");
  now = 10_001;
  reporter.report({ kind: "window_error", name: "TypeError" });
  assert.equal(sent.length, 2);
  reporter.report({ kind: "window_error", name: "RangeError" });
  reporter.report({ kind: "window_error", name: "SyntaxError" });
  assert.deepEqual(sent.map((payload) => payload.name), ["TypeError", "TypeError", "RangeError"]);
  // Message wording never bypasses the fingerprint, and a failing sink stays contained.
  reporter.report({ kind: "window_error", name: "RangeError", message: "other text" });
  assert.equal(sent.length, 3);
  const throwing = createClientErrorReporter({
    surface: "main",
    report: () => {
      throw new Error("sink");
    },
    gate: createClientErrorGate(),
  });
  assert.doesNotThrow(() => throwing.report({ kind: "window_error", name: "TypeError" }));
});

test("global listeners report window errors and rejections and detach cleanly", (t) => {
  const listeners = new Map();
  const target = {
    addEventListener(type, listener) {
      listeners.set(type, new Set([...(listeners.get(type) ?? []), listener]));
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
  };
  globalThis.window = target;
  t.after(() => {
    delete globalThis.window;
  });
  const sent = [];
  const teardown = installGlobalErrorReporting({
    surface: "settings",
    getModule: () => "settings",
    report: (payload) => sent.push(payload),
  });
  const failure = Object.assign(new Error("boom"), {
    name: "TypeError",
    stack: "TypeError: boom\n    at Overview (http://127.0.0.1:8080/assets/overview-NLotJC1j.js:2:5)",
  });
  for (const listener of listeners.get("error")) {
    listener({ message: "boom", filename: "", lineno: 0, colno: 0, error: failure });
  }
  for (const listener of listeners.get("unhandledrejection")) listener({ reason: new Error("nope") });
  for (const listener of listeners.get("unhandledrejection")) listener({ reason: "text" });
  assert.deepEqual(sent.map((payload) => payload.kind), ["window_error", "unhandled_rejection", "unhandled_rejection"]);
  assert.equal(sent[0].location, "overview-NLotJC1j.js:2:5");
  assert.equal(sent[0].surface, "settings");
  assert.equal(sent[1].message, "nope");
  assert.equal(sent[2].message, "text");
  teardown();
  assert.equal(listeners.get("error").size, 0);
  assert.equal(listeners.get("unhandledrejection").size, 0);
});

test("global reporting is a no-op without a browser window", () => {
  const teardown = installGlobalErrorReporting({ surface: "browser", report: () => assert.fail("unexpected") });
  assert.doesNotThrow(() => teardown());
});

test("ErrorBoundary renders a calm recovery card, reports once and resets", async (t) => {
  const vite = await createServer({
    configFile: false,
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, hmr: false },
  });
  t.after(() => vite.close());
  const { ErrorBoundary } = await vite.ssrLoadModule("/src/components/ErrorBoundary.tsx");
  const window = new Window();
  globalThis.window = window;
  globalThis.document = window.document;
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
    window.close();
  });
  t.mock.method(console, "error", () => {});
  const { createRoot } = await import("react-dom/client");
  const { flushSync } = await import("react-dom");

  let failing = true;
  function Boom() {
    if (failing) throw new Error("render boom at /Users/alice/Vault/note.md");
    return createElement("p", null, "已恢复");
  }
  const reports = [];
  let opened = 0;
  const root = createRoot(document.body);
  flushSync(() =>
    root.render(
      createElement(
        ErrorBoundary,
        { surface: "browser", onError: (input) => reports.push(input), onOpenLogs: () => opened++ },
        createElement(Boom),
      ),
    ),
  );
  const text = document.body.textContent;
  assert.match(text, /页面显示遇到异常/);
  assert.match(text, /你的本地知识库与笔记均不受影响/);
  assert.doesNotMatch(text, /render boom|\/Users|note\.md|stack|TypeError/);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].kind, "react_boundary");
  const buttons = [...document.querySelectorAll("button")];
  assert.deepEqual(buttons.map((button) => button.textContent), ["重新加载", "打开日志目录"]);
  buttons[1].click();
  assert.equal(opened, 1);
  failing = false;
  flushSync(() => buttons[0].click());
  assert.match(document.body.textContent, /已恢复/);
  root.unmount();

  const container = document.createElement("div");
  document.body.appendChild(container);
  const quiet = createRoot(container);
  function Silent() {
    throw new Error("silent");
  }
  flushSync(() => quiet.render(createElement(ErrorBoundary, { surface: "main", onError: () => {} }, createElement(Silent))));
  assert.deepEqual([...container.querySelectorAll("button")].map((button) => button.textContent), ["重新加载"]);
  quiet.unmount();
  await new Promise((resolve) => setImmediate(resolve));
});
