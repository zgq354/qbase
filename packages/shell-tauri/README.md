# qbase 桌面壳

本目录独立使用 Rust 与 Tauri v2，依赖系统 WebView。安装 [Tauri 构建前置依赖](https://v2.tauri.app/start/prerequisites/) 后，在此目录执行以下命令。

```sh
cargo check --locked
cargo test --locked
npx --yes @tauri-apps/cli@2.13.1 build
```

桌面壳常驻菜单栏或系统托盘，复用当前用户的本地服务。未检测到本地服务时，桌面壳会打开图形安装页，引导用户一键安装。

- 选择「打开 qbase」打开主窗口。关闭窗口会销毁对应的 WebView 并尝试注销会话。
- 选择「退出」会请求本地服务排空并退出。若服务仍在启动、排空或无法确认实例身份，请查看托盘状态并稍后重试。
- 调试构建或显式设置 `QBASE_DEV=1` 时，托盘菜单还提供「在浏览器中打开」。

## 验证

- 未安装桌面构建依赖时，可在本目录运行 `cargo test --locked --no-default-features`。
- 在仓库根目录执行 `pnpm build` 后，回到本目录运行 `node tests/smoke.mjs` 或 `node tests/smoke.mjs --no-default-features`。脚本编译 Rust 测试程序，在 `target/` 下创建临时用户目录，单独运行标记为 `ignored` 的测试，验证修复安装后的自更新状态恢复、安装锁互斥以及桌面壳与本地服务的通信。结束时脚本会尝试停止测试服务并清理临时目录。请勿直接对日常数据目录运行这些用例。
- CI 运行 Cargo 检查、测试和上述联调脚本，并用 Tauri CLI 构建调试包（Linux DEB、Windows NSIS、macOS app）。macOS 和 Windows 发布包由各自的发布工作流构建。
- 真机验收参见[桌面壳验证场景](../../docs/spec/changes/shell-d2b-tauri-tray.md#verification-scenarios)，重点检查 LaunchServices、WebView2、窗口回收、升级与关窗竞态。
