(function () {
  var STORAGE_KEY = "qbase-theme";
  var root = document.documentElement;
  var mq = window.matchMedia("(prefers-color-scheme: dark)");

  function getEffectiveTheme() {
    var saved = root.getAttribute("data-theme");
    if (saved === "dark" || saved === "light") return saved;
    return mq.matches ? "dark" : "light";
  }

  function syncButton(btn) {
    if (!btn) return;
    var current = getEffectiveTheme();
    btn.textContent = current === "dark" ? "☀ 浅色" : "☾ 夜间";
    btn.setAttribute("aria-label", current === "dark" ? "切换到浅色模式" : "切换到夜间模式");
    btn.setAttribute("aria-pressed", current === "dark" ? "true" : "false");
  }

  document.addEventListener("DOMContentLoaded", function () {
    var btn = document.querySelector("[data-theme-toggle]");
    if (!btn) return;
    syncButton(btn);
    btn.addEventListener("click", function () {
      var next = getEffectiveTheme() === "dark" ? "light" : "dark";
      root.setAttribute("data-theme", next);
      try {
        localStorage.setItem(STORAGE_KEY, next);
      } catch (_) {
        // ignore storage restrictions
      }
      syncButton(btn);
    });
    mq.addEventListener("change", function () {
      syncButton(btn);
    });
  });
})();
