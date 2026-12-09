---
name: qbase
description: >-
  Work effectively inside a qbase repository (local-first Obsidian vault + Git repo + Agent workdir).
  Use whenever entering or operating on a directory containing `.qbase/config.yaml`, when asked to
  inspect vault status, capture notes, manage projects/domains/wiki, normalize binary assets,
  run health checks, or coordinate external workspaces.
---

# qbase Agent Skill

Operate on a `qbase` repository with full awareness of its structure, pending items, human-only guardrails, and deterministic CLI/Daemon tooling.

## 1. Cold-Start Orientation (Read Before Acting)

When entering a `qbase` repository:

1. Read `AGENTS.md` and `.qbase/config.yaml` to discover the exact role-to-directory mapping (`raw`, `inbox`, `daily`, `projects`, `domains`, `wiki`, `works`) and `human_only_paths`.
2. Scan active state on demand (do not read the whole vault):
   - Active projects under `projects/*/README.md` (check `status: active` and current checkpoints / next steps).
   - Relevant long-lived areas under `domains/*/README.md`.
   - Pending items in `inbox/` if the user asks for triage or status overview.
3. Surface actionable repository issues when relevant:
   - Unmanaged attachments outside `assets/blobs/`
   - Broken relative asset links after moving notes
   - Missing blobs referenced by `.qbase/data/assets/index.yaml`
   - Active external workspaces ready to graduate or archive

## 2. Hard Collaboration Boundaries

- **Immutable sources (`raw/`)**: Read-only. Never modify original files; write summaries or distillations into `wiki/`, `projects/`, or `domains/` with explicit `sources:` provenance.
- **Pure-human space (`human_only_paths`, e.g., `works/`, or `authoring: human-only`)**: Treat as read-only by default. Do not ghostwrite or silently rewrite human-authored prose. Assist with research, fact-checking, or mechanical formatting only when explicitly asked.
- **Read-only binaries (`assets/blobs/`)**: Never edit files in place. Use `qbase asset add / checkout / commit / ingest` to preserve content-addressed SHA-256 integrity.
- **Witness over silent mutation**: Low-risk organization and summaries (entropy reduction) may be drafted directly; structural changes, architectural decisions, or edits to authoritative specs/plans (entropy increase) must be presented clearly for human review via Git diffs.
- **Keep Markdown portable**: Use standard relative paths between Markdown files and to `assets/blobs/...` so bare Obsidian renders everything with zero plugins. Reserve frontmatter `id` (on-demand ULID/UUID) for structured `.qbase/data/` or API references.

## 3. Deterministic Tooling (CLI & Daemon Bridge)

Never hand-compute SHA-256 hashes, hand-edit `.qbase/data/assets/index.yaml`, or touch `.qbase/local/*.sqlite` directly. Delegate deterministic operations to the `qbase` CLI:

- `qbase check` / `qbase check --fix` — Detect missing blobs, orphan blobs, unmanaged attachments, schema issues, and auto-repair broken relative asset links.
- `qbase asset add <file>` / `qbase asset path <assetId> --from <md>` — Import read-only binaries and compute exact relative Markdown links.
- `qbase asset ingest` — Normalize attachments pasted directly into Obsidian into `assets/blobs/` and rewrite Markdown links.
- `qbase asset checkout <assetId>` / `qbase asset commit <sessionId>` — Revise an existing read-only asset safely via a temporary writable copy.
- `qbase workspace init` / `list` / `archive` — Create, inspect, and close out external code/draft workspaces outside the vault, graduating final conclusions and deliverables back into `qbase`.

**Transparent Daemon bridging**: If a local `qbase Daemon` is running (`.qbase/local/daemon.sock` or `daemon.json`), the CLI automatically forwards writes to the Daemon so SQLite indexes and open UIs update immediately without lock contention; if stopped, the CLI executes safely with local file locks. Agents never need to manage Daemon lifecycle or hardcode ports/tokens.

## 4. External Workspace Lifecycle

Keep code repos, build outputs, and high-frequency office drafts out of the `qbase` vault:

1. Discuss & scope inside `qbase` (`projects/` or `domains/`).
2. Create/bind an external workspace (`qbase workspace init`) for hands-on execution.
3. On completion, explicitly graduate distilled conclusions into `projects/` / `domains/` / `wiki/` and final binary deliverables into `assets/blobs/`, then archive or clean up the external workspace.
