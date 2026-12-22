# Delta: AI Connector 续聊/空白新建对齐与外部应用私有行为契约

- **Status**: Active
- **Target Spec**: [../runtime-and-ipc.md](../runtime-and-ipc.md)（§4.2、§8.1、§8.2、§8.3）

## ADDED

1. **Codex Desktop 只读续聊与空白新建对齐（`packages/runtime-node/src/connectors/codex.ts`）**：
   - 新增 `findLatestCodexStateDbPath` 与 `findLatestCodexThreadForVault`：遵循 `CODEX_HOME`（默认 `~/.codex/`，或显式注入的 `codexHomeDir`），扫描严格匹配 `/^state_(\d+)\.sqlite$/` 的普通非软链文件取版本号 `N` 最大者（校验 `rejectLinks` + `lstat`、主库 ≤ 256 MiB，且前置拒绝软链/非普通 `-wal` / `-shm` 边车）；经 Node 24 内置 `node:sqlite` `{ readOnly: true }` 查询 `threads` 表中 `archived = 0` 的最近 200 条记录（无应用层写入，WAL 模式下 SQLite 仍可能打开或创建 `-wal`/`-shm` 边车，不可写或锁库时优雅降级返回 `null`；满 200 条时以精确 `cwd = ? LIMIT 10` 跳过脏 ID 兜底；逐字符精确匹配快速返回，其余在 50 次 `lstat` 预算内按 `dev`/`ino` 同身份判定，`ino === 0n` 时回退规范 `realpath` 比较），合法 `threadId` 须匹配 `/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/`。
   - 新增 `buildCodexOpenUri`、`assertValidCodexUri` 与 `launchCodexUri`：
     - `mode === "new"` → `codex://new?path=<vaultRoot>`（空白新建，不塞默认文案）；
     - `mode === "default"` 且命中 `threadId` → `codex://threads/<threadId>`（续聊最近一条未归档对话）；
     - `mode === "default"` 且无历史对话 → `codex://new?path=<vaultRoot>&prompt=<starter>`（超 4096 字符自动降级省略 `prompt`）；
     - `assertValidCodexUri` 经 `new URL(uri)` 强制 ≤ 4096 字符、禁控制字符/双引号/`#` fragment/凭据/端口/未知或重复键、仅允许 `codex://threads/<validId>` 或带唯一非空 `path` 的 `codex://new?...`；
     - macOS 经 `/usr/bin/open -a <verifiedBundle> <uri>` 精确绑定已验 `com.openai.codex` 应用防劫持。
   - `codexConnector.openVault` 在核验 bundle 及非 `/Applications/` 离线 `codesign -dv` 后执行查库与构造 URI，紧邻启动前同时复验 `reverifyVaultDirectory` 与应用本体（`inspectMacOsAppBundle` + 非 `/Applications/` 离线 `codesign -dv`）消除异步查库期间的目录与应用 TOCTOU 窗口；若最终 URI 仍超过 4096 字符上限，安全回退现有 `launchCodexApp`（内置 CLI `codex app -- <vaultRoot>` 或 `open -a <verifiedBundle> <vaultRoot>`）。
   - `probeCodexDetailed` 在 `canOpenVault` 为真时增量返回 `supportsNewChat: true`，保持 `capabilities` 枚举不变以兼容旧客户端。

2. **外部应用私有行为依赖与降级契约（`docs/spec/runtime-and-ipc.md` §8.3）**：
   - 沉淀 Obsidian、Codex Desktop（`26.1215.61830` build `46709`）与 WorkBuddy Desktop（`5.13.2`）于 2026-12-22 实机核验的私有本地文件/SQLite 字段、私有 URL Scheme 参数、失效信号、自动降级路径与代码隔离位置。

## MODIFIED

1. **WorkBuddy 新建对话消除技能芯片前导空格与查库后本体复验（`packages/runtime-node/src/connectors/workbuddy.ts`）**：
   - 根因与修复：传空文本块 `[{"type":"text","text":""}]` + `skills=qbase-vault` 时，WorkBuddy `5.13.2` 会先 `prepare-input` 写入空文本块再异步 `insert-blocks` 插入技能芯片，在两块之间补出一个前导空格；现改为在 `mode === "new"` 且只读探测本地 `qbase-vault` Skill 已安装或外部软链时，直接在 `promptContentBlocks` 传入 `resource_link` 技能块（`[{"type":"resource_link","uri":"skill://qbase-vault","name":"qbase-vault","_meta":{"displayAsPhrase":true,"displayText":"qbase-vault","type":"skill","mentionType":"skill","icon":"skill"}}]`）且不再重复传 `skills=qbase-vault`，消除前导空格（超 4096 字符时降级为空文本块）；未安装或探测异常时传入空文本块 `[{"type":"text","text":""}]` 且不附 `skills=qbase-vault`；
   - `mode === "default"` 命中历史会话继续走 `workbuddy://chat/<sessionId>`，首次打开无历史会话保留 `WORKBUDDY_STARTER_PROMPT`（仅已装 Skill 时附加 `&skills=qbase-vault`），超过 4096 字符按上述新建逻辑降级；
   - 遵循 `WORKBUDDY_HOME` 环境变量、满 200 条精确 `cwd` 兜底改为 `LIMIT 10` 跳过脏 ID、收紧 `assertValidWorkBuddyUri`（`new URL` 禁 `#`/重复键/未知键/空必填项），并在查库后紧邻拉起前对称复验应用本体（macOS bundle + 非 `/Applications/` 签名，Windows 可执行文件）。
2. **`POST /v1/vaults/:vk/open` 与 `parseVaultOpenArgs`（`packages/runtime-node/src/vault-summary.ts` / `loopback-http.ts`）**：
   - 放开 `codex` 与 `workbuddy` 均可携带 `mode?: "default" | "new"`；`folder` 与 `obsidian` 仍严格拒绝 `mode` 返回 `400 BAD_REQUEST`。
3. **Preview Mock 对齐（`packages/ui/preview/mocks/mock-client.ts`）**：
   - macOS Codex mock connector 同步声明 `supportsNewChat: true`，并允许 `codex` 携带 `mode`。

## Non-Goals

- 不修改 `@qbase/core` 的 `ExternalAppConnectorCapability` 枚举值，不破坏老版客户端解码器。
- 不向外部 AI 应用自动发送消息，不对 `~/.codex/state_<N>.sqlite` 或 `~/.workbuddy/workbuddy.db` 执行任何写入操作。
- 不向前端 DTO 或页面暴露 Codex `threadId` 或 WorkBuddy `sessionId`。

## Verification Scenarios

1. **WorkBuddy 空白新建、技能芯片与超长降级（`packages/runtime-node/src/connectors.test.ts`）**：
   - 验证已装 Skill 时 `mode: "new"` 生成 `resource_link` 技能块 `promptContentBlocks` 且不含 `&skills=` 与 `&prompt=`；未装 Skill 时回退空文本块且不含 `&skills=`；超 4096 字符时技能块与首次默认 URI 均自动降级；`mode: "default"` 命中历史仍走 `workbuddy://chat/<id>`。
2. **Codex 只读 SQLite、防劫持与 TOCTOU 收口（`packages/runtime-node/src/connectors.test.ts`）**：
   - 多版本 `state_<N>.sqlite` 取最大 `N`（含 `state_10.sqlite > state_2.sqlite` 数值比较）、拒绝软链主库与软链 `-wal`/`-shm` 边车、`archived = 1` 过滤、严格 `updated_at DESC` 优先、`dev`/`ino` 同身份匹配、超长降级省略 `prompt` 与超 4096 回退 `launchCodexApp`、查库期间替换目录触发 `reverifyVaultDirectory` TOCTOU 拒绝且启动器调用为 0。
3. **HTTP 路由白名单与向后兼容（`packages/runtime-node/src/connectors.test.ts`、`packages/ui/test/`）**：
   - `POST /v1/vaults/:vk/open` 对 `codex` / `workbuddy` 放行 `mode`，对 `folder` / `obsidian` 拒绝 `mode` 返 `400 BAD_REQUEST`；老版客户端解码器接受带 `supportsNewChat: true` 的 Codex connector 响应。
4. **Spec 洁净与站点同步（`spec-hygiene.test.ts`）**：
   - `node scripts/sync-site.mjs` 同步 `site/spec/` 与 `site/manifest.json`，单行 ≤ 600 字符、零内部代号且相对链接全部有效。
