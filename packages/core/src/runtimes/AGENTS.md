# core/src/runtimes (Execution): ARI

The sector rules are in `packages/core/AGENTS.md`. This module is the Aura Runtime Interface: the contract between the kernel and a runtime, the registry and the one resolver. Design: `ari-phase-draft.md` §2; plan `phase5b-plan.md` §3.

## Files

- **`ari.ts`**: the contract (`ARI_VERSION`, `RuntimeDescriptor`, `AuraRuntime`, `RuntimeModule`, `SpawnSpec`, `SessionSpec`, health, endpoint, `ariRefusal`). **`types.ts`**: capabilities (`RUNTIME_CAPABILITY_KEYS`), errors, the settings record. **`requirements.ts`**: `requirementsOf()`, `requestNeeds()`, `instanceCapabilities()` (per instance). **`workloadEnv.ts`**: the `AURA_*` a session must never see vs may see (`@aura/core/workload-env`; a golden test covers every variable the spawn args set). These four are contract leaves (`pnpm arch` rule `contract-leaf`): no runtime import of another core module.
- **`registry.ts`**: registration (refuses an ARI above `ARI_VERSION`, a bad id or descriptor, a duplicate), settings (migrated by `settingsVersion`; failure disables the runtime, never guessed values), health, `suggest`, `resolve`.
- **`settingsStore.ts`**: the sealed `user:policy:runtimes` record (owned here); ARI-3 overrides (`checkOverride`: the one check, dry run and write; `setOverride`: CAS); `runtimeSettingsRevision`. **`migrateLegacy.ts`**: D75, `resolutionOf`, `migrationReport` (read-only).
- **`container/`** (5b CR): the container module over `ContainerRunner` (handed in; no runtime import of app-manager), its groups, `names.ts` (`containerName()`, the one Docker name rule), `backends.ts` (until Phase 6), `networks.ts`, `diagnostics.ts`, `endpoints.ts`. **`spawnSpec.ts`**: `buildSpawnSpec()` (one spec per start; A4). **`proot/`** (5b PR): placement-aware, pool refused clearly; groups `tools` only; actions `info`, `inspectRootfs`, `bench`, `version`, `baseInstall`, `upgrade` (routes authorize and audit; actions only execute, by argv). **`builtins/index.ts`**: `BUILTIN_RUNTIMES`. **`remote/`**: the remote runtime (a provider elsewhere dials in over one connection, `WS /api/os/runtimes/remote`; ADR 0053/0058 of the native host): `protocol.ts` (the wire, a leaf), `index.ts` (`RemoteRuntimeHub`, one module per enrolled provider, registered by AppManager at boot; enrollment by a one-time host-operator code for `runtime.enroll:<id>`, then an Ed25519 signed challenge per connect; calls forwarded as data; a persisted mirror answers the synchronous members: `pid: null`, no endpoint, no pids; `survivesShellRestart`, adoption from the mirror; while disconnected `unavailable`, instances unknown; reconcile on reconnect). Owns `<dataDir>/aura/runtimes/remote/<id>/{provider,instances}.json` (0600). **`hostTools.ts`**: the `tools` group over the host allowlist dir (symlink mode reported `conditional`, `enforcement: advisory`). **`respawn.ts`** (5b RS): the kernel record of instances on non-surviving runtimes; `AppManager.init()` respawns them, the desktop only maps windows (`respawnedInstance`, `app:respawned`).

## Rules

- **Boundary shapes are plain data:** no `Map`, function or class instance in a spec, a result, an exit or usage; every refusal has a `code` (`runtimeRefusal()`). Callers check codes, not `instanceof`.
- **One needs derivation:** every capability need comes from `requirementsOf()` / `requestNeeds()`. Don't compute needs anywhere else.
- **Groups are neutral and honest (D100):** `adoption`, `sessions`, `workloads`, `tools`, `usage`, `endpoints`, `build`; present exactly when their feature is supported (`GROUP_FEATURE`, refused at `register`); feature-less: `logs`, `diagnostics`, `orphans`, `actions`. Opaque refs, never a PID, container name, host path or engine handle at the contract. The kernel reaches groups through the registry, never a concrete runner. `mounts` and workload create move behind ARI in Phase 6 (`ari-coverage.test.mjs` `PHASE6`): add no new bypass.
- **Features are a derived view** (`featuresOf`, one table over the capabilities; `featureOverrides` only refines). Refusals carry a `category` (`CATEGORY_OF_CODE`); live operations return a `RuntimeOperationResult` with a terminal state.
- **Capabilities are honest and exhaustive.** A new flag goes into `RuntimeCapabilities`, `CAPABILITY_ORDER`, every module and the conformance kit in one change. A false capability fails closed, never downgrades.
- **Never auto-pick a runtime (Q17).** `suggest` only names candidates.
- **No installation changes runtime without a recorded decision (D75).** An override is capability-checked when set and at every start.
- **G1:** a runtime reports exits through `onExit` only; it never imports `OsEventBus`. The kernel emits `app:*`.
- **D89:** `SpawnContext.instanceToken` is mandatory; every runtime injects `AURA_INSTANCE_TOKEN`.
- **A4:** host paths (`appDir`, `instanceDataDir`, tools dir, `home.hostPath`) only reach a runtime with `hostFilesystem`.
- **D64/D92:** every runtime switch is a security option (`runtimes`, `proot-host`, `runtime-install`).
- **R9:** the module activation record and the capability validator (`ariRefusal`, `missingCapabilities`) are written to be reused for system-service providers (BT-S); keep them provider-neutral.
- Golden argv (`test/golden-spawn-args.test.mjs`) stays byte-identical unless the owner approves a listed diff.

## Tests

`test/ari-conformance/kit.mjs` (`describeRuntime`, run by `ari-conformance.test.mjs` for every module, a fake, the reference mock provider `ari-conformance/mock.mjs` and the remote module over the wire to `ari-conformance/remote-mock.mjs`), `remote-runtime.test.mjs`, `ari-coverage.test.mjs`, `ari-negative.test.mjs`, `ari-modules.test.mjs`, `ari-contract.test.mjs`, `runtimes.test.mjs`, `runtime-overrides.test.mjs`, `golden-spawn-args.test.mjs`.
