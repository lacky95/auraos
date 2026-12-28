# Phase 8 composition plan (D97 §3.3; Stage 0 proposal for D7)

**Status (D7, 2026-11-30):** step 11 is `compose.ts` `composeAppManager` in today's construction order (catalog, interfaces, builds, lifecycle, activities, sessions, exec bridge, setup, flight, previews, supervisor; D57: no reorder), called from the named composition region of `bootSystem()`; the table below stays the target order, a reorder needs an owner proposal. `migrateContext` is a boot step built there (`contextMigrationStep`).

Not code: what D7 builds in `system/compose.ts` (construction) and `system/bootstrap.ts` (order), and the golden that holds it. Contracts: each module's `types.ts`, `app-manager/lifecycle-types.ts`, `setup/boundary.ts`, `interfaces/types.ts`, `types/kvPort.ts`. Member plan: `tools/arch/appmanager-plan.json`.

## Construction order in `bootSystem()` (step 5 of `bootKernel`, replacing `initAppManager(opts)`)

§3.3 sketched `catalog → lifecycle → sessions → previews → activities → supervisor → builds`. Reading the code changes two places: the lifecycle's spawn needs the build service (`ensureProductionBuild`, `provisionInBuilder` run inside `spawnInstance`), and the setup engine and the lifecycle need each other (the gate at spawn; the engine's maintenance start). Proposed order:

| # | Built | Gets (ports) | Notes |
|---|---|---|---|
| 0 | `kv: KvPort` (`defaultKv()`: after stream B the only call site, in `system/`) | — | stream B hands it to each key owner |
| 1 | `interfaces` registry (the class; two views) | instance lookup (late-bound) | `InterfaceCatalog` to consumers, `InterfaceRegistryWriter` to 3–5 only; custom layer hydrated here (D98 R2, unchanged position) |
| 2 | `catalog` = `createAppCatalog` | `setup` (late-bound), `appHosts`, `projections` = [intents (filled at 7), interfaces writer `reload`, keymap hook (desktop only)] | hydrates `os:app-enabled` in `init` |
| 3 | `builds` = `createBuildService` | ARI `builder(limits)`, catalog, lifecycle lookup (late-bound), paths | before the lifecycle: spawn uses it |
| 4 | `lifecycle` = the app-manager lifecycle engine | catalog, installations, `setup` (late-bound), interfaces writer, builds, runtimes, homes, identities, context, auth, appHosts | owns instances, pool membership, `os:sidecars`, D100 desired state (8.DS) |
| 5 | `setup` = `createSetupEngine` (exists, 7c) | its `SetupEngineDeps` over catalog + lifecycle (`MaintenanceStarter`) instead of `mgr` | resolves the late binding of 2 and 4 |
| 6 | `sessions` = `createExecutionContexts` | lifecycle lookup (`instanceHome`), catalog, homes, identities, context, auth | |
| 7 | `activities` = `createActivityService` | lifecycle (`ActivityLifecyclePort`: lookup, hook, pool claim, start/stop/resume, isRunning, refuseDisabled, the start gate, installationIdOf), catalog, supervisor (`startService`), `previewTitle` (a pure function of previews), `flight` rules (late-bound; null in `server`) | `IntentResolver` here; fills the intents projection of 2; hands `ActivityFlightPort` to 8 and `ActivityInstanceHooks` to the lifecycle's teardown (D1; the exit subscription with D7) |
| 8 | `flight` = `createFlightTracker` (**`desktop` only**) | `ActivityFlightPort`, catalog | `server`: the facade answers `presentation-unavailable` |
| 9 | `previews` = `createPreviewService` | lifecycle (`spawnPreview`, stop, forceKill, claimHostSlot, lookup, exit), activities (idle clock), catalog | after activities (reads activity counts) |
| 10 | `supervisor` = `createServiceSupervisor` | lifecycle (start/stop, lookup, pool, `reconcileInstances`), catalog, previews, setup, D100 reconciler | last: drives the others |
| 11 | `new AppManager({ lifecycle, catalog, builds, sessions, activities, flight, previews, supervisor, interfaces, setup })` | — | the constructor stores handles only (`facade-thin`) |

Late binding (2→5, 4→5, 3→4, 7→8) is a thunk `() => X | null` in the ports, as today's `setup: (mgr) => createSetupEngine(mgr)`: no module constructor calls another module before step 11 returns. The keymap registration leaves the kernel: a Web Shell hook registered by `bootSystem()` for `desktop` reads the catalog (removes the `kernel-presentation` baseline entry).

## `init()` as module calls (the existing boot-order golden, same order)

The `test/bootstrap.test.mjs` golden of `AppManager.init` stays byte-for-byte in meaning; D7 rewrites its markers from `this.<private>()` to module calls:

```
catalog.hydrateEnabledState()        ← await this.hydrateEnabledState()
readRespawnRecord(dataDir)           ← unchanged (lifecycle reads it)
catalog.init()                       ← await this.registry.init()  (+ projections, healToolchainShims via builds before it)
lifecycle.adoptOrphans()             ← this.adoptOrphans()
lifecycle.reconcileSurvivors()       ← await this.reconcileSurvivors()
lifecycle.stopTokenlessSurvivors()   ← await this.stopTokenlessSurvivors()
lifecycle.syncSidecars(1)            ← await this.syncSidecars(1)   (8.DS: desired-state reconcile here)
catalog.migrateAppHosts()            ← await this.migrateAppHosts()   (installation group: owner per lead decision)
lifecycle.migrateRuntimes()          ← await this.migrateRuntimes()
migrateContext()                     ← await this.migrateContext()    (unassigned: facade boot step or context port)
lifecycle.respawnFromRecord(respawn) ← this.respawnFromRecord(respawn)
supervisor.startReconciler()         ← this.startReconciler()            (D3: done)
supervisor.startPools()              ← the warm-pool kick-off loop          (D3: done)
setup.start()                        ← this.setup?.start()
supervisor.startServices()           ← this.startService(m.id) / this.start(m.id) loops (D3: done; services first, then autoStart)
```

`setup.start()` keeps its place (after the pool refill, before services). `migrateGrantInstallations` keeps its place between `migrateAppHosts` and `migrateRuntimes` (it is not in today's golden; D7 adds it); `migrateFlightGrants` (owner 2026-12-23, `shell.flight`) runs right after it.

## Golden extension (proposal for D7)

1. **Construction golden** (new test in `test/bootstrap.test.mjs`, the same `order()` helper over `system/compose.ts`): `createAppCatalog(` → `createBuildService(` → lifecycle factory → `createSetupEngine(` → `createExecutionContexts(` → `createActivityService(` → `createFlightTracker(` → `createPreviewService(` → `createServiceSupervisor(` → `new AppManager(`; plus an assertion that `createFlightTracker(` sits inside the `desktop` branch only.
2. **`init()` golden** rewritten to the module-call markers above; the order list is unchanged, only the spelling.
3. **Headless**: `headless-bootstrap` (auraos-e2e) proves nothing in `server` waits for `flight` or the keymap hook.
4. **No construction outside the root**: `facade-thin` (enforced from D7) plus a source assertion that no module file contains `new AppManager(` or calls another module's `create*(`.
