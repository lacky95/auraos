# core/src/setup (System Management): app setup and operating profiles (D108)

The sector rules are in `packages/core/AGENTS.md`. Design: D108 (`app-profiles-setup-review.md` §2–§5, §9). The Phase 8 decomposition keeps this as the `setup` module (A4).

## Files

- **`contracts.ts`** (contract leaf): states, the desired record, the resolution, digests, ports, D105 codes, the `app.setup.apply` payload, API/SDK views, hooks, audit, `app:setup-state`.
- **`resolve.ts`** (P1): `resolveEffective(input, ports)`, the one pure resolver (never a fallback; `shared` refused until BT-M2); `autoSelectableProfile` (decision 3: only the plan's `defaultProfile`; D16: a change never picks a profile) and `profileOptions`.
- **`merge.ts`** (P1): the merge rules and `effectiveManifestView` (a simple app gets its base back).
- **`requirements.ts`** (P1): requirement evaluation through the `ResolverPorts`: explicit (`setup`/profile, level, `when`), implied (Private Home, `instance` network, resources) and derived (`requirementsOf()` → `FEATURE_OF_NEED`). Only `supported` meets one; `resources.limits` (the app's own limits) also needs the runtime's `instances` constraint `supported` (D114 A3: the ports carry each full feature), else `requirement-unsupported` with missing `resources.limits.instances`.
- **`digest.ts`** (P1): `configDigestOf` (secrets by field name only) and `grantDigestOf` (`GrantBearing`), `sha256:<hex>` over canonical JSON.
- **`store.ts`** (P2): `SetupConfigStore`, the sealed `app:config:*` records (`read`, `compareAndSet`, `update`, `forgetInstallation` revoking handles via `vaultHandleRevoker`).
- **`state.ts`** (P2): `SetupStateMachine` over `AppHostStore.setSetup`: `state`, `begin`, `transition`, `progress`, `markReady` (the only way into `ready`), `desired` (tamper → `resetTampered`, once). Errors carry `code`.
- **`values.ts`** (P4): values by reference only: `setupConfigView`; `sidecarSetupValues` (`fromSetup` → literal, `map` must hold it, arrays refused; `fromSecret` → `{field, handle}`, read at create by `vaultSecretReader`); `secretReadableWithoutGrant`; `generateSetupSecrets`.
- **`service.ts`** (P3): `SetupService`, the engine and its gate. Resolve before writing; added privileges → one `app.setup.apply` bound to both digests; init in the maintenance start; `ready` only by `markReady`.
- **`boundary.ts`** (A4, leaf): `SetupBoundary`, the `SetupGate` subset other modules consume.
- **`ports.ts`** (P3, types only): `SetupEngineDeps`, the P9 `HomeEnvironmentPort`, `SetupGate`/`SetupEngine`. Wired by `system/compose.ts` `createSetupEngine` into AppManager `opts.setup`; the shell uses `getAppManager().setup`.
- **`approval.ts`**, **`hooks.ts`**, **`blocking.ts`** (P3): the approval payload and display (wording = @aura/ui `approvalSummary.ts`); `onSetup`/`onValidate` through the frozen `MaintenanceStarter` (none → fail closed); `blocked` on a lost grant, policy or feature, back to `ready` with the same digests.
- **`change.ts`** (P8): change plan, `setup.renames`, applied snapshot, `SetupChangeContract`.
- **`homeEnvironment.ts`** (P9, D107-a): the Private Home as home environment. `grantHomePrivate` (on the home user's `app.setup.apply`), `homePrivateAuthorized` (pure), `privateHomeSpawnPort` (AppManager `privateHome`), `privateHomeTeardown` (revocation; never reconfigures).
- **`index.ts`**: the module's public surface, re-exported by the core barrel. Named exports only; one region per work package.
- Related leaves: `config/schema.ts` (the field model) and `types/setupManifest.ts` (the manifest blocks).

## State it owns

- `app:config:<installationId>` and `app:config:<installationId>:u:<userId>`: the desired configuration (shared with D107-a), kernel-owned, MAC-sealed, CAS. No shell writes (D97).
- `app:config:<installationId>:applied`: the last applied configuration (P8).
- The `setup` summary on `apphost:install:<installationId>`, written only through `AppHostRegistry` (CAS).

## Invariants

- **Simple apps unchanged:** no `setup` and no `profiles` → no record, no state, `ready` by derivation; launch, spawn argv and `aura dev validate` identical.
- **Never a fallback:** an unmet required requirement, a missing grant, a policy `off` or an invalid field leaves NO effective configuration (D105 body); never Private→App Home, instance→shared network, unenforced limits or root.
- **Requests never grant:** profiles only add requests; authorization is the install approval, `app.setup.apply` (bound to `grantDigest` + `configDigest`) and existing grants.
- **A profile never lowers the approval level (D139):** `setupApplyClass` is forced + `fresh` for every item install or an admin grant asks the password for (the one list: `auth/privileged.ts`: docker, `*`, `#`, install-risk or GrantStore-privileged permissions, any Context key), as for the Private Home, a home sidecar and root; also when an approval grants a revoked item again (D15b). Plain items stay deferrable + session.
- **The owner's revoke wins:** a permission the owner removed in the settings overlay (`aura revoke perms`, also a standing revoke of a plain permission only a profile adds) is never authorized through `app.setup.apply`; a ready app becomes `blocked` at once (`recheck` from `/api/admin/manifest-edit`). Granting it again, or a new approved `app.setup.apply` that adds it, drops the revoke (`compose.ts` `setupPermissionAuthorized`). The same for Aura CLI capabilities (D15b: `aura revoke caps`, `tools.remove`, `setupToolAuthorized`) and explicit `grant` requirements (`setupGrantAuthorized`); never an automatic re-grant. MCP interface grants are not part of this.
- **A revocation is visible (D15/D15b amendment):** a ready app blocked by lost grants persists `error.revoked` (`SetupRevocation`: kind, name, regrant command, `revokedAt`/`revokedBy`, `changeSetup`) with the `blocked` state; the start refusal carries it in `details.revoked`; the owner gets one pinned notification (`notifyOwner`, best effort, after enforcement). Names only, never a value.
- **Secrets only as vault handles:** never in a record, digest, log, error body or CLI output. A sidecar spec and its hash carry a secret by reference (`secretEnv`), the value only reaches the container env.
- `ready` is written only by the engine, by CAS with the validated `configDigest`.
- **The gate** (`spawnContext`, `startIntent`, supervisor skip): `ready` and equal digests, else 409 `needs-setup`; only the engine's maintenance start passes while `initializing`; simple apps never reach it. Only the engine emits `app:setup-state`.
- **Decision 13:** refused or denied before init: still `ready`, running; from init on: stopped, a failure is `setup-failed`.
