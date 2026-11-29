# core/src/activities (Execution)

**Responsibility:** the activity model: open, close, back stack, navigation, breadcrumbs, activity state save and collect, and intents (`startIntent` with its D108 `setup-required` variant, `IntentResolver`). **Not here:** window flight (`flight`), instances (`app-manager`). Status: Stage 0 contract only; stream D1 moves the code (phase8-plan.md §3.2).

## Public contract
`types.ts` (contract leaf): `ActivityService` (the AppManager activity members, same names and shapes), `StartIntentResult`, `ActivityFlightPort`, `ActivityPorts`, `ACTIVITY_ERROR_CODES`. `index.ts`: the contract and `CreateActivityService`. The facade (`AppManager`) delegates one line per member.

## Allowed dependencies
Ports only, from `bootSystem()`: lifecycle (`InstanceLookupPort`, `InstanceExitPort`, `InstanceHookPort`, `InstancePoolPort`, `start`/`stop`), catalog manifests, the setup boundary (A4), the flight rules (null in `server`). Type-only imports of Foundation and contract leaves.

## State it owns
The activity table and per-instance counters (in memory), activity state records. An activity's `flight` field is written only through `ActivityFlightPort.setFlight`.

## Events
`activity:opened`, `activity:closed`, `activity:focus`, `activity:navigated`, `activity:breadcrumbChanged`, `activity:stateSaved`.

## Tests
Contract suite `core/test/contracts/activities/` (§3.5) with an in-memory alternative under `contracts/alt/`; the 12 known `intent-dispatch` failures become contract cases.

## Decisions
D97 (decomposition), D108 A2/A4 (setup-required, verbatim).
