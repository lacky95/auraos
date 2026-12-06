# @aura/core: the Application Kernel

Read the root `AGENTS.md` first: it holds the principles. This file covers the kernel's sectors, the direction of dependencies between them, kernel-wide invariants and the known debt. Module files (for example `src/app-manager/AGENTS.md`) hold the specifics.

## What the kernel is

The kernel decides and owns state: app lifecycle and runtimes; identity, authorization and approvals; homes, context and volumes; the Interface Registry and host routing; installation, patches and updates. It never presents or transports anything: HTTP lives in `packages/shell` (the server layer); the CLI and the Web Shell are clients.

**It works with no Web Shell (D73, D78):** `bootSystem()` boots the kernel eagerly at process start; services start in `AppManager.init()` with no session.

## Sectors (D97, owner-adopted)

Sectors are logical groups over the existing directories (no sector directory). Each module (a top-level directory under `src/`) belongs to exactly one sector; `tools/dep-check.mjs` reads the block below, so adding, removing or renaming a module without updating it fails `pnpm arch`.

```text dep-check:sectors
foundation: types logger ipc system errors index config
execution: app-manager scopes runtimes activities supervisor previews sessions
identity-security: auth permissions approvals security identity
resource: context users homes
communication: interfaces app-hosts content
system-management: nexus patches release infra updater contract capabilities setup catalog builds
platform-services: notifications
presentation-contracts: theme layout keymap flight
```

| Sector | Responsibility | Not here |
|---|---|---|
| **Foundation** | the manifest schema and shared types, logging, error codes (D105), the event-bus primitive (`OsEventBus`), system identity (D47); the composition root `system/bootstrap.ts` (`bootSystem()`) and `system/compose.ts` (`system/AGENTS.md`); `index.ts`, the public barrel | domain logic. **Leaf-only:** apart from the composition root and the barrel, it imports no other sector |
| **Execution** | the app, instance and activity lifecycle; supervision, services and pools; intents; sidecars, ports and mounts; the ARI and the runtime providers; the spawn context and sessions | presentation; install and build policy |
| **Identity & Security** | users, sessions, principals; grants; the authorizer; the approval state machine; Linux identities; the D64 security options and policy records (the credential vault is `context/CredentialVault.ts`) | transport-side enforcement (`packages/shell/src/lib/access`) |
| **Resource** | Context env and secrets (sealed), volumes, per-user data, Private and App Homes | mounts and ports (Execution) |
| **Communication** | the Interface Registry, App Host routing and gateway contracts, content providers | sockets, HTTP and WS (server-layer transport) |
| **System Management** | install and remove, sources, app contract checks, patch series, releases (activation lock, crash points), D94 infra, the self-updater, the capability registry and `tools[]` allowlist, app setup (D108), installed apps and builds | grants (Identity & Security) |
| **Platform services** | a system service reached through its contract; not a kernel sector (D97 §4) | kernel decisions |
| **Presentation contracts** | themes and icons, layout strategies, keymaps, window flight shared by the Web Shell, the SDK types and Settings; **outside the kernel boundary** (relocated after the alpha) | anything the headless kernel needs |

## Dependency direction

- **Foundation** imports only Foundation, except the composition root (`system/bootstrap.ts`, the order; `system/compose.ts`, the construction) and the barrel `index.ts`, the only importer of the composition root.
- **Kernel sectors** import Foundation, and other sectors only through their contracts (leaf `types.ts`/`contracts.ts`, `index.ts`). No entanglement: if A imports B, B's chain never leads back into A.
- **No kernel sector imports presentation contracts at runtime** (type-only is fine).
- **Platform services** may use kernel contracts; kernel sectors reach them only through a contract that is handed in.
- **Core never imports** `@aura/shell`, `@aura/ui`, `@aura/app-sdk`, `@aura/cli`, Astro, React or socket.io.

**`pnpm arch` enforces** these rules (`RULES` in `tools/dep-check.mjs`, with their reasons).

## Public contract

- **Today:** others import the root `@aura/core` (`src/index.ts`) or the leaf subpaths in `package.json` `exports` (`theme`, `keymap`, `setup-tickets`, `system-identity`, `runtime-master`, `system-apps`, `workload-env`, `logger`, `host-rules`, `aura-channel`, `step-journal`).
- **Don't widen the barrel with implementation classes.** Phase 8 narrows it.
- **Inside core**, a cross-module import targets the other module's `index.ts`, a leaf (`types.ts`, `contracts.ts`, `keys.ts`, `ari.ts`) or a declared contract leaf (`CONTRACT_LEAVES` in `tools/dep-check.mjs`); Foundation is imported directly. The rest is baselined (Phase 8).
- **Module files** (contract, keys, events, invariants): each module with a contract of its own has an `AGENTS.md` beside its code.

## State ownership (kernel-wide)

| State | Owner | Notes |
|---|---|---|
| `user:<id>:…`, `user:policy:password`, `usersess:`, `grant:`, `audit:admin` | `auth` | also `user:policy:security` (`security`), `…:runtimes` (`runtimes`), `…:infra-validated` (`infra`), `user:capabilities:registry` (`capabilities`) |
| `approval:` | `approvals` | Lua compare-and-set; single use |
| `context:*` | `context` | never readable through `/api/kv` |
| `apphost:*`, `hosts:` | `app-hosts` | |
| `notif:*` | `notifications` | |
| `os:sidecars` | `app-manager` (`SidecarManager`) | editable through `/api/kv/os/sidecars` |
| `os:app-enabled` | `catalog` (`keys.ts`) | hydrated in `init()`, persisted by `setEnabled` / `forgetEnabledState` |
| `os:interfaces` | `interfaces` (`interfaces/custom.ts`) | hydrated by `bootSystem()` (D98 R2) |
| `/data/aura/boot/status.json` | `system` (`status.ts`) | readiness |
| Events (`OsEvents` in `ipc/OsEventBus.ts`) | the owner in its `dep-check:event-owners` block | rule `event-owner`; `app:*`: app-manager (`app:installed`/`removed`/`enabledChanged`: catalog); `activity:*`: activities; shell: baselined |
| Key prefixes in a module's `keys.ts` (`*_KV_PREFIXES`) | that module | rule `kv-owner` (auth, approvals, app-hosts, nexus, catalog) |

**Singletons pinned on `globalThis`** (core loads twice: the Astro SSR bundle and the Node `dist`; a pin makes both graphs share one instance): `AppManager`, `AuthServices`, `AppHostServices`, `NotificationService` (hooks, cache), the system handle and identity cache, registry logins: constructed through the composition root (`system/AGENTS.md`). Created at first import instead: `OsEventBus` (the Foundation primitive), Nexus (`nexus/singleton.ts`, rebuilt when its code changes), and the presentation contracts' `KeymapRegistry`, `LayoutStrategyRegistry`. Add no new pin.

## Kernel-wide invariants

- **Fail closed.** A runtime, home or identity that can't be provided securely refuses with a clear error; it never silently downgrades (ARI-4, D74, D89).
- **A missing approval client never auto-approves.** A pending approval expires.
- **Workload identity comes from the token,** never from the network address (D89). The kernel mints the token on every spawn.
- **The kernel reports runtime exits** (`app:crashed`, `app:stateChanged`); a runtime never emits on the bus (G1).
- **No local assumption is added** where D85 keeps multi-system open: `systemId` stays on records, refs are qualified.
- **Agent-agnostic (D96):** kernel code and contracts never name or special-case an agent product; products integrate from outside the core through generic contracts.

## Known debt

`tools/dep-baseline.json` is the one list: each entry names its owner; it must shrink (`pnpm arch` reports fixed entries). Report-only rules print their findings without failing; a rule becomes enforced only with its findings at 0 or individually owner-approved. AppManager is a facade (Phase 8, rule `facade-thin`).

## Tests

`node tools/run-tests.mjs --only=core` (a test file runs only if listed in `package.json` `scripts.test`). Contract tests: `test/contracts/`, `test/*golden*`, ARI conformance (`test/ari-conformance/**`): reuse that pattern. Known failures: auraos-e2e `docs/known-failures.md`.

## Extending or replacing a module

- **A new module:** a sector in the block above, a leaf contract file, its declared keys and events, contract tests, an `AGENTS.md` when other agents work in it.
- **A replacement** (TS or another language) keeps the contract, error codes, owned state and security tests, and passes the same contract and conformance suite; provider boundaries (ARI first) take plain data only.
- **Remaining language-independence blockers** (owner: beta unless named): the manifest schema exists only as zod (`types/manifest.ts`; a JSON Schema export is BT7); events are an in-process emitter (the `OsEvents` map and its JSON payloads are the contract); the `globalThis` pins above stand in for injection; some state is still reached through `defaultKv()` outside its owner (rule `kv-owner` covers the modules with a `keys.ts`).
