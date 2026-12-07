# core/src/supervisor (Execution)

**Responsibility:** services (`startService`, `stopService`), the autostart pass of `init()`, the reaction to an enable flip (`onEnabledChanged`, D9 S4: the facade's `setEnabled` only hands it to the catalog as its callback), warm-pool refill (`countPool`, refill), the reconciler timer. Kernel-internal (D93 G2). Implementation: `ServiceSupervisor.ts` (stream D3, moved verbatim from `AppManager.ts`; the facade delegates).

## Public contract
`types.ts`: `ServiceSupervisor` (`startService`, `stopService`, `countPool` + `startPools`, `startServices`, `startReconciler`, `dispose`, `onEnabledChanged`, and since D3 `scheduleRefill`, `skipBlocked`: the lifecycle's start, pool hand-off and respawn still ask for them), `SupervisorPorts`, `SupervisorSpawnPort`, `SUPERVISOR_ERROR_CODES`. `index.ts`: `CreateServiceSupervisor`, `createServiceSupervisor`. A disabled service is refused with the catalog's `appDisabledError` (`app-disabled`, 409, as before the move); unknown app and non-service are plain errors (messages unchanged).

## Allowed dependencies
Ports: lifecycle (`start`/`stop`, `InstanceLookupPort`, `InstancePoolPort.poolSize`, `InstanceLivenessPort.reconcileInstances`, `SupervisorTickPort` (`reconcileAdoption`, `reconcileLeftovers`), `SupervisorSpawnPort`: `spawnService`, `spawnPoolMember`, `refillPaused`), catalog, `previews.reapIdlePreviews`, the setup boundary (skip a blocked app, A2/A4), D100 `DesiredStateReconciler` (8.DS).

**A disabled app has no warm pool:** no refill from any path (`scheduleRefill`, `startPools`, the tick), and the tick (or a refill that lands after the disable) stops its idle pool members; claimed instances are the user's (the disable itself stops every instance).

## State it owns
Desired service state and refill counters (in memory), the timer. **Not** pool membership (instance state, the lifecycle's) and **not** the D100 desired-state record (`app-manager/desired-state-types.ts`).

## Events
None today.

## Tests
`core/test/contracts/supervisor.contract.test.mjs`: timer ticks keep the order of before the move (adoption retry, preview reap, lifecycle reconcile, pool top-up, orphan activities and sidecars; desired state last while none is handed in), blocked apps skipped, the refill cap, startServices order. The init order: `test/bootstrap.test.mjs`.

## Decisions
D97; D93 G2; D108 A2 (supervisor skip).
