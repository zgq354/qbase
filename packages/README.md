# packages

`qbase` 开源源码包边界：

## 已实现

- `packages/core`（`@qbase/core`）— 纯 TypeScript 协议内核（零 Node / DOM / Tauri 依赖）：配置与 schema 解析、frontmatter 与按需笔记 `id`、素材 / 结构化数据 / 工作区逻辑、Binary Guard 判定、`check` / `relink`、字段级三方合并器与 Daemon 共享协议类型。
- `packages/runtime-node`（`@qbase/runtime-node`）— Node.js 24+ 宿主实现与 `qbase` CLI / 本机用户级 Daemon 入口：私有隔离 Git 封装、快照与镜像备份、`asset` / `workspace` / `eject` / `daemon` / `vault`、按需 Loopback HTTP/SSE 服务、`skill install` 与原子自更新 `update`。
- `packages/ui`（`@qbase/ui`）— 纯静态 Web UI（Vite + React + TypeScript，由本机 Daemon 受信任静态托管并消费 Loopback HTTP / SSE API，面向用户标注 `(experimental)`）。
- `packages/shell-tauri` — 形态 A 瘦身 Tauri v2 托盘壳（不打包 Node Sidecar、Git 或前端静态资源，复用本机受管 CLI 与私有 IPC，默认 0 窗口常驻托盘、关窗销毁 WebView 释放内存，面向用户标注 `(experimental)`）。

## 后续预留

- `plugins/obsidian` — 极薄 Obsidian 视图插件（连接本机 Daemon，Daemon 关闭时优雅降级为只读 Markdown 视图）。
