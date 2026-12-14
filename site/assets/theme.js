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

    // OS / platform tab switchers
    var isWindows = /Windows/i.test(navigator.userAgent || "");
    document.querySelectorAll("[data-tabs]").forEach(function (group) {
      var tabs = Array.prototype.slice.call(group.querySelectorAll("[data-tab-index]"));
      var panels = Array.prototype.slice.call(group.querySelectorAll("[data-tab-panel]"));
      function activate(index) {
        tabs.forEach(function (t, idx) {
          t.setAttribute("aria-selected", idx === index ? "true" : "false");
        });
        panels.forEach(function (p, idx) {
          if (idx === index) {
            p.removeAttribute("hidden");
          } else {
            p.setAttribute("hidden", "");
          }
        });
      }
      tabs.forEach(function (t, idx) {
        t.addEventListener("click", function () {
          activate(idx);
        });
      });
      if (isWindows) {
        var winIdx = tabs.findIndex(function (t) {
          return t.getAttribute("data-os-hint") === "windows";
        });
        if (winIdx >= 0) activate(winIdx);
      }
    });
  });
})();
