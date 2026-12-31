import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { Window } from "happy-dom";

const page = name => readFileSync(new URL("../../shell-tauri/pages/" + name, import.meta.url), "utf8");
const snapshot = (stage, bytes) => ({
  stage, downloaded_bytes: bytes, total_bytes: 10_000_000,
});

test("install page explains first launch and preserves existing user data", () => {
  assert.match(page("install.html"), /首次打开需要下载并配置本地服务组件，完成后即可开始使用；若此前已有笔记、备份或 Skill，均会完整保留。/);
});

function installer(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const window = new Window();
  let time = 0;
  t.mock.method(window.performance, "now", () => time);
  t.after(() => window.close());
  const { document } = window;
  document.body.innerHTML = page("install.html").match(/<main>[\s\S]*<\/main>/)[0];
  const find = selector => document.querySelector(selector);
  const callbacks = new Map();
  let id = 0;
  let run;
  window.__TAURI_INTERNALS__ = {
    transformCallback(callback) {
      callbacks.set(++id, callback);
      return id;
    },
    unregisterCallback(key) { callbacks.delete(key); },
    invoke(command, payload) {
      assert.equal(command, "bootstrap_managed_core");
      assert.equal(payload.progress, "__CHANNEL__:" + id);
      const { promise, reject } = Promise.withResolvers();
      // Capture the callback as if an envelope was queued before unregistration.
      const callback = callbacks.get(id);
      run = {
        send(index, message) { callback({ index, message }); },
        async fail(error) {
          reject(error);
          await new Promise(resolve => setImmediate(resolve));
          assert.equal(callbacks.size, 0);
        },
      };
      return promise;
    },
  };
  runInNewContext(page("install.js"), { window, document, setTimeout, clearTimeout });
  return {
    find,
    advance(ms) { time += ms; },
    start() {
      find("form").dispatchEvent(new window.Event("submit", { cancelable: true }));
      return run;
    },
  };
}

test("install rejection outranks stale progress and late callbacks cannot change a retry", async t => {
  const { find, start } = installer(t);
  const first = start();
  first.send(2, snapshot("download", 4_000_000));
  first.send(1, snapshot("download", 1_000_000));
  assert.equal(find("#amount").textContent, "40% · 4.0 / 10.0 MB");

  const failure = { ...snapshot("unpack", 10_000_000), failed: true };
  await first.fail(failure);
  assert.equal(find('[data-state="失败"]').dataset.stage, "unpack");
  assert.match(find("output").textContent, /解压安装文件.*磁盘/);
  assert.doesNotMatch(find("output").textContent, /网络/);
  first.send(3, snapshot("download", 9_000_000));
  assert.equal(find('[data-state="失败"]').dataset.stage, "unpack");

  const second = start();
  second.send(0, snapshot("download", 2_000_000));
  first.send(4, failure);
  assert.equal(find('[data-state="进行中"]').dataset.stage, "download");
  assert.equal(find("#amount").textContent, "20% · 2.0 / 10.0 MB");
  await second.fail({ ...snapshot("download", 2_500_000), failed: true });
  assert.equal(find("#amount").textContent, "25% · 2.5 / 10.0 MB");
});

test("unstructured installer errors use the last stage without displaying error text", async t => {
  const { find, start } = installer(t);
  const run = start();
  run.send(0, snapshot("verify", 10_000_000));
  await run.fail("private path");
  assert.equal(find('[data-state="失败"]').dataset.stage, "verify");
  assert.doesNotMatch(find("output").textContent, /private path/);
});

test("download speed warms up, expires old samples and resets on rollback or completion", t => {
  const { find, start, advance } = installer(t);
  const run = start();
  let index = 0;
  function frame(ms, bytes) {
    advance(ms);
    run.send(index++, snapshot("download", bytes));
    return find("#amount").textContent;
  }
  assert.equal(frame(0, 0), "0% · 0.0 / 10.0 MB");
  assert.equal(frame(249, 100_000), "1% · 0.1 / 10.0 MB");
  assert.equal(frame(1, 125_000), "1% · 0.1 / 10.0 MB · 500 KB/s");
  assert.equal(frame(1250, 1_500_000), "15% · 1.5 / 10.0 MB · 1.0 MB/s");
  // At 1750 ms only samples from 250 ms onward remain.
  assert.equal(frame(250, 3_125_000), "31% · 3.1 / 10.0 MB · 2.0 MB/s");
  assert.equal(frame(100, 2_000_000), "20% · 2.0 / 10.0 MB");
  assert.match(frame(500, 3_000_000), /2\.0 MB\/s$/);
  assert.equal(frame(1500, 3_000_000), "30% · 3.0 / 10.0 MB");
  assert.equal(frame(1, 10_000_000), "100% · 10.0 / 10.0 MB");
});

test("speed disappears without further snapshots", t => {
  const { find, start, advance } = installer(t);
  const run = start();
  run.send(0, snapshot("download", 0));
  advance(500);
  run.send(1, snapshot("download", 500_000));
  assert.match(find("#amount").textContent, /1\.0 MB\/s$/);
  t.mock.timers.tick(1500);
  assert.equal(find("#amount").textContent, "5% · 0.5 / 10.0 MB");
});

test("cached completion, stage changes, failure and retry never carry speed over", async t => {
  const { find, start, advance } = installer(t);
  const amount = find("#amount");
  const run = start();
  run.send(0, snapshot("download", 0));
  advance(1);
  run.send(1, snapshot("download", 10_000_000));
  assert.equal(amount.textContent, "100% · 10.0 / 10.0 MB");
  advance(500);
  run.send(2, snapshot("download", 1_000_000));
  assert.doesNotMatch(amount.textContent, /B\/s/);
  advance(500);
  run.send(3, snapshot("download", 2_000_000));
  assert.match(amount.textContent, /2\.0 MB\/s$/);
  run.send(4, snapshot("unpack", 2_000_000));
  assert.equal(amount.textContent, "");
  advance(300);
  run.send(5, snapshot("download", 3_000_000));
  assert.doesNotMatch(amount.textContent, /B\/s/);
  advance(500);
  run.send(6, snapshot("download", 4_000_000));
  assert.match(amount.textContent, /2\.0 MB\/s$/);
  await run.fail({ ...snapshot("download", 4_500_000), failed: true });
  assert.equal(amount.textContent, "45% · 4.5 / 10.0 MB");
  advance(300);
  start().send(0, snapshot("download", 5_000_000));
  assert.equal(amount.textContent, "50% · 5.0 / 10.0 MB");
});
