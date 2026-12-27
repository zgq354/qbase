# Delta: 活跃期统一更新感知与自动检查偏好

- **Status**: Implemented
- **Target Spec**: `docs/spec/distribution-and-update.md`、`docs/spec/runtime-and-ipc.md`

## Scope

统一本地服务与桌面端的被动更新检查，增加用户可控的自动检查偏好，并保持旧 Daemon 与旧 preferences 文件兼容。

## Non-goals

- 不调整手动更新流程、更新器事务或桌面壳能力。
- 不在空置期间运行后台定时器。
- 不修改 `packages/shell-tauri/`。

## ADDED

1. 新增 HTTP 能力 `update.passive_check` 与精确 `GET /v1/update/check?mode=passive`。
2. 活跃期检查使用 Daemon 内存 2 小时成功缓存、15 分钟失败退避和单一在途请求；手动检查绕过缓存与退避。
3. `UserPreferences.autoCheckUpdates` 默认开启并持久化于 `<DATA_HOME>/preferences.json`。主窗把 Core 与 GUI 更新统一呈现为「有新版本可用 · 前往更新」，设置页提供自动检查开关。
4. 桌面壳 bootstrap 读取同一偏好；关闭后不主动拉取 GUI 清单并清除缓存提示。

## MODIFIED

1. 偏好读写和 SSE 跨窗同步覆盖 `autoCheckUpdates`；旧文件或旧 Daemon 缺字段时默认为 `true`，无效字段单独修复。
2. 被动检查不刷新浏览器会话空闲 TTL；关闭自动检查时本地服务与桌面壳均不产生远端请求，离线错误静默返回。
3. 主窗打开、获焦或恢复可见时才触发被动检查，并跳转到设置页 `#settings-about`。

## REMOVED

无。

## Verification Scenarios

1. 检查 2 小时内缓存命中、过期重拉、失败 15 分钟退避、禁用零外联、手动强制刷新及并发去重。
2. 验证被动检查不延长浏览器会话 TTL，且未知 query 返回 400。
3. 验证旧偏好字段缺失与错误类型修复为 `true`，非布尔 patch 被拒绝。
4. 验证 Core-only、GUI-only 与自动检查关闭时主窗提示行为，以及偏好设置跨窗同步。
5. 运行 `pnpm verify`、`pnpm site:sync && pnpm site:sync --check`，并确认 `packages/shell-tauri/` 无 diff。
