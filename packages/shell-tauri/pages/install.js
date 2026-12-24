const form = document.querySelector("form");
const statusText = document.querySelector("output");
const button = form.querySelector("button");
const progress = document.querySelector(".progress");
const { channel, cli } = form.elements;
channel.addEventListener("change", () => {
  document.querySelector("#current").textContent = channel.value;
});
form.addEventListener("submit", async event => {
  event.preventDefault();
  if (window !== window.top || button.disabled) return;
  button.disabled = channel.disabled = cli.disabled = true;
  button.removeAttribute("aria-describedby");
  form.querySelector("details").open = false;
  progress.hidden = false;
  button.textContent = "正在安装…";
  statusText.className = "";
  statusText.textContent = "正在下载并校验，请保持窗口打开。";
  try {
    await window.__TAURI_INTERNALS__.invoke("bootstrap_managed_core", {
      channel: channel.value,
      enable_cli: cli.checked,
    });
    form.hidden = true;
    document.querySelector("h1").textContent = "安装完成";
    document.querySelector("p").textContent = "本地服务已就绪，点击下方按钮即可开始使用。";
    statusText.textContent = "若此前已有旧版服务仍在运行且无法连接，可重启电脑后再打开。";
    const open = document.querySelector("a");
    open.hidden = false;
    open.focus();
  } catch {
    statusText.className = "error";
    statusText.textContent = "安装失败。请检查网络和磁盘空间，确认其他更新已结束后重试。";
    button.textContent = "重新下载并安装";
    button.disabled = channel.disabled = cli.disabled = false;
    button.setAttribute("aria-describedby", statusText.id);
    button.focus();
    statusText.scrollIntoView({ block: "nearest" });
  } finally {
    progress.hidden = true;
  }
});
