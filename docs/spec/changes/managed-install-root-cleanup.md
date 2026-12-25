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

## MODIFIED — 目标版本与双根卸载

按目标 CLI 的 managed_layout 能力选择收据和入口，先验活再退役。脚本固定按新根、旧根加锁，双根预检通过后停服、复扫、按计划逐项删除。Windows 保留注册表原值类型。

## Verification Scenarios — 增量
- 两种根目录上从新版切换到旧版再升级，验证真实命令、收据与入口。
- 目标校验失败、未知文件、活跃事务或锁冲突时保留原安装。空目录不阻碍旧安装退役。
