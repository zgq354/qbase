# 抽离本地诊断规范

- Status: Proposed
- Target Spec: [diagnostics.md](../diagnostics.md)

## ADDED

集中定义三通道日志、隐私边界、离线读取和打开日志目录的准入条件。

## MODIFIED

协议和站点索引增加诊断入口。运行态、桌面与分发规范保留各自的 API、恢复导航和目录归属，引用同一份诊断契约。

## REMOVED

移除分散的重复说明。现有命令、权限和运行行为不变。

## Verification Scenarios

- 同步站点后，源文件、站点副本和清单哈希一致，两份索引均能定位规范。
- 删除诊断规范后即使重新同步，卫生测试仍须失败。
