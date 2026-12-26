# macOS 原生外观、辅助窗尺寸与 DMG 拖放布局

Status: Implemented; environment verification incomplete

Target Spec: [desktop-shell.md](../desktop-shell.md)

## MODIFIED

- 主窗、设置窗和辅助窗创建时按 `preferences.json` 的外观偏好设置原生窗口主题；活跃主窗或设置窗可通过严格 ACL 调用 `set_window_theme`，同步应用与所有 WebView 窗口的标题栏和背景。
- macOS 辅助窗尺寸策略将 `FullSizeContentView` 标题栏 inset 计入原生尺寸，向 UI 返回可见内容尺寸。
- macOS 发布流程使用无 Finder 自动化的确定性 headless DMG 构建器，写入背景图与拖放布局。

## Non-goals

- 不增加仓库业务命令，不改变会话令牌、核心协议或发布通道。
- 不更改 `packages/shell-tauri/src/capabilities.rs`，不修改现有代码签名、公证和 stapling 步骤。

## Verification Scenarios

1. 仅 `system`、`light`、`dark` 三种精确 JSON 请求可通过主题解析；额外字段、缺失字段和非法值均拒绝。
2. 主题命令仅接受活跃 `main-*` 或 `settings-*` 窗口与当前会话 origin。
3. macOS `outer == inner` 且 inset 为 28 逻辑像素时，可见内容高度减少 28；native resize target 加回 inset，近屏幕工作区的尺寸仍被限制。
4. UI 主题变化调用宿主同步函数，旧壳调用 Promise 拒绝不会向 UI 抛出异常。
5. DMG staging 包含 `qbase.app`、指向 `/Applications` 的符号链接和 600×360 PNG；PNG CRC 与压缩像素数据有效。
6. 已执行 Cargo、Node、仓库 verify 与 UI bundle 检查；运行环境拒绝本地 socket 测试绑定，受影响结果单独记录。
