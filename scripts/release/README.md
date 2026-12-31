# Beta 发版手册

`beta` 是默认内测轨，手动发布。开发自测用 `canary`，合入主线后按路径自动发布。`stable` 预留给正式版，当前不开放写入。CLI 与 UI 一同发布，桌面壳和 Skill 各自更新。新版 CLI 从对应通道的 `components.skill` 获取多文件包，旧版仍可读取官网单文件快照。

## Stage 1 发版准备与自检

在仓库根目录使用完整历史和标签。以下示例以当前活跃基线为起点。

```sh
node scripts/release/prepare-release.mjs --from v0.1.0-beta.3 --to HEAD --version 0.1.0-beta.4 --channel beta --json
```

默认只读。追加 `--out-dir "$(mktemp -d)"` 将三份草案和 `readiness-report.json` 写入仓库外临时目录，已有同名文件会被拒绝。省略 `--to` 时检查 HEAD 提交的快照。版本须符合目标轨格式，起点可识别版本时须高于它。草案日期取终点提交的 UTC 日期，发布时核实实际日期。

逐项处置 Draft 告警，核对[兼容规范](../../docs/spec/capability-and-compatibility.md) §6.2 活跃基线。Skill 版本或摘要漂移时先查明原因。按 `needsDesktopShellRelease`、`needsSkillRelease` 核定发布范围。`touchesStorageOrProtocol` 命中时复核单向升级声明与退回步骤，目录判断可能遗漏间接影响。

当 `docConsistencyReview.required === true` 时，由独立 Agent 对照 `auditTargets` 只读审查，记录文件位置、差异和结论。修正后重新检查。

1. 对照 CLI 帮助、UI 实际入口与提示，核对快速上手、接入指引和 Skill 用语。
2. 对照 Actions 触发条件、输入与执行顺序，核对默认通道、独立发布和回滚说明。
3. 对照活跃基线和迁移测试，核对最低支持版本、升级保留项和降级止步条件。
4. 检查公开差异、站点产物和草案，排除私有设施、个人路径、凭据及内部沟通记录。

## Stage 2 审定说明与确认 CI

从 `beta-notes.draft.json` 和 `changelog.draft.md` 提炼用户能观察到的变化、操作与限制，清除占位，核对版本、日期和标签链接。提交 `docs/releases/beta-notes.json`、`CHANGELOG.md` 及 `pnpm site:sync` 产物。确认 PR 的 CI/verify、macOS / Linux / Windows 三端 CI/migration 全绿。桌面壳 CI 按路径触发，未触发时核对相同壳源码的最近通过记录或补跑 `cargo test --locked`（在 `packages/shell-tauri` 下执行），逐项核对兼容规范 §7 的 P0 故事 S1–S6。合入后按实际发布提交复跑 Stage 1，范围变化须重新审定。

## Stage 3 发布 CLI 与桌面壳

从审定的 main 提交手动运行 `release-beta.yml`，填写 `version` 和 `notes_file=docs/releases/beta-notes.json`。成功后如需换壳，依次运行 `release-macos-shell.yml`、`release-windows-shell.yml`，选择 `channel=beta`、`publish=true` 和审定版本。每步回读 `channels/v2/beta.json`，核对计划 ID、版本、组件路径和摘要，确认沿用组件未被意外替换。保留成功运行的安装包和校验文件。

## Stage 4 真机升级冒烟

按兼容规范 §7.2 执行 M1 macOS 和 M2 Windows，记录升级、首装、保留数据与修复复用结果。检查更新后能打开旧仓并读取原快照和偏好。出现数据异常、系统验证失败或安装包不符时停止后续发布。

## Stage 5 发布 Skill 与准备官网快照

有 Skill 更新时手动运行 `release-skill.yml`，选择 beta，填写独立 Skill 版本及单行 `summary` 或 `notes_file`。回读新计划，确认最低 CLI 版本、包摘要和其他组件。用新版一键更新多个助手，核对干净目标从 v1 迁至 v2，本地修改保持原样。

下载并核验最新清单和归档后，按需执行以下离线步骤。仅当 `min_cli_version` 不高于 `0.1.0-beta.3` 且单文件入口可独立使用时更新官网 Skill 快照，否则跳过第一条命令并保留原快照。仅在双端安装包与目标版本一致时更新下载页。检查差异并准备站点 PR，等 Stage 6 的 GitHub 链接可用后再合入。

```sh
node scripts/release/sync-skill-site.mjs --manifest beta.json --archive skill.tar.gz
node scripts/release/sync-downloads.mjs --manifest beta.json
pnpm site:sync
```

## Stage 6 发布 GitHub Pre-release

审定 `github-release.draft.md`，补全用户摘要、兼容与降级提示，核对标签指向发布提交。从成功的双端 workflow artifact 取出带版本号的安装包，对照线上清单重算 SHA-256。将两份 `SHA256SUMS.txt` 按纯文件名排序去重，同名摘要冲突立即停止。若沿用旧安装包，核对原版本和原始校验文件。发布 GitHub Pre-release 并附安装包与单份合并清单，随后逐项下载，确认最终 HTTP 200 与摘要一致，再复核官网入口。

## 手动切轨与降级剧本（`canary → beta`）

个人切轨只能跟随通道当前指针，不能指定历史版本。不要为个人降级改动公共指针。发布者回滚 CLI/UI 整体计划可能同时改变桌面端和 Skill，独立回滚 Skill 只恢复其引用，客户端仍拒绝同轨直接降版。

1. 对照兼容规范 §6.5 备份数据，执行 `qbase update check --channel beta --json`。核对 `available` 和已装桌面端对应的 `gui.version` 与目标计划一致，缺失或不符立即停止。
2. 冻结版 `v0.1.0-beta.3` 无法完整拒写未知收据。入口与官网摘要相同时，它会将不同的非空收据改写为纯摘要。退回 beta.3 前，记录原路径并保存本地修改，用新版逐个卸载所有使用 v2 收据的副本，具名助手用 `qbase skill uninstall --target <name>`，自定义目录用 `qbase skill uninstall --dir <skills-dir>`。归属不明、收据损坏或卸载遭拒时停止。
3. 清除冲突的 `QBASE_CHANNEL`，执行 `qbase update --channel beta`，复核本地服务版本。已装桌面端时，macOS 执行 `qbase gui update`，Windows 用目标安装包覆盖，重启核对版本。
4. 支持多文件收据的版本复查 `qbase update check --json` 后执行 `qbase skill update --all`。核实已退回 beta.3 后，按原路径逐个运行 `qbase skill install --target <name>` 或 `qbase skill install --dir <skills-dir>` 重装。

跨代安装布局不兼容时，在桌面设置中卸载本地服务，保留知识库、备份、跟踪列表、偏好和 Skill，再重装目标版本。旧版可能丢弃新增偏好项。遇到不支持的备份、仓库协议或收据时停止写入并升级到支持版本，不承诺跨大格式无损降级。不可逆变更须在合入前声明单向边界。

## 构建与发布参考

三端默认随包交付精简原生 Git。macOS 终端试装使用精简包，完整上游包仅供本地对照。Windows 安装器使用同一套精简 Git。

## 1. 准备组件

仅在隔离的 Linux x64 打包机上运行。构建需要 Node 24、pnpm、GNU tar、xz、unzip、Python 3 和 Debian 系统包，不是用户安装前置条件。`scripts/release/build.mjs` 固定本轮试装输入的 SHA-256，依赖更新时先独立核实来源、许可、对应源码及安全公告，再改摘要。以下文件放在忽略提交的 `build/beta-input/`：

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

构建输出位于 `build/beta/`。只分发 `channels/v2/` 清单引用的 `blobs/` 对象，勿上传整个目录。未提交构建带 `.local`，不能发布。`verify.mjs` 在 Linux 或 macOS 临时家目录验证首装、快照、镜像、拦截受管复装、失败保留旧版和缺失私有 Git 时拒绝回退。最后一条使用 Wrangler 本地 R2，逐件回读校验，最后写 v2 频道，不碰远端。

内测试装目录保持 `channels/v2/` 和 `blobs/` 的相对位置。macOS / Linux 运行 `sh site/install.sh build/beta`，安装到 `~/.local/bin/qbase`。Windows 在允许脚本的标准用户会话运行 `./site/install.ps1 -SourceDir ./build/beta`，加 `-NoPath` 可跳过用户 PATH 修改。Windows 用户也可使用 NSIS 桌面安装器 `qbase-setup-<version>.exe`。禁止要求关闭系统防护。

`pnpm release:check` 离线校验全部组件摘要和三个平台的 Git 文件清单。额外的 Git 程序或缺失的收发入口会阻止发布。上传前自动重复此检查。

### 2.1 macOS 完整 Git 对照实验

仅作本地对照。打包机准备上表的 macOS Node 和 Dugite Native 两个上游文件，执行 `pnpm release:build --mac-full-git`。输出为独立的 `build/beta-mac-full/`，不覆盖默认清单，不进入远端发布流程。保留完整上游文件树，CLI 仍隔离身份、配置和本地传输，不开放远程命令。

将该目录与 `site/install.sh` 复制到 Apple 芯片 Mac，按原相对路径运行：

```sh
trial=$(mktemp -d)
HOME="$trial" sh site/install.sh build/beta-mac-full
HOME="$trial" "$trial/.local/bin/qbase" --version
```

试装使用独立家目录，真实数据不要放进临时目录。开发机可另跑 `node scripts/release/verify.mjs build/beta-mac-full`。完整包的 `bin/git` 与精简版逐字节一致，不改变签名状态，不替代 Gatekeeper 验收。退出试装只需恢复原命令入口，不把试装目录加入全局 PATH。

## 3. 远端门槛

`dl-qbase` 绑定匿名可读域名。`beta` 是频道名，不是访问控制。匿名试装授权仅覆盖 beta。发布前复核 Delta、许可和对应源码材料，分别验证目标平台。macOS 终端内测与带隔离标记的下载分开验收，前者不以等待开发者会员为前提，也不代表签名、公证已通过。Windows 另验标准用户会话。单独的 SHA-256 不能替代发布者身份验证。

发布入口仅接受官方仓库 `main` 的对应 Actions 工作流、匹配的 HEAD 和干净的受跟踪文件。两条主轨按独立互斥组串行发布，本地只执行检查和 dry run：

- **Canary 自动发布**：`.github/workflows/release-canary.yml` 与双端桌面壳发布作业共用 `dl-qbase-canary-channel` 互斥组。
  `main` 分支命中 CLI / UI / 发布脚本路径后执行 `node scripts/release/publish-cli.mjs --publish --channel canary`，同一发布作业内按路径在 CLI 成功后发布 Skill，允许仅发布 Skill。CLI 也可手动传 `rollback_plan_id` 或 `init_from`。
  Windows 桌面壳构建 NSIS 安装包并通过 `publish-windows-installer.mjs` 发布。macOS 桌面壳相关 push 触发签名公证并执行 `node scripts/release/publish-shell.mjs --channel canary`；`QBASE_TEAM_ID` 是客户端与发布端共同的 Apple Team ID 信任锚点。此轨仅供开发与前沿自测；
- **Beta 手动发布与回滚（CLI、Skill 和双端桌面壳，共用互斥组 `dl-qbase-beta-channel`）**：完全从 `main` push 解耦，仅接受手动 `workflow_dispatch` 执行 `node scripts/release/publish-cli.mjs --publish --channel beta --version 0.1.0-beta.4`（正式发布仅限 Actions）及双端桌面壳发布（`publish=true`、`channel=beta`），作为对外默认主轨。
- **整体回滚**：在 `release-beta.yml` 填写 `rollback_plan_id`，留空 `version`、`notes_file` 和 `init_from`。仅回滚 Skill 时使用 `release-skill.yml`。
- **完整构建与 macOS 原生签名**：完整构建的受审核发布命令为 `node scripts/release/stage.mjs --publish-reviewed-beta`；macOS 原生精简 Git 的自动签名与公证由独立工作流 `.github/workflows/release-macos-native.yml`（共用 `dl-qbase-beta-channel` 互斥组）经受保护的 `macos-signing` Environment 在 GitHub 官方托管 `macos-15` runner 上执行 `node scripts/release/sign-macos-git.mjs`，默认 `publish=false` 仅产待验收 Artifact，物理 Mac 保留 `com.apple.quarantine` 实测通过后再以 `publish=true` 更新清单。

采用 **纯 `schema_version: 2` 发布**。发布器经 `wrangler r2 object get` 直读 R2 origin，避免 CDN 返回陈旧数据。组件写入 `blobs/<module>/<aa>/<sha256>.<ext>`，计划写入 `channels/history/<channel>/<plan_id>.json`；逐件回读校验后切换 `channels/v2/<channel>.json`。

回滚复用已校验历史计划与 blob 生成新计划，不写 `stable`。历史 dual-manifest 计划仍可验证和回滚，但只使用其中的 v2 数据。新发布省略 Windows portable。同一 `installers/<channel>/<platform>/...` 版本路径已有不同字节时拒绝覆盖。macOS 发布将 `qbase-<version>-arm64.dmg` 与同版本 `qbase.app.zip` 一次写入清单；DMG 在 R2 使用 `installers/<channel>/darwin-arm64/` 路径。Windows EXE 使用 `installers/<channel>/win32-x64/` 路径。两种安装包均以版本号命名。

安装脚本由 Pages 原生 Git 集成随主线合入发布，不手动覆盖站点。确认 `/install.sh` 和 `/install.ps1` 返回脚本而非 HTML 后，再在对应平台省略本地目录参数试装，核对 `qbase update check --json` 的 Node、Git、CLI 和 UI 均为 `current`。另行核对 Skill 更新提示与官网快照。

## 4. 建轨与回归

`node scripts/release/publish-cli.mjs --dry-run --channel beta --version 0.1.0-beta.4` 通过公开域名只读并模拟写入，真实发布才直读 R2 origin。缺少清单会停止。新轨必须显式传入 `--init-from <仓库相对路径>`，基础清单须与已审查提交的内容一致，且目标明确返回 404。脚本检查所有平台摘要，校验沿用的 blob，重打 CLI 与静态 UI，生成 v2 计划并更新 v2 通道指针。`canary` 已由 `release-canary.yml` 开放自动发布；`stable` 的公开写入仍需另行授权。

完整历史 checkout 下运行 `node --test scripts/release/migration.test.mjs`。该测试在 Linux、macOS 和 Windows 使用固定摘要的公开运行时，构建历史提交的 CLI，隔离安装根与数据目录，使用本地清单执行迁移与双向切换。`node --test scripts/release/release.test.mjs` 在 Linux 检查发布策略与 ZIP 反例。


## 5. R2 存储回收

`node scripts/release/gc-r2.mjs` 默认只规划删除（`--dry-run`）；传 `--apply` 才会删除。`--min-age-hours` 默认 24，范围 1–720。缺失或非法修改时间的对象受保护；apply 前复读活跃 v2 指针，计划 ID 变化即中止。

回收保留 active v2 channel、全部 stable/beta 历史、最近指定数量的 canary 历史（默认 5，且保留 active 计划）及其引用组件。它会清理旧 `objects/`、平铺 v1 channel、未引用 blobs、旧安装包和超出窗口的 canary 历史。需设置 `CLOUDFLARE_ACCOUNT_ID` 与 `CLOUDFLARE_API_TOKEN`。`.github/workflows/r2-gc.yml` 仅允许从 `main` 手动执行，默认 dry-run。
