# AGENTS.md discovery record (D97 §9)

How the instruction chain reaches the agents that work on this repo. Re-record after a change to the
`AGENTS.md`/`CLAUDE.md` layout or to the chain budget (`agents-docs` in `tools/dep-check.mjs`).

| Agent | Method | Result | Date, revision |
|---|---|---|---|
| Claude Code 2.1.314 | canary line per file (root, `packages/core`, `capabilities`, `identity`, `permissions`, `runtimes`, `setup`), real `claude -p` sessions in a clone (D9 A, B3) | Started at the root: only the root canary at start. After reading one file in each of `capabilities/`, `identity/`, `permissions/`: root, core and exactly those three module canaries (not `runtimes`, `setup`: on demand). Started in `packages/core/src/permissions`: only that directory's `AGENTS.md`; the ancestors' `CLAUDE.md` show the bare `@AGENTS.md` line (an import outside the start directory needs the one-time approval), hence "start at the worktree root" above. | 2026-12-05, d9/a-acceptance 4d1eda10 (canaries uncommitted) |
| Codex 0.172.0 | real `codex exec --sandbox read-only` in the same clone | From `packages/core/src/permissions`: root, core, permissions canaries, in that order (git root → cwd). From `packages/core/src/setup` (the longest chain, 26,854 B without canaries): root, core and the setup canary at the chain's end, so the whole chain fits under Codex's 32 KiB. | 2026-12-05, same |
| Claude Code (Opus 5.5) | canary, a real session in a clone, started outside the worktree | Reading `packages/core/src/security/options.ts` loaded `CLAUDE.md` → `AGENTS.md` for the root, `packages/core` and `packages/core/src/security`; reading `apps/com.aura.docs/.../security-options.mdx` loaded `apps/com.aura.docs/AGENTS.md`. Nested `CLAUDE.md` = `@AGENTS.md` works. | 2026-12-02, fix/r4-debt after 53dc69ac |
| Codex | doc-verified (not run): joins `AGENTS.md` from the git root down to the working directory, stops at 32 KiB (`project_doc_max_bytes`) | The longest chain (root + `packages/core` + `packages/core/src/runtimes`) is 26,838 B (1,834 B headroom), under the 28 KiB `agents-docs` budget and Codex's 32 KiB. A real Codex run is open (a VM; no product binary in the core distribution, D96). | 2026-12-02, same revision |

Chain sizes now: `node tools/dep-check.mjs` (rule `agents-docs` fails a chain over 28,672 B).
