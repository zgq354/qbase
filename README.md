# qbase

**An agent-agnostic, local-first filesystem protocol and collaboration methodology for personal digital infrastructure.**

`qbase` is not another closed note-taking app—it is a **unified kernel for note-taking and personal infrastructure**. In the AI era, the moat of any single "editing UI" has largely disappeared, yet note-taking apps still lose notes, overwrite drafts during sync, and break attachments when users switch tools. What is scarce is an **individual-centric integration kernel** where editors (Obsidian, VS Code, Typora, AI-built workbenches) and AI agents are all replaceable views over one durable local directory:

- an **Obsidian vault** (plain Markdown + relative asset paths, readable with zero plugins),
- a **Git repository** (versioned text truth + auditable diffs), and
- a **shared workspace for any AI Agent** (Claude Code, Codex, WorkBuddy, Pi, OpenClaw, Cursor, etc.) via a standard `SKILL.md` and `AGENTS.md`.

> Portal & Methodology Wiki: `https://qbase.zgq.me` (planned)  
> Community (Personal Knowledge Management): [0xFFFF](https://0xffff.one)  
> Author's long-form essays: [zgq.me](https://zgq.me)

---

## Core Ideas

1. **Source of truth belongs to the work scope, not the Agent**: Sessions are ephemeral; state, plans, decisions, and checkpoints live in your local repository so switching AI clients never loses context.
2. **Protocol + Methodology as one skeleton**: Separate read-only sources (`raw/`), time capture (`daily/`), bounded execution (`projects/`), long-lived responsibility boundaries (`domains/`), and stable abstractions (`wiki/`).
3. **Preserve a pure-human space**: Slow thinking and deep writing (`inbox/`, `works/`) stay human-led (`human-only` guardrails). Even with every AI agent turned off, plain editors + Obsidian + Git remain fully usable.
4. **Four clean data planes from day 1**:
   - **Text & config** (`AGENTS.md`, Markdown, `.qbase/config.yaml`) → Git-tracked
   - **Structured data truth** (`.qbase/data/<module>/`, YAML / monthly JSONL with ULID/UUID keys) → Git-tracked
   - **Immutable binary assets** (`assets/blobs/<2-hex>/<sha256>.<ext>`, read-only) → Git-ignored, content-addressed
   - **Machine-local runtime** (`.qbase/local/`, SQLite indexes/databases, locks, device ID) → Git-ignored, rebuildable

Full backup = **Git repo + `assets/blobs/`**.

---

## 4-Step Onboarding Path

1. **Start with plain files (pure-human ready)**: Copy `examples/minimal-vault/` or map your existing Obsidian vault in `.qbase/config.yaml` (no forced migration).
2. **Attach any Agent + `qbase` Skill**: Install `skills/qbase/SKILL.md` into your preferred AI client so it immediately understands your vault status, pending items, and `raw/` / `human-only` boundaries.
3. **Grow on demand**: Add `domains/<slug>/` when a responsibility area gets dense, normalize images/PDFs into `assets/blobs/`, and spin up external workspaces for code or high-frequency drafts (graduating final outputs back into `qbase`).
4. **Own your data long-term**: Back up Git + `assets/blobs/`, and join [0xFFFF](https://0xffff.one) to exchange workflows and inspect real-world setups.

---

## Repository Layout

```text
qbase/
├── spec/                  # Protocol & methodology v0 specification and templates
│   ├── protocol-v0.md
│   └── templates/         # config.yaml, schema.yaml, single-screen AGENTS.md
├── skills/
│   └── qbase/             # Distributable Agent Skill (SKILL.md)
├── examples/
│   └── minimal-vault/     # Ready-to-open minimal vault (bare Obsidian compatible)
├── site/                  # Public methodology wiki & skill hub (qbase.zgq.me)
└── packages/              # Open-source core, Node 24 CLI/Daemon, UI, and desktop shell (upcoming)
```

---

## Status

Currently in **v0 (Protocol, Skill & Minimal Vault)** stage. See [`spec/protocol-v0.md`](spec/protocol-v0.md) for the current specification and [`skills/qbase/SKILL.md`](skills/qbase/SKILL.md) for the distributable Agent Skill draft.

## License

[MIT](LICENSE)
