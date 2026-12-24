# @aura/cli: the `aura` command

The CLI is a **client**: the host operator's and the user's way into AuraOS when there is no desktop (D73). The principles are in the root `AGENTS.md`.

## Rules (enforced: `package-internals`)

- **Its contract with the OS is the HTTP API.** Use `@aura/core` only for shared schemas and pure helpers (manifest schema, contract lint, patch-series helpers), never to drive kernel state directly.
  - **Debt:** `logs`, `exec` and `jump` still shell out to `docker` (`commands/verbs.ts`). Phase 5 stream X replaces that with API routes.
- **Owner actions go through approvals** (`aura approve`, operator tickets). The CLI never decides authorization itself.
- **The app template and its generator are in core** (`packages/core/templates/app`, `scopes/scaffold.ts`; Decision A, 2026-12-23): `aura dev new` renders the files with `buildScaffoldFiles` from `@aura/core` and sends them to `/api/admin/scaffold`, so it and the launcher's wizard create identical apps. Don't fork the template or the manifest renderer here.

## Tests

`node tools/run-tests.mjs --only=aura-cli` (`test/run.mjs`).
