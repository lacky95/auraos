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
 * dep-check:ports ServiceSupervisor SupervisorPorts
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
  /** init()'s autostart pass: every enabled service, then every `autoStart` app (the boot-order golden's last two steps). Blocked apps are skipped (A2). */
  startServices(): Promise<void>;
  /** Starts the reconciler timer (idempotent). */
  startReconciler(): void;
  /** Stops the timer (AppManager `dispose`). */
  dispose(): void;
}

export interface SupervisorPorts {
  lifecycle: Pick<InstanceLifecycle, 'start' | 'stop'> & InstanceLookupPort & InstancePoolPort & InstanceLivenessPort;
  catalog: { getManifests(): AppManifest[]; getManifest(appId: string): AppManifest | undefined; isEnabled(appId: string): boolean };
  previews: Pick<PreviewService, 'reapIdlePreviews'>;
  /** A4: the supervisor loops skip an app the gate last refused (`knownBlock`), instead of logging spawn errors. */
  setup: SetupBoundary | null;
  /** D100 (8.DS): sidecar and mount desired state reconciled once per tick. */
  desiredState?: DesiredStateReconciler;
  timing?: SupervisorTiming;
}
