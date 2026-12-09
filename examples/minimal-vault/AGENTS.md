# AGENTS.md

This folder is a minimal **qbase** example vault (Obsidian vault + Git repo + Agent workdir).
Protocol config lives in `.qbase/config.yaml`.

## Map

- `raw/` — Immutable external sources (read-only).
- `inbox/` — Pending capture queue (human-led triage).
- `daily/` — Time-based journal & capture.
- `projects/` — Active bounded execution.
- `domains/` — Long-lived responsibility areas.
- `wiki/` — Stable cross-domain knowledge.
- `works/` — Human-only writing & outputs (read-only by default).
- `assets/blobs/` — Read-only content-addressed binaries (git-ignored).

## Guardrails

1. Read `.qbase/config.yaml` and the target project/domain entry before making changes.
2. Never edit `raw/`, `assets/blobs/`, or `works/` (`human_only_paths`) unless explicitly asked for mechanical formatting/checking.
3. Cite `sources:` when distilling from `raw/`; keep changes auditable via Git diffs.
