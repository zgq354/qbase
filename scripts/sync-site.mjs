import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const siteDir = resolve(root, "site");
const baseUrl = "https://qbase.zgq.me";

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

    // Fenced code block
    if (line.startsWith("```")) {
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      out.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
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
      out.push(`<table><thead><tr>${th}</tr></thead><tbody>\n${trs}\n</tbody></table>`);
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

function renderDocPage({ slug, meta, bodyHtml, brandTag, cssVersion, jsVersion }) {
  const navItems = [
    { href: "/", label: "首页", key: "home" },
    { href: "/methodology.html", label: "方法论", key: "methodology" },
    { href: "/quickstart.html", label: "快速上手", key: "quickstart" },
    { href: "/skill.html", label: "CLI & Skill", key: "skill" },
    { href: "/changelog.md", label: "演进日志", key: "changelog" },
  ];
  const navHtml = navItems
    .map(
      (item) =>
        `        <a href="${item.href}"${item.key === slug ? ' aria-current="page"' : ""}>${item.label}</a>`,
    )
    .join("\n");

  const ctaHtml =
    meta.cta_primary_label && meta.cta_primary_href
      ? `    <div class="actions" style="margin-top: 1.8rem;">
      <a class="btn btn-primary" href="${escapeHtml(meta.cta_primary_href)}">${escapeHtml(meta.cta_primary_label)}</a>
      ${meta.cta_secondary_label && meta.cta_secondary_href ? `<a class="btn" href="${escapeHtml(meta.cta_secondary_href)}">${escapeHtml(meta.cta_secondary_label)}</a>` : ""}
    </div>`
      : "";

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(meta.title || slug)} — qbase</title>
  <meta name="description" content="${escapeHtml(meta.description || "")}" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <link rel="stylesheet" href="/assets/style.css?v=${cssVersion}" />
  <script>(function(){try{var t=localStorage.getItem("qbase-theme");if(t==="dark"||t==="light")document.documentElement.setAttribute("data-theme",t);}catch(_){}})();</script>
  <script src="/assets/theme.js?v=${jsVersion}" defer></script>
</head>
<body>
  <header class="site-header">
    <div class="header-inner">
      <a class="brand" href="/">
        <span class="brand-mark" aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 100 100" fill="none">
            <rect x="34" y="10" width="32" height="20" rx="5" fill="#2BCAC5" />
            <rect x="14" y="40" width="32" height="20" rx="5" fill="#2BCAC5" />
            <rect x="54" y="40" width="32" height="20" rx="5" fill="#2BCAC5" />
            <rect x="4" y="70" width="26" height="20" rx="5" fill="#2BCAC5" />
            <rect x="37" y="70" width="26" height="20" rx="5" fill="#2BCAC5" />
            <rect x="70" y="70" width="26" height="20" rx="5" fill="#2BCAC5" />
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
        <a href="https://zgq.me" rel="noopener">zgq.me</a> ·
        <a href="https://0xffff.one" rel="noopener">0xFFFF</a> ·
        <a href="/">首页</a> ·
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
const specSrc = resolve(root, "docs/spec/protocol-v0.md");
const changelogSrc = resolve(root, "CHANGELOG.md");
const cliPkgPath = resolve(root, "packages/runtime-node/package.json");

mkdirSync(resolve(siteDir, "skills/qbase-vault"), { recursive: true });
mkdirSync(resolve(siteDir, "spec"), { recursive: true });
mkdirSync(resolve(siteDir, "docs"), { recursive: true });

copyFileSync(skillSrc, resolve(siteDir, "skills/qbase-vault/SKILL.md"));
copyFileSync(specSrc, resolve(siteDir, "spec/protocol-v0.md"));
copyFileSync(changelogSrc, resolve(siteDir, "changelog.md"));

const { meta: skillMeta } = parseFrontmatter(readFileSync(skillSrc, "utf8"));
const skillVersion = skillMeta.version || "0.1.0-dev";
const channel = skillVersion.includes("-") ? "dev" : "stable";
const brandTag = channel === "dev" ? "0.1-dev" : `v${skillVersion}`;
const revision = resolveShortRevision();
const buildId = channel === "dev" ? `${skillVersion}.${revision}` : skillVersion;

const cssVersion = sha256File(resolve(siteDir, "assets/style.css")).slice(0, 8);
const jsVersion = sha256File(resolve(siteDir, "assets/theme.js")).slice(0, 8);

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

const cliPkg = JSON.parse(readFileSync(cliPkgPath, "utf8"));
const cliVersion = typeof cliPkg.version === "string" ? cliPkg.version : "0.1.0";

const manifest = {
  schema_version: 1,
  name: "qbase",
  protocol: "qbase/v0",
  channel,
  version: skillVersion,
  revision,
  build_id: buildId,
  updated_at: new Date().toISOString(),
  site_url: baseUrl,
  changelog_url: `${baseUrl}/changelog.md`,
  docs: {
    methodology: `${baseUrl}/docs/methodology.md`,
    quickstart: `${baseUrl}/docs/quickstart.md`,
    skill: `${baseUrl}/docs/skill.md`,
  },
  spec: {
    version: "v0",
    url: `${baseUrl}/spec/protocol-v0.md`,
    sha256: sha256File(specSrc),
  },
  skill: {
    name: "qbase-vault",
    channel,
    version: skillVersion,
    build_id: buildId,
    url: `${baseUrl}/skills/qbase-vault/SKILL.md`,
    sha256: sha256File(skillSrc),
  },
  cli: {
    version: cliVersion,
    repo_url: "https://github.com/zgq354/qbase",
    quickstart_url: `${baseUrl}/quickstart`,
  },
  highlights: [
    "v0.1-dev 最小自闭环：7 区目录 + LLM-Wiki (wiki/index.md & log.md) + 裸 Obsidian 零插件可读",
    "qbase snapshot save 内置 Binary Guard 防二进制污染 Git，支持 --auto-ingest 与默认本地应用数据目录备份",
    "站点文档以 docs/*.md 为单一 Markdown 真源自动渲染，支持 Agent 通过 manifest.json (sha256 + build_id) 持续感知更新",
  ],
};

writeFileSync(resolve(siteDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
console.log(`Synced docs, rendered HTML pages & generated site/manifest.json (build_id=${manifest.build_id})`);
