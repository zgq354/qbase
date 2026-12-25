# 受管安装目录与通道解耦

- Status: Implemented
- Target Spec: distribution-and-update.md、desktop-shell.md、runtime-and-ipc.md

## ADDED
两个独立适配器接管旧目录。桌面首次安装持旧外锁和 SQLite 写锁校验收据与白名单后停服清理。脚本要求显式卸载。

## MODIFIED
新安装使用 managed、managed.install.lock、release.json 与 qbase-managed 系列标记。发布脚本移到 scripts/release。通道与远端清单不变。

## REMOVED
取消新安装对历史目录名的依赖。保留旧根原地更新。

## Verification Scenarios
- 真实历史 CLI 连续更新，旧锁仍互斥。
- 未知文件阻断删除，用户仓库、备份、注册表、偏好与 Skill 保留。
- 静态检查禁止生产代码泄漏旧路径。
