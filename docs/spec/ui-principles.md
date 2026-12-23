# qbase Web UI 架构与体验原则（Spec）

- **Status**: Active（2026-12-20 起生效，随本地工作台演进持续修订）
- **Applies To**: `packages/ui/**`、`packages/shell-tauri/**`（窗口与表面边界）
- **Related**: [protocol-v0.md](protocol-v0.md)（§8 总览、§9 表达契约）、[runtime-and-ipc.md](runtime-and-ipc.md)（HTTP/SSE 与会话边界）、[desktop-shell.md](desktop-shell.md)（托盘壳与窗口拓扑）、[distribution-and-update.md](distribution-and-update.md)（静态 UI 托管与分发）

本规范沉淀 `qbase` 桌面端与浏览器本地工作台（`packages/ui`）必须遵守的 UI 工程与交互不变量。它约束结构边界、状态职责与防回归底线，不替代具体页面的产品与视觉设计走查。

---

## 1. 滚动容器与布局边界（Scrollport Ownership）

1. **滚动容器严格贴合父级边界**：所有可滚动容器与承接层（`.sidebar`、`.content-scroll`、`.content-region`、`.keep-alive-host`、`.tab-pane-scroll`）必须保持 `padding: 0`、全宽满高与 `min-height: 0`，使滚动条紧贴窗口或分栏边缘，同时为全宽工具条、粘性子头与未来分栏/画布型模块保留空间。
2. **绝不在滚动容器上居中或限宽**：禁止将 `max-width` + `margin: 0 auto` 直接写在带 `overflow-y: auto` 的滚动容器上（否则宽窗下滚动条会悬空在内容列右侧而非贴合窗口边界）。阅读最大宽度与水平居中归内层包装容器（如 `.settings-content`）持有。
3. **内容留白归内层容器，一道缝一个 owner**：页面 gutter 与上下留白统一由内层内容容器（`.sidebar-inner`、`.module-stack`、`.module-loading`）持有；兄弟间距归父级 `gap`，组件表面（`.card` 等）只管自身内边距且零外边距，避免双层 padding 与重复留白。
4. **首屏骨架内联样式严格限定作用域**：`packages/ui/index.html` 内的首屏骨架 `<style>` 禁止使用裸元素选择器（如 `main { padding }`、`aside { display: none }`）泄漏到 React 挂载后的业务容器；骨架专用样式须限定在骨架节点属性或非业务选择器（如 `main[aria-busy="true"]`、`aside:not(.sidebar)`）。

---

## 2. 单入口、窗口拓扑与静态安全边界

1. **单入口与 Hash 路由**：前端保持唯一入口 `index.html` 与 `@tanstack/react-router` 的 `createHashHistory()`（主窗路由 `#/v/$vaultKey/$section`、浏览器设置页 `#/settings`），不要求本地服务提供任意路径 HTML fallback，守住零二次导航与闭合静态白名单不变量。
2. **无环分包与体积预算门禁（权威定义）**：通过 `packages/ui/bundle.mjs --verify` 强制执行自底向上拓扑 SHA-256 重命名、闭合依赖图可达性（零孤立文件、零悬空引用、零循环依赖）、精准外链拦截与两级体积预算：
   - 入口初始 JS 闭合依赖：**gzip ≤ `180 KB`**（守住首屏加载与解析性能）；
   - 全量 `dist/` 未压缩上限：**≤ `4 MB`**（远低于本地服务 `StaticUi` 16 MB 硬限）。
3. **双窗口拓扑与零业务 IPC**：桌面壳双窗口拓扑与 `on_new_window` 拦截边界由 [desktop-shell.md](desktop-shell.md) §3 持有，前端仅通过同源 `/#surface=settings` 触发独立设置窗，不要求放宽 CSP 或暴露仓库业务 `tauri::command`。

---

## 3. 本地优先数据层、离线可用与过期报错可见

1. **服务端投影与前端运行态职责分离**：
   - 服务端只读查询与写操作统一收口在 `@tanstack/react-query`（`src/data/`），跨模块共享同一 `queryKey` 缓存；
   - 会话失效、SSE 连接/降级、多知识库事件记录、单仓写锁/反馈与壳层浮层状态统一收口在 `zustand`（`src/store/`），通过细粒度 selector 隔离渲染范围，不在 Zustand 里重复造异步请求缓存。
2. **断网本地可用（Loopback Offline Safety）**：本地服务运行在 `127.0.0.1`，所有 queries 与 mutations 必须默认配置 `networkMode: "always"`，确保设备断网或触发浏览器 `offline` 事件时，本机状态刷新、快照保存与本地备份不被静默挂起。
3. **刷新失败不得被旧缓存静默掩盖**：TanStack Query 刷新失败后会保留旧 `data`，所有视图渲染报错与重试入口时必须**独立于 `!data` 判断**：
   - 旧缓存存在但最新刷新失败时，须同时展示内联报错与重试按钮，明确标注当前内容为上次读取结果、可能已过期；
   - 工作区状态（`status`）刷新失败时，顶部状态徽标不得继续显示「均已保存」，并禁用依赖该状态的写提交直至刷新恢复。
4. **持续增长列表按不可变特性分层演进**：Git Commit 实体按 SHA 不可变、仅头部有序链变动。当前在单一头窗口阶段（`snapshots?limit=50`）保持 React Query 跨页共享缓存；待引入游标分页（`before` / `since`）或单条 Commit 详情 / 多序列共享元数据时，再分层演进为「不可变实体详情走 React Query 实体 Key（`staleTime: Infinity`）+ 有序列表凭 `head`/`parent` 锚点增量拼接（失配即全量重置）」。

---

## 4. 页面保活与几何稳定（Keep-Alive & Layout Stability）

1. **切页保活与零重载**：主窗导航 Tab 统一经 `KeepAliveTabs`（React 19 `<Activity mode="visible" | "hidden">`）管理——首次访问懒挂载、访问后常驻切 `mode` 暂停隐藏子树 effects，并在显示时同步恢复各 Tab 独立滚动容器的 `scrollTop`。切页走 SWR 静默更新，不回退清空已渲染画面。
2. **显式长任务不受切页隐藏误杀**：用户显式发起的后台扫描或检查（如健康体检 `check`）不得直接绑定 `<Activity mode="hidden">` 的 observer 取消信号，避免切页静默中断导致界面长期卡在「检查中」。
3. **已成立几何不抖动**：加载态骨架与稳定态保持近似高度和结构，避免首次读取完成时剧烈跳动；超长机器标识（如 `release_id`）默认截断并支持按需展开与一键复制。

---

## 5. 非破坏性降级与克制表达

1. **会话失效非破坏性降级**：页面挂载后若发生会话失效、实例变更或排空，保留当前已渲染画面为只读可见态并在顶栏下方展示温和提示条，同时停止 `focus` 监听、SSE 订阅与写请求，绝不清空整页丢弃用户正在查看的内容或输入中的备注。
2. **面向半技术与非技术用户的表达克制**：
   - 不在界面中输出面向工程内部自证的防卫式提示文案；
   - 文件系统路径优先折叠家目录前缀并压缩展示，配套一键复制与系统文件管理器直达入口；
   - 底层兼容工具（如直接用 Git 只读查看历史）用克制的说明卡划清只读边界，不以阻断式弹窗干扰常规操作。
3. **键鼠分离的焦点反馈**：仅对键盘导航（`:focus-visible`）展示清晰低对比焦点环，鼠标点击不残留持续描边。

---

### 版本不兼容时的恢复

主窗和设置窗共用认证握手，首次健康响应填入查询缓存。握手发现版本不兼容，或请求和事件流收到 `409 UPGRADE_REQUIRED` 时，进入独立于会话过期的 `upgrade_required` 终态。停止业务操作、取消查询、关闭事件流，后续重连次数为零。内置只读页同样停止重试。

恢复页在工作区路由外展示，说明本地文件夹、笔记和 Git 历史不受影响。浏览器保留凭据，仅当目标为页面且已核验同一实例时允许手动重新加载一次。按 `instance_id` 在 `sessionStorage` 中先记录再重载。已尝试、无法记录或需要更新应用时，引导更新并重启。桌面窗口禁止重载，提示关闭窗口后从托盘重新打开或从官网下载新版。目录选择仅供主窗使用，开机启动设置仅供设置窗使用。

## 6. 回归验证底线

1. **可证伪自动化回归**：滚动容器边界与骨架作用域隔离、离线 `networkMode: "always"`、SSE 多仓定点失效、浏览器 `#ticket` 擦除与 Hash 路由保持、以及 `bundle.mjs --verify` 体积与外链门禁均须保留自动化测试（`packages/ui/test/*.test.mjs`），随 `pnpm verify` 每次必跑。
2. **真实引擎走查**：涉及布局、滚动手感、深浅主题或窗口交互的改动，除自动化单测外须在真实 WebKit（Safari / Tauri WKWebView）或桌面壳真机上完成人工走查确认。
