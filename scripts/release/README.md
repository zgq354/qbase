# Preview 试装与发布边界

三端默认随包交付精简原生 Git。macOS 终端试装使用精简包，完整上游包仅供本地对照。Windows 安装器使用同一套精简 Git。

## 1. 准备组件

仅在隔离的 Linux x64 打包机上运行。构建需要 Node 24、pnpm、GNU tar、xz、unzip、Python 3 和 Debian 系统包，不是用户安装前置条件。`scripts/release/build.mjs` 固定本轮试装输入的 SHA-256，依赖更新时先独立核实来源、许可、对应源码及安全公告，再改摘要。以下文件放在忽略提交的 `build/preview-input/`：

- Node 官方 `dist/v24.22.1/` 中的 `node-v24.22.1-linux-x64.tar.xz`、`node-v24.22.1-darwin-arm64.tar.gz`、`node-v24.22.1-win-x64.zip`，核对签名校验清单。
- `desktop/dugite-native` 的 `v2.56.1` 发行文件 `dugite-native-v2.56.1-238326e-macOS-arm64.tar.gz`，命名为 `mac.tar.gz`。
- `git-for-windows/git` 的 `v2.56.1.windows.2` 发行文件 `MinGit-2.56.1.2-busybox-64-bit.zip`，命名为 `git.zip`。
- Linux 使用打包机 Debian 13 的 Git 2.47.3、PCRE2 和 zlib，路径和摘要见构建脚本。跨发行版的 glibc 兼容性须另测。

## 2. 离线试装

```sh
pnpm verify
pnpm release:build
pnpm release:check
node scripts/release/verify.mjs
node scripts/release/stage.mjs --local
```

构建输出位于 `build/preview/`。只分发 `channels/v2/` 清单引用的 `blobs/` 对象，勿上传整个目录。未提交构建带 `.local`，不能发布。`verify.mjs` 在 Linux 或 macOS 临时家目录验证首装、快照、镜像、拦截受管复装、失败保留旧版和缺失私有 Git 时拒绝回退。最后一条使用 Wrangler 本地 R2，逐件回读校验，最后写 v2 频道，不碰远端。

内测试装目录保持 `channels/v2/` 和 `blobs/` 的相对位置。macOS / Linux 运行 `sh site/install.sh build/preview`，安装到 `~/.local/bin/qbase`。Windows 在允许脚本的标准用户会话运行 `./site/install.ps1 -SourceDir ./build/preview`，加 `-NoPath` 可跳过用户 PATH 修改。Windows 用户也可使用 NSIS 桌面安装器 `qbase-setup-<version>.exe`。禁止要求关闭系统防护。

`pnpm release:check` 离线校验全部组件摘要和三个平台的 Git 文件清单。额外的 Git 程序或缺失的收发入口会阻止发布。上传前自动重复此检查。

### 2.1 macOS 完整 Git 对照实验

仅作本地对照。打包机准备上表的 macOS Node 和 Dugite Native 两个上游文件，执行 `pnpm release:build --mac-full-git`。输出为独立的 `build/preview-mac-full/`，不覆盖默认清单，不进入远端发布流程。保留完整上游文件树，CLI 仍隔离身份、配置和本地传输，不开放远程命令。

将该目录与 `site/install.sh` 复制到 Apple 芯片 Mac，按原相对路径运行：

```sh
trial=$(mktemp -d)
HOME="$trial" sh site/install.sh build/preview-mac-full
HOME="$trial" "$trial/.local/bin/qbase" --version
```

试装使用独立家目录，真实数据不要放进临时目录。开发机可另跑 `node scripts/release/verify.mjs build/preview-mac-full`。完整包的 `bin/git` 与精简版逐字节一致，不改变签名状态，不替代 Gatekeeper 验收。退出试装只需恢复原命令入口，不把试装目录加入全局 PATH。

## 3. 远端门槛

`dl-qbase` 绑定匿名可读域名。`preview` 是频道名，不是访问控制。匿名试装授权仅覆盖 preview。发布前复核 Delta、许可和对应源码材料，分别验证目标平台。macOS 终端内测与带隔离标记的下载分开验收，前者不以等待开发者会员为前提，也不代表签名、公证已通过。Windows 另验标准用户会话。单独的 SHA-256 不能替代发布者身份验证。

发布入口仅接受官方仓库 `main` 的对应 Actions 工作流、匹配的 HEAD 和干净的受跟踪文件。两条主轨按独立互斥组串行发布，本地只执行检查和 dry run：

- **Canary 自动发布**：`.github/workflows/release-canary.yml` 与 `release-macos-shell.yml` 共用 `dl-qbase-canary-channel` 互斥组。
  `main` 分支命中 CLI / UI / 发布脚本路径后执行 `node scripts/release/publish-cli.mjs --publish --channel canary`，也可手动传 `rollback_plan_id` 或 `init_from`。
  桌面壳相关 push 触发签名公证并执行 `node scripts/release/publish-shell.mjs --channel canary`；`QBASE_TEAM_ID` 是客户端与发布端共同的 Apple Team ID 信任锚点。此轨仅供开发与前沿自测；
- **Preview 手动发布与回滚（`.github/workflows/release-preview.yml` 与 `.github/workflows/release-macos-shell.yml`，共用互斥组 `dl-qbase-preview-channel`）**：完全从 `main` push 解耦，仅接受手动 `workflow_dispatch` 执行 `node scripts/release/publish-cli.mjs --publish --channel preview`（或传 `rollback_plan_id` 回滚到历史发布计划）及 `release-macos-shell.yml`（`publish=true`、`channel=preview`），作为对外默认主轨；
- **完整构建与 macOS 原生签名**：完整构建的受审核发布命令为 `node scripts/release/stage.mjs --publish-reviewed-preview`；macOS 原生精简 Git 的自动签名与公证由独立工作流 `.github/workflows/release-macos-native.yml`（共用 `dl-qbase-preview-channel` 互斥组）经受保护的 `macos-signing` Environment 在 GitHub 官方托管 `macos-15` runner 上执行 `node scripts/release/sign-macos-git.mjs`，默认 `publish=false` 仅产待验收 Artifact，物理 Mac 保留 `com.apple.quarantine` 实测通过后再以 `publish=true` 更新清单。

采用 **纯 `schema_version: 2` 发布**。发布器经 `wrangler r2 object get` 直读 R2 origin，避免 CDN 返回陈旧数据。组件写入 `blobs/<module>/<aa>/<sha256>.<ext>`，计划写入 `channels/history/<channel>/<plan_id>.json`；逐件回读校验后切换 `channels/v2/<channel>.json`。

回滚复用已校验历史计划与 blob 生成新计划，不写 `stable`。历史 dual-manifest 计划仍可验证和回滚，但只使用其中的 v2 数据。新发布省略 Windows portable。同一 `installers/<channel>/<platform>/...` 版本路径已有不同字节时拒绝覆盖。macOS 发布将 `qbase-<version>-arm64.dmg` 与同版本 `qbase.app.zip` 一次写入清单；DMG 在 R2 使用 `installers/<channel>/darwin-arm64/` 路径。Windows EXE 使用 `installers/<channel>/win32-x64/` 路径。两种安装包均以版本号命名。

### GitHub Release 安装包与校验和拼装

macOS 与 Windows workflow artifact 各自包含安装包、平台文件和 `SHA256SUMS.txt`。两份校验文件不能以相同名称直接上传覆盖。创建 `preview` GitHub Pre-release 时依次：① 从成功的 macOS 与 Windows workflow run 下载 artifact；② 对照线上 `channels/v2/preview.json` 核对 `qbase-<version>-arm64.dmg` 与 `qbase-setup-<version>.exe` 的 SHA-256；③ 合并两份文件，按纯文件名去重排序为单份 `SHA256SUMS.txt`；④ 上传带版本号安装包和合并文件，再逐项复核 HTTP 200 与 SHA-256。全部通过后才进入官网 `/download.html` 阶段。

安装脚本由 Pages 原生 Git 集成随主线合入发布，不手动覆盖站点。确认 `/install.sh` 和 `/install.ps1` 返回脚本而非 HTML 后，再在对应平台省略本地目录参数试装，核对 `qbase update check --json` 的三个组件均为 `current`。Skill 独立读取官网清单，不随 CLI 包发布。

## 4. 建轨与回归

`node scripts/release/publish-cli.mjs --dry-run --channel preview` 只读目标轨（经 R2 origin 直读）。缺少清单会停止。新轨必须显式传入 `--init-from <仓库相对路径>`，基础清单须与已审查提交的内容一致，且目标明确返回 404。脚本检查所有平台摘要，校验沿用的 blob，重打 CLI 与静态 UI，生成 v2 计划并更新 v2 通道指针。`canary` 已由 `release-canary.yml` 开放自动发布；`stable` 的公开写入仍需另行授权。

完整历史 checkout 下运行 `node --test scripts/release/migration.test.mjs`。该测试在 Linux 和 Windows 使用固定摘要的公开运行时，构建历史提交的 CLI，隔离安装根与数据目录，使用本地清单执行迁移与双向切换。`node --test scripts/release/release.test.mjs` 在 Linux 检查发布策略与 ZIP 反例。


## 5. R2 存储回收

`node scripts/release/gc-r2.mjs` 默认只规划删除（`--dry-run`）；传 `--apply` 才会删除。`--min-age-hours` 默认 24，范围 1–720。缺失或非法修改时间的对象受保护；apply 前复读活跃 v2 指针，计划 ID 变化即中止。

回收保留 active v2 channel、全部 stable/preview 历史、最近指定数量的 canary 历史（默认 5，且保留 active 计划）及其引用组件。它会清理旧 `objects/`、平铺 v1 channel、未引用 blobs、旧安装包和超出窗口的 canary 历史。需设置 `CLOUDFLARE_ACCOUNT_ID` 与 `CLOUDFLARE_API_TOKEN`。`.github/workflows/r2-gc.yml` 仅允许从 `main` 手动执行，默认 dry-run。
