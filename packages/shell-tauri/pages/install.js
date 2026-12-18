const form = document.querySelector("form");
const statusText = form.querySelector("output");
const button = form.querySelector("button");
form.addEventListener("submit", async event => {
  event.preventDefault();
  if (window !== window.top || button.disabled) return;
  button.disabled = true;
  statusText.textContent = "正在下载并校验，请保持窗口打开。";
  try {
    await window.__TAURI_INTERNALS__.invoke("bootstrap_managed_core", {
      channel: form.elements.channel.value,
      enable_cli: form.elements.cli.checked,
    });
    statusText.textContent = "安装完成。从托盘选择 Open qbase 开始使用。";
  } catch (error) {
    statusText.textContent = "安装失败，请检查网络和已有安装。" + String(error);
    button.disabled = false;
  }
});
