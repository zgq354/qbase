# qbase 托盘壳

本目录独立使用 Rust 与 Tauri v2，依赖系统 WebView。安装 [Tauri 构建前置依赖](https://v2.tauri.app/start/prerequisites/) 后，在此目录执行以下命令。

```sh
cargo check --locked
cargo test --locked
npx --yes @tauri-apps/cli@2.13.1 build
```

运行时使用当前用户已安装的受管 CLI。启动后常驻托盘，选择 **Open qbase** 打开完整静态 Web UI（缺失或损坏时安全降级为只读探针）。未检测到 CLI 时显示本地安装说明。关闭窗口会销毁 WebView 并尝试注销会话。选择 **Quit** 会请求当前安装的服务排空并退出。若仍在启动、排空或无法确认实例身份，请看托盘状态并稍后重试。调试构建或显式设置 `QBASE_DEV=1` 时提供浏览器入口。

## 验证

- 无桌面构建依赖时可在本目录运行 `cargo test --locked --no-default-features`。
- 在仓库根执行 `pnpm build` 后，回到本目录运行 `node tests/smoke.mjs` 或 `node tests/smoke.mjs --no-default-features`。脚本在 `target/` 创建一次性受管安装，单独运行标记为 ignored 的联调测试，结束时清理。请勿直接对日常数据目录运行该用例。
- CI 构建调试包。受保护的 macOS 工作流单独构建 arm64 发布包，签名、公证并装订票据后输出保留应用结构的 ZIP 和 DMG。
- 真机验收按照 [D2b 场景](../../docs/spec/changes/shell-d2b-tauri-tray.md#verification-scenarios) 执行，重点检查 LaunchServices、WebView2、窗口回收、升级与关窗竞态。
