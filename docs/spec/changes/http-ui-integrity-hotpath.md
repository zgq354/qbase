---
Status: implemented
Target Spec: docs/spec/runtime-and-ipc.md
---

# HTTP UI 完整性校验热路径

## MODIFIED

- 完整 UI 在启动期全量校验并将静态字节锁入内存。运行期复核仅在根页面 `/`、`POST /v1/auth/exchange` 与会话或票据签发路径执行；普通读写 API、静态资源、SSE、IPC `health` 保活及 5 秒凭据清理器均不读取磁盘 UI。
- 入口复核发现篡改后，UI 永久降级为只读 `probe`，撤销所有活跃写会话及待兑换写票据并关闭关联 SSE；根页面返回 `409 CONFLICT`，写票据兑换返回 `401 UNAUTHORIZED`。只读票据兑换和只读访问保持可用。

## Verification Scenarios

- 普通读写 API、静态资源、SSE 与凭据清理器不触发完整性复核；篡改磁盘后静态资源仍返回原始内存字节。
- 篡改后访问根页面立即返回 `409`、撤销写会话并关闭 SSE；单独兑换写票据返回 `401`，只读票据仍兑换成功。
