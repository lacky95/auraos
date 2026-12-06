# AuraOS: repository AGENTS.md

The root of the instruction hierarchy for every agent and human working on this repository. `AGENTS.md` is canonical; each sits next to a `CLAUDE.md` containing only `@AGENTS.md`. (`os/home-seed/AGENTS.md` is different: the primer seeded into a *user's* home in a running AuraOS.)

Levels: this file (architecture, principles, how to work) → `packages/core/AGENTS.md` (kernel sectors, invariants, composition root) and the layer files `packages/{shell,app-sdk,aura-cli}/AGENTS.md` → module files where useful (e.g. `packages/core/src/app-manager/`, `packages/shell/src/lib/access/`). Higher levels state principles, lower levels specifics. Don't repeat a rule at two levels: link to it.

**Discovery:** start sessions at the worktree root. Claude Code loads a nested `CLAUDE.md` (and its `@AGENTS.md`) when it reads a file there; Codex joins `AGENTS.md` from the git root down and stops at 32 KiB (`pnpm arch`: chains under 28 KiB; record: `tools/arch/agents-discovery.md`).

## What AuraOS is (architecture in one screen)

A self-hosted WebOS for humans and their agents (`VISION.md`). One master container, `aura-shell`, runs the **Application Kernel** and its servers; apps run in sandboxes beside it.

```
Clients      Web Shell (packages/shell pages, components) · aura CLI (packages/aura-cli) · apps via SDK (packages/app-sdk)
Server       packages/shell: API routes, middleware, server/*.mjs (gateway, WS proxy, SSE), non-UI lib/
Kernel       packages/core: sectors Execution, Identity & Security, Resource, Communication, System Management, Foundation
ARI          runtime providers (container, PRoot) behind the runtime contract
Host infra   Docker, /data, Valkey (packages/kv-store)
```

- **A modular monolith** in Node.js/TypeScript through the alpha and beta (D97). No microkernel, no process per module, no universal RPC, no module framework.
- **The kernel works without presentation** (D73, D78): services start with no session, approvals never auto-approve without a client, and from Phase 6 the kernel boots eagerly with no Web Shell build.
- **Runtime-, shell- and agent-agnostic** (ARI, D73, D96): runtimes plug in behind ARI; the Web Shell is one client; no agent product's config enters the kernel.

## Philosophy

Simple by default. Modular by design. Replaceable by contract. Language-independent at meaningful boundaries. Agent-agnostic by design. Integrated as one system.

**Architectural integrity is as important as new functionality.** AuraOS is meant to be a large, long-lived, community-developed platform. Never trade a boundary for short-term convenience.

## Engineering principles (mandatory)

1. **Separation of concerns:** one responsibility per module; the kernel decides, the server transports, clients present.
2. **High cohesion, low coupling:** depend on few modules, and on their contracts.
3. **Explicit public contracts:** other modules use a module's declared entry points (`index.ts`, leaf `types.ts`/`contracts.ts`), never its implementation files. Contracts live in **leaf files** that import no other module at runtime.
4. **Dependency inversion where it pays:** pass collaborators in (constructor, `bootSystem()`); don't fetch them from a global.
5. **Clear state ownership:** each Valkey key prefix, file under `/data` and event type has one owning module. Others go through the owner's API. Never write another module's state.
6. **Encapsulation:** no reaching into another module's internals or private state.
7. **Controlled cross-sector dependencies:** follow the direction rules in `packages/core/AGENTS.md`.
8. **No unintended cycles:** between files, or between modules through real import chains.
9. **No uncontrolled global singletons:** no new `globalThis` pin. The existing ones (and why) are listed in `packages/core/AGENTS.md` and `packages/shell/AGENTS.md`.
10. **No presentation in the kernel:** no Web Shell, UI, Astro or React import, and no window or animation concepts in kernel sectors.
11. **Explicit composition:** wiring happens in one composition root (`bootSystem()`, Phase 6), not inside domain modules.
12. **Security, authorization and lifecycle invariants are preserved** by every change; a refactor never weakens one.
13. **Shared foundations stay minimal:** types, logger, the bus primitive, error codes. No grab-bag.
14. **Agent-aware, agent-agnostic, vendor-independent (owner invariant, D96):** "AuraOS must remain fully functional regardless of whether Claude Code, Codex or any other AI agent product exists. The core system defines generic contracts. Integrations consume those contracts and must not dictate the core architecture. Agent-aware. Agent-agnostic. Vendor-independent. No hardcoded coding agents in the kernel or core distribution." Moving product logic into another core package, adapter or layer is no fix. A new agent, app or service needs no kernel or shell change. `pnpm arch` rule `agent-agnostic`.

## Replaceability and language independence

- Design modules around **stable behavioural contracts**: a future implementation (e.g. Rust) replaces a TS module keeping its contract, behaviour, security guarantees, owned state, lifecycle semantics, error codes and dependents, and passes the same contract and security tests (the ARI conformance kit is the model).
- At significant boundaries (ARI, providers, the HTTP API, events) pass **plain data**: no functions, class instances, `Map`s, emitters or internal state. Errors carry a stable `code`, not `instanceof`.
- **Nothing speculative:** no RPC, native binding or process boundary without a concrete need; TS/Node through the beta.

## Rules for implementation agents

**Before you change a module, know** its sector, responsibilities, public contracts, allowed dependencies, owned state, security invariants and tests: read the `AGENTS.md` files from here down to the directory you work in.

- **Never bypass a boundary silently.** If the task conflicts with a boundary, a dependency rule or an ownership rule, stop and name the conflict, then propose a fix (a contract method, an event, a moved responsibility). Don't import around it, and don't add a baseline entry to make the check pass.
- **Changes need coordinated review** when they touch shared contracts (core exports, ARI, the manifest schema, the HTTP API, events), cross-sector dependencies or these principles.
- **Keep the docs true:** when you change a contract, a dependency rule or an ownership boundary, update the `AGENTS.md` that states it in the same commit. The docs explain why; the checks prevent violations.
- **Decisions are binding.** The D-numbers named in these files are owner decisions; don't reopen them in code. Capabilities, authorization, composition: read `CAPABILITIES.md`.

## Validation

```sh
pnpm arch                               # architecture dependency check (tools/dep-check.mjs, D97)
node tools/dep-check.mjs --report       # module graph: sizes, fan-in and fan-out, cycles
node tools/run-tests.mjs --only=<pkg>   # unit, contract and golden suites (runs pnpm arch first; never in /workspace)
pnpm check --only=<pkg>                 # the same in a capped throwaway container (D106, os/release/check.mjs)
pnpm security                           # security gate
pnpm typecheck
```

- **`tools/dep-check.mjs`** enforces the import rules and the docs (`agents-docs`: CLAUDE.md siblings, chain budget, sector map). Known violations: `tools/dep-baseline.json`, each with an owner; it must shrink, only new ones fail.
- **System and VM tests:** the `auraos-e2e` repository (D95 levels L1–L5).

**Features, fixes, hotfixes (owner, 2026-11-28):** features and fixes go through the planned release train; hotfixes (live security, regressions, critical defects) through L5 on the exact SHA, then deploy. Never bypass a gate; unclear: ask the owner. Docs: Release policy.

---

# Repository guide

pnpm monorepo: `packages/*` are the OS (shell, core, SDK, CLI, UI), `apps/*` the apps on it. The OS runs
**inside a container** and spawns each app as a sibling container or a PRoot process. App-authoring docs:
`packages/aura-cli/src/templates/app/AGENTS.md` (what `aura dev new` copies into every app).

## Running it

```sh
make up          # builds aura-base, then the shell (container aura-shell)
make restart     # restart the shell container
make logs        # follow shell logs (app logs are prefixed [<appId>])
make ps          # Aura workloads, by label
```

The shell serves `http://localhost:3000`; each app is an Astro server on a port in 4001–4999, reached through
`/api/proxy/<appId>/<path>`. Volumes are named after the compose project. Act on the shell with
`docker restart|exec aura-shell`, not `docker compose`. **You may be running inside `aura-shell` yourself**
(`hostname`): restarting it or killing its `astro dev` ends your session. Ask first.

## The build model — read this before debugging "my change did nothing"

`packages/*` are consumed as **compiled `dist/`** (`"main": "./dist/index.js"`). The entrypoint builds every
package once, then runs `astro dev`; only `@aura/cli` is watched. A source edit under `packages/` is invisible
to the running OS until:

```sh
docker exec aura-shell pnpm --filter @aura/<pkg> build   # then restart the shell
```

Skipping it shows as a **500 on one route** (a new export) or a silently old value. Shell pages and routes and
`apps/*` need no rebuild; their `@aura/core` imports still come from `dist`.

**Verifying UI:** by hand, or fetch `/api/proxy/<appId>/<page>` and assert on the HTML; check every
`var(--aura-color-*)` against `/api/os/theme.css`. Styling rules: `packages/shell/AGENTS.md` (apply to every app's UI).

## Data, state, persistence

- `/data` is the only writable persistent tree (`AURA_DATA_DIR`); `/workspace` is the repo.
- App scopes, in priority order: `system` (`/workspace/apps`), `global` (`/data/scopes/global/apps`), `user` (`/data/scopes/users/<id>/apps`).
- Aura Context: env/secrets (`ContextStore`, sealed; a key only if declared in `context[]` and granted, D120) and volumes (`VolumeStore`); `/api/kv` rejects `context:*` (use `/api/os/context`, `/api/os/volumes`).
- KV namespaces are validated by regex (`packages/kv-store/src/types.ts`): a new one is a code change plus a rebuild.

## Conventions

- TypeScript strict, ES modules. Reverse-domain app ids; the app's directory name equals `manifest.id`.
- Classes for styling, `data-*` for JS hooks. After a write, render the row from the response; the follow-up
  list GET is reconciliation, and its failure is shown, never swallowed by a bare `if (!res.ok) return`.
- PRoot is a filesystem sandbox, not a security boundary.

## Where things live

Layers above; also `packages/kv-store`, `packages/ui`, `apps/<id>`, `os/` (boot, home seed). Start points:
`core/src/system/bootstrap.ts` (`bootSystem()`), `core/src/app-manager/`, `shell/src/pages/api/proxy/[id]/[...path].ts`.
