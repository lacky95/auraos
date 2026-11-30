# core/src/activities (Execution)

**Responsibility:** the activity model: open, close, back stack, navigation, breadcrumbs, activity state save and collect, and intents (`startIntent` with its D108 `setup-required` variant, `IntentResolver`). **Not here:** window flight (`flight`), instances and warm-pool membership (`app-manager`). Status: the region moved from AppManager.ts verbatim (stream D1, phase8-plan.md §3.2); the facade delegates one line per member.

## Public contract
`types.ts` (contract leaf): `ActivityService` (the AppManager activity members, same names and shapes, incl. `navigateBackTo`), `StartIntentResult`, `ActivityFlightPort`, `ActivityPorts`, `ActivityLifecyclePort`, `ActivityInstanceHooks`, `ACTIVITY_ERROR_CODES`. `index.ts`: the contract, `createActivityService` / `CreateActivityService`, `ActivityModule` (the service plus `intents`, `flightPort` and the hooks, as the composition root holds it), the intent helpers (`IntentResolver.ts`). Implementation: `ActivityService.ts`.

## Allowed dependencies
Ports only, from `bootSystem()` (the facade's constructor until D7): lifecycle (`ActivityLifecyclePort`: lookup, `callOptionalLifecycle`, the pool hand-off `claimPoolMember`, start/stop/resume, `isRunning`, `refuseDisabled`, the D108 start gate and `installationIdOf`), catalog manifests, the supervisor's `startService`, previews' `previewTitle`, the flight rules (null in `server`: a flight request answers `presentation-unavailable`). Runtime imports only of Foundation (`types`, `ipc`) and contract leaves.

## State it owns
The activity table and per-instance activity-id counters (in memory), activity state records, the intent filter index (rebuilt by the catalog's `intents` projection). An activity's `flight` and `title` are written by flight only through `ActivityFlightPort`.

## Lifecycle hooks (until D7)
The lifecycle calls `ActivityInstanceHooks` at its teardown points, where AppManager purged before: `purgeActivitiesOfInstance` (stop, force-kill, an unexpected exit, the reconciler's dead-instance pass), `forgetInstance` (when the instance record goes), `pruneOrphanActivities` (the reconciler's orphan pass). D7 replaces them with the `InstanceExitPort.onExit` subscription.

## Events
`activity:opened`, `activity:closed`, `activity:focus`, `activity:navigated`, `activity:breadcrumbChanged`, `activity:stateSaved` (owner `core/activities` in the OsEventBus `dep-check:event-owners` block).

## Tests
Contract suite `core/test/contracts/activities/suite.mjs` (§3.5), registered by `activities.contract.test.mjs` (this module) and `activities-alt.contract.test.mjs` (the in-memory alternative `contracts/alt/memory-activities.mjs`); the cases register in those files, so no `delegating` entry. The 12 former `intent-dispatch` known failures are its cases; `intent-dispatch.test.mjs` keeps the intent wire helpers, `intent-resolver.test.mjs` the scoring, `last-activity-close.test.mjs` the D101 close result with flight.

## Decisions
D97 (decomposition), D101 (close result), D108 A2/A4 (setup-required, verbatim).
