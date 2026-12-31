# 更新后版本反馈

- Status: Implemented
- Target Spec: runtime-and-ipc.md §4、ui-principles.md §5
- ADDED: 仅 UI 消费的 HTTP 软能力 `update.version_notice`，由本地服务串行比较并原子保存独立版本历史。
- MODIFIED: 主窗和设置共用版本提示，批量 Skill 更新只列异常原因。
- REMOVED: 无。保留旧服务回退、偏好、被动报告、桌面协议和 CLI 完整输出。

## Verification Scenarios

首次、损坏和首次补录桌面版本静默。浏览器保留桌面历史。并发升级只提示一次，跨轨或回滚提示切换。只读、非法输入和链接不得写入。混合批量结果按成功数量和异常原因展示。
