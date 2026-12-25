# 用户偏好与卸载确认

Status: Implemented

Target Spec: runtime-and-ipc.md, distribution-and-update.md, desktop-shell.md

## ADDED
http.preferences.v1 提供主题与首选助手的读取、局部写入和全局变更通知。

## MODIFIED
桌面端建窗读取主题。卸载可先关闭开机自启，失败中止。

## REMOVED
无。保留旧服务缓存回退，不迁移系统登录项。

## Verification Scenarios
并发修改不同字段均保留。未来版本拒写，只读会话拒写。跨窗刷新偏好，卸载后文件保留。
