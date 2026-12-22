# D1e 安装脚本卸载

- Status: Verified & reconciled
- Target Spec: protocol-v0.md §8（受管安装生命周期）

> 规范去向：原 `protocol-v0.md` §8 已按主体拆分，本变更对应现行权威规范见 [../distribution-and-update.md](../distribution-and-update.md)。

## ADDED

`--uninstall` / `-Uninstall` 离线尽力停服，只移除确认归属的受管入口和 preview 程序目录。Unix 拒绝删除存活 PID 对应的安装，只清理陈旧元数据及确认类型的 socket。Windows 占用时报错。保留仓库、备份、注册表文件、配置和 Skill。

## MODIFIED

入口丢失时 release.* 目录或 update-state.json 阻止首装。Windows 沿用 D1d 精确单行模板校验归属，安装与更新均保持原有字节格式。

## REMOVED

无。不提供修复模式或数据清除。

## Verification Scenarios

- 正常安装及损坏安装均可卸载后重装，保留数据逐字节一致。
- 缺入口的残留阻止首装，仅缓存时允许安装。
- 自定义入口、链接或 Unix 存活 PID 阻止删除。
