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
    var ua = navigator.userAgent || "";
    var isWindows = /Windows/i.test(ua);
    var isLinux = !isWindows && /Linux/i.test(ua) && !/Android/i.test(ua);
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
      } else if (isLinux) {
        var linuxIdx = tabs.findIndex(function (t) {
          return t.getAttribute("data-os-hint") === "linux";
        });
        if (linuxIdx >= 0) activate(linuxIdx);
      }
    });

    // Clipboard copy helper (for agent prompt cards and code blocks)
    function copyText(text) {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        return navigator.clipboard.writeText(text);
      }
      return new Promise(function (resolve, reject) {
        try {
          var ta = document.createElement("textarea");
          ta.value = text;
          ta.setAttribute("readonly", "");
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.select();
          document.execCommand("copy");
          document.body.removeChild(ta);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
    }

    function bindCopyButton(button, getText, defaultLabel) {
      var timer = null;
      button.addEventListener("click", function () {
        var value = getText();
        if (!value) return;
        copyText(value).then(
          function () {
            button.textContent = "已复制 ✓";
            button.setAttribute("data-copied", "true");
            if (timer) clearTimeout(timer);
            timer = setTimeout(function () {
              button.textContent = defaultLabel;
              button.removeAttribute("data-copied");
            }, 1800);
          },
          function () {
            button.textContent = "复制失败";
            if (timer) clearTimeout(timer);
            timer = setTimeout(function () {
              button.textContent = defaultLabel;
            }, 1800);
          },
        );
      });
    }

    document.querySelectorAll("[data-copy-button]").forEach(function (button) {
      var defaultLabel = button.textContent.trim() || "复制";
      bindCopyButton(
        button,
        function () {
          return button.getAttribute("data-copy-text") || "";
        },
        defaultLabel,
      );
    });

    document.querySelectorAll("pre").forEach(function (pre) {
      var code = pre.querySelector("code");
      if (!code || pre.querySelector(".code-copy-btn")) return;
      var copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "code-copy-btn";
      copyBtn.textContent = "复制";
      copyBtn.setAttribute("aria-label", "复制代码");
      bindCopyButton(
        copyBtn,
        function () {
          return (code.textContent || "").trim();
        },
        "复制",
      );
      pre.appendChild(copyBtn);
    });
  });
})();
