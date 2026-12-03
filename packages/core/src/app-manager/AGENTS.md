# core/src/app-manager (Execution)

The sector rules are in `packages/core/AGENTS.md`. This module is the kernel's lifecycle engine and its busiest file set. Several streams work in it at once, so stay inside your assigned region.

## What lives here

- **`AppManager.ts`** (about 4,000 lines at 5-main, about 85 public methods): it is the kernel API the shell calls (`getAppManager()`, 105 shell files). It handles:
  - lifecycle (`init`, adoption, reconciler, start, stop, kill, pause, resume, `stopAll`);
  - services, warm pools, previews and intents;
  - enable state;
  - activities and navigation;
  - window flight (presentation, debt);
  - manifests, interfaces, sidecars and usage.
- **Runners:** `ContainerRunner.ts` and `ProotRunner.ts` implement `SandboxRunner.ts`. From 5b CR/PR they sit behind ARI modules in `core/src/runtimes/<id>/`.
- **Resource managers:** `SidecarManager`, `MountManager`, `PortManager`, typed to the container backends (`runtimes/container/backends.ts`, 5b G), never to `ContainerRunner`; names come from `runtimes/container/names.ts`. A writable cross-uid mount is an idmapped bind or refused (`idmappedMounts`, D80).
  - **5b-2 D:** `PortManager` keeps the policy and drives the runtime's `endpoints` group; `ExecBridge` holds no engine (sidecar exec/logs through `workloads`, instance logs through the module's `logs`); builds and provisioning go through the `build` group (`AppManager.builder()`); the orphan scan is the runtimes' `orphans`, liveness is `isRunning` only; the one `SpawnSpec` comes from `runtimes/spawnSpec.ts`. `MountManager` and `SidecarManager` still hold their Docker mechanism (rows D-M, D-S: Phase 6, `ari-coverage.test.mjs` `PHASE6`).
  - **Engine helpers** (`engineSession`, `engineExec`, `engineLogs`) live in `DockerApi.ts` inside the boundary; an engine refusal is a neutral `RuntimeExecError` (`runtimes/types.ts`).
- **System Management parts that still live here:** `AppRegistry`, `appBuild`, `BaseImage`, `tool-provision`, `provisioning`. They move out in the Phase 8 decomposition.
- **`AppRegistry` sources** (ADR 0052 of the native host): scope directories (watched) and **provided manifests** (`setProvided`): a runtime provider's catalog, delivered over its remote connection, whitelisted and projected by `runtimes/remote/catalog.ts` (sandbox forced to the provider's runtime, no permissions, namespace fixed at enrollment, intent priority -1), installed in the `user` scope (`ScopedManifest.providedBy`). Precedence: a provided manifest supersedes a directory manifest of the same id only when that one names the same runtime as `sandbox` (a stale copy); any other directory manifest wins. A disconnected provider's entries stay for `CATALOG_GRACE_MS` (persisted across a kernel restart), then they are withdrawn (`app:removed`; the installation record stays, so an owner approval survives). AppManager only wires it (`applyProvidedCatalog`).

## Rules

- **Don't add new responsibilities to `AppManager.ts`.**
  - New lifecycle behaviour goes in a focused file with its own contract, which AppManager calls.
  - New presentation behaviour doesn't belong in the kernel.
  - Phase 8 decomposes AppManager behind a facade. Code you add now should already have that shape.
- **Don't add a kind check** (`sandbox === 'container'` or `'proot'`) outside the runtime modules. Ask `AppManager.instanceCapabilities()` (effective: the runtime's, narrowed by the installation) instead (ARI, 5b G; `ari-coverage.test.mjs` fails on a new one).
- **Runners don't import `OsEventBus`.** They report exits through `onExit`; the kernel emits `app:*` (G1).
- **Keep the `SandboxRunner` and ARI arguments plain data.** The spawn context carries no functions and no live objects.
- **Collaborators are passed in.** Don't fetch them from `globalThis` or import a sibling module's `services.ts`. The auth services arrive as `opts.auth` from the composition point (5b K removed the `AppManager ↔ auth/services` cycle).
- **Every spawn mints a workload token** (D89). A container without one is never adopted.
- **How a spawn runs is decided in `spawnContext`, from leaf decisions in `identity/`:** the root request (`execution.ts`), the host account (`hostAccount.ts`, ADR 0078: a `host-account` runtime starts only a declared and owner-approved installation), then the runtime's identity capability. Each refusal throws a coded error; none falls back.
- **An activity opens only on an instance that can host one** (`canHostActivity` in `types/lifecycle.ts`): never on one whose start was refused or failed (`error`) or that is going away; `openActivity` throws `instance-not-running` and the caller starts the app again, so a refused start leaves no empty window.

## State

- **In memory:** instances, activities and flights.
- **Valkey:** `os:sidecars` (the limit).
- **Containers:** labels (`aura.token.nonce` and others).
- **Debt:** `os:app-enabled` is persisted by shell routes. AppManager takes it over in Phase 6 K.

## Tests

- **Suites:** `node tools/run-tests.mjs --only=core`. Relevant files:
  - `lifecycle-*`, `instance-tokens`, `sidecar-*`, `mount-manager`, `port-manager`, `container-*`;
  - `intent-dispatch` (12 known failures: it uses a fake `this`, because nothing can construct AppManager in a test yet).
- **Goldens:** spawn argv in `test/golden-spawn-args.test.mjs` (from 5-pre). It must stay byte-identical through refactors.
