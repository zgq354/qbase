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
  const window = new Window();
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
  runInNewContext(page("install.js"), { window, document });
  return {
    find,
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
