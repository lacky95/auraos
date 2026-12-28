# core/src/flight (Presentation contracts)

**Responsibility:** window flight: update, notify, land, take off, list; the flight rules (`shell.flight`, requested and owner-granted, through `FlightPorts.grants.mayFly`; `flight.maxPerApp`, request normalization). **Labelled presentation** (D97 answer 4): stays in core until after the alpha; the headless kernel never needs it; only the `desktop` composition builds it, and in `server` every method answers `presentation-unavailable`. Status: implemented (wave 1, D2): `tracker.ts` (`createFlightTracker`, the region that was AppManager's) and `flight-notice.ts`; `bootSystem()` hands `createFlightTracker` to the AppManager in `desktop` only, and the facade delegates one line per member (without it, every member answers `presentation-unavailable`).

## Public contract
`types.ts`: `FlightTracker` (the AppManager flight members), `FlightRules` (what activities asks), `FlightPorts`, `FLIGHT_ERROR_CODES` (`code` on every thrown error; messages unchanged); flight writes the activity only through `ActivityFlightPort` (`setFlight`, `setTitle`); `FlightRules.clone` is the copy activities uses. `index.ts`: `CreateFlightTracker`, `createFlightTracker`, the notice helpers. Kernel sectors import it type-only: the tracker is handed in, its rules reach activities as `ActivityPorts.flight`.

## Allowed dependencies
`ActivityFlightPort` (activities), catalog manifests, the grant check (`FlightPorts.grants`, `system/compose.ts` `flightPermission`). No kernel sector imports this module at runtime (`kernel-presentation`).

## State it owns
No table of its own: a flight is an activity with `presentation: 'flight'`; flight is the one writer of that activity's `flight` field, through the activities port.

## Events
`activity:flightChanged` (owner `core/flight` in the OsEventBus `dep-check:event-owners` block); `activity:flightClosing|Kept|Action` are still emitted by the shell's `lib/flight/service.ts` (baselined `event-owner` entries, owner Phase 8).

## Tests
`core/test/flight-notice.test.mjs` (imports `dist/flight/flight-notice.js`); the contract suite `core/test/contracts/flight.contract.test.mjs` (cases registered in the file itself, so no `delegating` entry); `last-activity-close.test.mjs` drives takeoff/landing through the tracker and checks the facade with and without one.

## Decisions
D97 answer 4 (label now, relocate after the alpha); D73 headless.
