# Delta: 非技术用户表达契约、沙箱权限引导与 Skill 更新提示联动

- **Status**: Proposed & implemented (pending PR review)
- **Target Spec**: `docs/spec/protocol-v0.md` (§8, §9)

> 规范去向：原 `protocol-v0.md` §8 已按主体拆分，本变更涉及更新检查与 Skill 提示的现行权威规范见 [../distribution-and-update.md](../distribution-and-update.md)（§9 表达契约仍保留在 [../protocol-v0.md](../protocol-v0.md)）。

## ADDED

1. **`protocol-v0.md` §9 面向非技术用户的表达契约（预制）**：
   - 明确**双层受众定义**：开发者 / 技术用户（可直接操作目录、CLI 与协议，保留高 DIY 上限）与专业非技术用户（运营、产品、研究、写作者等，不应被迫理解终端、Git、沙箱或 `~/` 路径符号）。底层工程原语保持精准，所有面向用户的交互面（Onboarding、Skill 回复、Desktop UI、报错提示）统一走白话层。
   - 建立**「工程原语 ↔ 日常白话」双层术语映射表**（覆盖 `vault` / `~/my-qbase`、`snapshot save` / commit hash、`assets/blobs/` / `asset ingest`、`Binary Guard`、`daemon`、sandbox 拦截与 `Obsidian`），作为后续全产品易懂术语体系的种子。
   - 确立**三条跨面交互护栏**：权限前置不甩终端、首轮闭环必交接日常用法与绑定项目目录、渐进披露（默认只暴露 1–2 个当下可感知动作）。
2. **`docs/onboarding.md` 与 `skills/qbase-vault/SKILL.md` 交互引导升级**：
   - Onboarding 新增「前置 · 权限与沙箱引导」，在桌面 / 编码客户端拦截联网或仓库外写入时先用人话说明原因并引导在界面放开权限，不直接甩出大段终端命令；去黑话化目录选择与 Obsidian 说明；补全第 5 步「跑通之后怎么日常用」四点交接。
   - Skill §4 补充「沙箱与权限拦截处理」硬约定（严禁静默加 `--skip-backup` 绕过本机备份或只丢报错日志，放开权限后自动补跑 `qbase backup sync` 或原命令）及面向非技术用户的自然语言汇报口径。

## MODIFIED

1. **`qbase update check` 输出与 `checkUpdates()` 返回结构（`protocol-v0.md` §8）**：
   - `checkUpdates()` 返回的 report 显式包含 `outdatedSkills: string[]`（与已有字段完全兼容，不破坏现有消费方）。
   - `qbase update check` 人类可读输出末尾，当 `result.outdatedSkills.length > 0` 时，与 `qbase update` 保持一致，打印：`Skill updates available for: <clients>. Run \`qbase skill install --target <name>\` to sync.`
2. **`skills/qbase-vault/SKILL.md` §6 持续更新闭环**：
   - 明确即使 CLI 已是最新（`Already up to date`），也必须核对 `outdatedSkills` / `skill:*` 状态并主动帮用户同步 `qbase skill install --target <name>`（尊重本地改动不强行覆盖），升级后提醒新开会话生效，并复用沙箱权限引导处理仓库外写入拦截。

## REMOVED

无。不改变底层协议目录结构、CLI 既有退出码或 JSON 已有字段语义。

## Verification Scenarios

1. **单元测试证伪 `checkUpdates()`**：存在已过期的已安装客户端 Skill 时，`checkUpdates()` 返回的 report 中 `outdatedSkills` 包含对应客户端名；全部为最新时 `outdatedSkills` 为空数组 `[]`。
2. **CLI 集成测试证伪 `qbase update check`（文本与 `--json`）**：
   - 当客户端 Skill 过期且 CLI 已是最新（或有更新）时，`qbase update check` 文本输出末尾包含 `Skill updates available for: <clients>. Run \`qbase skill install --target <name>\` to sync.`；`qbase update check --json` 输出的 JSON 包含 `outdatedSkills` 数组。
   - 当客户端 Skill 均为最新时，`qbase update check` 文本输出不包含该提示行，`--json` 中 `outdatedSkills` 为 `[]`。
3. **站点单源同步与全量校验**：运行 `pnpm site:sync` 与 `pnpm verify`（构建、类型检查、`@qbase/core` 零依赖边界与全部测试）均通过且无站点漂移。
