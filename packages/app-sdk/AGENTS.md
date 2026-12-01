# @aura/app-sdk: the public app contract

Apps (in any sandbox) build on this package. It is a **client** of the kernel's HTTP and OS API, not part of the kernel. The principles are in the root `AGENTS.md`.

## Rules (enforced: `sdk-core`, `package-internals`)

- **Take only types from `@aura/core`** (plus its declared leaf subpaths). The SDK never imports the kernel root at runtime, because apps must not load kernel code.
- **The exports in `package.json` are the app contract.** Changing or removing one is a breaking change: version it (`auraContract`, Phase 6 G), document it, and keep old apps working or refuse them clearly.
- **Talk to the OS only through its API.**
  - No Docker access.
  - `src/sidecars.ts` runs sidecars through the OS only (`osSidecars()`): its direct-Docker mode is removed (Phase 6b, 6B.SDK), and the ARI coverage scan (`packages/core/test/ari-coverage.test.mjs`) keeps the SDK free of any runtime use.
- **Server-only modules stay off the root export.** `relay-context.ts` (D112: a delegating provider echoes the shell's relay note on its onward OS calls) uses `node:async_hooks`; `os-auth.ts` reads it through a global hook only, so a page bundle never loads it (`test/relay-context.test.mjs`).
- **Stay agent-agnostic (D96):** no product-specific config formats.

## Tests

`node tools/run-tests.mjs --only=app-sdk` (`test/*.test.mjs`, after `tsc`).
