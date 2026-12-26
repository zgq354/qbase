# 应用接入的按需 Skill 远端校验

- Status: Implemented
- Target Spec: [本地运行态与 HTTP](../runtime-and-ipc.md)、[能力协商与跨版本兼容](../capability-and-compatibility.md)

## ADDED

新增仅 UI 使用的 HTTP 能力 `integrations.skill_update_check`，随认证 `GET /v1/health` 的 `capabilities[]` 声明。仅显式 `GET /v1/integrations/status?checkSkillUpdates=1|true` 才访问站点 `manifest.json`，校验 `schema_version`、`skill.name`、`skill.url` 与 `skill.sha256` 后返回远端参考。

成功响应增量提供可选字段 `skillUpdateCheck: { checkedAt, latestVersion: string | null, latestSha256 }`。旧解码器忽略未知字段，字段缺失时按不支持处理。

## MODIFIED

应用接入探测改以远端参考为期望值：`{ version, sha256 }` 同时参与 `outdated` 判定，版本号相同但内容摘要不同记为待更新。远端参考在本地服务进程生命周期内保留，供后续零网络读取继续比对，不因时间流逝回退到随二进制发布的内置副本，校验失败保留上次成功值。安装或卸载 Skill 后的刷新沿用同一参考，刚更新的客户端立即显示为最新。

其他查询值返回 `400 BAD_REQUEST`。远端校验失败返回 `500 EXEC_FAILED` 与简短说明，不改变已保留的参考，默认只读路径与离线首屏保持零网络。

界面在卡片头部提供「检查更新」，仅在健康响应声明该能力时联网；能力缺失或返回 `BAD_REQUEST` 时提示当前本地服务版本暂不支持，不视为检查失败。版本行不再重复同一版本，同版本内容漂移显示为「发现内容更新」。

## REMOVED

无。保留 `clients`、`codexApp`、`obsidian` 与可选 `connectors` 的既有语义，旧服务不声明能力时隐藏联网入口。

## Verification Scenarios

- 默认 `GET /v1/integrations/status` 零网络；仅显式校验产生一次远端请求，失败返回结构化错误且后续只读仍正常。
- 版本号相同而摘要不同时客户端标记 `outdated`；更新一个客户端后该客户端为最新，未更新的仍待更新。
- 远端参考跨天保留，后续只读仍按远端内容比对，不退回内置副本。
- 健康响应声明 `integrations.skill_update_check`；Rust 能力投影零字节变化。旧服务缺少该能力或对未知查询返回 `400` 时展示「暂不支持检查」提示并保留本地客户端列表。
- 预览可完成检查、发现更新与就地更新的完整往返；`pnpm verify`、`pnpm spec:check` 与静态 UI 体积门禁通过。
