# Terminal (native) — AuraOS system app

> Identity: `com.aura.nativeterminal` · a built-in system app of the AuraOS repo.

This file primes any coding agent working on this app (`CLAUDE.md` is only a
pointer to it). The general app primer is the app template's `AGENTS.md`
(`packages/aura-cli/src/templates/app/AGENTS.md`). This file adds only what is
specific to this app.

## What it is

Development app for Aura Native (milestone 1): its manifest declares
`nativeApp: "foot"`. A Web Shell in a native host with ANDI presentation
(`presentation.scene`, `@aura/core/andi`) shows each
activity as that native application's window (Shell side:
`packages/shell/src/lib/presentation/`). Any other client loads the app's
web page, a notice that a native host is required.

- Raw runtime: `entrypoint.sh` runs `server.js` (node:http, no dependencies, so
  no `package.json`: it is not a pnpm workspace package),
  which answers the lifecycle contract (every hook a no-op) and serves the notice.
- The native process is started by the native host on the Shell's request
  through the TEMPORARY development bridge interface `aura-native-dev`
  (`packages/shell/src/lib/presentation/devLauncher.ts`; not ANDI, not a
  contract); the permanent path is an ARI runtime provider (open decision
  D5). AuraOS never runs it itself, and this app's sandbox says nothing about
  the native process's isolation.
- No test suite of its own.
