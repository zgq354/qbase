# Antigravity 统一共享 Skill 目录

- Status: Implemented
- Target Spec: [本地运行态与 HTTP](../runtime-and-ipc.md)（§8.2）

## ADDED

`agy` 条目覆盖独立 Antigravity App 2.0、Gemini.app 内嵌的 Antigravity、Antigravity IDE 与 Antigravity CLI，主共享目录为官方路径 `~/.gemini/config`，四类界面共用一份 `skills/qbase-vault`。

`~/.gemini/antigravity`、`~/.gemini/antigravity-cli` 与 `~/.gemini/antigravity-ide` 降级为历史目录，仅用于探测既有安装并在升级时同步已有副本。

## MODIFIED

探测、安装、更新检查与卸载统一按同一套目录角色判定：任一候选目录存在即检出；主目录或任一历史目录存在合法 `skills/qbase-vault/SKILL.md` 即记为已装；主目录缺少副本或任一已装副本摘要不符时标记 `outdated`，未装过副本的历史目录不参与判定，避免空旧目录误报过期。

安装与更新始终写入主目录（不存在时安全创建），历史目录仅在其已存在 `skills/qbase-vault`（含软链，按 `lstat` 判定）时一并同步。卸载覆盖主目录与全部已装历史副本，先校验所有目标的软链与收据摘要，再逐项移除。`AGY_HOME` 覆盖语义保持不变，覆盖时只使用该目录。`detectInstalledSkills` 与 `qbase-vault` 共享目录 `~/.agents/skills` 的识别口径随 `antigravityHomes()` 同步。

## REMOVED

无。保留 `AGY_HOME` 覆盖、`--target agy` 显式安装与 `--dir` 显式目录语义，旧客户端字段与能力声明不变。

## Verification Scenarios

- 仅存在 `~/.gemini/config`、仅存在任一历史目录、全部缺失与设置 `AGY_HOME` 六种形态下，检出状态与安装目标符合上述角色定义，`AGY_HOME` 覆盖时其余目录不被读写。
- 主目录已装且为最新、历史目录存在但从未装过副本时，探测与更新检查均判为最新（`current`），重复安装不会在旧目录生成副本。
- 仅在历史目录安装时探测为已装但 `outdated`，更新检查为 `different` 并列入待更新；执行安装后主目录写入并同步更新已装历史副本，卸载前校验全部收据后一并清理。
- 主目录或任一历史目录、`skills`、`qbase-vault` 或 `SKILL.md` 含软链时按 `linked_external` 处理，写入与卸载均被拒绝且不触碰既有副本。
- 不可访问的候选路径只把 `agy` 单项标记为 `unavailable`，不影响其他客户端探测与更新检查。
