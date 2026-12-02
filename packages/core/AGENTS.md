# @aura/core: the Application Kernel

Read the root `AGENTS.md` first: it holds the principles. This file covers the kernel's sectors, the direction of dependencies between them, kernel-wide invariants and the known debt. Module files (for example `src/app-manager/AGENTS.md`) hold the specifics.

## What the kernel is

The kernel decides and owns state. It covers:
- app lifecycle and runtimes;
- identity, authorization and approvals;
- homes, context and volumes;
- the Interface Registry and host routing;
- installation, patches and updates.

It never presents anything, and it never transports anything itself. HTTP lives in `packages/shell` (the server layer); the CLI and the Web Shell are clients.

**It must work with no Web Shell (D73, D78).** Services start in `AppManager.init()` with no session, and `bootSystem()` boots the kernel eagerly at process start (Phase 6 K).

## Sectors (D97, owner-adopted)

Sectors are logical groups over the existing directories. There is no sector directory. Each module (a top-level directory under `src/`) belongs to exactly one sector.

`tools/dep-check.mjs` reads the block below. Adding, removing or renaming a module without updating it fails `pnpm arch`.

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
| **Foundation** (`types`, `logger`, `ipc`, `system`, `errors`, `index`) | the manifest schema and shared types, logging, error codes (D105), the event-bus primitive (`OsEventBus`), system identity (D47); the composition root `system/bootstrap.ts` (`bootSystem()`) and `system/compose.ts` (Phase 6 K, `system/AGENTS.md`); `index.ts` is the public barrel | any domain logic. **Foundation is leaf-only:** apart from the composition root and the barrel, it imports no other sector |
| **Execution** (`app-manager`, `scopes`, `runtimes`, `activities`, `supervisor`, `previews`, `sessions`) | the app, instance and activity lifecycle; supervision, services and pools; intents; sidecars, ports and mounts as runtime capabilities; the ARI and the runtime providers (`ContainerRunner`, `ProotRunner`); the spawn context | window flight and other presentation (debt); install and build policy |
| **Identity & Security** (`auth`, `permissions`, `approvals`, `security`, `identity`) | users, sessions, principals; grants; the authorizer; the approval state machine; the D64 security options and policy records; the credential vault lives in `context/CredentialVault.ts` | transport-side enforcement, which is `packages/shell/src/lib/access` |
| **Resource** (`context`, `users`, `homes`) | Context env and secrets (sealed), volumes, per-user data, Private and App Homes | mounts and ports (Execution until 5b G) |
| **Communication** (`interfaces`, `app-hosts`, `content`) | the Interface Registry, App Host routing and gateway contracts, content providers | sockets, HTTP and WS, which are server-layer transport |
| **System Management** (`nexus`, `patches`, `release`, `infra`, `updater`, `contract`, `capabilities`, `setup`, `catalog`, `builds`) | install and remove, sources, app contract checks, patch series, releases (incl. the 7a activation lock and crash points) and D94 infra, the self-updater, the capability registry, the `tools[]` allowlist (`capabilities/tool-allowlist.ts`, a leaf) and provisioning; app setup (D108); installed apps and builds (Phase 8) | grants (Identity & Security) |
| **Platform services** (`notifications`) | a system service reached through its contract; not a kernel sector (D97 §4) | kernel decisions |
| **Presentation contracts** (`theme`, `layout`, `keymap`, `flight`) | themes and icons, layout strategies, keymaps, window flight shared by the Web Shell, the SDK types and Settings; **outside the kernel boundary** (labelled now, relocated after the alpha) | anything the headless kernel needs |

## Dependency direction

- **Foundation** imports only Foundation. The exceptions are the composition root (`system/bootstrap.ts`, the order; `system/compose.ts`, the construction) and `index.ts` (the barrel). Only the barrel imports the composition root.
- **Kernel sectors** may import Foundation, and other sectors only through those sectors' contracts (leaf `types.ts` or `contracts.ts`, an `index.ts`). There must be no entanglement: if A imports B, then B's chain must not lead back into A.
- **Nothing in a kernel sector imports presentation contracts at runtime.** Type-only imports are allowed.
- **Platform services** may use kernel contracts; kernel sectors reach them only through a contract that is handed in.
- **Core never imports** `@aura/shell`, `@aura/ui`, `@aura/app-sdk`, `@aura/cli`, Astro, React or socket.io.

**`pnpm arch` enforces** `core-cycle`, `core-module-cycle`, `core-forbidden`, `foundation-leaf`, `kernel-presentation`, `contract-leaf`, `runtime-no-bus`, `agent-agnostic`, `core-deep-import`, `event-owner`, `kv-owner`, `no-install-data`, `interface-registry-readonly`, `contract-data-only`, `facade-thin`.

## Public contract

- **Today:** other packages import the root `@aura/core` (`src/index.ts`) or the declared leaf subpaths in `package.json` `exports`: `theme`, `keymap`, `setup-tickets`, `system-identity`, `runtime-master`, `system-apps`, `workload-env`, `logger`, `host-rules`, `aura-channel`.
- **Don't widen the barrel with implementation classes.** Phase 8 narrows it.
- **Inside core**, a cross-module import targets the other module's `index.ts`, a leaf (`types.ts`, `contracts.ts`, `keys.ts`, `ari.ts`) or a declared contract leaf (`CONTRACT_LEAVES` in `tools/dep-check.mjs`); Foundation is imported directly. The rest is baselined (Phase 8).
- **Module files** (contract, keys, events, invariants): `src/auth/`, `src/approvals/`, `src/nexus/`, `src/app-hosts/`, `src/app-manager/`, `src/runtimes/` each have an `AGENTS.md`.

## State ownership (kernel-wide)

| State | Owner | Notes |
|---|---|---|
| `user:<id>:…`, `user:policy:password`, `usersess:`, `grant:`, `audit:admin` | `auth` | also `user:policy:security` (`security`), `…:runtimes` (`runtimes`), `…:infra-validated` (`infra`), `user:capabilities:registry` (`capabilities`) |
| `approval:` | `approvals` | Lua compare-and-set; single use |
| `context:*` | `context` | never readable through `/api/kv` |
| `apphost:*`, `hosts:` | `app-hosts` | |
| `notif:*` | `notifications` | |
| `os:sidecars` | `app-manager` (`SidecarManager`) | editable through `/api/kv/os/sidecars` |
| `os:app-enabled` | `catalog` (`keys.ts`; hydrated in `init()`, persisted by `setEnabled` / `forgetEnabledState`) | Phase 6 K |
| `os:interfaces` | `interfaces` (`interfaces/custom.ts`) | hydrated by `bootSystem()` (D98 R2) |
| `/data/aura/boot/status.json` | `system` (`status.ts`) | readiness |
| Events (`OsEvents` in `ipc/OsEventBus.ts`) | the owner in its `dep-check:event-owners` block | rule `event-owner`; `app:*`: app-manager (`app:installed`/`removed`/`enabledChanged`: catalog); `activity:*`: activities; shell: baselined |
| Key prefixes in a module's `keys.ts` (`*_KV_PREFIXES`) | that module | rule `kv-owner`: auth, approvals, app-hosts, nexus (Phase 7); the rest in Phase 8 |

**Singletons pinned on `globalThis`** (two copies of core exist: the Astro SSR bundle and the Node `dist`):
- `AppManager`, `AuthServices`, `OsEventBus`, Nexus, `AppHostServices`;
- `LayoutStrategyRegistry`, `KeymapRegistry`, registry logins, the system identity cache;
- `NotificationService` (plus its hooks and cache).

The composition root constructs them (`system/AGENTS.md`); `auth/services.ts` and `app-hosts/services.ts` are accessors. Add no new pin.

## Kernel-wide invariants

- **Fail closed.** A runtime, home or identity that can't be provided securely refuses with a clear error; it never silently downgrades (ARI-4, D74, D89).
- **A missing approval client never auto-approves.** A pending approval expires.
- **Workload identity comes from the token,** never from the network address (D89). The kernel mints the token on every spawn.
- **The kernel reports runtime exits** (`app:crashed`, `app:stateChanged`); a runtime never emits on the bus (G1).
- **No local assumption is added** where D85 keeps multi-system open: `systemId` stays on records, refs are qualified.
- **Agent-agnostic (D96):** kernel code and contracts never name or special-case an agent product; products integrate from outside the core through generic contracts.
- **One capability model (D129–D133).** `capabilities` holds the one definition registry; grants and the authorizer stay in Identity & Security. Defined ≠ requested ≠ granted ≠ effective; user, app and system contexts are never implicitly merged; a session selection only restricts; identity, HOME, runtime, root and network never imply a capability. No second registry or authorization engine.
- **Authentication ≠ authorization; presentation ≠ grant (D112, D137, D138).** A valid instance token or an embed never authorizes a protected interface; an interface grant does. No app-specific exception in kernel code.
- **Audit names the actual actor and the authority used (D124);** a delegated app, agent or API caller is never recorded as the Owner.

## Known debt

`tools/dep-baseline.json` is the one list: each entry names its owning phase; it must shrink (`pnpm arch` reports fixed entries).

**Phase 8 (committed):** AppManager becomes a facade over the modules above (contracts in their `types.ts`; plan `tools/arch/appmanager-plan.json`).

## Tests

| What | Where |
|---|---|
| Core suites | `node tools/run-tests.mjs --only=core`, or `pnpm --filter @aura/core test`. A test file must be listed in `package.json` `scripts.test` to run |
| Contract and golden tests | `test/*golden*`; ARI conformance (`test/ari-conformance/**`) from 5b. Reuse that pattern for module contract tests |
| Known failures | the auraos-e2e repo, `docs/known-failures.md` |

## Extending or replacing a module

- **A new module:**
  - put it in a sector, in the block above;
  - give it a leaf contract file;
  - declare the keys and events it owns;
  - add contract tests;
  - add an `AGENTS.md` when other agents will work in it.
- **A replacement implementation** (TS or another language) keeps the module's contract, its error codes, the state it owns and its security tests, and passes the same contract and conformance suite.
- **At provider boundaries** (ARI first), pass plain data only.
