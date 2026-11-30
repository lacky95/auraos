/**
 * The previews contract (D97, Phase 8 Stage 0; frozen for wave 1, stream D3).
 * Preview instances for patch workspaces (`aura dev patch preview`):
 * start, stop, list, reap idle ones. Contract leaf (rule `contract-data-only`).
 *
 * D3 (wave 2): the lifecycle port carries no exit subscription
 * (`InstanceExitPort`): the idle reap is polled by the supervisor's timer, as
 * today, so nothing here listens for exits.
 *
 * dep-check:ports PreviewService PreviewPorts
 */
import type { InstanceLifecycle, InstanceLookupPort } from '../app-manager/lifecycle-types.js';
import type { ActivityService } from '../activities/types.js';
import type { AppInstance } from '../types/instance.js';
import type { AppManifest } from '../types/manifest.js';

export const PREVIEW_ERROR_CODES = ['app-not-found', 'not-a-preview'] as const;
export type PreviewErrorCode = typeof PREVIEW_ERROR_CODES[number];

/** `startPreview()` options: the workspace copy to run and its owner. */
export interface PreviewStart { appDir: string; workspace: string; owner: string }

/** Owns the preview marker on instances (label `aura.preview`) and the idle clock per preview. */
export interface PreviewService {
  startPreview(appId: string, opts: PreviewStart): Promise<string>;
  stopPreview(instanceId: string): Promise<void>;
  previewsOf(appId: string, owner?: string): AppInstance[];
  /** Defaults as today: now = Date.now(), idleMs = PREVIEW_IDLE_MS (previews/preview.ts). */
  reapIdlePreviews(now?: number, idleMs?: number): Promise<string[]>;
}

export interface PreviewPorts {
  /** A preview is a lifecycle spawn with a preview marker (today `spawnInstance(appId, { preview })`; D3 names it on the lifecycle). */
  lifecycle: Pick<InstanceLifecycle, 'stop' | 'forceKill' | 'claimHostSlot'> & InstanceLookupPort & {
    spawnPreview(appId: string, opts: PreviewStart & { dataFrom: string | null }): Promise<string>;
  };
  /** The idle clock: a preview with no activity for `idleMs` is reaped. */
  activities: Pick<ActivityService, 'getActivitiesByInstance'>;
  /** The manifest and the scope data dir of the app (`<scope dataDir>/apps/<appId>`). */
  catalog: { getManifest(appId: string): AppManifest | undefined; appDataDir(appId: string): string | null };
}
