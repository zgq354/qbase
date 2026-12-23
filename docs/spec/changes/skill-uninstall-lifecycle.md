# 卸载 qbase-vault Skill

Status: Proposed

Target Spec: runtime-and-ipc.md

## ADDED
CLI 支持卸载指定客户端或目录中的 Skill。应用接入仅对已安装且无软链的客户端提供卸载操作。

连接器通过可选布尔字段 `supportsUninstallSkill?: boolean` 声明卸载支持，仅在已安装且无软链时返回 `true`。

## MODIFIED
安装和卸载后均刷新应用接入与托盘状态。

## REMOVED
无。保留旧客户端兼容性，不提供远程强制卸载。

## Verification Scenarios
- 状态查询和安装响应的 `capabilities` 仅包含旧版 v1 支持的四种值。旧客户端忽略新字段，新客户端在字段缺失时隐藏卸载按钮。
- 正常卸载清理安装凭据，保留同目录其他文件，重复运行安全。
- 缺少凭据或内容改变返回冲突，只有 CLI 可显式强制卸载。软链始终拒绝。
- 只读会话不能卸载，预览可往返安装和卸载。
