(() => {
  if (window !== window.top || !window.__TAURI_INTERNALS__?.invoke) return;
  const main = document.querySelector("main");
  let lastHeight;
  let animation;
  function resize(height) {
    if (height === lastHeight) return;
    lastHeight = height;
    // If the host is unavailable, the document remains scrollable.
    window.__TAURI_INTERNALS__.invoke("set_window_content_size", { request: { height } })
      .catch(() => { if (lastHeight === height) lastHeight = undefined; });
  }
  function fit() {
    const style = getComputedStyle(document.body);
    const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const height = Math.ceil(main.getBoundingClientRect().height + padding);
    cancelAnimationFrame(animation);
    if (!main.getClientRects().length) return;
    if (!document.querySelector("#installation") || lastHeight === undefined ||
        matchMedia("(prefers-reduced-motion: reduce)").matches || Math.abs(height - innerHeight) < 4) {
      resize(height);
      return;
    }
    const from = innerHeight;
    const start = performance.now();
    function tick() {
      const t = Math.min(1, (performance.now() - start) / 180);
      resize(Math.round(height + (from - height) * (1 - t) ** 3));
      if (t < 1) animation = requestAnimationFrame(tick);
    }
    animation = requestAnimationFrame(tick);
  }
  new ResizeObserver(fit).observe(main);
  fit();
})();
