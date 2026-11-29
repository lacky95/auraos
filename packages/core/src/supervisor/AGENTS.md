# core/src/supervisor (Execution)

**Responsibility:** services (`startService`, `stopService`), the autostart pass of `init()`, warm-pool refill (`countPool`, refill), the reconciler timer. Kernel-internal (D93 G2). Status: Stage 0 contract only; stream D3.

## Public contract
`types.ts`: `ServiceSupervisor` (`startService`, `stopService`, `countPool` + `startServices`, `startReconciler`, `dispose`), `SupervisorPorts`, `SUPERVISOR_ERROR_CODES`. `index.ts`: `CreateServiceSupervisor`.

## Allowed dependencies
Ports: lifecycle (`start`/`stop`, `InstanceLookupPort`, `InstancePoolPort`, `InstanceLivenessPort.reconcileInstances`), catalog, `previews.reapIdlePreviews`, the setup boundary (skip a blocked app, A2/A4), D100 `DesiredStateReconciler` (8.DS).

## State it owns
Desired service state and refill counters (in memory), the timer. **Not** pool membership (instance state, the lifecycle's) and **not** the D100 desired-state record (`app-manager/desired-state-types.ts`).

## Events
None today.

## Tests
`core/test/contracts/supervisor/`: timer ticks call the ports in the fixed order (preview reap, lifecycle reconcile, desired state, refill), blocked apps skipped.

## Decisions
D97; D93 G2; D108 A2 (supervisor skip).
