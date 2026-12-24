# 快捷打开与助手接入状态

- Status: Implemented
- Target Spec: [运行时与 IPC](../runtime-and-ipc.md) §8.3、[界面原则](../ui-principles.md)

## ADDED

概览按助手能力提供原地安装、更新与复制操作。预览支持分享工具环境。

## MODIFIED

文件管理器优先选中库目录。WorkBuddy 区分续聊、首次引导和空白新对话。助手检测和 Skill 安装分别展示。保持现有 HTTP 字段与 Obsidian 关联流程。

## REMOVED

移除打开时的 Skill 探测、技能块注入及无助手时的禁用入口。

## Verification Scenarios

- 检查三平台目录参数及 Windows 根目录、逗号路径回退。
- 检查 WorkBuddy 续聊、首次、超长和显式新建 URI。
- 检查桌面助手已接入、缺少 Skill、待更新、仅命令行工具、无助手和 Obsidian 三态。五种预览环境均可从链接恢复。

## MODIFIED — 首次建库与 Antigravity

零库欢迎页在建库完成后并行预取库列表、概览模块和查询，模块与查询最多预取 1800 毫秒。超时后若列表仍未返回新库，继续显示进入提示，直至列表包含新库或读取失败。Antigravity 按桌面与 CLI 两个目录汇总为单个客户端，各自保存收据。保留显式目录覆盖和链接拒绝策略。

## Verification Scenarios

- 慢速预览从欢迎页经居中加载进入含起步清单的概览，预取超时后不重现欢迎表单，读取列表失败时显示错误。
- 验证单目录、双目录、部分安装、摘要不一致、覆盖目录、链接拒绝和按收据卸载。
