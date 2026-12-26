# Git 子进程预算与刷新节制

- **Status**: Implemented; pending review
- **Target Spec**: [runtime-and-ipc.md](../runtime-and-ipc.md)（§9）、[ui-principles.md](../ui-principles.md)（§3）

## MODIFIED

- Git config 仍由 Git 原生命令校验，按精确字节哈希缓存已通过白名单校验的配置；只读 DAG 按当前 commit SHA 复用，且每次查缓存前重做仓库安全检查。
- Summary、快照历史及 bare mirror 统计在 HEAD 未变时复用结果；无法安全解析 ref 时回退 Git 命令。
- 首次 SSE ready 保持后台全量对账以覆盖 bootstrap 到建连的变更窗口；后端 DAG 缓存使 HEAD 未变时该轮至多派生一次 git status。窗口 focus 全量刷新在四秒冷却窗内合并。
- 卸载服务 UI 测试在点击前等待按钮可用，消除状态提交竞态。

## Verification Scenarios

1. 同一 HEAD 重复读取 summary、status、history 与 mirror 后，缓存只读结果，且 config 缓存命中不再派生 `git config`。
2. config 改为包含白名单外键或 include 时即时拒绝；HEAD 前进后缓存不再命中旧 DAG 结果。
3. packed refs 与 unborn HEAD 均能正确解析或安全回退。
4. 首次 ready 执行后台对账；focus 冷却期合并刷新，冷却后恢复刷新。
5. 卸载按钮进入可用状态后才触发确认弹窗。
