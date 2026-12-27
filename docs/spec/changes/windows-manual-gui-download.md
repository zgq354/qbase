# Windows 桌面安装包手动下载引导

- **Status**: Implemented
- **Target Spec**: `distribution-and-update.md` §3、§6；`desktop-shell.md` §7；`ui-principles.md`

## ADDED

- v2 清单可通过 Windows 专用 `gui_installer` 提供已校验的 EXE 元数据，不修改 `gui` ZIP 结构。
- 应用内更新状态携带 `delivery: manual` 与官方直链。设置窗链接由既有外部窗口拦截交给系统浏览器。
- 手动安装状态禁用「全部更新」中的桌面自动替换；CLI 自动换壳只消费带签名的 ZIP 组件。

## MODIFIED

- 发布工作流可把 Windows 安装包写入通道清单，旧计划回滚与 CLI 发布保留该元数据和存储对象。

## Verification Scenarios

- 缺失或非法下载链接时，协议解码与桌面提示均失败关闭。
- 旧清单中不存在 `gui_installer` 时保持原有 CLI 与桌面壳行为。
- 手动桌面更新显示官方安装链接，不显示自动替换操作；服务更新仍可单独进行。
- 任一 URL 白名单外的主机、带端口、凭据、查询、片段、控制字符或路径穿越均被拒绝。
- 未签名 ZIP 仍不能通过自动 GUI 安装签名校验。
