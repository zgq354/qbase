# Delta: 设置窗区段锚点与更新复查

- **Status**: Implemented
- **Target Spec**: `docs/spec/desktop-shell.md` §3、`docs/spec/ui-principles.md` §3

## Scope

为主窗提供受控设置窗深链；将更新提示与应用接入命令行补齐入口定位到设置区段。设置窗定位后提供短暂高亮，定位关于区段时在会话可用且无维护动作时自动检查更新。

## Non-goals

- 不新增 Tauri IPC、权限或业务命令。
- 不支持任意设置区段、外部 URL 深链或设置数据写入。
- 不改变更新流程与 CLI 命令契约。

## ADDED

- 锚点白名单仅为 `about` 与 `cli`。桌面壳主窗仅精确接受无区段、`about`、`cli` 三种设置窗 URL；主窗能力声明允许新 UI 判断是否可用。旧壳和浏览器保持兼容。
- 设置窗可经初始授权或受控跨窗事件定位；浏览器区段参数在消费后清除。`about` 定位在会话活跃且未执行维护或检查时触发一次更新复查。
- 主窗桌面更新提示可点击并定位关于与更新区；应用接入补齐入口定位命令行区。

## MODIFIED

- 设置窗打开路径从单一 `/#surface=settings` 扩展为白名单区段 URL。已打开且会话有效的设置窗被唤醒并聚焦，使用固定事件定位；新设置窗只注入经白名单解析的区段。
- 设置页相关区域提供稳定锚点、滚动定位、短时高亮和 reduced-motion 降级。

## REMOVED

- 无。

## Verification Scenarios

1. Rust 单测拒绝非法区段和任意 URL 变体；验证仅主窗宣告锚点能力，且注入只允许现代设置窗的 `about` / `cli`。
2. UI 单测验证新旧壳回退、更新提示传入 `about`、应用接入传入 `cli`、设置区段白名单及关于区段复查。
3. `cargo test --locked`、`pnpm verify`、`pnpm site:sync && pnpm site:sync --check` 通过；`capabilities.rs` 无 diff。
