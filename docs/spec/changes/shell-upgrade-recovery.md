# 桌面端版本不兼容恢复

- Status: Verified & reconciled

- Target Spec: [桌面壳](../desktop-shell.md) §3–4

## ADDED

发现协议主版本不符，或 health、业务 IPC 返回 UPGRADE_REQUIRED 后进入 UpgradeRequired，前台改用静态升级指引，后台保持零窗口。仅在用户明确重试时重新连接。

## MODIFIED

失败响应带 code 和非空 error。终态清除保活计时和两代动作，关闭业务窗，保留控制通道和仅退出桌面端的能力。范围不含 Web UI 恢复或 HTTP 修订协商。

## REMOVED

取消不兼容时的自动重连与等待窗滞留。

## Verification Scenarios

- 发现版本不符时不请求 health，等待窗切到升级指引。
- 签发会话或刷新菜单遭拒后停止重试，双窗退出，两代动作失效。
- 过期退避不再空转，控制查询和更新退出可用，退出不强杀服务。
- Node 真实处理器与两端发现流程保留升级错误码、说明及可选 target。
- 业务拒收后向复核通过的签发实例注销桌面会话。未获确认时更新退出返回 session_revoked: false，更新请求超时不终止工作线程。
- 后台发现版本不符时保留排队的前台打开请求。连接提前结束时清除等待窗。
