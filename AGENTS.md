# AGENTS.md

`qbase` 开源仓库的协作、贡献与 Spec-Driven 开发约定（面向人类贡献者与 AI Agent）。

## 1. 仓库定位与开源洁净红线

- 本仓库按**公开开源标准**维护，文档默认**中文优先**（代码、API、CLI 命令、配置键名与必要专名保留英文）。
- **严禁提交**任何个人主机名、内网 IP、本机家目录绝对路径、凭据、Token 或私人笔记内容。
- `@qbase/core` 严格保持**零宿主依赖**（不得引入 `node:*`、DOM、Electron 或 Tauri API）。

## 2. 目录归属

- `docs/` — 文档与协议真源：面向用户的单源 Markdown（`methodology.md`、`quickstart.md`、`skill.md`、`onboarding.md`）、对外演进路线 [`roadmap.md`](docs/roadmap.md)，以及 `docs/spec/`（协议主入口 [`protocol-v0.md`](docs/spec/protocol-v0.md)、子规范 [`runtime-and-ipc.md`](docs/spec/runtime-and-ipc.md) / [`desktop-shell.md`](docs/spec/desktop-shell.md) / [`distribution-and-update.md`](docs/spec/distribution-and-update.md) / [`ui-principles.md`](docs/spec/ui-principles.md) / [`capability-and-compatibility.md`](docs/spec/capability-and-compatibility.md)、标准模板 `templates/` 与轻量 Delta 变更记录 `changes/`）。
- `skills/qbase-vault/` — 对外分发的标准 `SKILL.md` Agent Skill 包。
- `packages/` — 开源源码包：包含 `core`（纯 TS 协议内核）、`runtime-node`（Node 24 CLI / Daemon 与私有 Git 封装）、`ui`（纯静态 Web UI）与 `shell-tauri`（瘦身 Tauri v2 桌面壳）；后续预留 `plugins/obsidian`。
- `examples/minimal-vault/` — 最小可跑示例仓，须保证在 Obsidian 与普通编辑器中开箱可读。
- `site/` — 公开官网与 Skill 分发站产物（`qbase.zgq.me`），由 `scripts/sync-site.mjs` 单源同步生成；修改 `docs/`、`skills/` 或 `CHANGELOG.md` 后须运行 `pnpm site:sync`。
- `scripts/` — `sync-site.mjs`（Cloudflare Pages 构建入口，路径保持不变）与 `release/`（多通道运行时与 CLI/UI 打包、校验、发布脚本）。
- `.github/workflows/` — `ci.yml` 检查构建、迁移、桌面壳与站点漂移，`ui-preview-pages.yml` 发布 UI 预览。`release-canary.yml` 按路径在单个发布作业内先发布 CLI/UI 再发布 Skill。`release-beta.yml` 与 `release-skill.yml` 分别手动发布或回滚 beta CLI/UI 与 Skill。`release-macos-native.yml` 负责原生组件签名公证，`release-macos-shell.yml` 和 `release-windows-shell.yml` 按路径自动发布 canary 桌面壳，也支持手动发布 beta。`r2-gc.yml` 手动执行存储回收。

### `packages/runtime-node/src/` 源码组织约定

根目录仅保留 CLI 入口 `cli.ts` 与 `cli.test.ts`。`cli.ts` 可直接调用以下五层。表中列出每层允许直接依赖的全部其他层，规范路径相对于 `docs/spec/`。

| 目录 | 职责 | 允许直接依赖 | 对应规范 |
| --- | --- | --- | --- |
| `runtime/` | 本地服务、私有 IPC、运行路径、托盘与仓库事件 | `http`、`integrations`、`distribution`、`vault` | `runtime-and-ipc.md` §1–2 |
| `http/` | 回环 HTTP、静态 UI、业务路由与建仓引导（`onboarding.ts`） | `integrations`、`distribution`、`vault` | `runtime-and-ipc.md` §3–6、§7 |
| `integrations/` | 应用连接器、Skill 安装与仓库摘要（`vault-summary.ts`） | `distribution`、`vault` | `runtime-and-ipc.md` §8 |
| `distribution/` | 安装身份、分发清单、归档、更新与桌面壳安装 | `vault` | `distribution-and-update.md` |
| `vault/` | 仓库命令、文件与 Git 操作、备份、写锁与注册表存储 | 无 | `protocol-v0.md` |

- 层内模块也不得成环，不建 `index.ts` 聚合导出。跨层回调由上层注入，例如 `runtime/updates.ts` 向分发层提供本地服务操作，HTTP 通过构造参数接收仓库事件。
- 单元测试与所属模块同目录。跨层、兼容契约与仓库检查放在 `tests/`。`tests/architecture-boundaries.test.ts` 随 `pnpm verify` 检查布局和生产依赖图，覆盖类型导入、再导出与动态导入。

### `packages/shell-tauri/src/` 源码组织约定

根目录只保留入口 `main.rs`、生成文件 `capabilities.rs` 与以下四层目录。各层使用 `mod.rs`，入口调用 `shell::run`。生成文件是叶子模块。

| 目录 | 职责 | 允许直接依赖的其他层与生成模块 |
| --- | --- | --- |
| `shell/` | Tauri 装配、命令、窗口、会话与托盘 | `bootstrap`、`daemon`、`platform`、`capabilities` |
| `bootstrap/` | 首装、修复、安全卸载与入口维护 | `daemon`、`platform`、`capabilities` |
| `daemon/` | 本地服务 IPC、桌面控制面与保活 | `platform`、`capabilities` |
| `platform/` | 宿主路径、诊断、偏好、传输、目录选择与自启动 | 无 |

生产模块在层内也不得成环。历史安装路径仅允许出现在 `platform/legacy_preview.rs`。随 `pnpm verify` 运行的 `packages/runtime-node/src/tests/architecture-boundaries.test.ts` 检查布局与依赖方向。

`packages/shell-tauri/` 根目录只保留 crate / Tauri 声明文件与标准源码子目录；图标资源归 `assets/icons/`，原生辅助源码归 `native/<os>/`，联调脚本与测试数据归 `tests/`。根目录布局由架构边界测试守卫。

- **Windows 子进程 CUI / GUI 与常驻热路径红线**：在 `runtime-node` 或 `shell-tauri` 新增或修改任何 Windows 子进程派生前，须先按 [`docs/spec/runtime-and-ipc.md`](docs/spec/runtime-and-ipc.md) §9.1 归类（CUI 控制台子进程强制 `windowsHide: true` / `CREATE_NO_WINDOW`，GUI 图形应用启动器严禁传 `windowsHide: true` / `SW_HIDE`）并同步更新矩阵与 `architecture-boundaries.test.ts` 双向守卫；通过后台本地服务新增外部 GUI 拉起入口时，前端须先按 [`docs/spec/runtime-and-ipc.md`](docs/spec/runtime-and-ipc.md#92-windows-外部-gui-拉起与前台锁交接) §9.2 执行前台锁交接；桌面壳常驻热路径严禁派生 `powershell.exe` 等脚本子进程（见 [`docs/spec/desktop-shell.md`](docs/spec/desktop-shell.md) §2.1）。

### `packages/ui` 源码组织约定

- 功能模块以 `modules/<module>/<module>.tsx` 为同名入口，使用 kebab-case，不建 `index.ts(x)` 聚合导出。共享的非 React 逻辑按语义放在同级文件，如 `integrations/integration-clients.ts`，避免 `helpers.ts`、`common.ts`。
- 通用单文件组件平铺在 `components/`。由窗口系统命令式管理的复用组件放在 `components/windows/`，如 `ConfirmDialog.tsx`。多文件复杂组件或成组基础组件按需在 `components/` 下建并列分类目录，不预建空目录。
- `platform/` 封装宿主与平台服务（`HostBridge`、`layers/`、`windows/`、`module-loader.ts`），不承载业务规则。`data/` 集中管理 API 与 Query 契约，`store/` 只存 UI 交互状态，`surfaces/` 组装窗口。`preview/` 与生产 `dist/` 严格隔离。
- UI 入口须在创建路由前同步调用 `initializeHostSession()`，消费桌面注入和浏览器一次性票据并规范化 URL。宿主调用、存储和唤醒订阅由 `platform/host/` 适配。连接私有回调与公开 `HostBridge` 分开传递，令牌、实例绑定、写回执和停止控制留在连接内。
- `platform/runtime.ts` 定义公共 `HostBridge` 与 `AppRuntime`。生产源码中只有 `platform/host/desktop-shell.ts` 可声明桌面壳注入、调用原生命令、打开壳拦截的设置窗与接收壳事件。设置表面只通过 `HostBridge.subscribeSettingsSection` 接收入站请求，预览父子窗握手留在 `preview/`。
- `src/client.ts` 和后续 `src/api/<domain>.ts` 禁止直接访问宿主全局或反向导入生产宿主与渲染模块。冻结 `Client` 扁平成员，素材库、工作区等独立业务域需在 `api/<domain>.ts` 实现，不向 `connect()` 追加。边界由 `packages/ui/test/client-boundary.test.mjs` 随 `pnpm verify` 检查。

## 3. 分支保护、Trunk-Based 协作与发布兼容原则

- **Trunk-Based Development（短分支小 PR 快合 `main`）**：
  - **`main` 分支受保护**：禁止直接 push、禁止 force push、禁止删除分支；所有改动均通过 **短生命周期 feature branch → Pull Request → Squash and merge** 合入（合并后自动删除远端分支）。
  - 避免维护长期并行大分支；尚未面向全量用户开放的新能力通过显式启用开关、`--help` 中的 `(experimental)` 标注或清单静默字段渐进交付，保持 `main` 随时可验证、可发布。
- **发布轨解耦（`main` 自动推 `canary`，`beta` 手动发版）**：
  - `main` 合入按路径自动推送 `canary` 轨（供前沿自测与尝鲜）；
  - 面向内测用户的 `beta` 轨完全从 `main` push 解耦，仅通过对应发布工作流的 `workflow_dispatch` 按节奏手动发布或回滚，避免日常合入直接冲击存量用户。
- **对外文档口径以 `beta` 为准（全仓文档口径同步原则）**：
  - 所有对外文档（`README.md`、`docs/`、`skills/qbase-vault/SKILL.md`、`CHANGELOG.md` 等）统一以 `beta` 为默认主轨口径；
  - `canary` 仅作为面向开发与前沿自测的自动构建轨如实说明，不作为普通用户默认推荐；
  - `qbase ui` 与 `qbase gui` 已作为正式内置命令不再标注 `(experimental)`；`beta` 轨已正式开放 macOS / Windows 桌面端安装包，对外文档与引导可提供桌面端与 CLI 双轨入口（不强绑桌面端，CLI 与 Skill 始终保持独立完整可用）；
  - 后续涉及命令面、分发通道、目录结构或阶段状态的变更，须在同 PR 或紧随的收口 PR 中同步维护全仓文档口径一致，并在修改 `docs/`、`skills/` 或 `CHANGELOG.md` 后运行 `pnpm site:sync`。
- **对外文档禁混内部阶段与方案代号**：
  - 面向外部用户的 `README.md`、`docs/*.md`、`skills/qbase-vault/SKILL.md` 与 `site/` 不得出现 `D1a–D4`、`R0/S0`、`T1–T4`、`形态 A`、`Option B` 等内部里程碑或方案缩写，须使用外部用户可理解的产品与行为表述（仅 `docs/spec/changes/` 内部变更单除外）。
  - 面向用户的界面（UI / 托盘状态 / 安装引导页）与公开文档中，将内部工程词「受管核心 / 受管 CLI / Daemon」统一转译为 **「本地服务」**（与 `install.html` 保持一致）。
- **安装脚本向后兼容红线（Pages 与 R2 解耦）**：
  - `site/install.sh` 与 `site/install.ps1` 随 `main` 自动部署到 Cloudflare Pages（`qbase.zgq.me`），发布节奏快于手动触发的 `beta` R2 清单；
  - 因此安装脚本的任何改动必须**向后兼容当前线上 `beta` 版本**（写入启动器或目录布局前按 `--distribution-capabilities` 等机制探测目标 CLI 实际能力，不得假设线上 `beta` 已包含 `main` 的最新特性），并在 `migration.test.mjs` 保持交叉版本回归覆盖。
- **分支命名**：采用 `<type>/<short-kebab>`，例如 `feat/sync-s0`、`fix/backup-check`、`docs/roadmap`、`ci/pr-verify`。
- **Commit 与 PR 标题规范（Conventional Commits，全程英文）**：
  - 格式：`<type>(<optional-scope>): <concise summary>`；
  - 常用 `type`：`feat`、`fix`、`docs`、`refactor`、`test`、`ci`、`chore`；
  - 因仓库仅启用 **Squash and merge**，**PR 标题即最终落入 `main` 的 commit message**，须准确概括本次改动意图。
- **PR 最小合入底线**：
  1. 本地与 CI 均通过 `pnpm verify`（构建、类型检查、`@qbase/core` 零依赖边界与全部单元测试）以及 `pnpm site:sync` 站点同步漂移检查；
  2. PR 描述至少写清 **Summary（改了什么）**、**Non-goals / Limits（不做什么与边界）** 与 **Verification（本地验证证据）**；
  3. 所有未解决的 review 讨论线程须先完成回复与 resolve。

### 发版准备与核心集成故事入口

参与发版准备的 Agent 须先运行 `node scripts/release/prepare-release.mjs --from <上版标签> --version <目标版本> --json`。若 `docConsistencyReview.required` 为真，安排独立 Agent 按报告目标和手册四项清单只读复核文档。核对[兼容规范](docs/spec/capability-and-compatibility.md) §6 活跃基线与单向落盘边界、§7 核心故事 S1–S6 / M1–M2，按[发版手册](scripts/release/README.md) Stage 1–6 顺序执行。

## 4. Spec-Driven 轻量变更流

仓库采用轻量的 **Spec-Driven** 演进模式（借鉴 OpenSpec 思路，但避免过度文档仪式），将「权威规范真源」与「单次变更 Delta」解耦：

1. **真源分层**：
   - `docs/spec/protocol-v0.md` 持有 Layer-1 仓库文件协议、核心方法论、表达契约与子规范路由表；
   - `docs/spec/runtime-and-ipc.md`、`docs/spec/desktop-shell.md`、`docs/spec/distribution-and-update.md`、`docs/spec/ui-principles.md` 与 `docs/spec/capability-and-compatibility.md` 分别持有本地运行态与 IPC/HTTP、薄桌面壳、多通道分发与自更新、UI 架构体验以及跨层能力协商与兼容的权威契约；
   - `docs/spec/changes/<slug>.md` 持有单次非平凡变更的轻量 Delta（包含 `Status`、`Target Spec`、`ADDED / MODIFIED / REMOVED` 与可测的 `Verification Scenarios`）。
2. **四步闭环**：
   - **起草 Delta**：涉及协议字段、数据面边界、CLI 契约或同步/存储语义的非平凡改动，先在 `docs/spec/changes/<slug>.md` 明确范围、非目标与验收场景；
   - **实现与证伪测试**：在 feature branch 实现代码与对应单测/集成测试（回归用例须能真实证伪失效形态）；
   - **PR 审查与见证**：提 PR 跑通 `CI/verify` 并完成人工或独立评审见证；
   - **合回权威规范**：经 diff 见证后同步更新对应的顶层 `docs/spec/*.md` 权威规范，随 PR 一次 Squash 合并入 `main`。
3. **务实边界**：
   - **禁止 Agent 无见证静默改写顶层 `docs/spec/*.md` 权威规范**；
   - 纯拼写修正、文档润色、单一局部 bugfix 或 CI 配置小修不强制编写 Delta，防止流于形式。
