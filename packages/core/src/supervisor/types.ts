/**
 * The service supervisor contract (D97, Phase 8 Stage 0; frozen for wave 1,
 * stream D3). Services (`startService`, `stopService`), the autostart loop,
 * warm-pool refill (`countPool`, refill), the reconciler timer. Kernel-internal
 * by D93 guardrail G2. Contract leaf (rule `contract-data-only`).
 *
 * Pool MEMBERSHIP is instance state (the lifecycle's: adoption, spawn and stop
 * write the pool ids); the supervisor owns the refill policy and the counters
 * in flight. The D100 desired-state record is app-manager's
 * (`app-manager/desired-state-types.ts`); the reconciler timer only drives it.
 *
 * D3 (wave 2) closed two gaps of the Stage 0 contract: the facade and the
 * lifecycle still trigger a refill and the A2 skip from their own paths
 * (`setEnabled`, `start`, the pool hand-off, the respawn), so `scheduleRefill`
 * and `skipBlocked` are contract members; and the supervisor's spawns, which
 * `start()` cannot serve (it routes a service to `startService`), are the
 * lifecycle's `SupervisorSpawnPort`. The pool port is narrowed to `poolSize`
 * (the hand-off, `claimPoolMember`, is the activities' concern, D1/D7).
 * Behaviour-preserving order (coordinator, D57): init's pool kick-off is its own
 * member (`startPools`; the setup engine starts between it and `startServices`),
 * and a tick interleaves the lifecycle's steps with the supervisor's as before
 * the move (`SupervisorTickPort`).
 *
 * dep-check:ports ServiceSupervisor SupervisorPorts SupervisorSpawnPort SupervisorTickPort
 */
import type { DesiredStateReconciler } from '../app-manager/desired-state-types.js';
import type { InstanceLifecycle, InstanceLivenessPort, InstanceLookupPort, InstancePoolPort, LaunchUser } from '../app-manager/lifecycle-types.js';
import type { PreviewService } from '../previews/types.js';
import type { SetupBoundary } from '../setup/boundary.js';
import type { AppManifest } from '../types/manifest.js';

export const SUPERVISOR_ERROR_CODES = ['app-not-found', 'not-a-service', 'service-disabled'] as const;
export type SupervisorErrorCode = typeof SUPERVISOR_ERROR_CODES[number];

/** The reconciler period (today RECONCILE_INTERVAL_MS in AppManager.ts). */
export interface SupervisorTiming { reconcileIntervalMs: number }

export interface ServiceSupervisor {
  /** AppManager members (module `supervisor`). */
  startService(appId: string, opts?: LaunchUser): Promise<string>;
  stopService(instanceId: string): Promise<void>;
  countPool(appId: string): number;
  /** init()'s warm-pool kick-off: every enabled multi-instance app's pool, filled in the background (before the setup engine starts). */
  startPools(): void;
  /** init()'s autostart pass: every enabled service, then every `autoStart` app (the boot-order golden's last two steps). Blocked apps are skipped (A2). */
  startServices(): Promise<void>;
  /** Starts the reconciler timer (idempotent). */
  startReconciler(): void;
  /** Stops the timer (AppManager `dispose`). */
  dispose(): void;
  /** Top up an app's warm pool by one member, within its target and the refills in flight (idempotent against the cap). */
  scheduleRefill(appId: string): void;
  /** Clears the refill backoff of an app (refillBackoffDelay) after a successful non-pool start of it. */
  resetRefillBackoff(appId: string): void;
  /** A2: whether a supervisor loop (`loop` names it in the log) skips this app because the start gate refuses it. */
  skipBlocked(manifest: AppManifest, loop: string): boolean;
  /**
   * The reaction to an enable flip (D9 S4: supervisor policy, not the facade's). Enabled: what init()
   * would start for this app (its service, else an `autoStart` app; a multi-instance app's warm pool),
   * unless the start gate refuses it (A2); start failures are logged, never thrown. Disabled: every
   * instance of the app (pool members included) is stopped; a failed stop is logged and the rest go on.
   */
  onEnabledChanged(appId: string, enabled: boolean): Promise<void>;
}

/** The lifecycle spawns the supervisor asks for (today `spawnInstance(appId, { inPool })` in app-manager). */
export interface SupervisorSpawnPort {
  /** A service's instance (`startService`; not `start()`, which routes a service back here). */
  spawnService(appId: string, opts: LaunchUser): Promise<string>;
  /** A warm-pool member; null when the app has no pool (it runs with its user's Private Home, D107-a): a skip, not a failure. */
  spawnPoolMember(appId: string): Promise<string | null>;
  /** The app is being uninstalled or updated (lifecycle state): no refill. */
  refillPaused(appId: string): boolean;
}

/**
 * The lifecycle's steps of a reconciler tick, in today's order: `reconcileAdoption` (0: the adoption
 * retry), the supervisor's preview reap, `reconcileInstances` (1-3: liveness, the interface projection,
 * orphan reap, identity drift), the supervisor's pool top-up (4), `reconcileLeftovers` (5-6: orphan
 * activities, parked and orphaned sidecars). A step that throws ends the tick.
 */
export interface SupervisorTickPort {
  reconcileAdoption(): Promise<void>;
  reconcileLeftovers(): Promise<void>;
}

export interface SupervisorPorts {
  lifecycle: Pick<InstanceLifecycle, 'start' | 'stop'> & InstanceLookupPort & Pick<InstancePoolPort, 'poolSize'> & InstanceLivenessPort & SupervisorSpawnPort & SupervisorTickPort;
  catalog: { getManifests(): AppManifest[]; getManifest(appId: string): AppManifest | undefined; isEnabled(appId: string): boolean };
  previews: Pick<PreviewService, 'reapIdlePreviews'>;
  /** A4: the supervisor loops skip an app the gate last refused (`knownBlock`), instead of logging spawn errors. */
  setup: SetupBoundary | null;
  /** D100 (8.DS): sidecar and mount desired state reconciled once per tick (none is handed in yet; for now it runs last, 8.DS sets its place). */
  desiredState?: DesiredStateReconciler;
  timing?: SupervisorTiming;
}
