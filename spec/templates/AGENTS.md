# AGENTS.md

This folder is a **qbase** repository (Obsidian vault + Git repo + Agent workdir).
Protocol config lives in `.qbase/config.yaml`.

## Map

- `raw/` — Immutable external sources (read-only; never edit).
- `inbox/` — Pending capture queue (human-led triage).
- `daily/` — Time-based journal & capture.
- `projects/` — Active bounded execution (check each project's `README.md` / checkpoint before acting).
- `domains/` — Long-lived responsibility areas (may contain nested `README.md` / `backlog.md`).
- `wiki/` — Stable distilled knowledge.
- `works/` — Human-only writing & outputs (read-only by default; do not ghostwrite).
- `assets/blobs/` — Read-only content-addressed binaries (git-ignored; managed via `qbase asset`).

## Collaboration Guardrails

1. Read `.qbase/config.yaml` and the target project/domain entry before making changes.
2. Never edit files in `raw/`, `assets/blobs/`, or any `human_only_paths` unless explicitly instructed for mechanical formatting/checking.
3. Cite `sources:` when summarizing or distilling from `raw/` or external material; separate facts from inferences.
4. Keep changes auditable via Git diffs; do not silently rewrite authoritative plans or decisions without human review.
5. Prefer `qbase` CLI commands (`qbase asset ...`, `qbase check`, `qbase workspace ...`) over hand-editing `.qbase/data/` files.
