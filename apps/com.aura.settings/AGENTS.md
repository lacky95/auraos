# Settings — AuraOS system app

> Identity: `com.aura.settings` · a built-in system app of the AuraOS repo.

This file primes any coding agent working on this app (`CLAUDE.md` is only a
pointer to it). The general app primer (App Hosts, lifecycle, manifest, the
app contract, SDK, sidecars, UI rules, CLI) is the app template's
`AGENTS.md` (`packages/aura-cli/src/templates/app/AGENTS.md`); the Aura Docs
have the full guides (MCP `search_docs` / `get_doc`). This file adds only
what is specific to Settings.

## What it is

OS settings — themes, workspaces, general preferences. UI over the OS KV (no longer a content provider). Also serves the Interface Registry as an MCP server.

- An Astro app on the default app path (`auraAppIntegration()`, SDK lifecycle factories).
- Built-in apps are read-only on an installed AuraOS; they change only in the AuraOS repo, on a branch.
- **About** (`src/pages/about.astro`): the **Host system** block reads the machine through `osClient.asi` (ASI, ADR 0043; manifest permission `asi.os.read`) and says "not available" without a native host; the **AuraOS container** block is `/api/os/about` (the container, not the host).
- No test suite of its own yet; add one as `scripts.test` in `package.json` and name it here.
