/**
 * The flight signals to the parent app (`activity:flightClosing`, `activity:flightKept`, `activity:flightAction`):
 * the Web Shell's flight service decides when (close veto, kept, an action button), the flight module emits them,
 * so each kernel event has one owner (D97 A2; moved out of shell lib/flight/service.ts in Phase 8 8.B).
 */
import { OsEventBus, type OsEvents } from '../ipc/OsEventBus.js';

export type FlightSignal = 'activity:flightClosing' | 'activity:flightKept' | 'activity:flightAction';

export function emitFlightSignal<E extends FlightSignal>(event: E, payload: OsEvents[E]): void {
  OsEventBus.emit(event, payload);
}
