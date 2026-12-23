# 能力协商与跨版本兼容

- Status: Verified & reconciled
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
4. 仅发送已知事件，未知事件不触发刷新；陌生连接器状态显示“状态未知”。
5. 能力列表最多 256 项，非法标识被拒绝。两套解码器均须读取真实备份记录。
6. 省略 API 主版本或请求版本 2 时只读，类型错误时拒绝签发。
