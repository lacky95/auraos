/**
 * The window-flight contract (D97, Phase 8 Stage 0; frozen for wave 1, stream D2).
 * Presentation contracts sector: labelled, stays in core until after the alpha
 * (D97 answer 4), never needed by the headless kernel. In the `server`
 * composition every method answers the coded error `presentation-unavailable`.
 * Contract leaf: data, error codes, ports; type-only imports (rule `contract-data-only`).
 *
 * Method names and shapes are the AppManager members they serve (module `flight`).
 *
 * dep-check:ports FlightTracker FlightRules FlightPorts
 */
import type { ActivityFlightPort } from '../activities/types.js';
import type { AppActivity, FlightNotice, FlightPatch, FlightState } from '../types/activity.js';
import type { AppManifest } from '../types/manifest.js';

export const FLIGHT_ERROR_CODES = [
  'presentation-unavailable', 'activity-not-found', 'flight-invalid', 'flight-not-permitted', 'flight-limit',
] as const;
export type FlightErrorCode = typeof FLIGHT_ERROR_CODES[number];

/** Events only flight emits (today `activity:flightChanged`; `flightClosing/Kept/Action` come from routes: the D2 stream moves them or baselines them). */
export type FlightEvent = 'activity:flightChanged' | 'activity:flightClosing' | 'activity:flightKept' | 'activity:flightAction';

/** The flight tracker: owns the flight rules and events; the flight record lives on the activity (written through ActivityFlightPort). */
export interface FlightTracker {
  updateFlight(activityId: string, patch: FlightPatch, by?: string): FlightState | null;
  notifyFlight(activityId: string, notice: FlightNotice | null, by?: string): FlightState | null;
  landFlight(activityId: string, by?: string): boolean;
  /** Async since `shell.flight` is a grant (owner, 2026-12-23): the grant is read before the flight starts. */
  takeOffActivity(activityId: string, init?: Partial<FlightState>, by?: string): Promise<FlightState>;
  getFlights(): AppActivity[];
}

/** What activities asks of flight when an activity opens as a flight (ActivityPorts.flight). */
export interface FlightRules {
  /** Rejects with `flight-not-permitted` (`FlightPorts.grants.mayFly` is false) or `flight-limit` (`flight.maxPerApp`). */
  assertMayFly(appId: string, manifest: AppManifest): Promise<void>;
  /** Throws `flight-limit` at `flight.maxPerApp`. Synchronous: asked again right before a flight is written (two opens may have passed `assertMayFly` together). */
  assertFlightRoom(appId: string, manifest: AppManifest): void;
  /**
   * Validates and fills a flight request (`flight-invalid` on a bad rect, edge, mode or action list).
   * Phase 8 D2, 2026-11-29: `defaults` is the manifest's `flight` block (`defaultMode`, `defaultSize`,
   * `maxPerApp`, …), not a `FlightState`: added because every caller passes `manifest.flight`.
   */
  normalize(req: Partial<FlightState>, defaults?: AppManifest['flight']): FlightState;
  /**
   * A deep copy of a flight state (what events and results carry, never the live record).
   * Phase 8 D2, 2026-11-29: added because activities (`activity:opened`) copies a flight and cannot
   * import flight at runtime (`kernel-presentation`).
   */
  clone(flight: FlightState): FlightState;
}

export interface FlightPorts {
  activities: ActivityFlightPort;
  catalog: { getManifest(appId: string): AppManifest | undefined };
  /**
   * Whether the app holds `shell.flight` (owner, 2026-12-23): requested in its manifest AND granted by the
   * owner to this installation. False when the grant cannot be read (fail closed). From the composition root.
   */
  grants: { mayFly(appId: string): Promise<boolean> };
}
