---
Status: implemented
Target Spec: docs/spec/runtime-and-ipc.md
---

# HTTP UI 完整性校验热路径

## MODIFIED

- 完整 UI 在 `/`、所有 `POST`、会话签发与 IPC 健康探针执行同步完整性校验。发现篡改后立即撤销可写会话和待兑换写票据，并关闭相关 SSE；根页面返回 `409 CONFLICT`，写请求与票据兑换返回 `401 UNAUTHORIZED`，不执行特权回调。
- 只读 `GET /assets/*` 返回启动期校验并缓存于内存的字节；只读 `GET /v1/*`（含 SSE）不逐请求重算完整 UI 哈希，由 5 秒巡检发现篡改后撤销会话并断流。

## Verification Scenarios

- 篡改磁盘 UI 后，不访问根页面且不等待巡检，已认证的写 `POST` 返回 `401`、不执行特权回调、撤销会话并关闭 SSE。
- 篡改磁盘 UI 后，待兑换写票据的 `POST /v1/auth/exchange` 返回 `401` 并撤销票据。
- 只读健康请求和静态资源请求不触发逐请求完整哈希；巡检前静态资源仍返回原始内存缓存字节。
