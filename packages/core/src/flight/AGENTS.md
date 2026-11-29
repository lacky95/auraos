# core/src/flight (Presentation contracts)

**Responsibility:** window flight: update, notify, land, take off, list; the flight rules (`system.overlay`, `flight.maxPerApp`, request normalization). **Labelled presentation** (D97 answer 4): stays in core until after the alpha; the headless kernel never needs it; only the `desktop` composition builds it, and in `server` every method answers `presentation-unavailable`. Status: Stage 0 contract only; stream D2 moves the code and `app-manager/flight-notice.ts`.

## Public contract
`types.ts`: `FlightTracker` (the AppManager flight members), `FlightRules` (what activities asks), `FlightPorts`, `FLIGHT_ERROR_CODES`. `index.ts`: `CreateFlightTracker`.

## Allowed dependencies
`ActivityFlightPort` (activities), catalog manifests. No kernel sector imports this module at runtime (`kernel-presentation`).

## State it owns
No table of its own: a flight is an activity with `presentation: 'flight'`; flight is the one writer of that activity's `flight` field, through the activities port.

## Events
`activity:flightChanged`; `activity:flightClosing|Kept|Action` (emitted by routes today: D2 moves them or names them in the wave-1 plan).

## Tests
`core/test/flight-notice.test.mjs` (moves along); a contract suite under `core/test/contracts/flight/`.

## Decisions
D97 answer 4 (label now, relocate after the alpha); D73 headless.
