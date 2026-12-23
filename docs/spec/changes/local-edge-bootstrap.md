# 本地服务首屏预注

Status: Verified & reconciled

Target Spec: runtime-and-ipc.md、desktop-shell.md、capability-and-compatibility.md

## ADDED
主窗口可在健康检查后凭会话读取首屏数据。桌面提示仅指导模块预载。

## MODIFIED
查询缓存复用已有键。可选读取独立降级，升级拒绝仍终止启动。

## REMOVED
无。匿名响应、旧客户端和逐项接口保持兼容。

## Verification Scenarios
- 空列表返回引导，指定就绪仓库返回经身份校验的四项数据。
- 匿名请求无法读取聚合数据，低修订请求被网关拒绝。
- 主窗口按提示预载，设置窗口及旧授权不携带提示。
- 旧服务、未知版本及临时失败回退，升级拒绝进入升级页。
