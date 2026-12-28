/**
 * The activities contract (D97, Phase 8 Stage 0; frozen for wave 1, stream D1).
 * Activities, navigation, the back stack, breadcrumbs, activity state and
 * intents (`startIntent`, `IntentResolver`). Contract leaf: data records, error
 * codes and port interfaces only, type-only imports (rule `contract-data-only`).
 *
 * Every method has the name, parameters and result of the AppManager member it
 * serves (tools/arch/appmanager-plan.json, module `activities`).
 *
 * dep-check:ports ActivityService ActivityPorts ActivityFlightPort ActivityLifecyclePort ActivityInstanceHooks
 */
import type { IntentMatch, Intent } from './IntentResolver.js';
import type { InstallationPort, InstanceHookPort, InstanceLifecycle, InstanceLookupPort, InstancePoolPort, LaunchUser } from '../app-manager/lifecycle-types.js';
import type { OperationalBlock } from '../contract/types.js';
import type { SetupGateDecision } from '../setup/ports.js';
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
  /** Phase 8 D1, 2026-11-30: added (a 7a/7b train member after Stage 0: the breadcrumb jump, D97 A2). */
  navigateBackTo(activityId: string, index: number): { ok: true; noop?: 'index-past-history'; historyLength: number } | null;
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

/**
 * What activities need of the lifecycle (Phase 8 D1, 2026-11-30: narrowed to what the moved code calls, and
 * extended by what it called on AppManager that the Stage 0 ports did not name):
 *   - `resume`: a paused instance an intent targets is resumed (`pickIntentInstance`);
 *   - `isRunning`: the runner's view, for `closeActivity`'s auto-stop and its result;
 *   - `refuseDisabled`: the lifecycle's 409 `app-disabled` (the check `launch` makes), thrown for a disabled app;
 *   - `startGate` + `installationIdOf`: the D108 start gate as `spawnContext` runs it (`setupRefusal`, verbatim:
 *     startIntent asked the lifecycle's gate, not `SetupBoundary.knownBlock`);
 *   - `claimPoolMember`: the pool hand-off of `openActivity` on a pool member stays the lifecycle's code;
 *   - no `InstanceExitPort` yet: the exit purge stays a direct call at the lifecycle's teardown points
 *     (`ActivityInstanceHooks`), where it runs today; D7 makes it the `onExit` subscription.
 */
export interface ActivityLifecyclePort
  extends Pick<InstanceLookupPort, 'getInstance' | 'getInstancesByApp'>, InstanceHookPort, Pick<InstancePoolPort, 'claimPoolMember'>,
    Pick<InstanceLifecycle, 'start' | 'stop' | 'resume'>, Pick<InstallationPort, 'installationIdOf'> {
  isRunning(instanceId: string): boolean;
  refuseDisabled(appId: string): void;
  startGate(appId: string, manifest: AppManifest, opts: { installationId: string | null }): Promise<SetupGateDecision>;
}

/**
 * What the lifecycle calls on the activity table at its teardown points (stop, force-kill, an unexpected exit,
 * the reconciler), in the order it does today (Phase 8 D1, 2026-11-30; D7 turns these into the exit subscription).
 */
export interface ActivityInstanceHooks {
  /** Remove all activities of an instance without calling the app (`activity:closed` each). */
  purgeActivitiesOfInstance(instanceId: string): void;
  /** Whether any activity shows this instance. */
  hasActivities(instanceId: string): boolean;
  /** Forget the instance's activity-id counter (its record is gone). */
  forgetInstance(instanceId: string): void;
  /** Drop activities whose parent instance is gone (the reconciler's orphan prune). */
  pruneOrphanActivities(): void;
}

/** What `bootSystem()` hands the activities module. */
export interface ActivityPorts {
  lifecycle: ActivityLifecyclePort;
  catalog: { getManifest(appId: string): AppManifest | undefined };
  /** Phase 8 D1, 2026-11-30: services start through the supervisor (`pickIntentInstance` for a service handler). */
  services: { startService(appId: string, opts?: LaunchUser): Promise<string> };
  /** Phase 8 D1, 2026-11-30: a preview's window title (`previews`; `previewTitle` of app-manager/preview.ts until D3 moves it). */
  previews: { previewTitle(title: string | undefined, appName: string): string };
  /**
   * The flight rules (limits, normalization, copy) for `openActivity({ flight })`; null in the `server` composition
   * (a flight request then answers `presentation-unavailable`).
   * Phase 8 D2, 2026-11-29: `normalize` takes the manifest's `flight` defaults, and `clone` was added (the
   * `activity:opened` copy), both as in `flight/types.ts` `FlightRules`.
   */
  flight: {
    assertMayFly(appId: string, manifest: AppManifest): Promise<void>;
    assertFlightRoom(appId: string, manifest: AppManifest): void;
    normalize(req: Partial<FlightState>, defaults?: AppManifest['flight']): FlightState;
    clone(flight: FlightState): FlightState;
  } | null;
}
