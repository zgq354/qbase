# AGENTS.md

`qbase` 开源仓库的协作与开发约定。

## 1. 仓库定位与开源洁净红线

- 本仓库从首个提交起即按**公开开源标准**维护，文档默认**中文优先**（代码、API、CLI 命令、配置键名与必要专名保留英文）。
- **严禁提交**任何个人主机名、内网 IP、本机家目录绝对路径、凭据、Token 或私人笔记内容。
- Commit message 统一使用英文（`feat:`、`fix:`、`docs:`、`refactor:`、`chore:`）。

## 2. 目录归属

- `docs/` — 文档与协议真源：面向用户的单源 Markdown（`methodology.md`、`quickstart.md`、`skill.md`）以及 `docs/spec/`（权威规范 `protocol-v0.md`、标准模板 `templates/` 与轻量 Delta 变更记录 `changes/`），由 `scripts/sync-site.mjs` 渲染同步至 `site/`。
- `skills/qbase-vault/` — 对外分发的标准 `SKILL.md` Agent Skill 包。
- `packages/` — 开源源码包：当前包含 `core`（纯 TS 协议内核）与 `runtime-node`（Node 24 CLI）；后续预留 `ui`、`shell-tauri` 与 `plugins/obsidian`。
- `examples/minimal-vault/` — 最小可跑示例仓，须保证在裸 Obsidian 中零插件开箱可读。
- `site/` — 公开官网与 Skill 分发站产物（`qbase.zgq.me`），含安装脚本 `install.sh` / `install.ps1`；修改 `docs/`、`skills/` 或 `CHANGELOG.md` 后须运行 `pnpm site:sync`。
- `scripts/` — `sync-site.mjs`（Cloudflare Pages 构建入口，路径保持不变）与 `preview/`（preview 运行时与 CLI 打包、校验、发布脚本）。

## 3. 轻量变更流纪律

- `docs/spec/` 持有当前已接受的权威规范。
- 涉及非平凡的协议或 CLI 改动时，先在 `docs/spec/changes/` 起一份轻量 Delta 变更说明（`ADDED / MODIFIED / REMOVED` + 可测验收场景），代码与用例验证通过后，再经 Git diff 人工见证合回 `docs/spec/protocol-v0.md`；禁止 Agent 无见证静默改写权威规范。
- `packages/core` 严格保持零宿主依赖（不得引入 `node:*`、DOM、Electron 或 Tauri API）。
