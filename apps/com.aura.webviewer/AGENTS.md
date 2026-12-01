# Webviewer — AuraOS system app

> Identity: `com.aura.webviewer` · a built-in system app of the AuraOS repo
> (until 0.2.0 it was `com.aura.browser`, "Browser").

This file primes any coding agent working on this app (`CLAUDE.md` is only a
pointer to it). The general app primer (App Hosts, lifecycle, manifest, the
app contract, SDK, sidecars, UI rules, CLI) is the app template's
`AGENTS.md` (`packages/aura-cli/src/templates/app/AGENTS.md`); the Aura Docs
have the full guides (MCP `search_docs` / `get_doc`). This file adds only
what is specific to Webviewer.

## What it is

A viewer for local web pages (web views, HTML; PDF and images later) and Aura
apps. Not a search browser: the address bar takes addresses only.

- The address bar takes an http(s) address or an Aura ref
  (`src/lib/omnibox.ts`, the same shape as MarkLayer's): an app id
  (`com.aura.sentinel`), an instance (`com.aura.terminal-6`) or an activity
  (`com.aura.terminal-6#a17`), optionally `aura:` in front. Text that is
  neither is not searched.
- An Aura ref opens the app in its own window (explicit MAIN intent; an
  activity ref gets a new window of its instance, apps cannot focus one).
  System apps are refused by the OS (D45) and stay so (D104: targets are
  normal apps only). When D104 `apps.embed` is live, a normal app is shown
  inside the viewer instead (owner, 2026-12-01).
- Cached content (`file:///notes/a.md`, or `/notes/a.md` in the bar):
  files under the instance data dir (`src/lib/content-store.ts`, path rule
  and content types in `src/lib/content-types.ts`), served raw by
  `src/pages/files/[...path].ts` (sandbox CSP, nosniff). They never load in
  the engine: the viewer panel (`src/scripts/content-viewer.ts`, loaded on
  demand) shows them. Markdown: marked + DOMPurify. JSON/YAML: the
  `@andypf/json-viewer` tree. HTML: a sandboxed `srcdoc` frame. XML/code:
  CodeMirror, read-only. Every text kind has a RAW switch; content that does
  not parse falls back to a simpler view with a one-line hint
  (`src/lib/view-choice.ts`).
- MCP (`provides[]` "mcp", `/api/mcp`, `src/lib/mcp.ts`, stateless JSON-RPC
  like Sentinel's): `open` (target = web address, cached file or Aura ref;
  mode reuse / new / flight), `set_content` (content + contentType [+ path,
  base64, open]), `get_content`, `list_content`, `remove_content`,
  `list_windows`. Windows go through `src/lib/os-windows.ts` with this
  instance's token. Flights need the manifest's `system.overlay`. Reuse
  reaches a live page through the page channel (`src/lib/channel.ts`,
  `api/channel`, SSE + ack); without one the window is reloaded at the
  address.
- An Astro app on the default app path (`auraAppIntegration()`, SDK lifecycle factories).
- Built-in apps are read-only on an installed AuraOS; they change only in the AuraOS repo, on a branch.
- Test: `pnpm test` here (`node --test --experimental-strip-types test/*.test.mjs`); in the AuraOS repo through `node tools/run-tests.mjs --only=webviewer`.
