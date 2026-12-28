# Aura Docs — AuraOS system app

> Identity: `com.aura.docs` · a built-in system app of the AuraOS repo.

This file primes any coding agent working on this app (`CLAUDE.md` is only a
pointer to it). The general app primer (App Hosts, lifecycle, manifest, the
app contract, SDK, sidecars, UI rules, CLI) is the app template's
`AGENTS.md` (`packages/core/templates/app/AGENTS.md`); this file adds
only what is specific to Docs.

## What it is

The AuraOS documentation site: Fumadocs on Next.js in `fumadocs-site/`, pages
in `fumadocs-site/content/docs/*.mdx` (order in `meta.json` per folder). It
also serves the docs to agents as an MCP server (`provides[]` `docs`,
`/mcp`: `list_docs`, `search_docs`, `get_doc`; read-only), which
agents reach at `$OS_API_BASE/api/proxy/com.aura.docs/mcp` with their session
credential.

- **Docs follow the code.** A page describes what the AuraOS it ships with
  does; a feature's page lands on the branch that ships the feature.
- MDX is compiled: a bare `<Name>` or `{…}` in prose is JSX and breaks the
  whole build. Put such text in backticks or code blocks.
- **Status markers:** every page's frontmatter has `status` (`alpha`,
  `beta-planned`, `deprecated`, `internal-draft`) and, once its facts were
  checked against the code, `verified: "<version> @ <commit>"`. Planned work
  goes only in a `<Callout type="info" title="Beta: planned (not available)">`,
  a limitation in `<Callout type="warn" title="Known limitation">`.
- **Public pages only:** no decision ids, phases or trains, owner dates,
  private hosts or apps (use `com.example.*`, `box.aura.example.com`), and no
  internal process; maintainer policy lives in `tools/` and the AGENTS.md
  files. `test/public-hygiene.test.mjs` holds a baseline that only shrinks
  (`node scripts/public-hygiene.mjs --update`).
- Test: `pnpm test` here (`node --test test/*.test.mjs`); in the AuraOS repo
  through `node tools/run-tests.mjs --only=docs`.

## Raw runtime (`runtime: 'raw'`)

Docs is not an Astro app: the OS runs `entrypoint.sh` directly. Three things
differ from the default Astro path, and apps on other frameworks (Next.js,
SvelteKit, Nuxt, Remix) follow the same pattern (Docs: "Bring your own
runtime"):

1. **It ships `entrypoint.sh`** (no synthesised fallback; the runner errors
   out without it). The script execs the framework on `$APP_PORT`.
   **This app's entrypoint does NOT run `next dev`** in normal operation: a
   long-lived Next dev server grows without bound (11 GB on 2026-11-19), and
   with `backgroundService: true` this app lives as long as the shell. It
   execs `fumadocs-site/serve.mjs`, a small supervisor that runs `next build`
   when sources changed (stamp in `.next/aura-build.json`), serves with
   `next start` (heap capped via `DOCS_HEAP_MB`, default 768), watches
   `content/`, `app/`, `lib/` and the config files, and on an edit rebuilds
   into `.next-staging` while the old build keeps serving, then swaps and
   restarts. A placeholder answers `/api/lifecycle/health` with the identity
   body during the first build and the swap, so the spawn gate never times
   out. In a release the tree is read-only: a finished build is served without
   writing into it (`test/serve-read-only.test.mjs`).
   Edits show up after one build (~1 min). For heavy layout work: create
   the marker `.dev-mode` in this app's folder and `aura restart app
   com.aura.docs` (runs `next dev --turbo`); remove it and restart when done.
   Pre-warm a build with `node serve.mjs --build-only`.
2. **One build, served from `/`.** No Next `basePath`: the window opens on
   Docs' App Host, the runner calls `/api/lifecycle/*` directly, and the
   machine proxy strips `/api/proxy/com.aura.docs`, so the agents' MCP
   arrives as `/mcp`. serve.mjs owns `$APP_PORT` and passes every request to
   `next start` on a loopback port; that front keeps health answering while
   there is no `next start`.
3. **It serves the lifecycle endpoints and loads the runtime itself**, with
   the SDK's Next adapter `@aura/app-sdk/runtime/next`:
   `app/api/lifecycle/[...hook]/route.ts` (`createNextLifecycleRoutes`, which
   also checks the kernel's lifecycle token), the health route
   (`createNextHealthRoute`) and a middleware stamping
   `auraIdentityHeaders()` on every response. `app/layout.tsx` puts
   `AURA_RUNTIME_LOADER_JS` (`@aura/app-sdk/runtime/loader`) first in the
   head. The manifest's `proxy` flags switch parts of `/_aura/runtime.js` off
   per app; nothing is ever injected into the HTML.
