# Delta: Windows 安装目录与桌面应用标识统一

- **Status**: Implemented; pending review
- **Date**: 2026-12-29
- **Target Spec**: `docs/spec/distribution-and-update.md`、`docs/spec/desktop-shell.md`、`docs/spec/runtime-and-ipc.md`

## Scope & Non-Goals

将 Windows 桌面程序与受管本地服务迁入 `%LOCALAPPDATA%\Programs\qbase\`，保留用户运行数据 `%LOCALAPPDATA%\qbase\`；统一桌面包标识为 `me.zgq.app.qbase`、crate 与二进制名为 `qbase`。保留历史 `%LOCALAPPDATA%\qbase\preview\` 卸载兼容和历史 macOS LaunchAgent 迁移引用。能力契约不变。

## ADDED

- Windows NSIS 默认安装到 `%LOCALAPPDATA%\Programs\qbase\`，卸载只删除安装器拥有的文件；`managed\` 与数据目录哨兵必须保留。
- 仅在历史 preview 根存在时获取其安装锁并传入卸载器；旧根不存在时不创建 `preview.install.lock`，也不扫描旧根。
- 桌面端应用标识为 `me.zgq.app.qbase`，桌面程序名为 `qbase`。

## MODIFIED

- Windows `managed_path()` 变为 `%LOCALAPPDATA%\Programs\qbase\managed\`；数据目录保持 `%LOCALAPPDATA%\qbase\`。
- macOS GUI bundle executable 为 `qbase`；Windows GUI 探测路径为 `%LOCALAPPDATA%\Programs\qbase\qbase.exe`。
- Tauri CLI 固定为 2.13.1，以锁定自定义 NSIS 模板来源。

## Verification Scenarios

- 新 Windows 安装将 `qbase.exe` 与 `uninstall.exe` 放到 `%LOCALAPPDATA%\Programs\qbase\`。
- 静默卸载移除 `qbase.exe`，完整保留 `Programs\qbase\managed\sentinel.txt` 和 `qbase\backups\sentinel.txt`。
- 没有历史 preview 根时卸载不创建 `%LOCALAPPDATA%\qbase\preview.install.lock`；有历史 preview 根时新旧受管根均按归属校验卸载。
- macOS CI 验证 `CFBundleIdentifier=me.zgq.app.qbase`、`CFBundleExecutable=qbase` 与预期版本。
- 安装器同步、站点同步、规范检查、构建与单测通过。
