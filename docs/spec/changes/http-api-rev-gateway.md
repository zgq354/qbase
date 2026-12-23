# HTTP 修订门禁

Status: Verified & reconciled

Target Spec: [能力兼容](../capability-and-compatibility.md)、[HTTP](../runtime-and-ipc.md)

## ADDED
认证健康响应公布服务修订与最低 UI 修订。HTTP 入口校验单值修订头，认证后在业务执行与 SSE 订阅前检查最低修订。

## MODIFIED
第一方基准脚本声明修订 1。默认最低修订保持 1，兼容省略请求头的 preview。保留静态资源、票据交换、健康检查、注销和回执查询。

## REMOVED
无。不改 IPC、桌面壳或凭据权限。

## Verification Scenarios
- 默认配置下冻结与当前解码器均读到两个 1，匿名只见实例标识。重复、越界或非规范头返回 400。
- 注入两个 2 后，无效凭据返回 401。省略头或声明 1 的业务请求与 SSE 返回 409，仓库、注册表和集成状态不变。
- 修订 2 和 3 可执行授权操作。旧端仍可交换票据、读取健康与回执并注销。内置页遇升级拒收停止重连。
