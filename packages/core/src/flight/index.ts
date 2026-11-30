/**
 * The flight module (D97 Phase 8, sector Presentation contracts): the frozen
 * contract and `createFlightTracker` (tracker.ts, the flight region that was
 * AppManager's, stream D2) with the flight-notice validation. Only the
 * `desktop` composition builds it (`bootSystem()`); kernel sectors import it
 * type-only. Not exported from the core barrel yet.
 */
export * from './types.js';
import type { FlightPorts, FlightRules, FlightTracker } from './types.js';
import { createFlightTracker } from './tracker.js';

export type CreateFlightTracker = (ports: FlightPorts) => FlightTracker & FlightRules;
export { createFlightTracker };
export { cleanNotice, patchOpensFlight, noticeClearsOnOpen } from './flight-notice.js';
export { emitFlightSignal, type FlightSignal } from './signals.js';
