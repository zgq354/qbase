# AGENTS.md

`qbase` 开源仓库的协作、贡献与 Spec-Driven 开发约定（面向人类贡献者与 AI Agent）。

## 1. 仓库定位与开源洁净红线

- 本仓库按**公开开源标准**维护，文档默认**中文优先**（代码、API、CLI 命令、配置键名与必要专名保留英文）。
- **严禁提交**任何个人主机名、内网 IP、本机家目录绝对路径、凭据、Token 或私人笔记内容。
- `@qbase/core` 严格保持**零宿主依赖**（不得引入 `node:*`、DOM、Electron 或 Tauri API）。

## 2. 目录归属

- `docs/` — 文档与协议真源：面向用户的单源 Markdown（`methodology.md`、`quickstart.md`、`skill.md`、`onboarding.md`）、对外演进路线 [`roadmap.md`](docs/roadmap.md)，以及 `docs/spec/`（权威规范 `protocol-v0.md`、标准模板 `templates/` 与轻量 Delta 变更记录 `changes/`）。
- `skills/qbase-vault/` — 对外分发的标准 `SKILL.md` Agent Skill 包。
- `packages/` — 开源源码包：当前包含 `core`（纯 TS 协议内核）与 `runtime-node`（Node 24 CLI 与私有 Git 封装）；后续预留 `ui`、`shell-tauri` 与 `plugins/obsidian`。
- `examples/minimal-vault/` — 最小可跑示例仓，须保证在 Obsidian 与普通编辑器中开箱可读。
- `site/` — 公开官网与 Skill 分发站产物（`qbase.zgq.me`），由 `scripts/sync-site.mjs` 单源同步生成；修改 `docs/`、`skills/` 或 `CHANGELOG.md` 后须运行 `pnpm site:sync`。
- `scripts/` — `sync-site.mjs`（Cloudflare Pages 构建入口，路径保持不变）与 `preview/`（preview 运行时与 CLI 打包、校验、发布脚本）。
- `.github/workflows/` — CI 工作流：`ci.yml`（PR 必填 `verify` 与站点漂移检查）、`release-preview.yml`（合入 `main` 后自动发布 preview CLI）与 `release-macos-native.yml`（受保护 `macos-signing` 环境下的 macOS 原生组件自动签名与公证）。

## 3. 分支保护、PR 贡献模式与 Commit 规范

- **`main` 分支受保护**：禁止直接 push、禁止 force push、禁止删除分支；所有改动均通过 **feature branch → Pull Request → Squash and merge** 合入（合并后自动删除远端分支）。
- **分支命名**：采用 `<type>/<short-kebab>`，例如 `feat/sync-s0`、`fix/backup-check`、`docs/roadmap`、`ci/pr-verify`。
- **Commit 与 PR 标题规范（Conventional Commits，全程英文）**：
  - 格式：`<type>(<optional-scope>): <concise summary>`；
  - 常用 `type`：`feat`、`fix`、`docs`、`refactor`、`test`、`ci`、`chore`；
  - 因仓库仅启用 **Squash and merge**，**PR 标题即最终落入 `main` 的 commit message**，须准确概括本次改动意图。
- **PR 最小合入底线**：
  1. 本地与 CI 均通过 `pnpm verify`（构建、类型检查、`@qbase/core` 零依赖边界与全部单元测试）以及 `pnpm site:sync` 站点同步漂移检查；
  2. PR 描述至少写清 **Summary（改了什么）**、**Non-goals / Limits（不做什么与边界）** 与 **Verification（本地验证证据）**；
  3. 所有未解决的 review 讨论线程须先完成回复与 resolve。

## 4. Spec-Driven 轻量变更流

仓库采用轻量的 **Spec-Driven** 演进模式（借鉴 OpenSpec 思路，但避免过度文档仪式），将「权威规范真源」与「单次变更 Delta」解耦：

1. **真源分层**：
   - `docs/spec/protocol-v0.md` 持有当前已被接受的权威协议与架构契约；
   - `docs/spec/changes/<slug>.md` 持有单次非平凡变更的轻量 Delta（包含 `Status`、`Target Spec`、`ADDED / MODIFIED / REMOVED` 与可测的 `Verification Scenarios`）。
2. **四步闭环**：
   - **起草 Delta**：涉及协议字段、数据面边界、CLI 契约或同步/存储语义的非平凡改动，先在 `docs/spec/changes/<slug>.md` 明确范围、非目标与验收场景；
   - **实现与证伪测试**：在 feature branch 实现代码与对应单测/集成测试（回归用例须能真实证伪失效形态）；
   - **PR 审查与见证**：提 PR 跑通 `CI/verify` 并完成人工或独立评审见证；
   - **合回权威规范**：经 diff 见证后同步更新 `docs/spec/protocol-v0.md`，随 PR 一次 Squash 合并入 `main`。
3. **务实边界**：
   - **禁止 Agent 无见证静默改写 `docs/spec/protocol-v0.md`**；
   - 纯拼写修正、文档润色、单一局部 bugfix 或 CI 配置小修不强制编写 Delta，防止流于形式。
