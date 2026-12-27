# 不可变共享运行时

- Status: Implemented
- Target Spec: `distribution-and-update.md`、`runtime-and-ipc.md`

## ADDED

- managed root 支持按 SHA-256 命名的 `runtime/node.<sha>` 与 `runtime/git.<sha>` 不可变共享运行时。安装器原子落地并复用已核验组件；回收时按活动、回滚及运行中 release 的引用保留运行时。
- 新版通过 `shared_runtime_v1` 能力协商使用瘦身 release 与共享运行时启动器。旧版仍读写内嵌布局，升级、降级和回滚均兼容两种布局。
- Windows 共享入口由短 `bin/qbase.cmd` 尾调用每版不可变的 `release.<id>/run.cmd`，避免 `cmd.exe` 重读变长启动器时使用旧长度偏移。
- 旧内嵌受管布局兼容隔离在可删除适配器 `legacy-embedded-runtime-compat.ts` / `legacy_embedded_runtime.rs`；Windows Portable 内嵌布局永久保留。
- 设置窗卸载只接受逐文件白名单核验的共享运行时目录，不递归清理未知内容。

## MODIFIED

- PR 3a 包含 `uninstall.cjs` 与 `install.{sh,ps1}` 的卸载 Node 查找和共享运行时校验；PR 3b 补齐官网 `install.sh` / `install.ps1` 首次安装的 `shared_runtime_v1` 双布局适配、共享运行时瘦身落地、启动器校验与无入口 runtime 残留守卫，并覆盖纯共享布局卸载回归。未声明共享能力的旧版继续使用原内嵌布局。

## Verification Scenarios

- 相同运行时哈希在多次更新间复用，换哈希后保留活动/回滚引用并回收无引用目录。
- 新旧客户端升级、降级及崩溃恢复均能启动；卸载遇未知文件或软链时拒绝操作。
