# qbase.zgq.me 静态站点

面向使用者的 `qbase` 官网文档、安装脚本与 Skill 分发站（托管于 Cloudflare Pages）：

- `index.html` — 首页与核心定位入口（`<head>` 与 `_headers` 声明 `/index.md` Markdown 替代入口）
- `index.md` — 首页 Markdown 版与顶部 AI Agent 路由表（由 `pnpm site:sync` 确定性生成）
- `methodology.html` — 核心方法论（单源：`docs/methodology.md`）
- `quickstart.html` — 快速上手步骤（单源：`docs/quickstart.md`）
- `skill.html` — CLI & Skill 使用参考（单源：`docs/skill.md`）
- `download.html` / `docs/download.md` — 多源桌面端下载与校验说明（单源：`docs/releases/downloads.json`）
- `favicon.svg` / `assets/og-image.png` — 站点 SVG 图标与 Open Graph / Twitter 社交分享图（1200×630）
- `robots.txt` / `sitemap.xml` / `llms.txt` — 搜索引擎抓取规则、站点地图与 LLM 索引入口（`sitemap.xml` 与 `llms.txt` 由 `pnpm site:sync` 自动生成）
- `install.sh` / `install.ps1` — macOS / Linux 与 Windows preview 安装引导脚本
- `manifest.json`、`onboarding.md`、`changelog.md`、`docs/*.md`、`skills/qbase-vault/SKILL.md`、`spec/*.md`（单源：`docs/spec/*.md`，主入口 `spec/protocol-v0.md` 附子规范 `runtime-and-ipc.md`、`desktop-shell.md`、`distribution-and-update.md`、`ui-principles.md`）— 由 `pnpm site:sync` 从仓内单源同步的原始文本与版本清单端点（`_headers` 声明 UTF-8、CORS 与 `/` 的 `Link` 响应头）。其中 `manifest.json` 在保持 `spec.url` / `spec.sha256` 指向 `protocol-v0.md` 语义不变的前提下，增量提供 `spec.modules` 数组（含各顶层规范 `id`、`url`、`sha256`），供 Agent 按模块发现与增量校验更新。

## 自动部署与本地同步

- **官网（`qbase.zgq.me`）**：通过 Cloudflare Pages 原生 Git 集成直连 `main` 分支：
  - **Build command**：`node scripts/sync-site.mjs`
  - **Build output directory**：`site`
- **CLI 分发通道（`dl-qbase.zgq.me`）**：由 `.github/workflows/release-canary.yml` 随 `main` 分支 push 自动验证并发布 `canary`（供开发与前沿自测），由 `.github/workflows/release-preview.yml` 通过手动 `workflow_dispatch` 验证、发布与回滚对外默认的 `preview` 通道至 R2。

本地修改文档或 Skill 后，运行以下命令同步 `site/`：

```bash
pnpm site:sync
```
