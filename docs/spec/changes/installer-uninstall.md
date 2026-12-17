# D1e 安装脚本卸载

- Status: Proposed
- Target Spec: protocol-v0.md（受管安装生命周期）

## ADDED

`--uninstall` / `-Uninstall` 离线尽力停服，只移除带标记的入口和 preview 程序目录。Unix 拒绝删除存活 PID 对应的安装，只清理陈旧元数据及确认类型的 socket。Windows 占用时报错。保留仓库、备份、注册表文件、配置和 Skill。

## MODIFIED

入口丢失时 release.* 目录或 update-state.json 阻止首装。Windows 新入口增加标记，旧格式仍可升级。

## REMOVED

无。不提供修复模式或数据清除。

## Verification Scenarios

- 正常安装及损坏安装均可卸载后重装，保留数据逐字节一致。
- 缺入口的残留阻止首装，仅缓存时允许安装。
- 自定义入口、链接或 Unix 存活 PID 阻止删除。
