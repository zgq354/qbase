# packages

Planned open-source package boundaries for `qbase`:

- `packages/core` — Pure TypeScript protocol kernel (zero Node/DOM/Tauri dependencies): config/schema parsing, frontmatter & on-demand note `id`, asset/data/workspace logic, `check` / `relink` / `rebuild` / deterministic merge.
- `packages/runtime-node` — Node.js 24+ host implementation (`node:sqlite`, `fs.watch`, Git adapter, CLI entry, and optional local Daemon exposing UDS/Named Pipe + opt-in Loopback HTTP).
- `packages/ui` — Lightweight Web UI consuming a thin transport adapter (shared across desktop WebView, browser, and future mobile PWA).
- `packages/shell-tauri` — Thin Tauri v2 tray shell (< 200 lines of Rust, Clash Verge lightweight mode: 0-window tray + Node 24 sidecar, destroys WebView on window close).
- `plugins/obsidian` — Thin Obsidian view plugin connecting to the local Daemon (gracefully degrades to read-only Markdown when Daemon is stopped).
