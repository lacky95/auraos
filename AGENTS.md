# AuraOS: repository AGENTS.md

This is the root of the instruction hierarchy for every coding agent and human working on the AuraOS repository. `AGENTS.md` is canonical; each sits next to a `CLAUDE.md` that contains only `@AGENTS.md`. (The file `os/home-seed/AGENTS.md` is different: it is the primer seeded into a *user's* home inside a running AuraOS, not guidance for this repository.)

| Level | File | Says |
|---|---|---|
| System | `AGENTS.md` (this file) | architecture, philosophy, principles, how to work |
| Kernel | `packages/core/AGENTS.md` | kernel sectors and their directories, kernel-wide invariants, the composition root |
| Layers outside the kernel | `packages/shell/AGENTS.md`, `packages/app-sdk/AGENTS.md`, `packages/aura-cli/AGENTS.md` | server layer and Web Shell, the app contract, the CLI client |
| Modules | e.g. `packages/core/src/app-manager/AGENTS.md`, `packages/shell/src/lib/access/AGENTS.md` | specifics, only where useful |

Higher levels state principles; lower levels the specifics. Don't repeat a rule at two levels: link to it.

**Discovery:** start sessions at the worktree root. Claude Code loads a nested `CLAUDE.md` (and its `@AGENTS.md`) when it reads a file there; Codex joins `AGENTS.md` from the git root down and stops at 32 KiB (`pnpm arch`: chains under 28 KiB; record: `tools/arch/agents-discovery.md`).

## What AuraOS is (architecture in one screen)

An open, composable system platform for humans, applications and AI agents (`VISION.md`). One master container, `aura-<scope>-shell`, runs the **Application Kernel** and its servers; apps run in sandboxes beside it.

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
9. **No uncontrolled global singletons:** no new `globalThis` pin. The existing ones are listed in `packages/core/AGENTS.md` and `packages/shell/AGENTS.md`; each module creates its own until Phase 6 K moves them into the composition root.
10. **No presentation in the kernel:** no Web Shell, UI, Astro or React import, and no window or animation concepts in kernel sectors.
11. **Explicit composition:** wiring happens in one composition root (`bootSystem()`, Phase 6), not inside domain modules.
12. **Security, authorization and lifecycle invariants are preserved** by every change; a refactor never weakens one.
13. **Shared foundations stay minimal:** types, logger, the bus primitive, error codes. No grab-bag.
14. **Agent-aware, agent-agnostic, vendor-independent (owner invariant, D96):** "AuraOS must remain fully functional regardless of whether Claude Code, Codex or any other AI agent product exists. The core system defines generic contracts. Integrations consume those contracts and must not dictate the core architecture. Agent-aware. Agent-agnostic. Vendor-independent. No hardcoded coding agents in the kernel or core distribution." Moving product logic into another core package, adapter or layer is no fix. A new agent, app or service needs no kernel or shell change. `pnpm arch` rule `agent-agnostic`.

## Replaceability and language independence

- Design modules around **stable behavioural contracts** so a future implementation (for example in Rust) can replace a TS module and keep its contract, behaviour, security guarantees, state ownership, lifecycle semantics, error codes and dependents. It must pass the same contract and security tests (the ARI conformance kit is the model).
- At significant boundaries (ARI, providers, the HTTP API, events), pass **plain data**: no functions, class instances, `Map`s, emitters or internal state. Errors carry a stable `code`; don't make callers rely on `instanceof`.
- **Nothing speculative:** no RPC, native binding or process boundary without a concrete need; TS/Node through the beta.

## Rules for implementation agents

**Before you change a module, know:**
- its sector;
- its responsibilities;
- its public contracts;
- its allowed dependencies;
- the state it owns;
- its security invariants;
- the tests to run.

Read the `AGENTS.md` files from here down to the directory you work in.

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

- **`tools/dep-check.mjs`** enforces the import rules and the docs (rule `agents-docs`: CLAUDE.md siblings, chain budget, sector map).
- **Known violations:** `tools/dep-baseline.json`, each with an owning phase; it must shrink, only new ones fail.
- **System and VM tests:** the `auraos-e2e` repository (D95 levels L1–L5).

**Features, fixes, hotfixes (owner, 2026-11-28):** features and fixes go through the planned release train; hotfixes (live security, regressions, critical defects) through L5 on the exact SHA, then deploy. Never bypass a gate; unclear: ask the owner. Policy: `tools/release-policy.md`.

---

# Repository guide

pnpm monorepo. `packages/*` are the OS itself (shell, core, SDK, CLI, UI),
`apps/*` are the apps that run on it. The OS runs **inside a container** and
spawns each app as a sibling container or a PRoot process, so "the OS" and
"the thing you are editing" are the same working tree.

App-authoring docs live in `packages/core/templates/app/AGENTS.md`, the app
template `aura dev new` and the launcher wizard render (core `scopes/scaffold.ts`).
Edit them there; app `CLAUDE.md` files elsewhere are older copies.

## Running it

```sh
make up          # builds aura-base, then the shell (aura-<scope>-shell)
make restart     # restart the shell
make logs        # follow shell logs (app logs are prefixed [<appId>])
make ps          # Aura workloads, by label
```

The shell serves `http://localhost:3000`. Each app is its own Astro dev server
on a port in 4001–4999, reached through `/api/proxy/<appId>/<path>`.

Volumes: `aura-<scope>-…`. Act on the shell with `docker restart|exec aura-<scope>-shell`
(`make ps`; DNS alias `aura-shell`), not `docker compose`.

**You may be running inside the shell yourself** (`hostname`): restarting it, or killing its
`astro dev` (its foreground process), ends your session. Ask before doing either.

## The build model — read this before debugging "my change did nothing"

`packages/*` are consumed as **compiled `dist/`**, not source (`"main":
"./dist/index.js"`). The container entrypoint builds every package once at
startup and then runs `astro dev`; the only watcher is `@aura/cli`. Nothing
recompiles a library while the OS is up.

So a source edit under `packages/` is invisible to the running OS until:

```sh
docker exec aura-<scope>-shell pnpm --filter @aura/<pkg> build   # then restart the shell
```

Skipping it shows as a **500 on one route** (a new export) or a silently old value. The shell's own
pages and routes (`astro dev`) and `apps/*` need no rebuild; their `@aura/core` imports still come from `dist`.

## Verifying changes

UI: by hand at the desktop, or fetch `/api/proxy/<appId>/<page>` and assert on the HTML; check every
`var(--aura-color-*)` against `/api/os/theme.css`. VM tests: `auraos-e2e`. Tests and types: Validation above.

## Styling

The styling rules (classes vs `data-*`, `is:global` for injected rows, Tailwind `@source`, the closed set of theme tokens) are in `packages/shell/AGENTS.md`. They apply to the Web Shell and to every app's UI.

## Data, state, persistence

- `/data` is the only writable persistent tree (`AURA_DATA_DIR`); `/workspace` is the repo.
- App scopes, in priority order: `system` (`/workspace/apps`), `global` (`/data/scopes/global/apps`),
  `user` (`/data/scopes/users/<id>/apps`). `aura dev new` targets user/global.
- Aura Context: env/secrets (`ContextStore`, sealed; an app gets a key only if declared in
  `context[]` and granted, D120, `context/grantedContext.ts`) and volumes (`VolumeStore`).
  Server-internal: `/api/kv` rejects `context:*`; use `/api/os/context`, `/api/os/volumes`.
- KV namespaces are validated by regex in `packages/kv-store/src/types.ts`. A
  new namespace is a code change plus a rebuild, not just a new key.

## Conventions

- TypeScript strict, ES modules.
- Reverse-domain app ids; the app's directory name must equal `manifest.id`.
- Class names are for styling, `data-*` attributes are for JS hooks.
- After a write, render the row from the response; the follow-up list GET is reconciliation, and
  its failure is shown, never swallowed by a bare `if (!res.ok) return`.
- Apps are cooperating, not adversarial: PRoot is a filesystem sandbox, not a
  security boundary.

## Where things live

Layers: "What AuraOS is" above; also `packages/kv-store`, `packages/ui`, `apps/<id>`, `os/` (boot, home seed).
Start points: `core/src/system/bootstrap.ts` (`bootSystem()`), `core/src/app-manager/`, `shell/src/pages/api/proxy/[id]/[...path].ts`.
