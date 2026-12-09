# AGENTS.md

Development guidelines for the `qbase` open-source repository.

## 1. Repository Role & Open-Source Hygiene

- This repository is developed to **public open-source standards** from commit 1.
- **Never commit** personal hostnames, private IP addresses, local home directory paths, credentials, tokens, or private notes.
- Commit messages must be in English (`feat:`, `fix:`, `docs:`, `refactor:`, `chore:`).

## 2. Directory Ownership

- `spec/` — Canonical protocol & methodology specifications and templates.
- `skills/qbase/` — Distributable standard `SKILL.md` package for AI agents.
- `examples/minimal-vault/` — Minimal working vault verifiable in bare Obsidian with zero plugins.
- `site/` — Public methodology wiki & skill distribution hub (`qbase.zgq.me`).
- `packages/` — Source packages (`core`, `runtime-node`, `ui`, `shell-tauri`) and `plugins/obsidian`.

## 3. Change Workflow (Lightweight Spec-Driven Discipline)

- `spec/` holds the current accepted truth.
- For non-trivial protocol or CLI changes, draft a short delta note (`ADDED / MODIFIED / REMOVED` + testable acceptance scenarios) before modifying code, verify against those scenarios, and merge the verified change back into `spec/` with human review of the Git diff.
- Do not silently rewrite authoritative `spec/` files without explicit human review.
- Keep `packages/core` strictly runtime-agnostic (zero `node:*`, DOM, Electron, or Tauri imports).
