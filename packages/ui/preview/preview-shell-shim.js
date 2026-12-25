(() => {
  const params = new URLSearchParams(location.search);
  let outcome = params.get("shellInstallOutcome");

  const callbacks = new Map();
  let nextId = 0;
  const sizes = [];
  function setTheme(theme) {
    document.documentElement.style.colorScheme =
      theme === "dark" || theme === "light" ? theme : "light dark";
  }
  setTheme(params.get("theme"));
  window.addEventListener("message", ({ origin, source, data }) => {
    if (origin !== window.location.origin || source !== parent) return;
    if (data?.type === "qbase-preview:window-content-sized") sizes.shift()?.(data);
    if (data?.type === "qbase-preview:set-theme") setTheme(data.theme);
    if (data?.type === "qbase-preview:set-shell-install-outcome") {
      if (outcome === data.outcome) return;
      outcome = data.outcome;
      if (document.querySelector("form")?.hidden) location.replace("install.html?" +
        new URLSearchParams({ theme: document.documentElement.style.colorScheme, shellInstallOutcome: outcome }));
    }
  });

  window.__TAURI_INTERNALS__ = {
    transformCallback(callback) {
      callbacks.set(++nextId, callback);
      return nextId;
    },
    unregisterCallback(id) {
      callbacks.delete(id);
    },
    async invoke(command, payload) {
      if (command === "set_window_content_size") {
        const request = payload?.request;
        if (!request || Object.keys(payload).length !== 1 ||
            !Object.keys(request).length || Object.entries(request).some(([key, value]) =>
              !["height", "width"].includes(key) || !Number.isFinite(value) || value <= 0)) {
          throw new Error("Invalid content size");
        }
        const { height, width } = request;
        let actual = { width: innerWidth, height: innerHeight };
        if (parent !== window && height !== undefined) {
          actual = await new Promise(resolve => {
            sizes.push(resolve);
            parent.postMessage({ type: "qbase-preview:fit-window-content", height }, location.origin);
          });
        }
        return {
          width: actual.width, height: actual.height,
          clamped: (width !== undefined && actual.width !== width) ||
            (height !== undefined && actual.height !== height),
        };
      }
      if (command !== "bootstrap_managed_core") throw new Error("Unsupported command");
      const callback = callbacks.get(Number(payload.progress.split(":")[1]));
      let index = 0;
      const total = 45_200_000;
      const pause = units => new Promise(resolve =>
        setTimeout(resolve, units * (outcome === "slow" ? 160 : 40)));
      function send(stage, bytes, failed = false) {
        const message = {
          stage, downloaded_bytes: bytes, total_bytes: stage === "manifest" ? 0 : total, failed,
        };
        callback({ index: index++, message });
        return message;
      }
      try {
        send("manifest", 0);
        await pause(3);
        for (let step = 0; step <= 25; step++) {
          const bytes = step === 10 ? 18_400_000 : total * step / 25;
          if (step >= 10 && outcome === "error") {
            throw send("download", bytes, true);
          }
          send("download", bytes);
          await pause(1);
        }
        for (const stage of ["unpack", "verify", "publish"]) {
          send(stage, total);
          await pause(3);
        }
      } finally {
        callback({ end: true, index });
      }
    },
  };

  document.addEventListener("click", event => {
    const link = event.target.closest("a");
    if (!link) return;
    event.preventDefault();
    const target = link.getAttribute("href");
    if (target === "open-logs") {
      link.textContent = "预览模式 · 将打开本地日志目录";
      return;
    }
    if (target === "website.html") {
      link.textContent = "预览模式 · 将在浏览器打开 qbase.zgq.me";
      return;
    }
    if (target !== "wait.html" && target !== "install.html") return;
    const surface = target === "wait.html" ? "shell-wait" : "shell-install";
    parent.postMessage({ type: "qbase-preview:navigate-surface", surface }, window.location.origin);
  });
})();
