# 本地备份清单

- Status: Implemented
- Target Spec: [仓库协议](../protocol-v0.md)

## ADDED

备份目标根目录新增 `backup-manifest.json`，记录格式、库身份、布局、时间、提交和 CLI 版本。缺少清单的旧备份可继续同步。

## MODIFIED

写镜像前检查清单，拒绝链接、非普通文件、超过 64 KiB、无效 JSON、未知版本及库身份冲突。同步完成后通过同目录临时文件原子替换。统计优先取清单时间。

## REMOVED

无。保留旧镜像结构与恢复方式，不改变备份调度。

## Verification Scenarios

- 首次及重复同步检查字段、原子替换和临时文件清理，旧目标补写清单。
- 新版清单、异库、损坏或链接清单不得触发 Git 推送与素材写入。
- 限制扫描条数时仍返回清单时间。
