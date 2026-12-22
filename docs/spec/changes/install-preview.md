# Delta：T3a 私有运行时与 preview 安装

- **Status**: Verified & reconciled (merged into `main`)

> 规范去向：本历史变更单记录早期单清单安装范围，现行多通道分发与安装规范见 [../distribution-and-update.md](../distribution-and-update.md)。

## ADDED

- `qbase --version` 离线显示本次构建版本。`qbase skill install [--target codex|claude | --dir <skills目录>]` 从官网清单校验 `qbase-vault/SKILL.md`。单客户端自动选择，多客户端交互选择，无终端须显式指定。相同内容跳过，未知内容或本地修改拒绝覆盖。
- `qbase update check [--json]` 只读比较 preview 的 Node、Git、CLI 组件摘要及官网 Skill 摘要，不自动执行升级。源码运行或未知安装状态不冒充最新版。
- Pages 提供两个用户级安装脚本。R2 `channels/preview.json` 为版本 1 的扁平清单，包含 `channel`、`version`、各 `<platform>-<arch>-<component>` 的 SHA-256。组件路径由摘要和平台格式推导，不执行清单内容。校验后暂存并试启动，通过后切换启动器，保留旧版。不写 stable。

## MODIFIED

- 所有快照与镜像操作经同一入口；安装包只使用随包 Git，源码开发显式使用开发机 Git。固定 `qbase <qbase@local>`，不读取系统或用户 Git 配置，不继承 Git 环境，不签名、不运行钩子。只向配置的绝对本地镜像推送；工作仓和镜像均拒绝不兼容的配置，不改已有 origin。

## REMOVED

- 不再为建立内部身份写入仓库 `user.*`，不从安装包回退到 PATH Git。不修改协议真源。

## 验收

1. 污染环境、签名和钩子不改变提交与镜像；拒绝配置包含、外部过滤器、URL 改写及镜像重定向。锁冲突保留快照，解锁可重试。
2. 空目录可查询版本、安装和复装 Skill；摘要错误、本地修改和非交互歧义均不覆盖文件。检查更新不写盘。
3. 无开发工具环境首装、离线建仓和镜像恢复；重装复用组件，断网、坏摘要和试启动失败保留旧入口。三端分别验收，公开生产发布另审。

## 本轮验证（2026-12-13）

基于 `cd21904` 的本地工作树，`pnpm verify` 通过 12 项测试。构建与复验步骤见[试装说明](../../../scripts/preview/README.md)。组件下载量按实际试装格式合计，不含独立 Skill。

| 平台 | 下载量 | 已验证 | 仍需验证 |
|---|---:|---|---|
| Linux x64 | 45.05 MiB | tar.gz 首装、空 PATH 建仓及增量镜像，缓存复装、坏摘要与版本不符保留旧入口，私有 Git 缺失时拒绝系统 Git | 其他发行版与最低 glibc 版本 |
| macOS arm64 | 39.48 MiB | 同上，原版 Node 与精简 Git 可运行 | Git 严格验签通过，但附隔离标记后 `spctl` 拒绝，须处理签名和公证 |
| Windows x64 | 38.30 MiB | 临时用户目录中的安装逻辑、重装与增量镜像；独立便携 ZIP 解压建仓、备份 | 会话有管理员令牌，默认策略拒绝直接运行 `.ps1`。未改策略，按命令验证逻辑。Node 与 Git 签名有效，`sh.exe` 未签名 |

本地 R2 逐件写入与读回摘要一致。用回读清单替代频道 HTTP 响应，安装版 `update check` 报告 Node、Git、CLI 和两个测试目录内的 Skill 均为 `current`。Skill 来自真实官网，尚未验证两个 Agent 客户端实际加载。站点构建保留两份脚本原文。已授权 Pages 安装入口与匿名可读的 R2 preview，未授权 stable 或公开仓库。
