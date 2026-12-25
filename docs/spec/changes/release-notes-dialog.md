# 更新说明弹窗

- Status: Proposed
- Target Spec: runtime-and-ipc.md、desktop-shell.md
- ADDED: v2 顶层和 GUI 引用可分别携带 release_notes，设置页按组件展示。
- MODIFIED: 发布时严格校验，读取时忽略异常字段。沿用现有检查路径和窗口权限。
- REMOVED: 无。不改变升级判定、安装流程或发布节奏。

GitHub Actions 发布工作流接入 `--notes-file` 留待首版结构化发布说明启用时单独接线。

## Verification Scenarios

旧清单照常检查，恶意链接丢弃且保留有效文本。回滚恢复两份说明，单发桌面端保留本地服务说明。只读设置页也能查看说明，Esc 关闭后焦点返回。
