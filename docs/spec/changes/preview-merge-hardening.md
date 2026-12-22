# Preview 合流前加固

- Status — Verified & reconciled (merged into `main` via PR #20)
- Target Spec — protocol-v0.md §8

> 规范去向：原 `protocol-v0.md` §8 已按主体拆分，本变更对应现行权威规范见 [../distribution-and-update.md](../distribution-and-update.md)。

## MODIFIED

Unix 首装按 CLI 能力选择入口。CLI 预检与发布共用双清单事务，预检只在内存写入。macOS Git 发布要求已有 v2 计划。

## ADDED

手动发布接受可选的 `rollback_plan_id`，仅支持已校验的双清单历史计划。首次纯 v1 恢复仍需独立备份和运维流程。

## Verification Scenarios

- 新旧安装器安装 D1d 后，双清单在线时连续更新两次，验证 UI、入口和卸载。
- 损坏的 v2 指针或旧对象须阻止预检，远端写次数始终为零。
- 纯 v1 状态拒绝 macOS Git 发布，已建立计划后允许更新。
