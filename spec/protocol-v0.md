# qbase Protocol & Methodology v0

`qbase` defines an **agent-agnostic, local-first filesystem protocol and collaboration methodology**. One local directory acts simultaneously as an Obsidian vault, a Git repository, and a shared workspace for any AI agent.

While AI absorbs accidental complexity (editing UIs, boilerplate, mechanical organization) and formalizable search, it cannot substitute for **value-laden essential complexity**—the choices, trade-offs, and boundaries an individual owns and bears consequences for. `qbase` provides a stable kernel for persisting those individual choices and decision trails so they remain traceable and constrain every AI agent, rather than letting silent model defaults take over.

## 1. Core Methodology

1. **Source of truth lives in the repository, not in agent chat history**: Plans, states, decisions, and checkpoints are written to versioned files so any agent can resume cold without reading prior transcripts.
2. **Five distinct information roles**:
   - `raw/` — Immutable source material (articles, clips, PDFs). Never edited by agents.
   - `daily/` — Time-based capture (journal, quick notes). Capture layer only, not the primary long-term axis.
   - `projects/` — Bounded execution carriers with clear goals, states, and exit criteria. Archived when done.
   - `domains/` — Long-lived responsibility boundaries (work, finance, research areas) that can recursively grow their own `README.md`, `backlog.md`, and `planning/` when dense.
   - `wiki/` — Cross-project, cross-domain stable abstractions distilled over time.
3. **Preserve a pure-human slow-thinking space**: Deep thinking and authoring are not outsourced to AI. Optional `inbox/` (pending queue) and `works/` (human-authored essays/outputs) support fast capture and delayed reasoning, protected by `human-only` guardrails. Turning off all AI tools leaves a 100% usable plain-file vault.
4. **Reliability along the chain**: Keep `raw/` immutable, cite `sources:` on derived notes, separate facts from inferences, and gate high-entropy changes through human review of Git diffs.

## 2. Repository Layout & Four Data Planes

```text
my-qbase/
├── AGENTS.md                 # [Git] Single-screen agent entry map & boundaries
├── CLAUDE.md                 # [Git, optional] 2-line cross-platform pointer to AGENTS.md
├── .gitignore                # [Git] Core excludes: .qbase/local/ and assets/blobs/
│
├── .qbase/                   # Protocol & mechanical layer (avoids Obsidian's .base extension)
│   ├── config.yaml           # [Git] Protocol version, directory role mapping, human-only paths
│   ├── data/                 # [Git] Authoritative structured data (built-in + extensions)
│   │   ├── assets/           # Built-in: schema.yaml + index.yaml
│   │   ├── repos/            # Optional: long-lived external repositories
│   │   ├── workspaces/       # Optional: bounded external workspaces
│   │   └── <module>/         # Extension slot (e.g., memos, custom apps)
│   ├── plugins/              # [Git] Reserved per-plugin config slot (<plugin-id>/config.yaml)
│   ├── skills/               # [Git] Thin repo-local skills if needed
│   └── local/                # [Git-ignored] Machine-local state: *.sqlite, device.yaml, daemon.sock/.json, locks
│
├── assets/
│   └── blobs/<2-hex>/<sha256>.<ext>  # [Git-ignored] Read-only immutable binary blobs
│
├── raw/                      # [Git] Immutable sources
├── inbox/                    # [Git, optional] Pure-human pending queue
├── daily/                    # [Git] Time capture
├── projects/                 # [Git] Bounded execution
├── domains/                  # [Git] Long-lived responsibility boundaries
├── wiki/                     # [Git] Stable cross-domain knowledge
└── works/                    # [Git, optional] Human-only writing & outputs
```

**Data-plane rule**: Plain text and non-reconstructible metadata go into Git; large immutable binaries and rebuildable local runtime state stay out of Git.

**Full backup** = `Git repository` + `assets/blobs/`. Any SQLite database in `.qbase/local/` is rebuildable from `.qbase/data/`.

## 3. Rigid Core vs. Flexible User Space

- **Rigid core**: `.qbase/config.yaml` (`protocol: qbase/v0`), `.qbase/data/<module>/schema.yaml`, `assets/blobs/<2-hex>/<sha256>.<ext>`, and `.qbase/local/`.
- **Flexible mapping**: Existing Obsidian vaults do not need to move or rename folders; map existing folders to roles inside `.qbase/config.yaml`.
- **Frontmatter (zero mandatory fields)**: Any plain Markdown file is valid. Recommended fields: `id` (generated on demand as ULID/UUID when referenced by `.qbase/data/` or APIs so moving files never breaks structured references), `title`, `status`, `updated`, `sources`, `authoring: human-only`. Markdown-to-Markdown links remain standard relative paths for bare Obsidian compatibility.

## 4. Binary Assets (`assets/blobs/`)

- **Why `assets/blobs/` in v0**: Conceptually, content-addressed blobs belong under `.qbase/` (like `.git/objects/`), but bare Obsidian ignores all dot-prefixed directories (except `.obsidian/`). Placing blobs in `assets/blobs/` is an explicit v0 compatibility compromise so images render out of the box with zero plugins; visual hiding in Obsidian is handled as a platform-specific projection (e.g., Excluded files / CSS).
- **Read-only by default**: Files in `assets/blobs/` are immutable (`0444`). High-frequency editing of binary files (DOCX/PPTX/PSD/video) happens in external workspaces; revising an already-stored asset uses a `checkout → edit → commit` temporary session that writes a new immutable blob and appends a Representation in `.qbase/data/assets/index.yaml`.
- **Normalization & repair**: `qbase asset ingest` normalizes unmanaged attachments pasted into Obsidian; `qbase check --fix` deterministically repairs relative paths after moving Markdown files across folder depths using the unique 64-char `<sha256>`; `qbase eject` exports a human-readable snapshot without altering the repository.

## 5. Structured Data & Extension Slots

- Never commit `.sqlite`, `-wal`, `-shm`, or raw SQL `.dump` files into Git.
- Each module under `.qbase/data/<module>/` contains a `schema.yaml` (`module`, `schema_version`, `format: jsonl | yaml`, `primary_key`).
- Use globally unique IDs (ULID / UUID) instead of auto-increment integers; use monthly sharded JSONL for append-heavy streams and key-sorted YAML for entity catalogs.
- `.qbase/plugins/<plugin-id>/config.yaml`, `.qbase/data/<plugin-id>/`, and `.qbase/local/plugins/<plugin-id>/` reserve clean plugin namespaces without premature hook/runtime complexity in v0.

## 6. External Workspaces (`repos` / `workspaces` / `device_id:~/path`)

- Keep code repositories, build artifacts, and high-frequency office drafts outside the `qbase` vault.
- Separate long-lived `repos` (`.qbase/data/repos/`), bounded `workspaces` (`.qbase/data/workspaces/`), and physical device checkouts (`device_id:~/path`, with local identity declared in `.qbase/local/device.yaml`).
- Lifecycle: `qbase` initiates & binds workspace → independent execution outside vault → explicit **graduation** (conclusions into `projects/`/`domains/`/`wiki/`, final binaries into `assets/blobs/`) → archive or clean up workspace.

## 7. Multi-Device Eventual Consistency (`qbase Sync`)

- **Plane-specific merging**:
  - `assets/blobs/`: content-addressed set union (**zero conflict**).
  - `.qbase/data/`: deterministic record merger by `(primary_key, updated_at)`.
  - Markdown: Git 3-way merge + lossless conflict surface for true same-paragraph offline edits.
  - `.qbase/local/`: never synced; incrementally rebuilt locally.
- **Unified product flow**: Push blobs before pushing Git refs (prevents dangling links); pull Git refs first and asynchronously fetch missing blobs (full on desktop, on-demand on mobile).
- **Normal vs. Full Sync safety valve**: Provide an explicit one-way override fallback for severe divergence or major schema migrations, always taking a local read-only snapshot/backup branch of the overwritten side before applying.
- **Transport-agnostic**: The same merge semantics work over LAN/P2P, self-hosted Git + S3/R2, or managed sync services.

## 8. Runtime Modes & Open-Source Boundary

- **Shared `qbase Core` in two modes**:
  - **CLI (stateless)**: `init`, `asset`, `workspace`, `check`, `rebuild`, `eject`. Automatically proxies writes to a running Daemon when `.qbase/local/daemon.sock` is alive, falling back to local file locks when stopped.
  - **Local Daemon (optional)**: Single local writer exposing `0600` UDS / Named Pipe (0 TCP ports for CLI and desktop shell) and opt-in token + `Origin`-validated Loopback HTTP API for Obsidian plugins and AI-built local workbenches.
- **Distributable Agent Skill**: Core methodology and CLI/Daemon discipline are packaged in `skills/qbase/SKILL.md`, keeping each user's repo `AGENTS.md` to a single screen.
- **Open-source core**: Protocol spec, core library, CLI, local Daemon, and basic plugins remain open source for full transparency and user control.
