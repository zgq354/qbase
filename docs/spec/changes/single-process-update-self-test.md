# 单进程离线发布自检

- **Status**: Implemented
- **Target Spec**: [distribution-and-update.md](../distribution-and-update.md), [runtime-and-ipc.md](../runtime-and-ipc.md) §9

## MODIFIED

- 新版 CLI 增加 `--self-test [--probe-vault <dir>]`，聚合版本、更新通道、分发能力、可用时的 UI 能力与可选仓库初始化结果。
- 更新器优先以一次子进程调用完成离线验证。命令成功后的任何字段或初始化产物不匹配均立即失败；仅命令不可用或非零退出时执行旧版独立探针回退。
- `--version`、`--update-capabilities`、`--distribution-capabilities` 与 `--verify-ui` 保持既有输出契约。

## Verification Scenarios

- 新 CLI 的探针初始化指定目录并输出符合 schema 的 JSON，且目录包含 `.qbase`。
- 更新器针对支持自检的 staged CLI 只派生一次 node，验证收据写入并成功完成更新。
- 自检以零退出码返回错误版本、错误 UI 能力或缺失初始化产物时，更新立即失败且不走旧探针回退。
- 旧 CLI 拒绝 `--self-test` 时清理探针状态并通过既有独立探针完成验证。
