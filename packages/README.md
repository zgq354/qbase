# packages

`qbase` 开源源码包边界规划：

- `packages/core` — 纯 TypeScript 协议内核（零 Node / DOM / Tauri 依赖）：配置与 schema 解析、frontmatter 与按需笔记 `id`、素材 / 结构化数据 / 工作区逻辑、`check` / `relink` / `rebuild` / 确定性合并。
- `packages/runtime-node` — Node.js 24+ 宿主实现（原生 `node:sqlite`、`fs.watch`、Git 封装、CLI 入口及可选本机常驻 Daemon，支持 UDS / Named Pipe 与按需开启的 Loopback HTTP）。
- `packages/ui` — 轻量 Web 前端（消费薄 TransportAdapter，复用于桌面 WebView、浏览器与后续手机 PWA）。
- `packages/shell-tauri` — 极薄 Tauri v2 托盘壳（< 200 行 Rust，类 Clash Verge 轻量模式：默认 0 窗口纯托盘 + Node 24 Sidecar 常驻，关窗即销毁 WebView 释放内存）。
- `plugins/obsidian` — 极薄 Obsidian 视图插件（连接本机 Daemon，Daemon 关闭时优雅降级为只读 Markdown 视图）。
