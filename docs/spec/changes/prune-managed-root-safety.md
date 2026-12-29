# Delta: 受管根安全裁剪

- **Status**: Implemented
- **Target Spec**: `docs/spec/distribution-and-update.md` §8.2

## Scope

收紧自更新后的旧 release、共享运行时和缓存裁剪，避免用户数据目录重叠或未知载荷被递归删除。

## Non-goals

- 不改变受管目录布局、更新事务状态机或显式卸载流程。
- 不改变标准 Linux 与 Windows 数据目录位于受管根父目录的默认布局。

## ADDED

1. 裁剪前严格解析数据目录与目标路径，拒绝数据目录等于或位于待删 release、`runtime/` 或 `cache/` 内部的情况；路径异常或可疑链接时跳过裁剪。
2. 递归核对 release 收据、可选 v2 收据、安装元数据、UI 清单与全部载荷；只接受已知平台文件及明确的 Unix Git 辅助软链。
3. 未知或不完整 release 保留，并阻断共享运行时和缓存裁剪；删除时复核每项身份并逐项移除，跳过原因写入脱敏诊断日志。

## MODIFIED

受管根回收只删除经目录身份、数据目录边界和递归载荷校验的项目。共享运行时与暂存目录采用同一递归白名单校验。

## REMOVED

无。

## Verification Scenarios

1. 标准 Linux 与 Windows 数据目录位于受管根父目录时，合法旧 release、Windows `previous.cmd`、Unix Git 辅助软链和共享运行时可正常裁剪。
2. 无收据 release、未知嵌套文件与未知运行时载荷均保留；可疑 release 会阻断共享运行时及缓存裁剪。
3. `QBASE_DATA_HOME` 落在 release、共享运行时或缓存内部时，相关目录完整保留。
4. 删除前替换目录或子项身份时，删除按项停止且诊断不包含路径或载荷内容。
