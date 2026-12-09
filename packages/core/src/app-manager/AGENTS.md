# core/src/app-manager (Execution)

The sector rules are in `packages/core/AGENTS.md`. This module is the kernel's lifecycle engine and its busiest file set. Several streams work in it at once, so stay inside your assigned region.

## What lives here

- **`AppManager.ts`**: the facade (it stores the handles `system/compose.ts` builds): the kernel API the shell calls (`getAppManager()`): lifecycle, services and pools, previews, intents, enable state, activities, window flight (presentation, debt), manifests, interfaces, sidecars. Members and their Phase 8 modules: `node tools/arch/appmanager-regions.mjs`. New code uses its module handles (`mgr.lifecycle`, …; §3.3).
- **Runners:** `ContainerRunner.ts` and `ProotRunner.ts` implement `SandboxRunner.ts`. From 5b CR/PR they sit behind ARI modules in `core/src/runtimes/<id>/`. Both call one lifecycle client and health loop (`lifecycleClient.ts`, Phase 6: required hooks throw, optional ones answer JSON or null); a runner only names its destination and its proof of binding, and its differences are data (`LifecycleTraits`).
- **Resource managers:** `SidecarManager`, `MountManager`, `PortManager` keep the policy and drive the runtime's groups (`workloads`, `mounts`, `endpoints`), never `ContainerRunner`. A writable cross-uid mount is an idmapped bind or refused (`idmappedMounts`, D80).
  - **5b-2 D:** `ExecBridge` holds no engine (exec/logs through `workloads` and `logs`); builds go through the `build` group (`builder()`); the orphan scan is the runtimes' `orphans`, liveness `isRunning`; one `SpawnSpec` (`runtimes/spawnSpec.ts`). **Phase 6 D-S:** `SidecarManager` keeps the policy (who may act, the limit, tokens, tool grants, mounts, seed markers, readiness) and drives the runtime's `workloads` group (`runtimes/container/sidecars.ts`; golden `test/golden-workload-args.test.mjs`); without one it refuses (`capability-missing: sidecars`). **Phase 6 D-M:** `MountManager` keeps kinds, nesting, the D80 plan, declarations, fan-out and reconcile, and drives the `mounts` group (`runtimes/container/mounts.ts`). Spawn arg helpers: `runtimes/spawn/`.
  - **D106:** builds pass `DEFAULT_BUILD_LIMITS`; `builder()` refuses a runtime that doesn't enforce every limit (`requireLimits`).
  - **D107:** `services[].network: 'instance'` (default with `inheritHome`): mandatory (`requireNetworkIsolation`). `services[].userNamespaces` needs capability `userNamespaces`.
  - **D19 (D57):** a home sidecar's own volume subdirectories (`<appData>/.sidecars/<owner>/<vol>`) are handed to the identity it runs as before its create (`sidecarVolumeOwner.ts`, `chownTree` with `onlyFrom`): never through a symlink, another app's or user's area, or a previous owner that may be another principal; fail closed (`sidecar-volume-owner`). Records: `aura/runtime/.state/sidecar-volume-owners/` (kernel-private). No capability or privilege changes.
  - **Stream M:** `startMaintenance()` (no traffic yet), `updateInstance()` (`instanceUpdate.ts`); contract `maintenance.ts`.
  - **Engine helpers** (`engineSession`, `engineExec`, `engineLogs`) live in `DockerApi.ts` inside the boundary; an engine refusal is a neutral `RuntimeExecError` (`runtimes/types.ts`).
- Builds and tools: `builds/` (D4).

## Phase 8 contracts (Stage 0, frozen)

- **`lifecycle-types.ts`**: `InstanceLifecycle` and the ports other modules get (lookup, exit, hook, pool, liveness). Pool membership is instance state, here.
- **`desired-state-types.ts`** (D100, 8.DS): kernel-owned sidecar and mount desired state, no runtime ids.
- Other modules: `core/src/<module>/types.ts`; plan `tools/arch/appmanager-plan.json`; golden `test/facade-surface.test.mjs`.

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

## State

- **In memory:** instances (activities: `activities/`, Phase 8 D1).
- **Valkey:** `os:sidecars` (the limit).
- **Containers:** labels (`aura.token.nonce` and others).
- `os:app-enabled` is the catalog's (`catalog/keys.ts`, Phase 8 D5).

## Tests

- **Suites:** `node tools/run-tests.mjs --only=core`. Relevant files:
  - `lifecycle-*`, `instance-tokens`, `sidecar-*`, `mount-manager`, `port-manager`, `container-*`;
  - activities and intents: `test/contracts/activities*.contract.test.mjs` (D1).
  - lifecycle and facade (D7): `test/contracts/{lifecycle,facade-delegation}.contract.test.mjs`.
- **Goldens:** spawn argv in `test/golden-spawn-args.test.mjs` (from 5-pre). It must stay byte-identical through refactors.
