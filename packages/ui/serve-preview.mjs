import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const uiDir = dirname(fileURLToPath(import.meta.url));
const distDir = resolve(uiDir, "dist-preview");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function parseArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

if (!existsSync(resolve(distDir, "index.html"))) {
  console.error("Missing packages/ui/dist-preview/index.html. Run `pnpm ui:preview:build` first.");
  process.exit(1);
}

const host = parseArg("--host", process.env.HOST || "127.0.0.1");
const port = Number(parseArg("--port", process.env.PORT || "4179"));

const server = createServer((req, res) => {
  let relPath;
  try {
    const url = new URL(req.url || "/", `http://${host}:${port}`);
    relPath = decodeURIComponent(url.pathname).replace(/^\/+/, "");
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Bad Request");
    return;
  }
  if (!relPath || relPath.endsWith("/")) {
    relPath = `${relPath}index.html`;
  }
  const fullPath = resolve(distDir, relPath);
  if (fullPath !== distDir && !fullPath.startsWith(distDir + sep)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }
  if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }
  const mime = MIME_TYPES[extname(fullPath)] || "application/octet-stream";
  res.writeHead(200, {
    "Content-Type": mime,
    "Cache-Control": "no-cache",
  });
  res.end(readFileSync(fullPath));
});

server.listen(port, host, () => {
  console.log(`qbase UI fixture preview listening at http://${host}:${port}/`);
});
