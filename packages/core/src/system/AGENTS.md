# core/system: identity, readiness and the composition root (Foundation)

Principles: root `AGENTS.md`; sectors and direction: `packages/core/AGENTS.md`.

## Public contract
- `bootSystem(opts): SystemHandle` (`bootstrap.ts`): boots the kernel once per process; idempotent across module copies (the handle is pinned as `aura.system`). `getSystem()`, `restartKernel()` (soft restart), `shutdownSystem(reason)`.
- `types.ts` (leaf): `SystemHandle` (incl. `baseImage`: the process-wide `aura-base` image, handed to the app manager; Phase 8 D4), `BootStatus` (`status.json` v1), `BootHook` (`layer: server|webshell`, `phase: beforeApps|ready`), `Composition`.
- `systemIdentity.ts` (D47); `systemName.ts` (D164: the readable name, a changeable label beside the `systemId`, never an identity), `systemApps.ts` (leaf), `status.ts`, `kvBootstrap.ts` (the KV seed; its defaults are handed in).
- D116 M2 tooling (leaves, plain data, no other sector): `stepJournal.ts` (`StepJournal`: an ordered, crash-resumable step journal with recorded pre/post state, exact newest-first rollback until `finalize()`; each step's apply/revert must be idempotent) and `userIdMigrationReport.ts` (the read-only dry-run report of `default` → UUIDv7: a generated inventory over every Valkey key, classified by `USER_ID_FAMILIES` with owning module and action; an unclassified key blocks; a digest the run executes; it binds the planned changes, not the counts of history or revoked families). `stepJournal.ts` is also the subpath `@aura/core/step-journal` (D116 M2 and D121 O11 share it: own `kind`, dir, plan, finalize). The M2 run itself is identity's: `auth/userIdMigration.ts`; `bootKernel` calls it (first boot before `loadOwnerId`, soft restart before the app manager) with its own stores.
- `reidentifyData(dataDir)` (`bootstrap.ts`, D47, Q-P8-5): `aura system reidentify` on a copied `/data` with the shell stopped. It runs its own Valkey on `/data/kv` (refused while one serves it), re-seals what identity.key and the Context master key seal (each store's own `rekey`), invalidates the inherited credentials (`revokeAll`, `endAll`, `cancelOpen`, the lifecycle tokens), then replaces the staged keys, instance-token.key and the system id and key. Counts only.

## The composition root (D97)
- `compose.ts` constructs the service singletons (`AuthServices`, `AppHostServices`) and hands the notification service its collaborators; it runs when the barrel loads. `bootstrap.ts` is the order. Only these two files and the barrel may import other sectors, and only the barrel imports them (`pnpm arch`).
- Domain modules receive collaborators (AppManager `opts.auth`, `opts.appHosts`, `contractScan`); they never fetch them.
- **The AppManager facade (Phase 8 D7):** `compose.ts` `composeAppManager(opts, make)` builds its modules in today's order (catalog, interfaces, builds, the restart orchestration (`app-manager/restart.ts`; the Web Shell's window placement only in `desktop`, BootOptions `restartPlacement`), the lifecycle engine, activities, sessions, the exec bridge, setup, flight in `desktop` only, previews, the supervisor) and the Context migration boot step (`contextMigrationStep`); the ports reach the facade late-bound. `bootstrap.ts` calls it in its named "D7 composition region" with `initAppManager` as `make`; the facade's constructor only stores the handles (`app-manager/facadeModules.ts`). Golden: `test/bootstrap.test.mjs` (construction order and the region).

## Boot order (golden: `test/bootstrap.test.mjs`)
0. D94 IC-5: the infrastructure config applied to this process before any outbound call (`infra/kernel.ts` `loadInfrastructure()`: CA, proxy routing with internal traffic direct, env, live reload; `status.json.infra`); no config changes nothing; 1. identity first (A2), then `early` (mode-file migration); 2. Valkey, KV seed, the infrastructure seed (O2 policy, bootstrap credentials into the System Context), retired admin credential, notification sweeper; 3. `beforeApps` hooks; 4. Context files, volumes; 5. AppManager (enable state in its `init()`, custom interfaces, `init()`: adoption, boot reconciliation, respawn, services); 6. `kernelReadyAt`, then `ready` hooks (server layer first; Web Shell only in `desktop`).

## State it owns
- `/data/aura/boot/status.json` (atomic rename; `systemId`, `kernelReadyAt`, `firstRequestAt`, `services`, `hooks`, `infra`, `stoppedAt`).

## Invariants
- Init never depends on a request (D78); the server layer starts it (`server.mjs`, the dev plugin).
- A hook never fails the boot; a broken `system.json` never blocks it (reported in `identity`).
- One shutdown sequence (D77), under 8 s: hooks (Web Shell first, 3 s), respawn record frozen, reconciler, notifications, KV, Valkey. Container workloads keep running and are adopted.

## Tests
`node tools/run-tests.mjs --only=core` (`bootstrap.test.mjs`); the Headless acceptance test `hardening/phase6/headless-bootstrap` (auraos-e2e).
