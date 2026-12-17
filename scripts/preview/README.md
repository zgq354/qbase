# Preview 试装与发布边界

三端默认随包交付精简原生 Git。macOS 终端试装使用精简包，完整上游包仅供本地对照。Windows 便携 ZIP 与安装器使用同一套精简 Git。

## 1. 准备组件

仅在隔离的 Linux x64 打包机上运行。构建需要 Node 24、pnpm、GNU tar、xz、unzip、Python 3 和 Debian 系统包，不是用户安装前置条件。`scripts/preview/build.mjs` 固定本轮试装输入的 SHA-256，依赖更新时先独立核实来源、许可、对应源码及安全公告，再改摘要。以下文件放在忽略提交的 `build/preview-input/`：

- Node 官方 `dist/v24.22.1/` 中的 `node-v24.22.1-linux-x64.tar.xz`、`node-v24.22.1-darwin-arm64.tar.gz`、`node-v24.22.1-win-x64.zip`，核对签名校验清单。
- `desktop/dugite-native` 的 `v2.56.1` 发行文件 `dugite-native-v2.56.1-238326e-macOS-arm64.tar.gz`，命名为 `mac.tar.gz`。
- `git-for-windows/git` 的 `v2.56.1.windows.2` 发行文件 `MinGit-2.56.1.2-busybox-64-bit.zip`，命名为 `git.zip`。
- Linux 使用打包机 Debian 13 的 Git 2.47.3、PCRE2 和 zlib，路径和摘要见构建脚本。跨发行版的 glibc 兼容性须另测。

## 2. 离线试装

```sh
pnpm verify
pnpm preview:build
pnpm preview:check
node scripts/preview/verify.mjs
node scripts/preview/stage.mjs --local
```

构建输出位于 `build/preview/`。只分发 `channels/preview.json` 引用的对象，勿上传整个目录。未提交构建带 `.local`，不能发布。`verify.mjs` 在 Linux 或 macOS 临时家目录验证首装、快照、镜像、拦截受管复装、失败保留旧版和缺失私有 Git 时拒绝回退。最后一条使用 Wrangler 本地 R2，逐件回读校验，最后写频道，不碰远端。

内测试装目录保持 `channels/` 和 `objects/` 的相对位置。macOS / Linux 运行 `sh site/install.sh build/preview`，安装到 `~/.local/bin/qbase`。Windows 在允许脚本的标准用户会话运行 `./site/install.ps1 -SourceDir ./build/preview`，加 `-NoPath` 可跳过用户 PATH 修改。策略不允许时，校验 `win32-x64-portable` 对应 ZIP 的 SHA-256，解压并运行 `./qbase.cmd --version`。禁止要求关闭系统防护。

`pnpm preview:check` 离线校验全部组件摘要和三个平台的 Git 文件清单，包括 Windows 便携 ZIP。额外的 Git 程序或缺失的收发入口会阻止发布。上传前自动重复此检查。

### 2.1 macOS 完整 Git 对照实验

仅作本地对照。打包机准备上表的 macOS Node 和 Dugite Native 两个上游文件，执行 `pnpm preview:build --mac-full-git`。输出为独立的 `build/preview-mac-full/`，不覆盖默认清单，不进入远端发布流程。保留完整上游文件树，CLI 仍隔离身份、配置和本地传输，不开放远程命令。

将该目录与 `site/install.sh` 复制到 Apple 芯片 Mac，按原相对路径运行：

```sh
trial=$(mktemp -d)
HOME="$trial" sh site/install.sh build/preview-mac-full
HOME="$trial" "$trial/.local/bin/qbase" --version
```

试装使用独立家目录，真实数据不要放进临时目录。开发机可另跑 `node scripts/preview/verify.mjs build/preview-mac-full`。完整包的 `bin/git` 与精简版逐字节一致，不改变签名状态，不替代 Gatekeeper 验收。退出试装只需恢复原命令入口，不把试装目录加入全局 PATH。

## 3. 远端门槛

`dl-qbase` 绑定匿名可读域名。`preview` 是频道名，不是访问控制。匿名试装授权仅覆盖 preview。发布前复核 Delta、许可和对应源码材料，分别验证目标平台。macOS 终端内测与带隔离标记的下载分开验收，前者不以等待开发者会员为前提，也不代表签名、公证已通过。Windows 另验标准用户会话。单独的 SHA-256 不能替代发布者身份验证。

发布入口仅接受官方仓库 `main` 的对应 Actions 工作流、匹配的 HEAD 和干净的受跟踪文件。两条工作流共用 `dl-qbase-preview-channel` 互斥组。本地只执行检查和 dry run。完整构建的受审核发布命令为 `node scripts/preview/stage.mjs --publish-reviewed-preview`（仅变更 CLI 代码时，`.github/workflows/release-preview.yml` 会在推送 `main` 后自动执行 `node scripts/preview/publish-cli.mjs --publish --channel preview` 更新 CLI 包与频道清单；macOS 原生精简 Git 的自动签名与公证由独立工作流 `.github/workflows/release-macos-native.yml` 经受保护的 `macos-signing` Environment 在 GitHub 官方托管 `macos-15` runner 上执行 `node scripts/preview/sign-macos-git.mjs`，默认 `publish=false` 仅产待验收 Artifact，物理 Mac 保留 `com.apple.quarantine` 实测通过后再以 `publish=true` 更新 `channels/preview.json`）。工具将不可变组件写到 `objects/<sha256>.tar.gz` 或 `objects/<sha256>.zip`，逐件经下载域名校验，全部成功后再写 `channels/preview.json`。频道采用两空格缩进、每行一项、LF 的 JSON，Unix 引导脚本无需 `jq`。发布前保留旧清单，回滚时复核旧对象再恢复清单。工具不写 stable。

安装脚本由 Pages 原生 Git 集成随主线合入发布，不手动覆盖站点。确认 `/install.sh` 和 `/install.ps1` 返回脚本而非 HTML 后，再在对应平台省略本地目录参数试装，核对 `qbase update check --json` 的三个组件均为 `current`。Skill 独立读取官网清单，不随 CLI 包发布。

## 4. 建轨与回归

`node scripts/preview/publish-cli.mjs --dry-run --channel preview` 只读目标轨。缺少清单会停止。新轨必须显式传入 `--init-from <仓库相对路径>`，基础清单须与已审查提交的内容一致，且目标明确返回 404。脚本检查所有平台摘要，校验沿用的对象，重打 CLI 和便携包，改写通道。`stable` 和 `canary` 的公开写入仍需另行授权。

完整历史 checkout 下运行 `node --test scripts/preview/migration.test.mjs`。该测试在 Linux 和 Windows 使用固定摘要的公开运行时，构建历史提交的 CLI，隔离安装根与数据目录，使用本地清单执行迁移与双向切换。`node --test scripts/preview/release.test.mjs` 在 Linux 检查发布策略与 ZIP 反例。
