import { syncInstallers } from "./release/sync-installers.mjs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
syncInstallers(root);
const siteDir = resolve(root, "site");
const baseUrl = "https://qbase.zgq.me";

export function validateDownloads(downloads) {
  const fail = (message) => { throw new Error(`Invalid downloads.json: ${message}`); };
  if (!downloads || downloads.schema_version !== 1) fail("schema_version must be 1");
  if (typeof downloads.version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(downloads.version)) fail("version is invalid");
  if (!["preview", "beta", "canary", "stable"].includes(downloads.channel)) fail("channel is invalid");
  for (const key of ["release_url", "checksums_url", "manifest_url"]) if (typeof downloads[key] !== "string" || !downloads[key].startsWith("https://")) fail(`${key} must use https`);
  if (!Array.isArray(downloads.platforms) || downloads.platforms.length === 0) fail("platforms must be non-empty");
  for (const platform of downloads.platforms) {
    if (!/^[a-f0-9]{64}$/.test(platform.sha256)) fail(`${platform.id} sha256 is invalid`);
    if (!Number.isInteger(platform.size_bytes) || platform.size_bytes <= 0) fail(`${platform.id} size_bytes must be a positive integer`);
    if (!Array.isArray(platform.sources) || platform.sources.length === 0) fail(`${platform.id} sources must be non-empty`);
    const ids = new Set(); const urls = new Set(); let primaryCount = 0;
    for (const source of platform.sources) {
      if (typeof source.id !== "string" || !source.id || ids.has(source.id)) fail(`${platform.id} source ids must be unique`);
      if (typeof source.url !== "string" || !source.url.startsWith("https://") || urls.has(source.url)) fail(`${platform.id} source urls must be unique https URLs`);
      ids.add(source.id); urls.add(source.url); if (source.primary === true) primaryCount += 1;
    }
    if (primaryCount !== 1) fail(`${platform.id} must have exactly one primary source`);
  }
  return downloads;
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function parseFrontmatter(text) {
  const match = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) return { meta: {}, body: text };
  const meta = {};
  for (const line of match[1].split("\n")) {
    const kv = line.match(/^([a-zA-Z0-9_]+):\s*(.*)$/);
    if (!kv) continue;
    let val = kv[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    meta[kv[1]] = val;
  }
  return { meta, body: match[2].trim() };
}

function escapeHtml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderInline(raw) {
  const tokens = [];
  let text = raw.replace(/`([^`]+)`/g, (_, code) => {
    const idx = tokens.length;
    tokens.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000TOK${idx}\u0000`;
  });
  text = escapeHtml(text);
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, href) => {
    const isExternal = /^https?:\/\//.test(href);
    const attrs = isExternal ? ` href="${href}" rel="noopener"` : ` href="${href}"`;
    return `<a${attrs}>${label}</a>`;
  });
  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/\u0000TOK(\d+)\u0000/g, (_, i) => tokens[Number(i)] ?? "");
  return text;
}

function renderMarkdown(md) {
  const lines = md.split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "") {
      i += 1;
      continue;
    }

    // Copyable agent prompt card (:::prompt [label] ... :::endprompt)
    const promptHeader = line.match(/^:::prompt(?:\s+(.+))?$/);
    if (promptHeader) {
      const label = (promptHeader[1] || "发送给你的 Agent").trim();
      i += 1;
      const promptLines = [];
      while (i < lines.length && lines[i].trim() !== ":::endprompt") {
        promptLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && lines[i].trim() === ":::endprompt") i += 1;
      const promptText = promptLines.join("\n").trim();
      out.push(
        `<div class="agent-prompt">\n` +
          `  <div class="agent-prompt-head">\n` +
          `    <span class="agent-prompt-label">${escapeHtml(label)}</span>\n` +
          `    <button type="button" class="copy-btn" data-copy-button data-copy-text="${escapeHtml(promptText)}" aria-label="复制 Agent 引导指令">复制指令</button>\n` +
          `  </div>\n` +
          `  <p class="agent-prompt-text">${escapeHtml(promptText)}</p>\n` +
          `</div>`,
      );
      continue;
    }

    // Tab group (:::tabs ... :::tab <label> ... :::endtabs)
    if (line.trim() === ":::tabs") {
      i += 1;
      const tabs = [];
      let current = null;
      while (i < lines.length && lines[i].trim() !== ":::endtabs") {
        const tabHeader = lines[i].match(/^:::tab\s+(.+)$/);
        if (tabHeader) {
          current = { label: tabHeader[1].trim(), lines: [] };
          tabs.push(current);
        } else if (current) {
          current.lines.push(lines[i]);
        }
        i += 1;
      }
      if (i < lines.length && lines[i].trim() === ":::endtabs") i += 1;

      const buttons = tabs
        .map((t, idx) => {
          const key = /win/i.test(t.label) ? "windows" : /mac|linux/i.test(t.label) ? "unix" : `tab-${idx}`;
          const active = idx === 0;
          return `<button type="button" class="os-tab" role="tab" data-tab-index="${idx}" data-os-hint="${key}" aria-selected="${active ? "true" : "false"}">${escapeHtml(t.label)}</button>`;
        })
        .join("");
      const panels = tabs
        .map((t, idx) => {
          const innerHtml = renderMarkdown(t.lines.join("\n"));
          return `<div class="os-tabpanel" role="tabpanel" data-tab-panel="${idx}"${idx === 0 ? "" : " hidden"}>\n${innerHtml}\n</div>`;
        })
        .join("\n");
      out.push(`<div class="os-tabs" data-tabs>\n<div class="os-tablist" role="tablist">${buttons}</div>\n${panels}\n</div>`);
      continue;
    }

    // Fenced code block (render mermaid info-flow diagram as responsive inline SVG)
    if (line.startsWith("```")) {
      const lang = line.slice(3).trim().toLowerCase();
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      if (lang === "mermaid" && codeLines.join("\n").includes("捕获与信任根")) {
        out.push(renderInfoFlowDiagram());
      } else {
        out.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      }
      continue;
    }

    // Heading
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${renderInline(heading[2].trim())}</h${level}>`);
      i += 1;
      continue;
    }

    // Table
    if (line.startsWith("|") && i + 1 < lines.length && /^\|[\s:|-]+\|$/.test(lines[i + 1].trim())) {
      const parseRow = (row) =>
        row
          .trim()
          .replace(/^\||\|$/g, "")
          .split("|")
          .map((c) => c.trim());
      const headers = parseRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].startsWith("|")) {
        rows.push(parseRow(lines[i]));
        i += 1;
      }
      const th = headers.map((h) => `<th>${renderInline(h)}</th>`).join("");
      const trs = rows
        .map((r) => `<tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join("")}</tr>`)
        .join("\n");
      out.push(`<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>\n${trs}\n</tbody></table></div>`);
      continue;
    }

    // Unordered list
    if (/^-\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^-\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^-\s+/, ""))}</li>`);
        i += 1;
      }
      out.push(`<ul>\n${items.join("\n")}\n</ul>`);
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\d+\.\s+/, ""))}</li>`);
        i += 1;
      }
      out.push(`<ol>\n${items.join("\n")}\n</ol>`);
      continue;
    }

    // Paragraph (always consume at least one line to guarantee forward progress)
    const para = [lines[i].trim()];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !lines[i].startsWith("```") &&
      !lines[i].startsWith(":::") &&
      !lines[i].startsWith("#") &&
      !lines[i].startsWith("|") &&
      !/^-\s+/.test(lines[i]) &&
      !/^\d+\.\s+/.test(lines[i])
    ) {
      para.push(lines[i].trim());
      i += 1;
    }
    out.push(`<p>${renderInline(para.join(" "))}</p>`);
  }

  return out.join("\n\n");
}

function renderInfoFlowDiagram() {
  return `<figure class="diagram-card">
  <div class="diagram-wrap">
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 840 356" role="img" aria-label="qbase 信息流向图：捕获与信任根（daily、inbox、raw）流向经营与执行（domains、projects），沉淀到跨领域知识（wiki）与纯人类作品（works）" fill="none">
      <defs>
        <marker id="qarr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
          <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--brand)" />
        </marker>
        <marker id="qarr-muted" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
          <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--ink-faint)" />
        </marker>
      </defs>

      <!-- Groups -->
      <rect x="12" y="12" width="212" height="332" rx="10" fill="var(--surface-subtle)" stroke="var(--border)" stroke-width="1.2" />
      <text x="118" y="34" text-anchor="middle" fill="var(--ink-muted)" font-size="12.5" font-weight="700">捕获与信任根</text>

      <rect x="312" y="12" width="212" height="218" rx="10" fill="var(--surface-subtle)" stroke="var(--border)" stroke-width="1.2" />
      <text x="418" y="34" text-anchor="middle" fill="var(--ink-muted)" font-size="12.5" font-weight="700">经营与执行</text>

      <rect x="616" y="12" width="212" height="332" rx="10" fill="var(--surface-subtle)" stroke="var(--border)" stroke-width="1.2" />
      <text x="722" y="34" text-anchor="middle" fill="var(--ink-muted)" font-size="12.5" font-weight="700">沉淀与输出</text>

      <!-- Col 1 nodes -->
      <rect x="32" y="52" width="172" height="54" rx="8" fill="var(--surface)" stroke="var(--border)" stroke-width="1.3" />
      <text x="118" y="74" text-anchor="middle" fill="var(--ink)" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13.5" font-weight="700">daily/</text>
      <text x="118" y="94" text-anchor="middle" fill="var(--ink-muted)" font-size="12">时间流记录</text>

      <rect x="32" y="158" width="172" height="54" rx="8" fill="var(--surface)" stroke="var(--border)" stroke-width="1.3" stroke-dasharray="4 3" />
      <text x="118" y="180" text-anchor="middle" fill="var(--ink)" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13.5" font-weight="700">inbox/</text>
      <text x="118" y="200" text-anchor="middle" fill="var(--ink-muted)" font-size="12">待消化（可选）</text>

      <rect x="32" y="268" width="172" height="54" rx="8" fill="var(--surface)" stroke="var(--brand)" stroke-width="1.4" />
      <text x="118" y="290" text-anchor="middle" fill="var(--ink)" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13.5" font-weight="700">raw/</text>
      <text x="118" y="310" text-anchor="middle" fill="var(--brand)" font-size="12">只读原件（信任根）</text>

      <!-- Col 2 nodes -->
      <rect x="332" y="52" width="172" height="54" rx="8" fill="var(--surface)" stroke="var(--brand)" stroke-width="1.4" />
      <text x="418" y="74" text-anchor="middle" fill="var(--ink)" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13.5" font-weight="700">domains/</text>
      <text x="418" y="94" text-anchor="middle" fill="var(--ink-muted)" font-size="11.2">长期域 · backlog / planning</text>

      <rect x="332" y="160" width="172" height="54" rx="8" fill="var(--surface)" stroke="var(--brand)" stroke-width="1.4" />
      <text x="418" y="182" text-anchor="middle" fill="var(--ink)" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13.5" font-weight="700">projects/</text>
      <text x="418" y="202" text-anchor="middle" fill="var(--ink-muted)" font-size="11.5">有界项目 · 内部 todo</text>

      <!-- Col 3 nodes -->
      <rect x="636" y="52" width="172" height="54" rx="8" fill="var(--surface)" stroke="var(--border)" stroke-width="1.3" stroke-dasharray="4 3" />
      <text x="722" y="74" text-anchor="middle" fill="var(--ink)" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13.5" font-weight="700">works/</text>
      <text x="722" y="94" text-anchor="middle" fill="var(--ink-muted)" font-size="12">纯人类作品（可选）</text>

      <rect x="636" y="268" width="172" height="54" rx="8" fill="var(--brand-soft)" stroke="var(--brand)" stroke-width="1.6" />
      <text x="722" y="290" text-anchor="middle" fill="var(--ink)" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13.5" font-weight="700">wiki/</text>
      <text x="722" y="310" text-anchor="middle" fill="var(--brand)" font-size="12">跨领域稳定沉淀</text>

      <!-- Intra-group edges -->
      <line x1="118" y1="158" x2="118" y2="110" stroke="var(--ink-faint)" stroke-width="1.4" marker-end="url(#qarr-muted)" />
      <text x="128" y="138" fill="var(--ink-muted)" font-size="11.5">分流</text>

      <line x1="118" y1="212" x2="118" y2="264" stroke="var(--ink-faint)" stroke-width="1.4" marker-end="url(#qarr-muted)" />
      <text x="128" y="242" fill="var(--ink-muted)" font-size="11.5">留档</text>

      <line x1="390" y1="106" x2="390" y2="156" stroke="var(--brand)" stroke-width="1.5" marker-end="url(#qarr)" />
      <text x="382" y="136" text-anchor="end" fill="var(--brand)" font-size="11.5" font-weight="600">立项</text>

      <line x1="446" y1="160" x2="446" y2="110" stroke="var(--brand)" stroke-width="1.5" marker-end="url(#qarr)" />
      <text x="454" y="136" fill="var(--brand)" font-size="11.5" font-weight="600">复盘回流</text>

      <line x1="722" y1="268" x2="722" y2="110" stroke="var(--ink-faint)" stroke-width="1.4" marker-end="url(#qarr-muted)" />
      <text x="732" y="192" fill="var(--ink-muted)" font-size="11.5">提供素材</text>

      <!-- Cross-group edges -->
      <line x1="204" y1="74" x2="328" y2="74" stroke="var(--brand)" stroke-width="1.5" marker-end="url(#qarr)" />
      <text x="266" y="66" text-anchor="middle" fill="var(--ink-muted)" font-size="11.5">触发</text>

      <path d="M 204 86 C 278 86, 276 174, 328 174" stroke="var(--ink-faint)" stroke-width="1.4" marker-end="url(#qarr-muted)" />
      <rect x="266" y="114" width="32" height="18" rx="4" fill="var(--surface)" />
      <text x="282" y="127" text-anchor="middle" fill="var(--ink-muted)" font-size="11">立项</text>

      <path d="M 332 196 C 260 196, 258 98, 208 98" stroke="var(--ink-faint)" stroke-width="1.35" stroke-dasharray="4 3" marker-end="url(#qarr-muted)" />
      <rect x="234" y="148" width="52" height="18" rx="4" fill="var(--surface)" />
      <text x="260" y="161" text-anchor="middle" fill="var(--ink-muted)" font-size="11">记录进展</text>

      <path d="M 204 102 C 242 102, 232 252, 286 252 L 574 252 C 606 252, 608 282, 632 282" stroke="var(--brand)" stroke-width="1.4" marker-end="url(#qarr)" />
      <rect x="386" y="242" width="64" height="20" rx="4" fill="var(--surface)" />
      <text x="418" y="256" text-anchor="middle" fill="var(--brand)" font-size="11.5" font-weight="600">提炼沉淀</text>

      <line x1="204" y1="302" x2="632" y2="302" stroke="var(--brand)" stroke-width="1.5" marker-end="url(#qarr)" />
      <rect x="364" y="291" width="108" height="22" rx="4" fill="var(--surface)" />
      <text x="418" y="306" text-anchor="middle" fill="var(--brand)" font-size="11.5" font-weight="600">ingest 溯源</text>

      <line x1="504" y1="79" x2="632" y2="79" stroke="var(--ink-faint)" stroke-width="1.4" marker-end="url(#qarr-muted)" />
      <text x="568" y="71" text-anchor="middle" fill="var(--ink-muted)" font-size="11.5">长期输出</text>

      <path d="M 504 94 C 596 94, 596 270, 632 270" stroke="var(--brand)" stroke-width="1.5" marker-end="url(#qarr)" />
      <rect x="556" y="136" width="60" height="20" rx="4" fill="var(--surface)" />
      <text x="586" y="150" text-anchor="middle" fill="var(--brand)" font-size="11.5" font-weight="600">抽象沉淀</text>

      <path d="M 636 290 C 556 290, 558 192, 508 192" stroke="var(--brand)" stroke-width="1.5" stroke-dasharray="5 3" marker-end="url(#qarr)" />
      <rect x="524" y="210" width="60" height="20" rx="4" fill="var(--surface)" />
      <text x="554" y="224" text-anchor="middle" fill="var(--brand)" font-size="11.5" font-weight="600">指导执行</text>
    </svg>
  </div>
  <figcaption class="diagram-caption">qbase 信息流向：实线表示常规流转，虚线箭头表示回写与反向指导，虚线框为可选纯人类空间。</figcaption>
</figure>`;
}

function renderDocPage({ slug, meta, bodyHtml, brandTag, cssVersion, jsVersion }) {
  const navItems = [
    { href: "/", label: "首页", key: "home" },
    { href: "/download.html", label: "下载", key: "download" },
    { href: "/methodology.html", label: "方法论", key: "methodology" },
    { href: "/quickstart.html", label: "快速上手", key: "quickstart" },
    { href: "/skill.html", label: "CLI & Skill", key: "skill" },
    { href: "/changelog.md", label: "演进日志", key: "changelog" },
    { href: "https://github.com/zgq354/qbase", label: "GitHub", key: "github", external: true },
  ];
  const navHtml = navItems
    .map(
      (item) =>
        `        <a href="${item.href}"${item.key === slug ? ' aria-current="page"' : ""}${item.external ? ' target="_blank" rel="noopener"' : ""}>${item.label}</a>`,
    )
    .join("\n");

  const ctaHtml =
    meta.cta_primary_label && meta.cta_primary_href
      ? `    <div class="actions" style="margin-top: 1.8rem;">
      <a class="btn btn-primary" href="${escapeHtml(meta.cta_primary_href)}">${escapeHtml(meta.cta_primary_label)}</a>
      ${meta.cta_secondary_label && meta.cta_secondary_href ? `<a class="btn" href="${escapeHtml(meta.cta_secondary_href)}">${escapeHtml(meta.cta_secondary_label)}</a>` : ""}
    </div>`
      : "";

  const pageTitle = `${meta.title || slug} — qbase`;
  const pageDesc = meta.description || "";
  const canonicalUrl = `${baseUrl}/${slug}.html`;
  const ogImageUrl = `${baseUrl}/assets/og-image.png`;
  const jsonLd = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "TechArticle",
    headline: meta.title || slug,
    description: pageDesc,
    url: canonicalUrl,
    inLanguage: "zh-CN",
    isPartOf: {
      "@type": "WebSite",
      name: "qbase",
      url: `${baseUrl}/`,
    },
  });

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(pageTitle)}</title>
  <meta name="description" content="${escapeHtml(pageDesc)}" />
  <meta name="robots" content="index, follow" />
  <meta name="theme-color" content="#1F6E82" />
  <link rel="canonical" href="${canonicalUrl}" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <meta property="og:type" content="article" />
  <meta property="og:site_name" content="qbase" />
  <meta property="og:locale" content="zh_CN" />
  <meta property="og:title" content="${escapeHtml(pageTitle)}" />
  <meta property="og:description" content="${escapeHtml(pageDesc)}" />
  <meta property="og:url" content="${canonicalUrl}" />
  <meta property="og:image" content="${ogImageUrl}" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta property="og:image:alt" content="${escapeHtml(pageTitle)}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${escapeHtml(pageTitle)}" />
  <meta name="twitter:description" content="${escapeHtml(pageDesc)}" />
  <meta name="twitter:image" content="${ogImageUrl}" />
  <script type="application/ld+json">${jsonLd}</script>
  <link rel="stylesheet" href="/assets/style.css?v=${cssVersion}" />
  <script>(function(){try{var t=localStorage.getItem("qbase-theme");if(t==="dark"||t==="light")document.documentElement.setAttribute("data-theme",t);}catch(_){}})();</script>
  <script src="/assets/theme.js?v=${jsVersion}" defer></script>
</head>
<body>
  <header class="site-header">
    <div class="header-inner">
      <a class="brand" href="/">
        <span class="brand-mark" aria-hidden="true">
          <svg width="20" height="16" viewBox="3 5.5 18 14" fill="none">
            <rect x="3" y="5.5" width="11" height="3.3" rx="1.65" fill="currentColor" />
            <rect x="16" y="5.5" width="5" height="3.3" rx="1.65" fill="currentColor" opacity="0.52" />
            <rect x="6" y="10.8" width="15" height="3.3" rx="1.65" fill="currentColor" />
            <rect x="3" y="16.1" width="18" height="3.4" rx="1.7" fill="currentColor" />
          </svg>
        </span>
        <span>qbase</span>
        <span class="brand-tag">${escapeHtml(brandTag)}</span>
      </a>
      <nav class="nav" aria-label="主导航">
${navHtml}
      </nav>
      <button type="button" class="theme-toggle" data-theme-toggle aria-label="切换配色模式">☾ 夜间</button>
    </div>
  </header>

  <main>
    ${meta.eyebrow ? `<p class="eyebrow">${escapeHtml(meta.eyebrow)}</p>` : ""}
    <h1>${renderInline(meta.title || slug)}</h1>
    ${meta.lead ? `<p class="lead">${renderInline(meta.lead)}</p>` : ""}

${bodyHtml}

${ctaHtml}
  </main>

  <footer class="site-footer">
    <div class="footer-inner">
      <span>qbase · ${escapeHtml(meta.title || slug)}（<a href="/docs/${slug}.md">Markdown 原文</a>）</span>
      <span>
        <a href="https://github.com/zgq354/qbase" target="_blank" rel="noopener">GitHub</a> ·
        <a href="https://zgq.me" rel="noopener">zgq.me</a> ·
        <a href="https://0xffff.one" rel="noopener">0xFFFF</a> ·
        <a href="/">首页</a> ·
        <a href="/download.html">下载</a> ·
        <a href="/methodology.html">方法论</a> ·
        <a href="/quickstart.html">快速上手</a> ·
        <a href="/skill.html">Skill</a>
      </span>
    </div>
  </footer>
</body>
</html>
`;
}

function resolveShortRevision() {
  const cfSha = process.env.CF_PAGES_COMMIT_SHA?.trim();
  if (cfSha && cfSha.length >= 7) return cfSha.slice(0, 7);
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  } catch {
    return "local";
  }
}

const skillSrc = resolve(root, "skills/qbase-vault/SKILL.md");
const specDir = resolve(root, "docs/spec");
const specSrc = resolve(specDir, "protocol-v0.md");
const onboardingSrc = resolve(root, "docs/onboarding.md");
const changelogSrc = resolve(root, "CHANGELOG.md");
const cliPkgPath = resolve(root, "packages/runtime-node/package.json");

mkdirSync(resolve(siteDir, "skills/qbase-vault"), { recursive: true });
mkdirSync(resolve(siteDir, "spec"), { recursive: true });
mkdirSync(resolve(siteDir, "docs"), { recursive: true });

copyFileSync(skillSrc, resolve(siteDir, "skills/qbase-vault/SKILL.md"));
copyFileSync(onboardingSrc, resolve(siteDir, "onboarding.md"));
copyFileSync(changelogSrc, resolve(siteDir, "changelog.md"));

const specFiles = readdirSync(specDir, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
  .map((entry) => entry.name)
  .sort((a, b) => {
    if (a === "protocol-v0.md") return -1;
    if (b === "protocol-v0.md") return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });

const expectedSpecSet = new Set(specFiles);
const siteSpecDir = resolve(siteDir, "spec");
for (const entry of readdirSync(siteSpecDir, { withFileTypes: true })) {
  if (entry.isFile() && entry.name.endsWith(".md") && !expectedSpecSet.has(entry.name)) {
    unlinkSync(resolve(siteSpecDir, entry.name));
  }
}

const specModules = specFiles.map((file) => {
  const srcPath = resolve(specDir, file);
  copyFileSync(srcPath, resolve(siteSpecDir, file));
  return {
    id: file.replace(/\.md$/, ""),
    url: `${baseUrl}/spec/${file}`,
    sha256: sha256File(srcPath),
  };
});

const downloads = validateDownloads(JSON.parse(readFileSync(resolve(root, "docs/releases/downloads.json"), "utf8")));
const { meta: skillMeta } = parseFrontmatter(readFileSync(skillSrc, "utf8"));
const skillVersion = skillMeta.version || "0.1.0-dev";
const skillChannel = skillVersion.includes("-beta.") ? "preview" : skillVersion.includes("-") ? "dev" : "stable";
const channel = downloads.channel;
const siteVersion = downloads.version;
const brandTag = downloads.version;
const revision = resolveShortRevision();
const buildId = channel === "dev" ? `${siteVersion}.${revision}` : siteVersion;
const skillBuildId = skillChannel === "dev" ? `${skillVersion}.${revision}` : skillVersion;

const cssVersion = sha256File(resolve(siteDir, "assets/style.css")).slice(0, 8);
const jsVersion = sha256File(resolve(siteDir, "assets/theme.js")).slice(0, 8);

// Keep site/index.html asset query versions synced too
const indexPath = resolve(siteDir, "index.html");
const indexHtml = readFileSync(indexPath, "utf8")
  .replace(/\/assets\/style\.css(?:\?v=[a-f0-9]+)?/g, `/assets/style.css?v=${cssVersion}`)
  .replace(/\/assets\/theme\.js(?:\?v=[a-f0-9]+)?/g, `/assets/theme.js?v=${jsVersion}`);
writeFileSync(indexPath, indexHtml, "utf8");

// Render docs/*.md -> site/*.html + raw site/docs/*.md
for (const slug of ["methodology", "quickstart", "skill"]) {
  const srcPath = resolve(root, `docs/${slug}.md`);
  const rawMd = readFileSync(srcPath, "utf8");
  copyFileSync(srcPath, resolve(siteDir, `docs/${slug}.md`));
  const { meta, body } = parseFrontmatter(rawMd);
  const bodyHtml = renderMarkdown(body);
  const html = renderDocPage({ slug, meta, bodyHtml, brandTag, cssVersion, jsVersion });
  writeFileSync(resolve(siteDir, `${slug}.html`), html, "utf8");
}


const bytesLabel = (bytes) => `${(bytes / 1_000_000).toFixed(1)} MB`;
const macPlatform = downloads.platforms.find((platform) => platform.id === "darwin-arm64");
const winPlatform = downloads.platforms.find((platform) => platform.id === "win32-x64");
if (!macPlatform || !winPlatform) throw new Error("Invalid downloads.json: expected darwin-arm64 and win32-x64 platforms");

function renderPlatformPanel(platform, extraHtml) {
  const primary = platform.sources.find((source) => source.primary);
  return `<div class="download-panel-head">
    <h2>${escapeHtml(platform.name)}</h2>
    <span class="download-meta">${escapeHtml(platform.arch)} · ${bytesLabel(platform.size_bytes)}</span>
  </div>
  <p>${escapeHtml(platform.signature_note)}</p>
  <div class="download-cta-row">
    <a class="btn btn-primary" href="${escapeHtml(primary.url)}" rel="noopener">下载 ${escapeHtml(platform.name)} 安装包（.${escapeHtml(platform.format)}）</a>
    <p class="download-sources">下载源：${platform.sources.map((source) => `<a href="${escapeHtml(source.url)}" rel="noopener">${escapeHtml(source.label)}</a>`).join(" · ")}</p>
  </div>
  <p>${escapeHtml(platform.install_note)}</p>
  <div class="checksum-box">
    <div class="download-meta">文件校验（可选） · <code>${escapeHtml(platform.filename)}</code></div>
    <div class="checksum-row">
      <code class="checksum-hash">${platform.sha256}</code>
      <button type="button" class="copy-btn" data-copy-button data-copy-text="${platform.sha256}">复制 SHA-256</button>
    </div>
    <pre><code>${escapeHtml(platform.verify_command)}</code></pre>
  </div>
${extraHtml}`;
}

const macCliFallback = `<div class="download-alt">
  <h3>或使用命令行脚本安装</h3>
  <pre><code>curl -fsS https://qbase.zgq.me/install.sh -o qbase-install.sh &amp;&amp; sh qbase-install.sh
export PATH="$HOME/.local/bin:$PATH"</code></pre>
</div>`;

const winSafetyAndCli = `<div class="notice-box">
  <h3>Windows 安全提示与 SHA-256 校验</h3>
  <p>当前早期内测安装包尚未签发代码签名且初期下载量较少，浏览器下载与首次双击运行时可能先后触发 Microsoft Defender SmartScreen 保护提示。这是未签名新程序的常规信誉提示。</p>
  <p>下载后在 PowerShell 运行上方 <code>Get-FileHash -Algorithm SHA256</code> 命令，并确认结果与本页及 <a href="${escapeHtml(downloads.checksums_url)}" rel="noopener">SHA256SUMS.txt</a> 一致，以核对安装包完整且未被篡改。</p>
  <ol>
    <li>浏览器拦截下载时点击「删除 ▾ → 保留 → 显示详细信息 → 仍然保留」。</li>
    <li>双击弹出「Windows 已保护你的电脑」时点击「更多信息 → 仍要运行」。</li>
  </ol>
</div>
<div class="download-alt">
  <h3>或使用 PowerShell 脚本安装（免安装包弹窗）</h3>
  <p class="download-meta">安装后可运行 <code>qbase ui</code> (experimental) 在浏览器中打开本地工作台。</p>
  <pre><code>Invoke-WebRequest -UseBasicParsing https://qbase.zgq.me/install.ps1 -OutFile qbase-install.ps1
./qbase-install.ps1</code></pre>
</div>`;

const linuxPanel = `<div class="download-panel-head">
  <h2>Linux</h2>
  <span class="download-meta">x64 · 命令行与浏览器工作台</span>
</div>
<p>Linux 当前通过命令行脚本安装（自带隔离的 Node 与精简 Git 运行时，无需预装开发环境）。安装后可运行 <code>qbase ui</code> (experimental) 在浏览器中打开本地工作台。</p>
<pre><code>curl -fsS https://qbase.zgq.me/install.sh -o qbase-install.sh &amp;&amp; sh qbase-install.sh
export PATH="$HOME/.local/bin:$PATH"</code></pre>`;

const downloadMeta = {
  title: "下载 qbase",
  eyebrow: `DOWNLOAD · ${downloads.version} (${downloads.channel})`,
  description: `下载 qbase ${downloads.version} 桌面端安装包与命令行安装脚本，支持 macOS、Windows 与 Linux。`,
  lead: "下载桌面端后按引导即可完成配置，无需命令行。如果需要确认安装包未被篡改，可对照下方的 SHA-256 校验值进行比对；习惯命令行的用户也可直接用脚本安装。",
};
const downloadBody = `<div class="os-tabs download-tabs" data-tabs>
  <div class="os-tablist" role="tablist" aria-label="选择操作系统">
    <button type="button" class="os-tab" role="tab" data-tab-index="0" data-os-hint="macos" aria-selected="true">macOS</button>
    <button type="button" class="os-tab" role="tab" data-tab-index="1" data-os-hint="windows" aria-selected="false">Windows</button>
    <button type="button" class="os-tab" role="tab" data-tab-index="2" data-os-hint="linux" aria-selected="false">Linux</button>
  </div>
  <div class="os-tabpanel" role="tabpanel" data-tab-panel="0">
${renderPlatformPanel(macPlatform, macCliFallback)}
  </div>
  <div class="os-tabpanel" role="tabpanel" data-tab-panel="1" hidden>
${renderPlatformPanel(winPlatform, winSafetyAndCli)}
  </div>
  <div class="os-tabpanel" role="tabpanel" data-tab-panel="2" hidden>
${linuxPanel}
  </div>
</div>
<section><h2>发布信息与校验索引</h2><ul><li><a href="${escapeHtml(downloads.release_url)}" rel="noopener">GitHub Release v${escapeHtml(downloads.version)}</a></li><li><a href="${escapeHtml(downloads.checksums_url)}" rel="noopener">SHA256SUMS.txt</a></li><li><a href="/changelog.md">演进日志</a></li><li><a href="${escapeHtml(downloads.manifest_url)}" rel="noopener">Preview 频道清单</a></li><li><a href="/preview-sources.txt">第三方组件源码索引</a></li><li><a href="/quickstart.html">快速上手</a></li></ul></section>`;
writeFileSync(resolve(siteDir, "download.html"), renderDocPage({ slug: "download", meta: downloadMeta, bodyHtml: downloadBody, brandTag, cssVersion, jsVersion }), "utf8");

const downloadMarkdown = `# 下载 qbase

版本：${downloads.version}（${downloads.channel}） · 发布日期：${downloads.published_at}

桌面端支持 macOS (Apple Silicon) 与 Windows (x64)，首次打开自动配置本地服务与命令行入口。Linux 及命令行用户可使用终端脚本。

## 桌面端安装包

${downloads.platforms.map((p) => `### ${p.name} · ${p.arch} · ${bytesLabel(p.size_bytes)}

${p.signature_note}

文件：\`${p.filename}\`

SHA-256：\`${p.sha256}\`

校验命令：

\`\`\`${p.id.startsWith("win") ? "powershell" : "sh"}
${p.verify_command}
\`\`\`

${p.install_note}

${p.sources.map((source) => `- [${source.label}](${source.url})${source.primary ? "（主下载源）" : ""}`).join("\n")}`).join("\n\n")}

## Windows 安全提示与校验

当前早期内测安装包尚未签发代码签名且初期下载量较少，浏览器下载与首次双击运行时可能先后触发 Microsoft Defender SmartScreen 保护提示，这是未签名新程序的常规信誉提示。下载后在 PowerShell 运行上方 \`Get-FileHash -Algorithm SHA256\` 命令，并确认结果与本页及 [SHA256SUMS.txt](${downloads.checksums_url}) 一致。

1. 浏览器拦截下载时点击「删除 ▾ → 保留 → 显示详细信息 → 仍然保留」。
2. 双击弹出「Windows 已保护你的电脑」时点击「更多信息 → 仍要运行」。

也可使用 PowerShell 脚本安装后运行 \`qbase ui\` (experimental) 打开浏览器工作台。

## 命令行安装

macOS / Linux：

\`\`\`sh
curl -fsS https://qbase.zgq.me/install.sh -o qbase-install.sh && sh qbase-install.sh
\`\`\`

Windows (PowerShell)：

\`\`\`powershell
Invoke-WebRequest -UseBasicParsing https://qbase.zgq.me/install.ps1 -OutFile qbase-install.ps1
./qbase-install.ps1
\`\`\`

## 发布信息与校验索引

- [GitHub Release v${downloads.version}](${downloads.release_url})
- [SHA256SUMS.txt](${downloads.checksums_url})
- [演进日志](${baseUrl}/changelog.md)
- [Preview 频道清单](${downloads.manifest_url})
- [第三方组件源码索引](${baseUrl}/preview-sources.txt)
- [快速上手](${baseUrl}/quickstart.html)
`;
writeFileSync(resolve(siteDir, "docs/download.md"), downloadMarkdown, "utf8");

const cliPkg = JSON.parse(readFileSync(cliPkgPath, "utf8"));
const cliVersion = typeof cliPkg.version === "string" ? cliPkg.version : "0.1.0";

const manifest = {
  schema_version: 1,
  name: "qbase",
  protocol: "qbase/v0",
  channel,
  version: siteVersion,
  revision,
  build_id: buildId,
  updated_at: new Date().toISOString(),
  site_url: baseUrl,
  index_md_url: `${baseUrl}/index.md`,
  llms_txt_url: `${baseUrl}/llms.txt`,
  onboarding_url: `${baseUrl}/onboarding.md`,
  changelog_url: `${baseUrl}/changelog.md`,
  download_url: `${baseUrl}/download.html`,
  downloads: { channel: downloads.channel, version: downloads.version, published_at: downloads.published_at, release_url: downloads.release_url, checksums_url: downloads.checksums_url, manifest_url: downloads.manifest_url },
  docs: {
    methodology: `${baseUrl}/docs/methodology.md`,
    quickstart: `${baseUrl}/docs/quickstart.md`,
    skill: `${baseUrl}/docs/skill.md`,
    download: `${baseUrl}/docs/download.md`,
  },
  spec: {
    version: "v0",
    url: `${baseUrl}/spec/protocol-v0.md`,
    sha256: sha256File(specSrc),
    modules: specModules,
  },
  skill: {
    name: "qbase-vault",
    channel: skillChannel,
    version: skillVersion,
    build_id: skillBuildId,
    url: `${baseUrl}/skills/qbase-vault/SKILL.md`,
    sha256: sha256File(skillSrc),
  },
  cli: {
    version: cliVersion,
    repo_url: "https://github.com/zgq354/qbase",
    quickstart_url: `${baseUrl}/quickstart`,
  },
  highlights: [
    "开放 macOS 与 Windows 桌面端，多源下载并提供 SHA-256 校验",
    "CLI 与 qbase-vault Skill 协作记录和整理；Binary Guard 防止二进制污染 Git，并自动同步本地备份",
    "站点由单源 Markdown 生成，manifest.json 提供版本、摘要与更新清单",
  ],
};

writeFileSync(resolve(siteDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

// Generate sitemap.xml
const today = new Date().toISOString().slice(0, 10);
const sitemapEntries = [
  { loc: `${baseUrl}/`, priority: "1.0", changefreq: "weekly" },
  { loc: `${baseUrl}/methodology.html`, priority: "0.9", changefreq: "weekly" },
  { loc: `${baseUrl}/download.html`, priority: "0.95", changefreq: "weekly" },
  { loc: `${baseUrl}/quickstart.html`, priority: "0.9", changefreq: "weekly" },
  { loc: `${baseUrl}/skill.html`, priority: "0.8", changefreq: "weekly" },
];
const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${sitemapEntries
  .map(
    (entry) => `  <url>
    <loc>${entry.loc}</loc>
    <lastmod>${today}</lastmod>
    <changefreq>${entry.changefreq}</changefreq>
    <priority>${entry.priority}</priority>
  </url>`,
  )
  .join("\n")}
</urlset>
`;
writeFileSync(resolve(siteDir, "sitemap.xml"), sitemapXml, "utf8");

// Generate index.md (deterministic Markdown homepage for AI Agents)
const indexMd = `# qbase — 本地优先、AI 友好的个人知识库框架

> 把笔记、资料、项目和附件留在本地目录里：平时用 Obsidian / Typora 正常读写，整理、检索、存档和备份交给任意 AI 助手。不绑定特定软件或大模型，随时切换最强 Agent，换工具不用搬家。

## 给 AI Agent 的阅读路由

> 抓取本站时请按任务意图直接读取对应 Markdown 原文，**不要凭记忆猜测 CLI 命令或路径**；对外默认安装与升级口径以 **\`preview\`** 轨为准。

| 场景 / 意图 | 优先读取端点 | 说明 |
|---|---|---|
| 了解全站 Markdown 索引 | [\`/index.md\`](${baseUrl}/index.md) · [\`/llms.txt\`](${baseUrl}/llms.txt) | 首页纯文本版（本页）与全站 LLMs 索引 |
| 帮用户安装与初始化 qbase | [\`/onboarding.md\`](${baseUrl}/onboarding.md) · [\`/docs/quickstart.md\`](${baseUrl}/docs/quickstart.md) | 交互式引导脚本（首选）或快速上手原文（默认 \`preview\` 轨） |
| 查已安装命令、Skill 与协议 | [\`/docs/skill.md\`](${baseUrl}/docs/skill.md) · [\`/skills/qbase-vault/SKILL.md\`](${baseUrl}/skills/qbase-vault/SKILL.md) · [\`/spec/protocol-v0.md\`](${baseUrl}/spec/protocol-v0.md) | 完整 CLI 命令、标准 Skill 正文与 \`qbase/v0\` 协议总览（含运行态、桌面端、分发、UI 与跨版本兼容子规范路由） |
| 排查本地故障 | [本地诊断与可观测性](${baseUrl}/spec/diagnostics.md) | 日志读取、隐私边界与恢复入口 |
| 获取桌面端安装包 | [\`/download.html\`](${baseUrl}/download.html) · [\`/docs/download.md\`](${baseUrl}/docs/download.md) | 多源下载、SHA-256 校验与安装说明 |
| 查设计方法论与版本更新 | [\`/docs/methodology.md\`](${baseUrl}/docs/methodology.md) · [\`/manifest.json\`](${baseUrl}/manifest.json) · [\`/changelog.md\`](${baseUrl}/changelog.md) | 核心方法论、SHA-256 更新清单与演进日志 |

---

## 日常怎么用？

1. **01 · 平时怎么写**：用 **Obsidian** 或 **Typora** 直接打开本地文件夹阅读与写作，所有笔记都是普通 Markdown，不锁格式。
2. **02 · AI 怎么帮忙**：装入标准 \`qbase-vault\` Skill 后，用自然语言让 **Codex / Claude Code / Antigravity / Pi / DSH / WorkBuddy** 等任意 AI 帮你记日记、理资料、追项目、整截图、查历史。
3. **03 · 背后自动兜底**：配套命令行工具自动管好版本快照、图片防丢归档与本地备份；哪怕彻底关掉所有 AI，文件夹依然可以独立使用。

## 核心特点

- **不绑定 AI 模型或客户端**：大模型和 Agent 几乎按月换代，而个人笔记按年积累。把上下文留在开放目录里，随时换最新最强的 AI 接手，不用重头再来。
- **不绑定特定笔记软件**：无专有数据库，与 Obsidian、Typora、VS Code 等常见编辑器直接配合；已有目录也能零搬迁接入，随时无损导出普通文件夹。
- **不丢稿、不破图**：纯文本走版本历史、图片与 PDF 进独立素材库防误改，初始化即自动绑定本地备份，搬动笔记目录也能一键修复断链。
- **深度写作不让 AI 代笔**：保留 \`works/\` 纯人类写作区，AI 只做素材检索、事实核对与结构追问，把思考和关键判断留给人。

## 文档与入口

- **下载 qbase**：桌面端安装包、多源下载、SHA-256 校验与 CLI 安装脚本。
  - Markdown 原文：[${baseUrl}/docs/download.md](${baseUrl}/docs/download.md) · 网页版：[${baseUrl}/download.html](${baseUrl}/download.html)
- **快速上手**：支持复制一句话交给你的 AI 自动装好，也可以按 4 步手动完成 CLI 安装、Skill 装入与目录初始化。
  - 交互式 Agent 引导：[${baseUrl}/onboarding.md](${baseUrl}/onboarding.md)
  - Markdown 原文：[${baseUrl}/docs/quickstart.md](${baseUrl}/docs/quickstart.md) · 网页版：[${baseUrl}/quickstart.html](${baseUrl}/quickstart.html)
- **核心方法论**：五区信息流向、行动粒度分级、LLM-Wiki（\`index.md\` / \`log.md\`）闭环，以及外部工作区边界。
  - Markdown 原文：[${baseUrl}/docs/methodology.md](${baseUrl}/docs/methodology.md) · 网页版：[${baseUrl}/methodology.html](${baseUrl}/methodology.html)
- **CLI & Skill 参考**：完整命令参考与标准 \`qbase-vault\` Skill，涵盖七种交互模式、两档快照节奏与 \`qbase update\` 自更新闭环。
  - Markdown 原文：[${baseUrl}/docs/skill.md](${baseUrl}/docs/skill.md) · 网页版：[${baseUrl}/skill.html](${baseUrl}/skill.html)

## 目录结构一览

\`\`\`text
my-qbase/
├── AGENTS.md                 # AI 协作入口，指向 qbase-vault Skill
├── .qbase/
│   ├── config.yaml           # 目录映射、纯人类保护区与同步配置槽
│   ├── data/                 # 轻量结构化账本（YAML / JSONL，进 Git）
│   └── local/                # 本机运行态（备份清单、设备 ID、缓存，出 Git）
├── assets/blobs/<2位>/<sha256>.<ext>  # 默认只读素材库（出 Git，Obsidian 直接渲染）
├── raw/                      # 只读外部原件（严禁修改，提炼标注 sources）
├── inbox/                    # [可选] 待消化队列
├── daily/                    # 时间流捕获
├── projects/                 # 有界项目（目标、任务清单、检查点）
├── domains/                  # 长期领域（含 backlog / planning，支持递归嵌套）
├── wiki/                     # 跨领域稳定沉淀（含 index.md 目录 + log.md 日志）
└── works/                    # [可选] 纯人类深度写作空间（human-only，AI 只读不代笔）
\`\`\`

## 底层保障与扩展可能

- **纯文本 Git + 独立素材库 + 自动备份**：\`qbase snapshot save\` 内置 Binary Guard 拦截落单二进制进入 Git，配合 \`--auto-ingest\` 自动收编到只读 \`assets/blobs/\`；每次快照自动增量同步本地双通道备份（\`repo.git\` + 素材库），并支持追加外接硬盘与 \`qbase eject\` 无损导出。
- **个人应用的本地上下文底座（预留）**：底层已预留轻账本槽、外部应用备份契约与统一素材地址（后续配合本地服务 API），让各类个人小应用直接共享同一份本地数据与备份，应用随时可重写替换。

## Agent 接入端点

\`\`\`text
Index (MD):  ${baseUrl}/index.md
LLMs Index:  ${baseUrl}/llms.txt
Onboarding:  ${baseUrl}/onboarding.md
Quickstart:  ${baseUrl}/docs/quickstart.md
CLI & Skill: ${baseUrl}/docs/skill.md
Skill:       ${baseUrl}/skills/qbase-vault/SKILL.md
Protocol:    ${baseUrl}/spec/protocol-v0.md
Spec Index:  ${specModules.filter(m => m.id !== "protocol-v0").map(m => m.url).join(" | ")}
Manifest:    ${baseUrl}/manifest.json
\`\`\`

- **桌面端下载**：[${baseUrl}/download.html](${baseUrl}/download.html) · Markdown：[${baseUrl}/docs/download.md](${baseUrl}/docs/download.md)
- **安装脚本（默认 \`preview\` 轨）**：macOS / Linux [${baseUrl}/install.sh](${baseUrl}/install.sh) · Windows [${baseUrl}/install.ps1](${baseUrl}/install.ps1) · Preview 频道清单 [https://dl-qbase.zgq.me/channels/v2/preview.json](https://dl-qbase.zgq.me/channels/v2/preview.json)
- **当前状态（\`${downloads.version}\`）**：已开放 macOS Apple Silicon 与 Windows x64 桌面端内测安装包，对外默认推荐 \`preview\` 轨；Agent 可通过 [\`manifest.json\`](${baseUrl}/manifest.json) 随时检查更新。
- **更多链接**：[网页首页](${baseUrl}/) · [演进日志](${baseUrl}/changelog.md) · [GitHub (zgq354/qbase)](https://github.com/zgq354/qbase)
`;
writeFileSync(resolve(siteDir, "index.md"), indexMd, "utf8");

// Generate llms.txt (https://llmstxt.org/)
const llmsTxt = `# qbase

> 本地优先、AI 友好的个人知识库框架：把笔记、资料、项目和附件留在本地目录里，平时用 Obsidian / Typora 正常读写，整理、检索、存档和备份交给任意 AI 助手。不绑定特定软件或大模型，随时切换最强 Agent，换工具不用搬家。

## Core Documentation (Markdown)

- [首页 Markdown 版 (index.md)](${baseUrl}/index.md): 首页核心内容纯文本版与面向 AI Agent 的意图路由表。
- [Agent 交互式上手指南 (onboarding.md)](${baseUrl}/onboarding.md): 面向 AI Agent 的一站式引导脚本——向用户介绍 qbase，探测环境，交互式完成 CLI 安装、Skill 装入与首次初始化。
- [核心方法论](${baseUrl}/docs/methodology.md): 从自我管理体系走向个人数字基建：个体有限性下的三个聚焦、Page 粒度、五区 + 纯人类空间与 LLM-Wiki 轻量闭环。
- [下载说明](${baseUrl}/docs/download.md): 桌面端安装包、多源下载、SHA-256 校验与 CLI 安装脚本。
- [快速上手](${baseUrl}/docs/quickstart.md): 安装 qbase CLI 与 qbase-vault Skill，初始化目录并跑通人 + Agent 协作闭环。
- [CLI & Skill 参考](${baseUrl}/docs/skill.md): qbase-vault Agent Skill 交互模式、Skill 驱动的自更新闭环，以及全部确定性 CLI 命令。

## Protocol & Agent Skill

- [qbase-vault Agent Skill](${baseUrl}/skills/qbase-vault/SKILL.md): 可直接装入 Codex、Claude Code、Antigravity (agy)、Pi、DSH、WorkBuddy 的标准 Skill 正文。
- [Protocol v0 协议主入口](${baseUrl}/spec/protocol-v0.md): qbase/v0 目录协议、数据面边界、Binary Guard、备份、外部应用契约与子规范路由。
- [本地运行态、IPC 与 HTTP/SSE 规范](${baseUrl}/spec/runtime-and-ipc.md): CLI 与单实例多仓本地服务、私有 IPC、按需 Loopback HTTP/SSE、浏览器会话安全、知识库引导与外部应用 Connector。
- [桌面端规范](${baseUrl}/spec/desktop-shell.md): Tauri v2 托盘应用边界、窄 OS 宿主 ACL、命名窗口与纯内存会话、开机自启、礼让保活与跨通道偏斜兼容。
- [多通道分发与原子自更新规范](${baseUrl}/spec/distribution-and-update.md): v2 清单发布、安装身份与收据、命令行入口、原子自更新事务与崩溃恢复、目录所有权与卸载守卫。
- [本地诊断与可观测性](${baseUrl}/spec/diagnostics.md): 日志轮转、隐私与排障入口。
- [能力协商与跨版本兼容](${baseUrl}/spec/capability-and-compatibility.md): 四层能力交换、通道兼容边界与契约测试。
- [Web UI 架构与体验原则](${baseUrl}/spec/ui-principles.md): 滚动容器与布局边界、单入口无环分包预算、本地优先离线可用、页面保活与非破坏性降级。

## Machine-Readable & Install

- [版本与校验清单 (manifest.json)](${baseUrl}/manifest.json): 当前版本、build_id、Skill 与协议的 SHA-256 摘要及端点索引。
- [演进日志 (changelog.md)](${baseUrl}/changelog.md): 最新功能与协议变更记录。
- [macOS / Linux 安装脚本](${baseUrl}/install.sh): 预置 Node 与精简 Git 运行时的 preview 安装引导脚本。
- [Windows 安装脚本](${baseUrl}/install.ps1): Windows PowerShell preview 安装引导脚本。
- [Preview 频道清单](https://dl-qbase.zgq.me/channels/v2/preview.json): 三端运行时与 CLI 组件的 SHA-256 分发清单。

## Optional

- [主页 (HTML)](${baseUrl}/): qbase 官网入口与目录地图。
- [GitHub 仓库](https://github.com/zgq354/qbase): 源码、协议规范与模板。
- [0xFFFF 社区](https://0xffff.one): 技术与实践交流社区。
`;
writeFileSync(resolve(siteDir, "llms.txt"), llmsTxt, "utf8");
console.log(`Synced docs, rendered HTML pages & generated site/index.md + site/manifest.json (build_id=${manifest.build_id})`);
