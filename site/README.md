# qbase.zgq.me 静态站点

面向使用者的 `qbase` 早期静态展示与分发站（托管于 Cloudflare Pages）：

- `index.html` — 核心入口与目录地图
- `methodology.html` — 核心方法论（简明版）
- `quickstart.html` — 10 分钟快速上手步骤
- `skill.html` — `qbase-vault` Agent Skill 入口与安装说明
- `skills/qbase-vault/SKILL.md` 与 `spec/protocol-v0.md` — 通过 `pnpm site:sync` 从仓内单源同步的原始 Markdown 端点（`_headers` 声明 UTF-8 与 CORS）。

## 自动部署与本地同步

本站点已通过 Cloudflare Pages 原生 Git 集成直连 `main` 分支：

- **Build command**：`node scripts/sync-site.mjs`
- **Build output directory**：`site`

本地修改后如需手工预览同步结果，运行：

```bash
pnpm site:sync
```
