/**
 * Preview instances (Track P, D97 Phase 8 stream D3; contract `types.ts`):
 * start (replacing the user's previous one), stop (and remove its data copy),
 * list, reap idle ones. Moved verbatim from `AppManager.ts`; the AppManager
 * facade delegates to it. It reaches the instance table, the activities and
 * the catalog only through `PreviewPorts`, read at call time.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { removeTree } from '../system/privateDir.js';
import type { AppInstance } from '../types/instance.js';
import type { PreviewPorts, PreviewService, PreviewStart } from './types.js';
import { PREVIEW_IDLE_MS } from './preview.js';

class Previews implements PreviewService {
  /** Previews (Track P) without a window: since when (reapIdlePreviews). */
  private readonly previewIdleSince = new Map<string, number>();

  constructor(private readonly ports: PreviewPorts) {}

  /**
   * Start a preview (Track P): the prepared tree `appDir` (a patch workspace,
   * `workspace` relative to the root dataDir) as a separate instance of
   * `appId` for `owner`, with its own App Host slot, on a copy of that user's
   * data of the app. The running app and its data are untouched; nothing is
   * installed. A preview of the same app and user is replaced.
   */
  async startPreview(appId: string, opts: PreviewStart): Promise<string> {
    const manifest = this.ports.catalog.getManifest(appId);
    if (!manifest) throw new Error(`App not found: ${appId}`);
    for (const old of this.previewsOf(appId, opts.owner)) await this.stopPreview(old.instanceId);
    const instanceId = await this.ports.lifecycle.spawnPreview(appId, { ...opts, dataFrom: this.previewDataSource(appId, opts.owner) });
    await this.ports.lifecycle.claimHostSlot(appId, instanceId);
    return instanceId;
  }

  /** Running previews of an app (of one user). */
  previewsOf(appId: string, owner?: string): AppInstance[] {
    return this.ports.lifecycle.getInstancesByApp(appId).filter((i) => i.preview && (owner === undefined || i.owner === owner));
  }

  /** Stop a preview and remove its copy of the data. */
  async stopPreview(instanceId: string): Promise<void> {
    const { lifecycle } = this.ports;
    const inst = lifecycle.getInstance(instanceId);
    if (!inst?.preview) throw new Error(`${instanceId} is not a preview`);
    const appData = this.ports.catalog.appDataDir(inst.appId);
    this.previewIdleSince.delete(instanceId);
    try { await lifecycle.stop(instanceId); } catch { lifecycle.forceKill(instanceId); }
    if (lifecycle.getInstance(instanceId)) lifecycle.forceKill(instanceId);
    if (appData) {
      const dataDir = join(appData, instanceId);
      removeTree(dataDir);
    }
  }

  /** Previews without a window since `idleMs` are stopped. Run by the reconciler. */
  async reapIdlePreviews(now = Date.now(), idleMs = PREVIEW_IDLE_MS): Promise<string[]> {
    const reaped: string[] = [];
    for (const inst of this.ports.lifecycle.getAllInstances()) {
      if (!inst.preview) continue;
      if (this.ports.activities.getActivitiesByInstance(inst.instanceId).length > 0) { this.previewIdleSince.delete(inst.instanceId); continue; }
      const since = this.previewIdleSince.get(inst.instanceId);
      if (since === undefined) { this.previewIdleSince.set(inst.instanceId, now); continue; }
      if (now - since < idleMs) continue;
      await this.stopPreview(inst.instanceId).catch((err: unknown) => console.warn(`[AppManager] could not reap preview ${inst.instanceId}: ${(err as Error).message}`));
      reaped.push(inst.instanceId);
    }
    return reaped;
  }

  /** The data a preview starts from: this user's instance of the app (not a preview or pool member), else the singleton's. */
  private previewDataSource(appId: string, owner: string): string | null {
    const appData = this.ports.catalog.appDataDir(appId);
    if (!appData) return null;
    const mine = this.ports.lifecycle.getInstancesByApp(appId).find((i) => !i.preview && !i.inPool && i.owner === owner);
    for (const id of [mine?.instanceId, appId]) {
      if (id && existsSync(join(appData, id))) return join(appData, id);
    }
    return null;
  }
}

export function createPreviewService(ports: PreviewPorts): PreviewService {
  return new Previews(ports);
}
