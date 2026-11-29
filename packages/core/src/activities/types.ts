/**
 * The activities contract (D97, Phase 8 Stage 0; frozen for wave 1, stream D1).
 * Activities, navigation, the back stack, breadcrumbs, activity state and
 * intents (`startIntent`, `IntentResolver`). Contract leaf: data records, error
 * codes and port interfaces only, type-only imports (rule `contract-data-only`).
 *
 * Every method has the name, parameters and result of the AppManager member it
 * serves (tools/arch/appmanager-plan.json, module `activities`).
 *
 * dep-check:ports ActivityService ActivityPorts ActivityFlightPort
 */
import type { IntentMatch, Intent } from '../app-manager/IntentResolver.js';
import type { InstanceExitPort, InstanceHookPort, InstanceLifecycle, InstanceLookupPort, InstancePoolPort, LaunchUser } from '../app-manager/lifecycle-types.js';
import type { OperationalBlock } from '../contract/types.js';
import type { SetupBoundary } from '../setup/boundary.js';
import type { ActivityCloseResult, ActivityRestoreSeed, AppActivity, FlightState } from '../types/activity.js';
import type { AppManifest } from '../types/manifest.js';

/** Error codes (`code` on the thrown error; messages unchanged). The intent codes are IntentResolver's. */
export const ACTIVITY_ERROR_CODES = [
  'activity-not-found', 'instance-not-found', 'manifest-gone', 'service-instance', 'activities-unsupported', 'max-activities',
  'state-not-json', 'state-too-large',
  'conflicting-target', 'unknown-flag', 'no-such-instance', 'instance-not-running', 'single-instance',
] as const;
export type ActivityErrorCode = typeof ACTIVITY_ERROR_CODES[number];

/** Events only activities emit (the flight-specific `activity:flight*` events belong to `flight`). */
export type ActivityEvent = 'activity:opened' | 'activity:closed' | 'activity:focus' | 'activity:navigated' | 'activity:breadcrumbChanged' | 'activity:stateSaved';

/** `openActivity()` options. */
export interface OpenActivityOptions {
  stackParent?: string;
  restore?: ActivityRestoreSeed;
  flight?: Partial<FlightState>;
  path?: string;
  userId?: string;
}

/** `startIntent()`'s answer (D108 A2 `setup-required` included, moved verbatim). */
export type StartIntentResult =
  | { kind: 'started'; appId: string; instanceId: string; activityId?: string; intentDelivered: boolean; result?: Record<string, unknown> }
  | { kind: 'rejected'; appId: string; instanceId: string; code: string; message: string; hint?: string; status: number }
  | { kind: 'disambiguation'; candidates: IntentMatch[] }
  | { kind: 'noHandler' }
  | { kind: 'setup-required'; appId: string; state: OperationalBlock['details']['state']; error: OperationalBlock };

/** The activity model: owns the activity table, back stacks and activity state. */
export interface ActivityService {
  openActivity(instanceId: string, data?: Record<string, unknown>, opts?: OpenActivityOptions): Promise<AppActivity>;
  closeActivity(activityId: string): Promise<ActivityCloseResult>;
  goBack(activityId: string): Promise<void>;
  navigateActivity(activityId: string, path: string, opts?: { title?: string; pushHistory?: boolean }): boolean;
  setActivityBreadcrumb(activityId: string, mode: 'os' | 'off'): boolean;
  setActivityState(activityId: string, state: unknown): void;
  collectActivityStates(timeoutMs?: number): Promise<{ asked: number; saved: number }>;
  getActivity(activityId: string): AppActivity | undefined;
  getActivitiesByInstance(instanceId: string): AppActivity[];
  getActivitiesByApp(appId: string): AppActivity[];
  getAllActivities(): AppActivity[];
  startIntent(intent: Intent, opts?: LaunchUser): Promise<StartIntentResult>;
}

/**
 * What `flight` needs of the activity table: flights are activities with
 * `presentation: 'flight'`; the record stays the activity's, flight writes its
 * `flight` field only through this port (one writer of the table).
 */
export interface ActivityFlightPort {
  getActivity(activityId: string): AppActivity | undefined;
  getAllActivities(): AppActivity[];
  /** Replace the activity's flight state (null: landed, a window again). False when the activity is gone. */
  setFlight(activityId: string, flight: FlightState | null): boolean;
  /**
   * Set the activity's title (a flight re-labels itself through `updateFlight({ title })`). False when the activity is gone.
   * Phase 8 D2, 2026-11-29: added because flight wrote `title` on the live record; the table keeps one writer.
   */
  setTitle(activityId: string, title: string): boolean;
}

/** What `bootSystem()` hands the activities module. */
export interface ActivityPorts {
  lifecycle: InstanceLookupPort & InstanceExitPort & InstanceHookPort & InstancePoolPort & Pick<InstanceLifecycle, 'start' | 'stop'>;
  catalog: { getManifest(appId: string): AppManifest | undefined; getManifests(): AppManifest[] };
  /** A4: startIntent's `setup-required` variant asks the setup boundary. */
  setup: SetupBoundary | null;
  /**
   * The flight rules (limits, normalization, copy) for `openActivity({ flight })`; null in the `server` composition.
   * Phase 8 D2, 2026-11-29: `normalize` takes the manifest's `flight` defaults, and `clone` was added (the
   * `activity:opened` copy), both as in `flight/types.ts` `FlightRules`.
   */
  flight: {
    assertMayFly(appId: string, manifest: AppManifest): void;
    normalize(req: Partial<FlightState>, defaults?: AppManifest['flight']): FlightState;
    clone(flight: FlightState): FlightState;
  } | null;
}
