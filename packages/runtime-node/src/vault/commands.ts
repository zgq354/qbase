import { randomUUID } from "node:crypto";
import { checkDerived, pinnedRoot, rejectLinks } from "./pinned-root.js";
import { git, gitObjectsFingerprint, hasGitHead, hasHistoryShapingMetadata, validateGitRepository, resolveHeadCommit, registerGitCacheReset } from "./git.js";
import { mkdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  computeBlobRelativePath,
  computeRelativePath,
  normalizeExtension,
  resolveAssetHeadPath,
  serializeAssetIndexYaml,
  upsertAssetBySha256,
} from "@qbase/core/asset-model";
import { runPureCheck, type CheckReport } from "@qbase/core/check";
import { createDefaultConfig, serializeConfigYaml } from "@qbase/core/config";
import {
  extractLocalLinks,
  isManagedBinaryExtension,
  parseBlobLink,
  resolveRelativePosix,
  rewriteBrokenBlobLinks,
  type LinkRewrite,
} from "@qbase/core/markdown-links";
import {
  resolveDefaultBackupDir,
  runBackupAdd,
  runBackupSync,
  type BackupSyncTargetResult,
} from "./backup.js";
import { withVaultWriteLock } from "./vault-lock.js";
import {
  checkedMarkdownPath,
  findQbaseRoot,
  generateAssetId,
  generateVaultId,
  getBaseName,
  hashFileSha256,
  loadAssetIndex,
  loadConfig,
  QBASE_ASSETS_INDEX_REL,
  QBASE_ASSETS_SCHEMA_REL,
  QBASE_CONFIG_REL,
  saveAssetIndex,
  scanRepositoryFiles,
  toRepoRelativePath,
  writeReadOnlyBlob,
} from "./repo-fs.js";

const DEFAULT_ASSETS_SCHEMA = `module: assets
schema_version: 1
format: yaml
primary_key: assetId
sharding: none
description: 与根目录 assets/blobs/ 配对的内容寻址二进制素材账本
`;

const DEFAULT_AGENTS_MD = `# AGENTS.md

本目录是一个 **qbase** 仓库（Obsidian vault + Git 仓库 + Agent 共享工作区）。
协议配置与目录映射真源位于 \`.qbase/config.yaml\`。

> **Agent 入口约定**：进入本仓库后，**无论用户请求的是整理、记录还是「提交 / 保存 / 备份 / 查状态」**，都先加载 **\`qbase-vault\`** Agent Skill 配合操作；若当前环境尚未安装该 Skill，至少严格遵守下方硬规则。
>
> **快照与版本操作硬规则（严禁直接跑裸 git 提交）**：
> - **禁止直接运行 \`git add\`、\`git commit\`、\`git reset\` 或 \`git checkout -- <file>\`**（会绕过 \`qbase\` 自动本地备份同步与后续 Daemon 写锁）。
> - 凡「提交 / 保存 / 存快照 / 存个档 / 看改动 / 恢复旧版 / 备份」请求，一律改用 \`qbase\` CLI：
>   - \`qbase snapshot status\` — 查看未保存改动
>   - \`qbase snapshot save -m "<说明>"\` — 提交快照并自动增量同步本地备份目录
>   - \`qbase snapshot log\` / \`qbase snapshot restore <rev> <file>\` — 查历史或恢复单文件
>   - \`qbase backup list / add / sync\` — 查看、绑定或手动同步本地备份目录
> - **快照时机分层**：确定性一次性任务（记一条、整理图片、修断链、单次明确归档）完成后**直接无感执行 \`qbase snapshot save\`** 并在回复报快照号；多轮纯文档讨论或探索性修改不中途乱存，等讨论收敛或未保存文件积压较多（如 \`>= 5\` 个）时再提醒确认存快照。

## 目录地图

- \`raw/\` — 只读外部原件（严禁修改，仅可引用与摘录）。
- \`inbox/\` — 待消化捕获队列（由人主导筛选与分流）。
- \`daily/\` — 时间流日志与随手记录。
- \`projects/\` — 活跃有界行动载体（动手前先读对应项目的 \`README.md\` 与当前检查点）。
- \`domains/\` — 长期责任边界（密度升高时可包含子级 \`README.md\` 与 \`backlog.md\`）。
- \`wiki/\` — 跨项目、跨领域的稳定沉淀。
- \`works/\` — 纯人类作品与深度写作空间（默认只读，禁止代笔）。
- \`assets/blobs/\` — 默认只读的内容寻址二进制素材（不进 Git，统一走 \`qbase asset\` 管理）。

## 协作红线

1. 改动前先读 \`.qbase/config.yaml\` 与目标项目或领域入口。
2. 严禁修改 \`raw/\`、\`assets/blobs/\` 以及 \`.qbase/config.yaml\` 中声明的 \`human_only_paths\`。
3. 从 \`raw/\` 或外部材料提炼内容时，在 frontmatter 标注 \`sources:\` 溯源，并区分事实与推断。
4. 保持改动经 Git diff 可审查；修改权威计划、决策或规范前须交由人见证。
5. 对 \`.qbase/data/\` 与二进制素材的确定性操作优先调用 \`qbase\` CLI，不手工改写 hash 或账本。

## 我的自定义规则

本文件与仓内可选的 \`docs/\` 目录完全归你所有，**不会随 \`qbase\` 升级被覆盖**。默认方法论只是起点——你可以随时基于自己的习惯调整信息流、目录分工或写作模板：

- 简短的个人习惯与偏好，直接记在本节下方（优先级高于通用 \`qbase-vault\` Skill 的默认方法论）；
- 当个人流程、模板、SOP 或结构演进决策逐渐成体系时，按需新建 \`docs/\` 目录沉淀，并在此处留一行链接指针，保持 \`AGENTS.md\` 一屏可读。
`;

const DEFAULT_CLAUDE_MD = `请先阅读本目录下的 \`@AGENTS.md\` 获取仓库地图与协作红线。\n`;

const DEFAULT_GITIGNORE = `.qbase/local/
assets/blobs/
.obsidian/
.workbuddy/
.DS_Store
._*
Thumbs.db
Desktop.ini
`;

const ROLE_READMES: Record<string, string> = {
  raw: "# raw\n\n只读外部原件（文章、PDF、网页快照）。Agent 只读不改；提炼内容时通过 `sources:` 标注溯源。\n",
  inbox: "# inbox\n\n纯人类待消化捕获队列（快速固定、延后推理）。由人定期筛选分流或丢弃。\n",
  daily: "# daily\n\n时间流日志与日常捕获（如 `YYYY/MM/YYYY-MM-DD.md`）。仅作捕获层，不作长期组织主轴。\n",
  projects: "# projects\n\n有界行动载体（`projects/<slug>/README.md`），记录目标、状态、检查点与退出条件。\n",
  domains: "# domains\n\n长期责任边界（`domains/<slug>/README.md`）。仅在局部维护密度升高时按需递归展开。\n",
  wiki: "# wiki\n\n跨项目、跨领域的稳定沉淀与抽象。采用 LLM-Wiki 轻量约定：目录索引见 `index.md`，演进日志见 `log.md`。\n",
  works: "---\nauthoring: human-only\n---\n\n# works\n\n纯人类作品与深度写作空间。AI Agent 默认只读，不代笔改写。\n",
};

function createDefaultWikiIndex(today: string): string {
  return `---
title: wiki index
updated: ${today}
---

# wiki index

内容导向目录（LLM-Wiki 检索入口）。按主题或关注域列出 \`wiki/\` 下每页的相对链接与一句话摘要，作为 \`query\` 时的第一站。

维护节奏：每次 \`ingest\` 新来源、新增页面或 \`lint\` 修订后增量更新。

## 主题目录

- （尚未收录页面；新增 \`wiki/\` 页面后按主题分组挂链并补一句话摘要）
`;
}

function createDefaultWikiLog(today: string): string {
  return `---
title: wiki log
updated: ${today}
---

# wiki log

按时间序的 **append-only** 知识演进日志，记录 \`ingest\`（来源提炼入库）、\`query\`（高价值综合回答回流）与 \`lint\`（一致性巡检修订）三类事件。仅记知识演进，不替代 \`qbase snapshot log\` 或 \`daily/\`。

格式约定：

\`\`\`markdown
## [YYYY-MM-DD] <ingest | query | lint> | <主题或来源标题>
- 涉及页面：...
- 关键变更 / 产出：...
- 备注：...
\`\`\`

---

## [${today}] bootstrap | 初始化 wiki/index.md 与 wiki/log.md

- 涉及页面：\`wiki/index.md\`、\`wiki/log.md\`
- 关键变更 / 产出：建立 LLM-Wiki 索引与演进日志骨架
`;
}

async function writeIfMissing(filePath: string, content: string): Promise<boolean> {
  try {
    await writeFile(filePath, content, { encoding: "utf8", flag: "wx" });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") return false;
    throw err;
  }
}

export interface InitResult {
  root: string;
  createdFiles: string[];
  gitInitialized: boolean;
  initialCommit?: string;
  defaultBackupDir?: string;
  backups?: BackupSyncTargetResult[];
}

function createWelcomeReadme(name: string): string {
  return `# ${name}

欢迎来到你的本地知识库。这里的所有文档都是普通 Markdown 文件，你可以用 Obsidian 或任意编辑器自由读写，也可以直接交给 AI 助手协作整理。

## 推荐起步目录

- \`daily/\` — 日常随手记录与时间流日志
- \`projects/\` — 有明确目标与截止点的项目推进
- \`wiki/\` — 跨项目沉淀下来的稳定概念与参考资料
- \`assets/blobs/\` — 由 \`qbase\` 自动管理的只读图片与附件

> 你可以随时按自己的习惯增减目录，或直接在 \`AGENTS.md\` 的「我的自定义规则」中写下个人偏好。
`;
}

export async function runInit(
  targetDir: string,
  options?: {
    name?: string;
    skipGit?: boolean;
    skipBackup?: boolean;
    layout?: "full" | "standard" | "minimal";
  },
): Promise<InitResult> {
  const absRoot = resolve(targetDir);
  const protectedDerivedPaths = [
    ".qbase/local",
    ".qbase/local/write.lock.sqlite",
    ".qbase/local/write.lock.info.json",
    ".qbase/local/backup.yaml",
    ".qbase/local/device.yaml",
    ".qbase/data/assets/index.yaml",
    ".qbase/data/workspaces/index.yaml",
  ];
  await rejectLinks(absRoot);
  for (const rel of protectedDerivedPaths) {
    await checkDerived(absRoot, rel);
  }
  await mkdir(join(absRoot, ".qbase/local"), { recursive: true });
  return withVaultWriteLock(absRoot, { command: "init", cwd: absRoot }, async () => {
  await rejectLinks(absRoot);
  for (const rel of protectedDerivedPaths) {
    await checkDerived(absRoot, rel);
  }
  const name = options?.name ?? basename(absRoot);
  const layout = options?.layout ?? "full";
  const config = createDefaultConfig(name, generateVaultId());

  const standardRoleKeys = ["daily", "projects", "wiki"] as const;
  const roleKeysToCreate: Array<keyof typeof config.roles> =
    layout === "minimal"
      ? []
      : layout === "standard"
        ? [...standardRoleKeys]
        : (Object.keys(config.roles) as Array<keyof typeof config.roles>);

  const createdFiles: string[] = [];
  const dirs = [
    ".qbase/data/assets",
    ".qbase/plugins",
    ".qbase/skills",
    ".qbase/local",
    config.assets.blobsDir,
    ...roleKeysToCreate.map((k) => config.roles[k]),
  ];

  for (const dir of dirs) {
    await checkDerived(absRoot, dir);
    await mkdir(join(absRoot, dir), { recursive: true });
  }

  const filesToSeed: Array<[string, string]> = [
    [QBASE_CONFIG_REL, serializeConfigYaml(config)],
    [QBASE_ASSETS_SCHEMA_REL, DEFAULT_ASSETS_SCHEMA],
    [QBASE_ASSETS_INDEX_REL, serializeAssetIndexYaml({ assets: {} })],
    ["AGENTS.md", DEFAULT_AGENTS_MD],
    ["CLAUDE.md", DEFAULT_CLAUDE_MD],
    [".gitignore", DEFAULT_GITIGNORE],
  ];

  if (layout === "standard") {
    filesToSeed.push(["README.md", createWelcomeReadme(name)]);
  }

  for (const roleKey of roleKeysToCreate) {
    const readme = ROLE_READMES[roleKey];
    if (readme) {
      filesToSeed.push([`${config.roles[roleKey]}/README.md`, readme]);
    }
  }

  if (roleKeysToCreate.includes("wiki")) {
    const today = new Date().toISOString().slice(0, 10);
    filesToSeed.push([`${config.roles.wiki}/index.md`, createDefaultWikiIndex(today)]);
    filesToSeed.push([`${config.roles.wiki}/log.md`, createDefaultWikiLog(today)]);
  }

  for (const [relPath, content] of filesToSeed) {
    await checkDerived(absRoot, relPath);
    const wrote = await writeIfMissing(join(absRoot, relPath), content);
    if (wrote) createdFiles.push(relPath);
  }

  let gitInitialized = false;
  let initialCommit: string | undefined;
  if (!options?.skipGit) {
    await checkDerived(absRoot, ".git");
    try {
      await stat(join(absRoot, ".git"));
    } catch {
      await git(absRoot, ["init", "-b", "main"]);
      gitInitialized = true;
    }

    if (!(await hasGitHead(absRoot))) {
      const paths = filesToSeed.map(([path]) => path);
      const staged = new Set((await git(absRoot, ["ls-files", "-z", "--", ...paths])).stdout.split("\0"));
      const toStage = createdFiles.filter(path => !staged.has(path));
      if (!createdFiles.includes(QBASE_CONFIG_REL)) {
        // Retry after --skip-git. Recognize unchanged seeds without claiming user-authored
        // files at the same paths or replacing a user's pre-staged index entries.
        const existing = await loadConfig(absRoot);
        for (const [path, template] of filesToSeed) {
          if (createdFiles.includes(path) || staged.has(path)) continue;
          const file = join(absRoot, path);
          const info = await stat(file);
          if (!info.isFile() || info.size > BINARY_GUARD_MAX_BYTES) continue;
          const bytes = await readFile(file);
          let expected = template;
          if (path === QBASE_CONFIG_REL) expected = serializeConfigYaml(existing);
          if (path === "README.md") expected = createWelcomeReadme(existing.name);
          const date = /^updated: (\d{4}-\d{2}-\d{2})$/m.exec(bytes.toString())?.[1];
          if (date && path === "wiki/index.md") expected = createDefaultWikiIndex(date);
          if (date && path === "wiki/log.md") expected = createDefaultWikiLog(date);
          if (bytes.equals(Buffer.from(expected))) toStage.push(path);
        }
      }
      if (toStage.length > 0) {
        // Use an isolated temporary GIT_INDEX_FILE so pre-staged user files in an
        // unborn Git repository are never swept into the initial metadata commit.
        const tempIndex = join(absRoot, ".qbase/local", `init-index-${randomUUID()}.tmp`);
        const isolatedEnv = { GIT_INDEX_FILE: tempIndex };
        try {
          await git(absRoot, ["add", "-f", "--", ...toStage], isolatedEnv);
          await git(absRoot, ["rm", "-r", "--cached", "--ignore-unmatch", "--", ".qbase/local"], isolatedEnv);
          await git(absRoot, ["commit", "-m", "qbase: initial vault snapshot"], isolatedEnv);
        } finally {
          await rm(tempIndex, { force: true }).catch(() => {});
        }
        // Sync the newly committed metadata into the real index while preserving any pre-staged user files.
        await git(absRoot, ["add", "-f", "--", ...toStage]);
        await git(absRoot, ["rm", "-r", "--cached", "--ignore-unmatch", "--", ".qbase/local"]);
        const { stdout } = await git(absRoot, ["rev-parse", "--short", "HEAD"]);
        initialCommit = stdout.trim();
      }
    }
  }

  let defaultBackupDir: string | undefined;
  let backups: BackupSyncTargetResult[] | undefined;
  if (!options?.skipGit && !options?.skipBackup) {
    defaultBackupDir = resolveDefaultBackupDir(name, absRoot);
    await runBackupAdd(absRoot, defaultBackupDir, {
      name: "local-default",
      autoOnSnapshot: true,
      isDefault: true,
    });
    backups = await runBackupSync(absRoot, { targetName: "local-default" });
  }

  return {
    root: absRoot,
    createdFiles,
    gitInitialized,
    ...(initialCommit ? { initialCommit } : {}),
    ...(defaultBackupDir ? { defaultBackupDir } : {}),
    ...(backups ? { backups } : {}),
  };
  });
}

export interface AssetAddResult {
  assetId: string;
  sha256: string;
  blobPath: string;
  markdownPath: string;
  created: boolean;
}

export async function runAssetAdd(
  cwd: string,
  sourceFile: string,
  options?: { fromMarkdown?: string },
): Promise<AssetAddResult> {
  const repoRoot = await findQbaseRoot(cwd);
  return withVaultWriteLock(repoRoot, { command: "asset add", cwd }, async () => {
  const config = await loadConfig(repoRoot);
  const index = await loadAssetIndex(repoRoot);

  const absSource = resolve(cwd, sourceFile);
  const { sha256, sizeBytes, bytes } = await hashFileSha256(absSource);
  const originalName = getBaseName(absSource);
  const ext = normalizeExtension(originalName);
  const blobPath = computeBlobRelativePath(config.assets.blobsDir, sha256, ext);

  await writeReadOnlyBlob(repoRoot, blobPath, bytes);

  const { index: nextIndex, record, created } = upsertAssetBySha256(index, {
    sha256,
    ext,
    sizeBytes,
    originalName,
    nowIso: new Date().toISOString(),
    newAssetId: generateAssetId(),
  });

  if (created) {
    await saveAssetIndex(repoRoot, nextIndex);
  }

  const headPath = resolveAssetHeadPath(nextIndex, config.assets.blobsDir, record.assetId) ?? blobPath;
  const markdownPath = options?.fromMarkdown
    ? computeRelativePath(toRepoRelativePath(repoRoot, resolve(cwd, options.fromMarkdown)), headPath)
    : headPath;

  return {
    assetId: record.assetId,
    sha256: record.head,
    blobPath: headPath,
    markdownPath,
    created,
  };
  });
}

export async function runAssetPath(
  cwd: string,
  assetId: string,
  options?: { fromMarkdown?: string },
): Promise<string> {
  const repoRoot = await findQbaseRoot(cwd);
  const config = await loadConfig(repoRoot);
  const index = await loadAssetIndex(repoRoot);

  const headPath = resolveAssetHeadPath(index, config.assets.blobsDir, assetId);
  if (!headPath) {
    throw new Error(`Asset not found: ${assetId}`);
  }
  if (!options?.fromMarkdown) {
    return headPath;
  }
  const fromRel = toRepoRelativePath(repoRoot, resolve(cwd, options.fromMarkdown));
  return computeRelativePath(fromRel, headPath);
}

export interface IngestChange {
  markdownPath: string;
  sourceFile: string;
  assetId: string;
  oldTarget: string;
  newTarget: string;
}

export interface AssetIngestResult {
  dryRun: boolean;
  ingestedCount: number;
  changes: IngestChange[];
  removedSourceFiles: string[];
}

export async function runAssetIngest(cwd: string, options?: { dryRun?: boolean }): Promise<AssetIngestResult> {
  const dryRun = options?.dryRun ?? false;
  const repoRoot = await findQbaseRoot(cwd);
  const execute = async (): Promise<AssetIngestResult> => {
  const config = await loadConfig(repoRoot);
  let index = await loadAssetIndex(repoRoot);
  const scan = await scanRepositoryFiles(repoRoot, config.assets.blobsDir);
  const changes: IngestChange[] = [];
  const ingestedSources = new Set<string>();
  let indexDirty = false;

  for (const md of scan.markdownFiles) {
    const links = extractLocalLinks(md.content);
    let cursor = 0;
    let out = "";
    let mdChanged = false;

    for (const link of links) {
      if (parseBlobLink(link.cleanTarget, config.assets.blobsDir)) continue;
      if (!link.isImage && !isManagedBinaryExtension(link.cleanTarget)) continue;

      const resolvedRel = resolveRelativePosix(md.relPath, link.cleanTarget);
      if (!resolvedRel || resolvedRel.startsWith(`${config.assets.blobsDir}/`)) continue;
      if (!scan.allFilesOnDisk.has(resolvedRel)) continue;

      const absSource = join(repoRoot, resolvedRel);
      const { sha256, sizeBytes, bytes } = await hashFileSha256(absSource);
      const originalName = getBaseName(absSource);
      const ext = normalizeExtension(originalName);
      const blobPath = computeBlobRelativePath(config.assets.blobsDir, sha256, ext);

      const upsert = upsertAssetBySha256(index, {
        sha256,
        ext,
        sizeBytes,
        originalName,
        nowIso: new Date().toISOString(),
        newAssetId: generateAssetId(),
      });

      const headPath = resolveAssetHeadPath(upsert.index, config.assets.blobsDir, upsert.record.assetId) ?? blobPath;
      const newRelTarget = computeRelativePath(md.relPath, headPath);

      if (!dryRun) {
        await writeReadOnlyBlob(repoRoot, blobPath, bytes);
        if (upsert.created) {
          index = upsert.index;
          indexDirty = true;
        }
      } else if (upsert.created) {
        index = upsert.index;
      }

      out += md.content.slice(cursor, link.startIndex);
      const prefix = link.isImage ? "!" : "";
      out += `${prefix}[${link.label}](${newRelTarget})`;
      cursor = link.endIndex;
      mdChanged = true;
      ingestedSources.add(resolvedRel);

      changes.push({
        markdownPath: md.relPath,
        sourceFile: resolvedRel,
        assetId: upsert.record.assetId,
        oldTarget: link.rawTarget,
        newTarget: newRelTarget,
      });
    }

    if (mdChanged && !dryRun) {
      out += md.content.slice(cursor);
      await writeFile(await checkedMarkdownPath(repoRoot, md.relPath), out, "utf8");
    }
  }

  if (indexDirty && !dryRun) {
    await saveAssetIndex(repoRoot, index);
  }

  const removedSourceFiles: string[] = [];
  for (const sourceRel of [...ingestedSources].sort()) {
    if (!dryRun) {
      await unlink(join(repoRoot, sourceRel));
    }
    removedSourceFiles.push(sourceRel);
  }

  return { dryRun, ingestedCount: changes.length, changes, removedSourceFiles };
  };
  if (dryRun) {
    return execute();
  }
  return withVaultWriteLock(repoRoot, { command: "asset ingest", cwd }, execute);
}

export interface CheckCommandResult {
  report: CheckReport;
  fixedLinks: LinkRewrite[];
  systemJunkFiles: string[];
  cleanedJunkFiles: string[];
}

export async function runCheck(
  cwd: string,
  options?: { fix?: boolean; cleanJunk?: boolean },
): Promise<CheckCommandResult> {
  const repoRoot = await findQbaseRoot(cwd);
  const execute = async (): Promise<CheckCommandResult> => {
  const config = await loadConfig(repoRoot);
  const index = await loadAssetIndex(repoRoot);
  const scan = await scanRepositoryFiles(repoRoot, config.assets.blobsDir);
  const fixedLinks: LinkRewrite[] = [];
  const cleanedJunkFiles: string[] = [];

  if (options?.fix) {
    for (const md of scan.markdownFiles) {
      const { updatedContent, rewrites } = rewriteBrokenBlobLinks(
        md.relPath,
        md.content,
        config.assets.blobsDir,
      );
      if (rewrites.length > 0) {
        await writeFile(await checkedMarkdownPath(repoRoot, md.relPath), updatedContent, "utf8");
        md.content = updatedContent;
        fixedLinks.push(...rewrites);
      }
    }
  }

  let remainingJunk = scan.systemJunkFiles;
  if (options?.fix || options?.cleanJunk) {
    for (const junkRel of scan.systemJunkFiles) {
      await unlink(join(repoRoot, junkRel));
      cleanedJunkFiles.push(junkRel);
    }
    remainingJunk = [];
  }

  const report = runPureCheck({
    config,
    index,
    blobsOnDisk: scan.blobsOnDisk,
    allFilesOnDisk: scan.allFilesOnDisk,
    markdownFiles: scan.markdownFiles,
  });

  return { report, fixedLinks, systemJunkFiles: remainingJunk, cleanedJunkFiles };
  };
  if (options?.fix || options?.cleanJunk) {
    return withVaultWriteLock(repoRoot, { command: "check", cwd }, execute);
  }
  return execute();
}

export class BinaryGuardError extends Error {}
export interface SnapshotStatusEntry {
  status: string;
  path: string;
}

export interface SnapshotStatusResult {
  clean: boolean;
  entries: SnapshotStatusEntry[];
}

export async function runSnapshotStatus(cwd: string): Promise<SnapshotStatusResult> {
  const repoRoot = await findQbaseRoot(cwd);
  const { stdout } = await git(repoRoot, ["-c", "core.quotepath=false", "status", "--porcelain", "-z", "-uall"]);
  const fields = stdout.split("\0");
  const entries: SnapshotStatusEntry[] = [];
  let staged = 0;
  for (let i=0;i<fields.length;i++) {
    const line = fields[i]!;
    if (line.length < 4) continue;
    const status = line.slice(0,2).trim();
    const path = line.slice(3);
    if (/[RC]/.test(status)) i++;
    if (path !== ".qbase/local" && !path.startsWith(".qbase/local/")) { entries.push({status,path}); if (![" ","?","!"].includes(line[0]!)) staged++; }
  }
  return { clean: entries.length === 0, entries, ...(pinnedRoot.getStore()?{staged,untracked:entries.filter(e=>e.status==="??").length}:{}) };
}

const BINARY_GUARD_MAX_BYTES = 1024 * 1024; // 1 MiB

export interface BlockedBinaryEntry {
  path: string;
  reason: "binary-extension" | "binary-bytes" | "oversized";
  sizeBytes: number;
}

async function detectBlockedBinaries(
  repoRoot: string,
  entries: SnapshotStatusEntry[],
): Promise<BlockedBinaryEntry[]> {
  const blocked: BlockedBinaryEntry[] = [];
  for (const entry of entries) {
    if (entry.status === "D") continue;
    const relPath = entry.path;
    if (pinnedRoot.getStore()) await checkDerived(repoRoot,relPath);
    const absPath = join(repoRoot, relPath);
    let info;
    try {
      info = await stat(absPath);
    } catch {
      continue;
    }
    if (!info.isFile()) continue;

    if (isManagedBinaryExtension(relPath)) {
      blocked.push({ path: relPath, reason: "binary-extension", sizeBytes: info.size });
      continue;
    }
    if (info.size > BINARY_GUARD_MAX_BYTES) {
      blocked.push({ path: relPath, reason: "oversized", sizeBytes: info.size });
      continue;
    }
    const buf = await readFile(absPath);
    const sample = buf.subarray(0, Math.min(buf.length, 8192));
    if (sample.includes(0)) {
      blocked.push({ path: relPath, reason: "binary-bytes", sizeBytes: info.size });
    }
  }
  return blocked;
}

export interface SnapshotSaveResult {
  created: boolean;
  commit?: string;
  message: string;
  changedFiles: number;
  ingestedAttachments: number;
  backups: BackupSyncTargetResult[];
}

export async function runSnapshotSave(
  cwd: string,
  options?: { message?: string; skipBackup?: boolean; autoIngest?: boolean; allowBinary?: boolean },
): Promise<SnapshotSaveResult> {
  const repoRoot = await findQbaseRoot(cwd);
  return withVaultWriteLock(repoRoot, { command: "snapshot save", cwd }, async () => {
  let ingestedAttachments = 0;
  if (options?.autoIngest) {
    const ingestRes = await runAssetIngest(repoRoot);
    ingestedAttachments = ingestRes.ingestedCount;
  }

  const status = await runSnapshotStatus(repoRoot);
  const message = options?.message?.trim() || `snapshot: ${new Date().toISOString()}`;

  if (status.clean) {
    const backups = options?.skipBackup ? [] : await runBackupSync(repoRoot, { autoOnly: true });
    return { created: false, message, changedFiles: 0, ingestedAttachments, backups };
  }

  if (!options?.allowBinary) {
    const blocked = await detectBlockedBinaries(repoRoot, status.entries);
    if (blocked.length > 0) {
      const details = blocked.map((b) => `  - ${b.path} (${b.reason}, ${b.sizeBytes} bytes)`).join("\n");
      throw new BinaryGuardError(
        `Binary Guard blocked ${blocked.length} non-text/oversized file(s) from entering Git:\n${details}\n` +
          `Fix: run \`qbase asset ingest\` (or \`qbase snapshot save --auto-ingest\`) for Markdown attachments, ` +
          `\`qbase asset add <file>\` for standalone binaries, or pass \`--allow-binary\` to override.`,
      );
    }
  }

  await git(repoRoot, ["add", "-A"]);
  await git(repoRoot, ["rm", "-r", "--cached", "--ignore-unmatch", "--", ".qbase/local"]);
  await git(repoRoot, ["commit", "-m", message]);
  const { stdout } = await git(repoRoot, ["rev-parse", "--short", "HEAD"]);
  const backups = options?.skipBackup ? [] : await runBackupSync(repoRoot, { autoOnly: true });

  return {
    created: true,
    commit: stdout.trim(),
    message,
    changedFiles: status.entries.length,
    ingestedAttachments,
    backups,
  };
  });
}

export interface SnapshotLogEntry {
  commit: string;
  date: string;
  message: string;
}

const snapshotLogCache = new Map<string, SnapshotLogEntry[]>();
registerGitCacheReset(() => snapshotLogCache.clear());

export async function runSnapshotLog(cwd: string, options?: { limit?: number }): Promise<SnapshotLogEntry[]> {
  const repoRoot = await findQbaseRoot(cwd);
  const gitDir = await validateGitRepository(repoRoot);
  const limit = Math.max(1, Math.min(options?.limit ?? 10, 100));
  const head = await resolveHeadCommit(repoRoot);
  const historyShaped = await hasHistoryShapingMetadata(gitDir);
  const objectsFingerprint = head && !historyShaped ? await gitObjectsFingerprint(gitDir, head) : null;
  const key = head && objectsFingerprint && !historyShaped ? `${gitDir}\0${head}\0${objectsFingerprint}\0${limit}` : "";
  const cached = key ? snapshotLogCache.get(key) : undefined;
  if (cached) {
    snapshotLogCache.delete(key);
    snapshotLogCache.set(key, cached);
    return cached.map(entry => ({ ...entry }));
  }
  let stdout = "";
  try {
    ({ stdout } = await git(repoRoot, ["log", `-n`, String(limit), "--pretty=format:%h%x09%cI%x09%s"]));
  } catch (error) {
    if (!head) {
      try { if (!(await hasGitHead(repoRoot))) return []; }
      catch { /* Preserve the original git log failure. */ }
    }
    throw error;
  }
  const result = stdout
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const [commit = "", date = "", ...msgParts] = line.split("\t");
      return { commit, date, message: msgParts.join("\t") };
    });
  if (key && await resolveHeadCommit(repoRoot) === head && !await hasHistoryShapingMetadata(gitDir) &&
      await gitObjectsFingerprint(gitDir, head!) === objectsFingerprint) {
    snapshotLogCache.set(key, result);
    if (snapshotLogCache.size > 64) snapshotLogCache.delete(snapshotLogCache.keys().next().value!);
  }
  return result.map(entry => ({ ...entry }));
}

export interface SnapshotRestoreResult {
  revision: string;
  file: string;
}

export async function runSnapshotRestore(
  cwd: string,
  revision: string,
  targetFile: string,
): Promise<SnapshotRestoreResult> {
  const repoRoot = await findQbaseRoot(cwd);
  return withVaultWriteLock(repoRoot, { command: "snapshot restore", cwd }, async () => {
  const relPath = toRepoRelativePath(repoRoot, resolve(cwd, targetFile));
  if (relPath === QBASE_ASSETS_INDEX_REL || relPath.startsWith(".qbase/data/")) {
    throw new Error(
      `Refusing to restore structured index "${relPath}" directly; restore only content files so asset lineage stays intact`,
    );
  }
  if (revision.startsWith("-")) throw new Error("Invalid revision");
  await git(repoRoot, ["checkout", revision, "--", relPath]);
  return { revision, file: relPath };
  });
}
