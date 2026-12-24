(() => {
  if (window !== window.top || !window.__TAURI_INTERNALS__?.invoke) return;
  const main = document.querySelector("main");
  let lastHeight;
  function fit() {
    const style = getComputedStyle(document.body);
    const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const height = Math.ceil(main.getBoundingClientRect().height + padding);
    if (height === lastHeight || !main.getClientRects().length) return;
    lastHeight = height;
    // If the host is unavailable, the document remains scrollable.
    window.__TAURI_INTERNALS__.invoke("set_window_content_size", { request: { height } })
      .catch(() => { if (lastHeight === height) lastHeight = undefined; });
  }
  new ResizeObserver(fit).observe(main);
  fit();
})();
