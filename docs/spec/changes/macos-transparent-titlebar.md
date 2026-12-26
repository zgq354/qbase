# macOS 透明标题栏与窗口底色统一

- Status: Implemented
- Target Spec: [薄桌面托盘壳](../desktop-shell.md)（§1.1、初始主题与卸载确认）

## ADDED

macOS 主窗、设置窗与辅助窗统一使用透明标题栏。原生标题栏不再绘制独立的系统深灰条，而是直接透出该窗口已设置的背景色（深色 RGB(16, 20, 25) / 浅色 RGB(245, 247, 250)），与内容画布同一底色。

窗口事件新增 `ThemeChanged` 处理：跟随系统时，系统深浅色切换会按窗口标签重新取得窗口句柄并重设背景色，使透明标题栏即时跟随。

## MODIFIED

标题栏 inset 计算增加 `FullSizeContentView` 守卫。透明标题栏关闭该样式后，窗口内尺寸已不含标题栏，此时 inset 直接返回 0；仅在启用 `FullSizeContentView` 的窗口上继续以 `frame` 与 `contentLayoutRect` 的高度差计算。由此 `set_window_content_size` 与初始建窗不再重复叠加 28pt，避免窗口底部多出空白。

其他平台保持系统标题栏，行为不变。

## REMOVED

无。窗口能力声明、命令面与前端 CSS 均不变。

## Verification Scenarios

- macOS 上主窗、设置窗与辅助窗的原生标题栏与内容区同底色；深色与浅色偏好下均无割裂的独立标题条。
- 偏好为「跟随系统」时切换系统深浅色，标题栏与内容区颜色同步变化，无需重建窗口。
- 透明标题栏下初始建窗与内容高度请求均不额外叠加标题栏高度，窗口底部无空白；启用 `FullSizeContentView` 的旧行为仍按高度差计算。
- 非 macOS 平台保持系统标题栏，尺寸与主题行为不变；`cargo test` 通过，能力生成文件零字节变更。
