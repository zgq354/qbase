# 能力协商与跨版本兼容

- Status: Proposed
- Target Spec: [能力协商与跨版本兼容](../capability-and-compatibility.md)

## ADDED
HTTP 健康响应复用 IPC 能力列表，新增能力查询函数和冻结的 preview 解码测试。

## MODIFIED
扩展点按结构读取。保留既有权限、错误语义和客户端可读的连接器输出。

## REMOVED
无。本次不调整主版本，不引入新的壳命令。

## Verification Scenarios
1. 真实 HTTP 响应同时通过冻结与当前解码器。
2. 未知扩展值可读，空值、错误类型和超长值被拒绝。
3. 旧服务省略能力时查询返回 false。
