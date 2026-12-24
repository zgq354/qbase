import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { InstallIdentity } from "../distribution/install-identity.js";

const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes);
function verify(path: string, directory = false) {
  const info = lstatSync(path);
  if (
    info.isSymbolicLink() ||
    realpathSync.native(path) !== path ||
    !(directory ? info.isDirectory() : info.isFile())
  )
    throw Error("Invalid UI path");
  return info;
}
function read(path: string, limit: number) {
  if (verify(path).size > limit) throw Error("Oversized UI file");
  return readFileSync(path);
}
const mime = { html: "text/html", js: "text/javascript", css: "text/css" };
function load(root: string) {
  verify(root, true);
  verify(join(root, "assets"), true);
  const manifest = read(join(root, "ui-manifest.json"), 65536);
  const m = JSON.parse(manifest.toString("utf8"));
  if (
    m.schema_version !== 1 ||
    m.api_compat !== 1 ||
    typeof m.ui_version !== "string" ||
    !m.ui_version.trim() ||
    m.entry !== "index.html" ||
    !Array.isArray(m.files) ||
    !Array.isArray(m.csp_style_hashes)
  )
    throw Error("Invalid manifest");
  const files = new Map<string, { bytes: Buffer; mime: string; immutable: boolean }>();
  let total = 0;
  for (const f of m.files) {
    const path = f.path;
    if (
      typeof path !== "string" ||
      files.has(path) ||
      (path !== "index.html" && !/^assets\/[A-Za-z0-9._-]+\.(js|css)$/.test(path))
    )
      throw Error("Invalid name");
    const type = mime[path.split(".").at(-1) as keyof typeof mime] + "; charset=utf-8";
    const bytes = read(join(root, path), 8 * 1024 * 1024);
    total += bytes.length;
    if (
      total > 16 * 1024 * 1024 ||
      f.mime !== type ||
      f.size !== bytes.length ||
      hash(bytes).digest("hex") !== f.sha256
    )
      throw Error("Invalid asset");
    files.set(path, {
      bytes,
      mime: type,
      immutable: path === "assets/" + f.sha256 + "." + path.split(".").at(-1),
    });
  }
  if (!files.has("index.html")) throw Error("Missing entry");
  const html = new TextDecoder("utf8", { fatal: true }).decode(files.get("index.html")!.bytes);
  const styles = Array.from(
    html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi),
    (match) => "sha256-" + hash(match[1]!).digest("base64"),
  );
  for (const value of m.csp_style_hashes) {
    if (typeof value !== "string" || !value.startsWith("sha256-")) throw Error("Invalid style hash");
    const digest = Buffer.from(value.slice(7), "base64");
    if (digest.length !== 32 || "sha256-" + digest.toString("base64") !== value) throw Error("Invalid style hash");
  }
  if (JSON.stringify(styles) !== JSON.stringify(m.csp_style_hashes)) throw Error("Invalid CSP");
  const refs = Array.from(html.matchAll(/(?:src|href)="\.\/(assets\/[^"]+)"/g), (m) => m[1]!);
  if (!refs.some((p) => p.endsWith(".js")) || refs.some((p) => !files.has(p))) throw Error("Missing asset");
  return { files, styles, version: String(m.ui_version), manifest };
}

export class StaticUi {
  private bundle?: ReturnType<typeof load> | undefined;
  private root = "";
  private managed = false;
  private devAllowWrite = false;
  invalidated = false;
  constructor(identity?: InstallIdentity) {
    if (!identity) return;
    this.managed = identity.kind === "managed";
    if (this.managed) {
      delete process.env.QBASE_UI_DIR;
      delete process.env.QBASE_UI_ALLOW_WRITE;
      if (!/^release\.[\w-]+$/.test(basename(identity.installDir))) return;
      this.root = join(identity.installDir, "ui");
    } else if (process.env.QBASE_UI_DIR && process.env.QBASE_DATA_HOME?.trim()) {
      this.root = resolve(process.env.QBASE_UI_DIR);
      this.devAllowWrite = process.env.QBASE_UI_ALLOW_WRITE === "1";
    } else return;
    try {
      this.bundle = load(this.root);
    } catch {}
  }
  // Never swap bytes in a live process, even for a second valid bundle.
  check() {
    if (this.bundle) {
      try {
        if (load(this.root).manifest.equals(this.bundle.manifest)) return true;
      } catch {}
      this.bundle = undefined;
      this.invalidated = true;
    }
    return false;
  }
  get capability() {
    return {
      ui_mode: this.bundle ? "full" : "probe",
      ui_version: this.bundle?.version ?? null,
      api_compat: 1,
      max_scope: this.bundle && (this.managed || this.devAllowWrite) ? "read_write" : "read",
    } as const;
  }
  serve(path: string) {
    const file = this.bundle?.files.get(path === "/" ? "index.html" : path.slice(1));
    if (!file) return;
    const headers = new Headers({ "Content-Type": file.mime, "Referrer-Policy": "no-referrer" });
    if (path === "/") {
      const styles = this.bundle!.styles.map((s) => " '" + s + "'").join("");
      headers.set(
        "Content-Security-Policy",
        "default-src 'none'; script-src 'self'; style-src 'self'" +
          styles +
          "; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'",
      );
    } else if (file.immutable) headers.set("Cache-Control", "public, max-age=31536000, immutable");
    return new Response(new Uint8Array(file.bytes), { headers });
  }
}
