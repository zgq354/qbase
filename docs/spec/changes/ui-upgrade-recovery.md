# Web UI 版本恢复与窗口能力

Status: Verified & reconciled

Target Spec: [能力协商](../capability-and-compatibility.md)、[界面](../ui-principles.md)

## ADDED

主窗和设置窗先认证握手，再开放业务。浏览器同实例只允许一次手动重载。

## MODIFIED

收到 409 UPGRADE_REQUIRED 后停止订阅和查询。桌面窗口按用途声明能力。

## REMOVED

移除版本拒收后的自动重连。服务端放行策略与桌面权限检查保持原样。

## Verification Scenarios

- 旧版握手按修订 1 判定，缺失握手无法进入工作区。
- 写入被明确拒绝时不查回执，丢失响应时仍查回执。
- UI 与内置页的事件流拒收后重连次数为零。
- 桌面没有刷新操作，主窗与设置窗仅声明各自支持的能力。
