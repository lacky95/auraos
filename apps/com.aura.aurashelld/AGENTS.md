# Aura Shell Daemon — AuraOS system app

> Identity: `com.aura.aurashelld` · a built-in system app of the AuraOS repo.

This file primes any coding agent working on this app (`CLAUDE.md` is only a
pointer to it). The general app primer (App Hosts, lifecycle, manifest, the
app contract, SDK, sidecars, UI rules, CLI) is the app template's
`AGENTS.md` (`packages/aura-cli/src/templates/app/AGENTS.md`); the Aura Docs
have the full guides (MCP `search_docs` / `get_doc`). This file adds only
what is specific to Aura Shell Daemon.

## What it is

Headless service hosting the `shell` MCP — an agent's remote control for the AuraOS shell UI: overview, apps, workspaces, layouts, activities, zoom, viewports, light/dark mode, fullscreen, lock, launcher, processes, notifications (markdown reports too).

- An Astro app on the default app path (`auraAppIntegration()`, SDK lifecycle factories).
- Built-in apps are read-only on an installed AuraOS; they change only in the AuraOS repo, on a branch.
- Test: `pnpm test` here (`node --test --experimental-strip-types test/*.test.mjs`); in the AuraOS repo through `node tools/run-tests.mjs --only=aurashelld`.

## Delegation (D112): this service acts for its caller, never as itself

- `provides[]` `shell` declares `delegation` (`never: ["stop_process"]`): the owner may grant an app selected tools
  (`interface.use`). Every request runs in `withRelayContext` (`src/mcp/serve.ts`), so each onward OS call carries the
  shell's relay note and the shell judges it as the caller. Without the note this service's token is an ordinary
  app's (fail closed, P2): never add an OS call outside a request, and never drop `osAuthHeaders` from one.
- Module-scope state (dedupe, read-loop brake, stop challenges) is keyed per caller (`src/caller.ts`): never add a
  cache or table without the caller in its key. A delegated caller never gets or answers a stop challenge, and
  `lock_screen off` is refused for it (the kernel refuses both as well).
- `test/delegation.test.mjs` runs every tool through the real route and checks the note on every onward call; a new
  tool needs a row in its `CASES` table.
