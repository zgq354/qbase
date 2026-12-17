import { randomBytes } from "node:crypto";

export function probe() {
  const nonce = randomBytes(16).toString("base64");
  return new Response(
    `<!doctype html>
<html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>qbase · 本地仓库</title>
<style nonce="${nonce}">
body {font:16px/1.6 system-ui;max-width:52rem;margin:8vh auto;padding:0 5%;color:#183931;background:#f5f8f6}
pre {white-space:pre-wrap;overflow-wrap:anywhere;border-top:1px solid #baccc6;padding-top:1rem}
</style>
<h1>qbase · 本地仓库</h1><p>正在连接…</p><pre></pre>
<script nonce="${nonce}">
(async () => {
  const ticket = new URLSearchParams(location.hash.slice(1)).get("ticket");
  history.replaceState(null,"","/");
  const status = document.querySelector("p");
  let token = window.qbaseSession;
  delete window.qbaseSession;
  const stop = () => {
    token = null;
    status.textContent = "连接失效，请重新运行 qbase ui";
  };
  try {
    if (ticket) {
      const res = await fetch("/v1/auth/exchange",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({ticket})});
      token = (await res.json()).data.session_token;
    }
    if (!token) return stop();
    const get = path => fetch("/v1/"+path,{headers:{Authorization:"Bearer "+token},redirect:"error"});
    let pending = false, busy = false;
    async function refresh() {
      if (!token) return;
      if (busy) {pending=true;return;}
      busy=true;
      try {
        do {
          pending=false;
          const {data} = await (await get("vaults")).json();
          document.querySelector("pre").textContent = data.map(v=>[v.name,v.path,...v.warnings].join("\\n")).join("\\n\\n") || "暂无登记仓库";
          if (token) status.textContent = "只读 · 已登记 "+data.length+" 个仓库";
        } while (pending && token);
      } catch {stop()} finally {busy=false}
    }
    await refresh();
    if (!token) return;
    const events = await get("events");
    if (!events.ok) return stop();
    window.addEventListener("focus",refresh);
    let buffer="";
    for await (const part of events.body.pipeThrough(new TextDecoderStream())) {
      buffer+=part;
      const frames=buffer.split("\\n\\n");
      buffer=frames.pop();
      for (const frame of frames) {
        if (frame.startsWith("event: daemon.draining")) return stop();
        if (frame.startsWith("event:")) refresh();
      }
    }
  } finally {stop()}
})().catch(()=>{});
</script></html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      },
    },
  );
}
