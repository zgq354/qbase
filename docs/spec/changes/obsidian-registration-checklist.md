# 建仓后的起步清单与 Obsidian 登记

- Status: Proposed
- Target Spec: [本地运行态](../runtime-and-ipc.md)、[能力协商](../capability-and-compatibility.md)

## ADDED

新增仅 UI 使用的 HTTP 能力 `obsidian.register`。仅显式读写会话 POST 可登记当前严格核验的知识库。已有登记可直接打开。写入前确认 Obsidian 未运行，保留原配置并在同目录原子替换。禁止结束进程、接收客户端路径或向 UI 返回内部 ID 和配置路径。

## MODIFIED

创建、接入后统一展示起步清单。按检测能力提供桌面直开、安装 Skill、复制目录和首句或接入指引。Obsidian 未登记时提供快捷操作和手动路径。旧服务回退手动操作。桌面壳、仓库格式及 IPC 命令保持不变。

## Verification Scenarios

- 只读、登记失效、非法参数、链接、损坏或过大配置均不得写入。运行中保持原文件，关闭后可重试，重复登记不新增条目。
- 新旧服务分别展示快捷登记和手动操作。四种助手环境各有对应动作，按库保存进度，关闭、取消跟踪或第二个版本后退出引导。
- 预览从空仓建仓并完成两步，重置清除引导状态。生成前后 Rust 能力文件字节一致。
