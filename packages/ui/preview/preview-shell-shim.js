(() => {
  const params = new URLSearchParams(location.search);
  let outcome = params.get("shellInstallOutcome");

  function setTheme(theme) {
    document.documentElement.style.colorScheme =
      theme === "dark" || theme === "light" ? theme : "light dark";
  }
  setTheme(params.get("theme"));
  window.addEventListener("message", ({ origin, source, data }) => {
    if (origin !== window.location.origin || source !== parent) return;
    if (data?.type === "qbase-preview:set-theme") setTheme(data.theme);
    if (data?.type === "qbase-preview:set-shell-install-outcome") outcome = data.outcome;
  });

  window.__TAURI_INTERNALS__ = {
    async invoke(command, payload) {
      if (command !== "bootstrap_managed_core") throw new Error("Unsupported command");
      const result = outcome;
      await new Promise(resolve => setTimeout(resolve, result === "slow" ? 6000 : 650));
      if (result === "error") throw new Error("模拟下载失败");
    },
  };

  document.addEventListener("click", event => {
    if (parent === window || !event.target.closest('a[href="retry.html"]')) return;
    event.preventDefault();
    parent.postMessage({ type: "qbase-preview:navigate-surface", surface: "shell-retry" }, window.location.origin);
  });
})();
