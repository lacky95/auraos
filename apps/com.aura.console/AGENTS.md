# Console — AuraOS system app

> Identity: `com.aura.console` · a built-in system app of the AuraOS repo.

This file primes any coding agent working on this app (`CLAUDE.md` is only a
pointer to it). The general app primer (App Hosts, lifecycle, manifest, the
app contract, SDK, sidecars, UI rules, CLI) is the app template's
`AGENTS.md` (`packages/aura-cli/src/templates/app/AGENTS.md`); the Aura Docs
have the full guides (MCP `search_docs` / `get_doc`). This file adds only
what is specific to Console.

## What it is

Log collector + viewer. Captures console.log/info/warn/error/debug + uncaught errors from the shell and every app iframe over a WebSocket. Backend stays running headless; opens a tab for the live log viewer on launch.

- An Astro app on the default app path (`auraAppIntegration()`, SDK lifecycle factories).
- Built-in apps are read-only on an installed AuraOS; they change only in the AuraOS repo, on a branch.
- Test: `pnpm test` here (`node --test --experimental-strip-types test/*.test.mjs`); in the AuraOS repo through `node tools/run-tests.mjs --only=console`.
