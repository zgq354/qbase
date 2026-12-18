# qbase 演进路线（Roadmap）

> 本路线图用于向使用者与贡献者说明 `qbase` 的阶段演进方向与边界取舍。各阶段按真实使用反馈推进，不设人为时间表；核心原则始终是**下层不依赖上层**——仅凭开放目录、普通编辑器与 CLI + Skill 即可完整运转，后续所有增强层均为可选叠加。

## 阶段 1 · CLI + Agent Skill 最小闭环与本机运行时底座（`main` 已落地，当前统一走 `preview` 通道）

聚焦把个人知识库的本地底座、确定性工具链、跨 Agent 协作体验以及可回滚的安装/更新机制打磨到低摩擦、可长期托管的可用状态。

- **已完成（均已合入 `main`）**：
  - `@qbase/core` 零宿主依赖协议内核（`.qbase/config.yaml`、内容寻址只读素材账本、断链修复、同步兼容性契约与字段级三方合并器）；
  - `qbase` CLI 全套基础命令：`init`、`snapshot`（含 Binary Guard 与私有精简 Git 隔离）、`backup`（跨平台双通道增量本地镜像）、`asset`（`add / path / ingest / checkout / commit`）、`workspace`（支持多设备路径映射）、`check`、`eject`、`skill install`、`update`；
  - `qbase-vault` Agent Skill（适配 Codex、Claude Code、Antigravity、Pi、DSH、WorkBuddy，预留仓内 `AGENTS.md` + 可选 `docs/` 用户自定义演进层）；
  - 三平台（Linux x64 / macOS arm64 / Windows x64）免开发环境 `preview` 安装与增量自更新通道、单源文档站 [`qbase.zgq.me`](https://qbase.zgq.me)，以及 macOS 自动代码签名与公证工作流（PR #3）和 Windows 实机安装验收；
  - D1a–D1e 本机运行时与生命周期底座：单仓 OS 释放写锁与统一命令上下文（PR #4）、用户级运行时注册表与私有 IPC Daemon 透明转发（PR #6）、带安装身份与更新锁的 7 步可回滚自更新状态机（PR #7）、多通道更新预埋与崩溃恢复（PR #9），以及显式卸载与孤立 `preview` 安装拦截（PR #10）。
- **当前发布策略**：
  - 现阶段统一走 `preview` 通道持续迭代并回收真实使用反馈，暂不急于切出 `stable` 通道；待核心 CLI 与桌面增强层稳定后再择机发布正式稳定通道与 GitHub Releases 镜像。

## 阶段 2 · 用户级本机 Daemon + Loopback Web UI（可选增强层，原型推进中）

在 CLI + Skill 稳定底座之上，引入可选的常驻服务与可视化管理面，解决多仓库统一管理、文件实时感知与个人工作台接入问题。

- **已合入 `main`（D1a–D1e 运行时底座）**：
  - 全机单实例用户级 Daemon：基于现有 Node 24 运行时，在系统本地应用数据目录维护纯发现缓存 `registry.yaml` 与全局私有 IPC 入口，单进程托管本机多个仓库；业务真源与写锁（`<vault>/.qbase/local/write.lock`）仍按单仓自治隔离；
  - CLI 透明联动：CLI 写操作自动探测全局 Daemon 转发执行，Daemon 未启动时无感回退单仓文件锁，并支持 7 步回滚自更新与崩溃恢复。
- **已在 `desktop-v0` 分支跑通原型**：
  - **受保护的 Loopback HTTP / SSE API**：提供一次性 Bearer Token 与 `Origin` 白名单保护的本机接口（按仓库路由），支持任务执行追踪与预算受限的文件变更监听；
  - **`packages/ui` 纯静态 Web UI**：由 Daemon 受信任静态托管，支持写作用域协商，提供多仓库健康状态、未保存改动、备份进度与快照回滚等可视化管理能力。
- **近期推进**：
  - 与阶段 4 的桌面壳原型协同推进 D4 桌面 UX 与多窗口打磨，验证稳定后再分阶段合入 `main`。

## 阶段 3 · 跨设备同步（`qbase Sync`）

在不牺牲本地优先与数据透明性的前提下，打通多设备间的增量文本与二进制素材同步。

- **已完成前置预留**：
  - 可选 `vault_id`、`AssetRecord` / `WorkspaceRecord` 规范序列化与严格输入校验、基于 Git `merge-base` 的字段级三方合并器（独立字段自动合流，并发同字段与删除-编辑冲突显式保留），以及 `on-demand` 对象可用性 6 状态定义。
- **后续推进**：
  - **本地双副本与故障注入闭环**：先通过本地同源双副本驱动（`LocalBareGit + LocalBlobDir`）与候选树事务编排，验证并发冲突、半截上传、不完整轻端备份边界与受限 `Full Sync` 安全阀；
  - **首个真实远端驱动**：按实际需求落地首个远端传输实现（优先私有 Git + S3/R2 的 `git-and-s3`），支持桌面全量拉取（`eager`）与轻端按需拉取（`on-demand`）。

## 阶段 4 · 极薄桌面壳与扩展生态（原型推进中）

- **已在 `desktop-v0` 分支跑通原型**：
  - **形态 A 瘦身 Tauri v2 托盘壳**：坚持无业务 IPC 的极薄系统 WebView 壳（托盘常驻、单实例守护、前端仅消费标准 Loopback HTTP / SSE API），保留未来按需替换底层引擎的可逆性；
  - **`schema_version: 2` 分桶分发与原子升级**：支持按组件分桶拉取、内置启动器与原子壳体切换，打通桌面优先的安装与升级链路；
  - 当前已进入 **D4 桌面 UX 与多窗口打磨**阶段。
- **后续规划**：
  - **Obsidian 薄视图插件**：连接本机 Daemon API，提供仓库状态视图、粘贴附件自动收编与体检提示，不另建平行存储；
  - **个人应用底座扩展**：完善外部重状态应用的备份契约（`path` / `command`）与独立同步边界，让各类 AI 手搓工作台和小应用直接复用同一份个人上下文。

## 不在近期目标内（显式非目标）

- 不重写重型富文本 / 块级双链编辑器（日常编辑继续交给 Obsidian、Typora 或任意 Markdown 编辑器）；
- 不引入中心化账号绑定或私有专有文件格式；
- 不提前把核心文本同步复杂化为实时多人 CRDT 协同（多端高频结构化协同留待外部专用应用按需接入）。
