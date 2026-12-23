# 知识库取消跟踪

- Status: Proposed
- Target Spec: runtime-and-ipc.md

## ADDED
读写会话可通过 POST /v1/vaults/:vk/unregister 提交空对象，仅移除本机登记。切换菜单、异常知识库和设置均须确认。

## MODIFIED
登记变化后清理缓存，切换至剩余知识库概览或欢迎页。

## REMOVED
无。保留目录、历史和备份，沿用 CLI 的显式重新接入规则。

## Verification Scenarios
- 就绪、目录丢失、身份冲突均可移除，事件通知其他窗口及托盘，重新接入成功。
- 只读、无效正文和重复请求不改变登记，响应不泄露路径。
