# packages

`qbase` 开源源码包边界：

## 已实现

- `packages/core`（`@qbase/core`）— 纯 TypeScript 协议内核（零 Node / DOM / Tauri 依赖）：配置与 schema 解析、frontmatter 与按需笔记 `id`、素材 / 结构化数据 / 工作区逻辑、Binary Guard 判定、`check` / `relink` 等核心逻辑。
- `packages/runtime-node`（`@qbase/runtime-node`）— Node.js 24+ 宿主实现与 `qbase` CLI 入口：私有隔离 Git 封装、快照与镜像备份、`asset` / `workspace` / `eject`、`skill install` 与原子自更新 `update`。

## 后续预留

- `packages/ui` — 轻量 Web 前端（消费薄 TransportAdapter，复用于桌面 WebView、浏览器与手机 PWA）。
- `packages/shell-tauri` — 极薄 Tauri v2 托盘壳（默认 0 窗口纯托盘 + Node Sidecar 常驻，关窗即销毁 WebView 释放内存）。
- `plugins/obsidian` — 极薄 Obsidian 视图插件（连接本机 Daemon，Daemon 关闭时优雅降级为只读 Markdown 视图）。
