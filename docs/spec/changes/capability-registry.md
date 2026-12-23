# 跨层能力符号与命令分发

- Status — Proposed
- Target Spec — [能力协商与跨版本兼容](../capability-and-compatibility.md)

## ADDED

以 `capabilities.json` 登记跨层符号，生成 TypeScript、桌面壳所需的 Rust 子集与规范表格。只读检查纳入工作区验证。

## MODIFIED

健康响应保留 21 条命令与两条历史声明。仅命令可经 exec 分发。桌面壳拒绝非法能力列表。不改变版本门槛、宿主授权或恢复流程。

## Verification Scenarios

- 仅新增 UI 消费的服务能力时 Rust 文件逐字节不变，新增桌面壳消费的能力时出现对应常量。
- 对照实际分支检查命令集，通过 IPC 验证两条历史声明仍可见且执行返回 BAD_REQUEST。
- 两端对同一组 ASCII、长度、数量与类型边界输入作相同判断。
