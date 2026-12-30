# Delta: 分发计划中的可选 Skill 引用

- **Status**: Draft
- **Target Spec**: [多通道分发与更新](../distribution-and-update.md) §3

## ADDED

`channels/v2/<channel>.json` 的 `components.skill` 为全平台共享的可选对象。无包时省略，拒绝数组与 `null`。

| 字段 | 校验规则 |
| --- | --- |
| `name`、`protocol`、`format` | 分别固定为 `qbase-vault`、`qbase/v0`、`tar.gz` |
| `skill_version`、`min_cli_version` | 均使用目标通道的严格 SemVer。stable 仅三段数字，beta 和 canary 分别追加 `-beta.N`、`-canary.N`。N 为正整数，各段禁止多余前导零和构建元数据 |
| `sha256`、`manifest_sha256`、`entry_sha256` | 分别对应压缩包、包内 `skill-manifest.json`、注入版本后的 `SKILL.md` 原始字节，各为 64 位小写十六进制 |
| `path` | 严格等于 `blobs/skill/<aa>/<sha256>.tar.gz`，aa 取归档摘要前两位 |
| `size` | 归档字节数，正整数且不超过 2 MiB |
| `summary`（可选） | 非空白单行文本，最多 280 个 Unicode 码点，禁止控制字符及孤立代理项 |
| `requires_capabilities`（预留可选） | 标识符数组，各段以小写字母开头，后接小写字母、数字或下划线，段间用点分隔 |

## MODIFIED

发布器加载历史与活跃计划时校验引用，核实归档存在、大小和 SHA-256 一致，并核对活跃指针与历史清单。每次提交写入新的不可变历史计划，回读验证后切换并回读通道指针。

| 操作 | Skill 来源 | 其他内容 |
| --- | --- | --- |
| CLI 或 UI 发布（含暂存 UI） | 活跃计划 | 按原流程更新 |
| GUI、安装包或 Git 发布 | 活跃计划 | 更新目标平台组件 |
| 独立发布 Skill | 校验通过的新包 | 保留活跃计划的 version、ui、platforms、release_notes，跳过 UI 打包 |
| 整体回滚 | 指定历史计划，无引用时移除 | 恢复该历史版本及组件，沿用原有旧格式迁移规则 |
| 独立回滚 Skill | 指定历史计划，缺少引用则拒绝 | 与独立发布 Skill 相同 |

R2 GC 保护全部活跃计划、全部 beta 和 stable 历史及保留窗口内的 canary 历史引用。跨通道共享或回滚重新引用的归档只要仍可达就保留。发现非法 Skill 引用立即中止，不生成删除计划。

## REMOVED

无。保留无 Skill 清单兼容性。后续另行定义打包、最低版本比较、官网快照、安装与更新、发布工作流。本次不启用自动发布，不修改顶层规范。

## Verification Scenarios

1. 分别执行各常规发布，回读指针确认引用不变。整体回滚到含不同引用和无引用的历史，核对目标状态。
2. 在 UI 构建产物不可用时独立发布和回滚，验证其他组件、版本与说明不变。
3. 归档缺失、长度或摘要错误时加载失败，指针保持原值。
4. 对超过 24 小时的归档运行 GC 规划，只有失去所有保护引用的归档可删除。向活跃或历史计划注入非法引用，规划必须失败。
