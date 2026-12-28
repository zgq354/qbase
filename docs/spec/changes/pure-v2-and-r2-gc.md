# Pure v2 发布与 R2 回收

- **Status**: Implemented
- **Target Spec**: `distribution-and-update.md` §3–4

## ADDED

- `scripts/release/gc-r2.mjs` 使用可达性规划 R2 回收；默认 dry-run，apply 前复读活跃 v2 channel 指针。
- 对象至少达到配置的最小年龄才可删除；缺失或非法的 `last_modified` 一律保留。

## MODIFIED

- 发布器只写 `channels/v2/<channel>.json`、`channels/history/<channel>/<plan_id>.json` 与 `blobs/`；退役平铺 v1 channel 和 `objects/` 双写。历史 dual-manifest 计划仍读取其 `v2`。
- `installers/<channel>/...` 同版本路径已有不同字节时拒绝覆盖。

## REMOVED

- 发布器不再读写平铺 `channels/<channel>.json` 或 `objects/`。

## Non-goals

- 不改客户端清单消费协议、安装器行为或 R2 bucket / CDN 配置。
- 不自动运行 GC；远端删除仅由手动 workflow 的明确 apply 输入触发。

## Verification Scenarios

- 发布与回滚只创建 v2 channel、history 和 `blobs/` 对象；旧 dual-manifest history 可读取，生成的新计划不含 `v1`。
- 同一安装器路径接受相同字节，拒绝不同字节；GC 保留 active 与保留历史引用对象，且保护 grace window 内及时间缺失/非法对象。
- GC apply 在任一活跃 channel 的 `release_plan_id` 变化时停止删除；dry-run 不删除对象。
- 空 store 可先初始化 publisher；生成组件后通过 `files` 提交并完成 v2 channel 指针更新。
