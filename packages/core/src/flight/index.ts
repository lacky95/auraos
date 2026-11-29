/**
 * The flight module (D97 Phase 8, sector Presentation contracts). Stage 0: the
 * frozen contract and the factory signature only; stream D2 moves the flight
 * region of AppManager.ts and `app-manager/flight-notice.ts` here. Only the
 * `desktop` composition builds it. Not exported from the core barrel yet.
 */
export * from './types.js';
import type { FlightPorts, FlightRules, FlightTracker } from './types.js';

export type CreateFlightTracker = (ports: FlightPorts) => FlightTracker & FlightRules;
