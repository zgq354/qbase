# 本地诊断日志

Status: Proposed

Target Spec: runtime-and-ipc.md、desktop-shell.md、distribution-and-update.md

## ADDED
三个进程各写两份以内的本地日志。CLI 直接读取，设置页与安装、连接失败页只打开固定目录。无上传、无新原生命令。

## MODIFIED
健康响应按 HTTP 能力声明目录动作。

## Verification Scenarios
- 凭证、控制字符和超长记录不得穿透过滤。软链与不可写目录不影响主流程。
- 连续轮转只保留当前与上一份。空目录、按源与按行读取均可离线运行。
- 只读会话拒绝，额外字段拒绝，读写会话可打开。旧服务隐藏入口。
