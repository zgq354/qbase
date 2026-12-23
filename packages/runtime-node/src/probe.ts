import { randomBytes } from "node:crypto";

export function probe(instanceId: string) {
  const nonce = randomBytes(16).toString("base64");
  return new Response(
    `<!doctype html>
<html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>qbase · 本地仓库</title>
<style nonce="${nonce}">
body {font:16px/1.6 system-ui;max-width:52rem;margin:8vh auto;padding:0 5%;color:#111827;background:#f8fafc}
pre {white-space:pre-wrap;overflow-wrap:anywhere;border-top:2px solid #2bcac5;padding-top:1rem}
</style>
<h1>qbase · 本地仓库</h1><p>正在连接…</p><pre></pre>
<script nonce="${nonce}">
(async () => {
  const ticket = new URLSearchParams(location.hash.slice(1)).get("ticket");
  history.replaceState(null,"","/");
  const status = document.querySelector("p");
  let token = window.qbaseSession;
  delete window.qbaseSession;
  if (typeof token === "object") token = token?.scope === "read" ? token.token : null;
  const controller = new AbortController();
  let incompatible = false;
  const stop = () => {
    controller.abort();
    token = null;
    if (incompatible) {
      status.textContent = "当前页面与本地服务版本不兼容。请更新并重启 qbase，再重新打开页面。你的本地笔记不受影响。";
      return;
    }
    status.textContent = "连接失效，请重新运行 qbase ui";
  };
  const send = async (url, options) => {
    const res = await fetch(url, {...options, signal:controller.signal});
    if (res.status===409 && (await res.clone().json()).code==="UPGRADE_REQUIRED") {
      incompatible=true;
      stop();
      throw Error();
    }
    return res;
  };
  try {
    if (ticket) {
      const res = await send("/v1/auth/exchange",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({ticket})});
      if (!res.ok) return stop();
      token = (await res.json()).data.session_token;
    }
    if (!token) return stop();
    const identity = async () => (await (await send("/v1/health",{redirect:"error"})).json()).data.instance_id;
    const instance = ${JSON.stringify(instanceId)};
    const get = async path => {
      if (!instance || await identity()!==instance || !token) {stop();throw Error()}
      const result = await send("/v1/"+path,{headers:{"X-Qbase-Api-Rev":"1",Authorization:"Bearer "+token},redirect:"error"});
      if (result.status===401) {stop();status.textContent="会话已失效，请重新运行 qbase ui";throw Error()}
      return result;
    };
    let pending = false, busy = false;
    async function refresh() {
      if (!token) return;
      if (busy) {pending=true;return;}
      busy=true;
      try {
        do {
          pending=false;
          const {data} = await (await get("vaults")).json();
          document.querySelector("pre").textContent = data.map(v=>[v.name,v.path,...v.warnings.map(w=>w.message??w)].join("\\n")).join("\\n\\n") || "暂无登记仓库";
          if (token) status.textContent = "只读 · 已登记 "+data.length+" 个仓库";
        } while (pending && token);
      } catch {if (token) stop()} finally {busy=false}
    }
    const health = await get("health");
    if (!health.ok) return stop();
    const info = (await health.json()).data;
    if (info.instance_id!==instance) return stop();
    const validRevision = v => v===undefined || (Number.isSafeInteger(v) && v>=1 && v<=0xffffffff);
    if (!validRevision(info.api_rev) || !validRevision(info.min_ui_rev) ||
        (info.api_rev!==undefined && info.min_ui_rev!==undefined && info.min_ui_rev>info.api_rev)) return stop();
    if (info.min_ui_rev>1) {incompatible=true;return stop()}
    await refresh();
    if (!token) return;
    window.addEventListener("focus",refresh);
    for(let attempt=0;token && attempt<4;attempt++) {
      try {
        const events = await get("events");
        if (!events.ok || !events.body) return stop();
        const reader = events.body.getReader();
        const dec = new TextDecoder();
        let buffer="";
        while (token) {
          const {value, done} = await reader.read();
          if (done) break;
          buffer += dec.decode(value, {stream:true});
          const frames=buffer.split("\\n\\n");
          buffer=frames.pop();
          for (const frame of frames) {
            if (frame.startsWith("event: daemon.draining")) {stop();status.textContent="服务正在停止，请稍后重新运行 qbase ui";return}
            if (frame.startsWith("event: ready")) {
              const dataLine = frame.split("\\n").find(l=>l.startsWith("data: "));
              if (dataLine && JSON.parse(dataLine.slice(6)).payload.instance_id!==instance) return stop();
            }
            if (frame.startsWith("event:")) refresh();
          }
        }
      } catch {if (!token) return}
      if (!token) return;
      await new Promise(resolve=>setTimeout(resolve,500*2**attempt));
    }
  } catch {stop()} finally {if(token) stop()}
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
