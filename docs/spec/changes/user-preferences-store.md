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

## MODIFIED · 并发与唤醒

独立进程锁覆盖偏好合并和替换前复核。已知版本逐字段容错，写入保持闭合字段集。唤醒时检查事件流活跃度，聚焦补读偏好。

### Verification Scenarios

并发进程写不同字段均保留，临时文件落盘后出现未来版本则中止。心跳持续时切窗不重连，长时间静默后唤醒立即重连，达到连接上限后仅聚焦补读。旧服务沿用同源缓存同步。
