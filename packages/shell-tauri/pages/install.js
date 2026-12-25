const form = document.querySelector("form");
const statusText = document.querySelector("output");
const button = form.querySelector("button");
const panel = document.querySelector("#installation");
const steps = [...panel.querySelectorAll("li")];
const title = panel.querySelector("strong");
const amount = panel.querySelector("#amount");
const bar = panel.querySelector(".progress");
const details = form.querySelector("details");
const { channel } = form.elements;
channel.addEventListener("change", () => {
  document.querySelector("#current").textContent = channel.selectedOptions[0].text.split("（")[0];
});

function render({ stage, downloaded_bytes: bytes, total_bytes: total, failed = false }) {
  const index = steps.findIndex(step => step.dataset.stage === stage);
  if (index < 0) return;
  if (title.textContent !== steps[index].textContent || failed) {
    title.textContent = steps[index].textContent;
    steps.forEach((step, i) => {
      const state = i < index ? "已完成" : i > index ? "等待中" : failed ? "失败" : "进行中";
      step.dataset.state = state;
      step.setAttribute("aria-label", step.textContent + "，" + state);
    });
    bar.setAttribute("aria-label", title.textContent);
  }
  bar.classList.toggle("failed", failed);
  if (stage === "download" && total > 0) {
    const mb = n => (n / 1e6).toFixed(1);
    const percent = bytes === total ? 100 : Math.min(99, Math.round(100 * bytes / total));
    amount.textContent = `${percent}% · ${mb(bytes)} / ${mb(total)} MB`;
    bar.style.setProperty("--fraction", bytes / total);
    bar.setAttribute("aria-valuenow", percent);
  } else {
    amount.textContent = "";
    bar.removeAttribute("aria-valuenow");
  }
}

function isSnapshot(value) {
  return steps.some(step => step.dataset.stage === value?.stage) &&
    Number.isSafeInteger(value.downloaded_bytes) && value.downloaded_bytes >= 0 &&
    Number.isSafeInteger(value.total_bytes) && value.total_bytes >= value.downloaded_bytes;
}

let runId = 0;
form.addEventListener("submit", async event => {
  event.preventDefault();
  if (window !== window.top || button.disabled) return;
  const currentRun = ++runId;
  button.disabled = channel.disabled = true;
  button.removeAttribute("aria-describedby");
  details.open = false;
  details.hidden = true;
  panel.hidden = false;
  button.textContent = "正在安装…";
  document.querySelector('[href="open-logs"]').hidden = true;
  statusText.className = "";
  statusText.textContent = "";
  let latest = { stage: "manifest" };
  title.textContent = "";
  render(latest);
  const ipc = window.__TAURI_INTERNALS__;
  let callback;
  try {
    // Tauri v2 sends indexed snapshots and a final { end, index } envelope.
    let lastIndex = -1;
    callback = ipc.transformCallback(({ message, index }) => {
      if (currentRun !== runId || index <= lastIndex || !isSnapshot(message)) return;
      lastIndex = index;
      latest = message;
      render(message);
    });
    await ipc.invoke("bootstrap_managed_core", {
      channel: channel.value,
      progress: "__CHANNEL__:" + callback,
    });
    form.hidden = true;
    document.querySelector("h1").textContent = "安装完成";
    document.querySelector("p").textContent = "本地服务已就绪，点击下方按钮即可开始使用。";
    statusText.textContent = "若此前已有旧版服务仍在运行且无法连接，可重启电脑后再打开。";
    const open = document.querySelector("a");
    open.hidden = false;
    open.focus({ preventScroll: true });
  } catch (error) {
    // The invoke response can arrive before the final Channel message.
    const failure = isSnapshot(error) ? error : latest;
    render({ ...failure, failed: true });
    details.hidden = false;
    statusText.className = "error";
    document.querySelector('[href="open-logs"]').hidden = false;
    const hint = ["manifest", "download"].includes(failure.stage)
      ? "请检查网络后重试。" : "请检查磁盘空间，确认其他更新已结束后重试。";
    if (failure.stage === "verify") {
      statusText.textContent = "安装校验未通过。请检查磁盘空间，等待更新结束。若有旧安装，请确认目录内没有个人文件，再按卸载说明清理后重试。";
    } else {
      statusText.textContent = `在「${title.textContent}」阶段未完成，${hint}`;
    }
    button.textContent = "重新下载并安装";
    button.disabled = channel.disabled = false;
    button.setAttribute("aria-describedby", statusText.id);
    button.focus();
    statusText.scrollIntoView({ block: "nearest" });
  } finally {
    ++runId;
    if (callback !== undefined) ipc.unregisterCallback(callback);
  }
});
