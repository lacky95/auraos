# Counter — AuraOS system app

> Identity: `com.aura.counter` · a built-in system app of the AuraOS repo.

This file primes any coding agent working on this app (`CLAUDE.md` is only a
pointer to it). The general app primer (App Hosts, lifecycle, manifest, the
app contract, SDK, sidecars, UI rules, CLI) is the app template's
`AGENTS.md` (`packages/aura-cli/src/templates/app/AGENTS.md`); the Aura Docs
have the full guides (MCP `search_docs` / `get_doc`). This file adds only
what is specific to Counter.

## What it is

Per-instance counter. Demonstrates multi×multi: each instance has its own counter; activities on the same instance share it.

- An Astro app on the default app path (`auraAppIntegration()`, SDK lifecycle factories).
- Built-in apps are read-only on an installed AuraOS; they change only in the AuraOS repo, on a branch.
- No test suite of its own yet; add one as `scripts.test` in `package.json` and name it here.
