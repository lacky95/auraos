# AGENTS.md discovery record (D97 §9)

How the instruction chain reaches the agents that work on this repo. Re-record after a change to the
`AGENTS.md`/`CLAUDE.md` layout or to the chain budget (`agents-docs` in `tools/dep-check.mjs`).

| Agent | Method | Result | Date, revision |
|---|---|---|---|
| Claude Code (Opus 5.5) | canary, a real session in a clone, started outside the worktree | Reading `packages/core/src/security/options.ts` loaded `CLAUDE.md` → `AGENTS.md` for the root, `packages/core` and `packages/core/src/security`; reading `apps/com.aura.docs/.../security-options.mdx` loaded `apps/com.aura.docs/AGENTS.md`. Nested `CLAUDE.md` = `@AGENTS.md` works. | 2026-12-02, fix/r4-debt after 53dc69ac |
| Codex | doc-verified (not run): joins `AGENTS.md` from the git root down to the working directory, stops at 32 KiB (`project_doc_max_bytes`) | The longest chain (root + `packages/core` + `packages/core/src/runtimes`) is 26,838 B (1,834 B headroom), under the 28 KiB `agents-docs` budget and Codex's 32 KiB. A real Codex run is open (a VM; no product binary in the core distribution, D96). | 2026-12-02, same revision |

Chain sizes now: `node tools/dep-check.mjs` (rule `agents-docs` fails a chain over 28,672 B).
