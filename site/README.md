# qbase.zgq.me 静态站点

面向使用者的 `qbase` 官网文档、安装脚本与 Skill 分发站（托管于 Cloudflare Pages）：

- `index.html` — 首页与核心定位入口
- `methodology.html` — 核心方法论（单源：`docs/methodology.md`）
- `quickstart.html` — 快速上手步骤（单源：`docs/quickstart.md`）
- `skill.html` — CLI & Skill 使用参考（单源：`docs/skill.md`）
- `favicon.svg` / `assets/og-image.png` — 站点 SVG 图标与 Open Graph / Twitter 社交分享图（1200×630）
- `robots.txt` / `sitemap.xml` / `llms.txt` — 搜索引擎抓取规则、站点地图与 LLM 索引入口（`sitemap.xml` 与 `llms.txt` 由 `pnpm site:sync` 自动生成）
- `install.sh` / `install.ps1` — macOS / Linux 与 Windows preview 安装引导脚本
- `manifest.json`、`onboarding.md`、`changelog.md`、`docs/*.md`、`skills/qbase-vault/SKILL.md`、`spec/protocol-v0.md`（单源：`docs/spec/protocol-v0.md`）— 由 `pnpm site:sync` 从仓内单源同步的原始文本与版本清单端点（`_headers` 声明 UTF-8 与 CORS）。

## 自动部署与本地同步

- **官网（`qbase.zgq.me`）**：通过 Cloudflare Pages 原生 Git 集成直连 `main` 分支：
  - **Build command**：`node scripts/sync-site.mjs`
  - **Build output directory**：`site`
- **Preview CLI（`dl-qbase.zgq.me`）**：由 `.github/workflows/release-preview.yml` 在 `packages/**` 等变更推送至 `main` 后自动验证并发布到 R2。

本地修改文档或 Skill 后，运行以下命令同步 `site/`：

```bash
pnpm site:sync
```
