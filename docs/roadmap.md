# qbase 演进路线（Roadmap）

> 本路线图用于向使用者与贡献者说明 `qbase` 的阶段演进方向与边界取舍。各阶段按真实使用反馈推进，不设人为时间表；核心原则始终是**下层不依赖上层**——仅凭开放目录、普通编辑器与 CLI + Skill 即可完整运转，后续所有增强层均为可选叠加。

## 阶段 1 · CLI + Agent Skill 最小闭环（当前：`v0.1-dev` → `v0.1.0`）

聚焦把个人知识库的本地底座、确定性工具链与跨 Agent 协作体验打磨到低摩擦、可长期托管的可用状态。

- **已完成**：
  - `@qbase/core` 零宿主依赖协议内核（`.qbase/config.yaml`、内容寻址只读素材账本、断链修复、同步兼容性契约与字段级三方合并器）；
  - `qbase` CLI 全套基础命令：`init`、`snapshot`（含 Binary Guard 与私有精简 Git 隔离）、`backup`（跨平台双通道增量本地镜像）、`asset`（`add / path / ingest / checkout / commit`）、`workspace`（支持多设备路径映射）、`check`、`eject`、`skill install`、`update`；
  - `qbase-vault` Agent Skill（适配 Codex、Claude Code、Antigravity、Pi、DSH、WorkBuddy，预留仓内 `AGENTS.md` + 可选 `docs/` 用户自定义演进层）；
  - 三平台（Linux x64 / macOS arm64 / Windows x64）免开发环境 `preview` 安装与增量自更新通道，以及单源文档站 [`qbase.zgq.me`](https://qbase.zgq.me)。
- **近期收口**：
  - macOS 正式代码签名与公证（Developer ID + Notarization）及带下载隔离标记验收；
  - Windows 非管理员标准账户安装复验；
  - 回收首批种子内测高频摩擦，切出 `v0.1.0` 正式稳定通道与 GitHub Releases 镜像。

## 阶段 2 · 用户级本机 Daemon + Loopback Web UI（可选增强层）

在 CLI + Skill 稳定后，引入可选的常驻服务与可视化管理面，解决多仓库统一管理、文件实时感知与个人工作台接入问题。

- **全机单实例 Daemon**：基于现有 Node 24 运行时，在系统本地应用数据目录维护纯发现缓存 `registry.yaml` 与全局 `daemon.sock` / `daemon.json`，单进程托管本机多个仓库；业务真源与写锁（`<vault>/.qbase/local/write.lock`）仍按单仓自治隔离。
- **Loopback HTTP / SSE API 与内置 Web UI**：提供受一次性 Bearer Token 与 `Origin` 白名单保护的本机 HTTP 接口（按仓库路由），并内置静态 Web UI（一屏查看各仓库健康状态、未保存改动、备份进度与快照回滚），过渡期可直接在浏览器或 PWA 独立窗口中使用。
- **CLI 透明联动**：CLI 写操作自动探测全局 Daemon 转发执行，Daemon 未启动时无感回退单仓文件锁。

## 阶段 3 · 跨设备同步（`qbase Sync`）

在不牺牲本地优先与数据透明性的前提下，打通多设备间的增量文本与二进制素材同步。

- **已完成前置预留**：
  - 可选 `vault_id`、`AssetRecord` / `WorkspaceRecord` 规范序列化与严格输入校验、基于 Git `merge-base` 的字段级三方合并器（独立字段自动合流，并发同字段与删除-编辑冲突显式保留），以及 `on-demand` 对象可用性 6 状态定义。
- **后续推进**：
  - **本地双副本与故障注入闭环**：先通过本地同源双副本驱动（`LocalBareGit + LocalBlobDir`）与候选树事务编排，验证并发冲突、半截上传、不完整轻端备份边界与受限 `Full Sync` 安全阀；
  - **首个真实远端驱动**：按实际需求落地首个远端传输实现（优先私有 Git + S3/R2 的 `git-and-s3`），支持桌面全量拉取（`eager`）与轻端按需拉取（`on-demand`）。

## 阶段 4 · 极薄桌面壳与扩展生态（远期）

- **无业务 IPC 的极薄 WebView 桌面壳**：待 Daemon 与 Loopback Web UI 契约稳定后，封装极薄的系统 WebView 壳（托盘常驻、开机自启、单实例守护、签名的 `.dmg` / 安装包与自动更新，首选 Tauri v2）；前端只消费标准 Loopback API，保留未来按需替换底层引擎的可逆性。
- **Obsidian 薄视图插件**：连接本机 Daemon API，提供仓库状态视图、粘贴附件自动收编与体检提示，不另建平行存储。
- **个人应用底座扩展**：完善外部重状态应用的备份契约（`path` / `command`）与独立同步边界，让各类 AI 手搓工作台和小应用直接复用同一份个人上下文。

## 不在近期目标内（显式非目标）

- 不重写重型富文本 / 块级双链编辑器（日常编辑继续交给 Obsidian、Typora 或任意 Markdown 编辑器）；
- 不引入中心化账号绑定或私有专有文件格式；
- 不提前把核心文本同步复杂化为实时多人 CRDT 协同（多端高频结构化协同留待外部专用应用按需接入）。
