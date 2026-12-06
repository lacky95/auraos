/**
 * The service supervisor (D97 Phase 8, stream D3; contract `types.ts`):
 * services (`startService`, `stopService`), init()'s autostart pass, the
 * warm-pool refill (`countPool`, `scheduleRefill`, the refills in flight),
 * the A2 skip of blocked apps and the reconciler timer. Moved verbatim from
 * `AppManager.ts`; the AppManager facade delegates to it.
 *
 * It reaches the rest of the kernel only through `SupervisorPorts`, handed in
 * by the facade (from D7: by `bootSystem()`). Ports are read at call time, so
 * the facade may bind them late (the setup engine is built after it). Pool
 * MEMBERSHIP is the lifecycle's (`poolSize`, `spawnPoolMember`); a tick's
 * per-instance work is the lifecycle's `reconcileInstances()`.
 */
import { operationalBlock, setupEngineMissing } from '../contract/types.js';
import { appDisabledError } from '../catalog/index.js';
import type { LaunchUser } from '../app-manager/lifecycle-types.js';
import type { AppManifest } from '../types/manifest.js';
import type { ServiceSupervisor, SupervisorPorts } from './types.js';

const RECONCILE_INTERVAL_MS = 5_000;

/**
 * Warm-pool refill backoff: after `failures` consecutive failed refill spawns
 * of an app, the delay before the next one: 5 s doubling to at most 10 min;
 * from REFILL_MAX_FAILURES on, null: refills pause until a spawn of that app
 * succeeds (a user's start, or the next shell start). A spawn that fails every
 * time no longer runs every reconcile tick.
 */
export const REFILL_BACKOFF_BASE_MS = 5_000;
export const REFILL_BACKOFF_MAX_MS = 10 * 60_000;
export const REFILL_MAX_FAILURES = 10;
export function refillBackoffDelay(failures: number): number | null {
  if (failures <= 0) return 0;
  if (failures >= REFILL_MAX_FAILURES) return null;
  return Math.min(REFILL_BACKOFF_BASE_MS * 2 ** (failures - 1), REFILL_BACKOFF_MAX_MS);
}

class Supervisor implements ServiceSupervisor {
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private reconcileRunning = false;
  // Pool refills currently in flight per appId. The "pool" itself is just the
  // subset of `instances` with `inPool === true`; we don't keep a separate
  // queue (avoids stale instanceId references when a pool member dies). The
  // refill counter prevents over-spawning when many slots open simultaneously.
  private refillInFlight = new Map<string, number>();
  // Consecutive failed refill spawns per appId and when the next may run (refillBackoffDelay).
  private readonly refillBackoff = new Map<string, { failures: number; notBefore: number }>();

  constructor(private readonly ports: SupervisorPorts) {}

  /** init()'s warm-pool kick-off (before the setup engine starts; `startServices` after it). */
  startPools(): void {
    // Kick off warm-pool fills for opted-in apps (non-blocking — init returns
    // immediately, pool members spawn in the background). The reconciler tops
    // up later if any of these fail or die.
    for (const m of this.ports.catalog.getManifests()) {
      if (!this.ports.catalog.isEnabled(m.id)) continue;
      if (m.warmPool > 0 && m.instanceMode === 'multi') {
        for (let i = 0; i < m.warmPool; i++) this.scheduleRefill(m.id);
      }
    }
  }

  /** init()'s autostart pass: every enabled service, then every autoStart app. */
  async startServices(): Promise<void> {
    // Auto-start every Service component. Independent of the warm-pool path —
    // services aren't pre-staged copies of a user-facing app, they ARE the
    // running backend. The reconciler crash-recovers them on the same loop it
    // already uses for orphan reaping, so we don't need a dedicated supervisor.
    for (const m of this.ports.catalog.getManifests()) {
      if (m.componentType !== 'service') continue;
      if (!this.ports.catalog.isEnabled(m.id)) { console.log(`[AppManager] skipping disabled service ${m.id}`); continue; }
      if (this.skipBlocked(m, 'service')) continue;
      console.log(`[AppManager] starting service ${m.id}`);
      this.startService(m.id).catch((err) => {
        console.error(`[AppManager] service ${m.id} failed to start: ${(err as Error).message}`);
      });
    }
    // Auto-start non-service apps that declared autoStart=true (e.g. Settings,
    // whose content providers /api/data/{theme,workspaces,layouts} are read
    // by the shell SSR and every iframe-side OsClient). Without this they 404
    // on every cold load until the user happens to open the app manually.
    for (const m of this.ports.catalog.getManifests()) {
      if (m.componentType === 'service') continue; // already handled above
      if (!m.autoStart) continue;
      if (!this.ports.catalog.isEnabled(m.id)) { console.log(`[AppManager] skipping disabled autoStart ${m.id}`); continue; }
      if (this.skipBlocked(m, 'autoStart')) continue;
      console.log(`[AppManager] auto-starting ${m.id}`);
      this.ports.lifecycle.start(m.id).catch((err) => {
        console.error(`[AppManager] autoStart ${m.id} failed: ${(err as Error).message}`);
      });
    }
  }

  /**
   * Start a `componentType: 'service'` app's headless backend. Idempotent:
   * if a service instance is already running we return its id. Services
   * always use instanceMode='single' in practice —
   * the registry rejects activity-style multi-instance for services via the
   * Zod refinement — so the singleton check is sufficient.
   *
   * Crash recovery is handled by the existing reconciler tick (marks the
   * stale instance 'error', then init/auto-restart logic kicks in via the
   * usual orphan-reap + state transition path).
   */
  async startService(appId: string, opts: LaunchUser = {}): Promise<string> {
    const manifest = this.ports.catalog.getManifest(appId);
    if (!manifest) throw new Error(`App not found: ${appId}`);
    if (manifest.componentType !== 'service') {
      throw new Error(`startService called for non-service app ${appId} (componentType='${manifest.componentType}')`);
    }
    if (!this.ports.catalog.isEnabled(appId)) throw appDisabledError(appId);
    const existing = this.ports.lifecycle.getInstancesByApp(appId).find(
      (i) => i.state !== 'destroyed' && i.state !== 'error',
    );
    if (existing) return existing.instanceId;
    return this.ports.lifecycle.spawnService(appId, { userId: opts.userId });
  }

  /**
   * Stop a service instance. Thin wrapper over `stop()` that asserts the
   * underlying app is actually a service — accidentally calling this on an
   * activity-style app would skip its window-cleanup path and confuse the UI.
   */
  async stopService(instanceId: string): Promise<void> {
    const inst = this.ports.lifecycle.getInstance(instanceId);
    if (!inst) return;
    const manifest = this.ports.catalog.getManifest(inst.appId);
    if (manifest && manifest.componentType !== 'service') {
      throw new Error(`stopService called for non-service instance ${instanceId} (app=${inst.appId})`);
    }
    await this.ports.lifecycle.stop(instanceId);
  }

  /** Number of currently-idle pool members for an app. Used by Process Manager. */
  countPool(appId: string): number {
    return this.ports.lifecycle.poolSize(appId);
  }

  /**
   * The supervisor loops (boot services, autoStart, warm pools, enable, respawn) skip an app the
   * start gate refuses, instead of spawning it to fail (D108 A2). The gate itself is in `spawnContext`.
   */
  skipBlocked(manifest: AppManifest, loop: string): boolean {
    const setup = this.ports.setup;
    const blocked = operationalBlock(manifest) ?? (setup ? setup.knownBlock(manifest.id) : setupEngineMissing(manifest));
    if (blocked) console.log(`[AppManager] ${loop}: skipping ${manifest.id} (${blocked.error}): ${blocked.message}`);
    return blocked !== null;
  }

  /**
   * Stop every idle pool member of an app (claimed instances are users' and stay). A disabled app keeps
   * no pool: the disable stops all its instances, and this drains a member that appeared afterwards
   * (a refill in flight at the disable, or one adopted at boot).
   */
  private async drainPool(appId: string, why: string): Promise<void> {
    for (const inst of this.ports.lifecycle.getInstancesByApp(appId)) {
      if (!inst.inPool) continue;
      try {
        await this.ports.lifecycle.stop(inst.instanceId);
        console.log(`[AppManager] pool: ${appId} member ${inst.instanceId} stopped (${why})`);
      } catch (err) {
        console.warn(`[AppManager] pool: stopping ${appId} member ${inst.instanceId} failed (${why}): ${(err as Error).message}`);
      }
    }
  }

  /** The enable flip's reaction (moved from the AppManager facade, D9 S4); the catalog has flipped and persisted the state. */
  async onEnabledChanged(appId: string, enabled: boolean): Promise<void> {
    if (enabled) {
      // Re-arm: the same paths init() runs at boot, just for this app.
      const m = this.ports.catalog.getManifest(appId);
      if (!m || this.skipBlocked(m, 'enable')) return;
      if (m.componentType === 'service') {
        this.startService(appId).catch((err) =>
          console.error(`[AppManager] enable: service ${appId} failed: ${(err as Error).message}`),
        );
      } else if (m.autoStart) {
        this.ports.lifecycle.start(appId).catch((err) =>
          console.error(`[AppManager] enable: autoStart ${appId} failed: ${(err as Error).message}`),
        );
      }
      if (m.warmPool > 0 && m.instanceMode === 'multi') {
        for (let i = 0; i < m.warmPool; i++) this.scheduleRefill(appId);
      }
      return;
    }
    // Kill everything we know about for this app (instances and pool members are both the lifecycle's).
    for (const inst of this.ports.lifecycle.getInstancesByApp(appId)) {
      try { await this.ports.lifecycle.stop(inst.instanceId); }
      catch (err) { console.warn(`[AppManager] disable: stop ${inst.instanceId} failed: ${(err as Error).message}`); }
    }
  }

  /** A start of this app succeeded outside the pool: refills need not wait out an earlier failure. */
  resetRefillBackoff(appId: string): void { this.refillBackoff.delete(appId); }

  scheduleRefill(appId: string): void {
    // Never top up the warm pool for an app that is being uninstalled — else
    // the reconciler respawns instances after we've killed them all.
    if (this.ports.lifecycle.refillPaused(appId)) return;
    // A disabled app gets no pool member (live 2026-12-02: a disabled app's pool kept respawning one).
    if (!this.ports.catalog.isEnabled(appId)) return;
    const manifest = this.ports.catalog.getManifest(appId);
    if (!manifest || manifest.warmPool <= 0 || manifest.instanceMode !== 'multi'
      // D107-a: an app with its user's Private Home has no pool (known once its gate validated it).
      || this.ports.setup?.effectiveHome?.(appId) === 'private' || this.skipBlocked(manifest, 'pool refill')) return;
    const target   = manifest.warmPool;
    const inPool   = this.countPool(appId);
    const inFlight = this.refillInFlight.get(appId) ?? 0;
    if (inPool + inFlight >= target) return;
    // Bounded backoff after failed refills (refillBackoffDelay): no spawn per reconcile tick.
    const backoff = this.refillBackoff.get(appId);
    if (backoff && Date.now() < backoff.notBefore) return;

    this.refillInFlight.set(appId, inFlight + 1);
    void this.ports.lifecycle.spawnPoolMember(appId)
      .then((instanceId) => {
        if (instanceId === null) return;   // not a failure: such an app has no pool
        this.refillBackoff.delete(appId);
        // Disabled while this refill was in flight: the disable's stop pass ran before the member existed.
        if (!this.ports.catalog.isEnabled(appId)) { void this.drainPool(appId, 'disabled during refill'); return; }
        console.log(`[AppManager] pool: ${appId} refilled with ${instanceId} (now ${this.countPool(appId)}/${target})`);
      })
      .catch((err) => {
        const failures = (this.refillBackoff.get(appId)?.failures ?? 0) + 1;
        const delay = refillBackoffDelay(failures);
        this.refillBackoff.set(appId, { failures, notBefore: delay === null ? Infinity : Date.now() + delay });
        console.warn(`[AppManager] pool: refill spawn for ${appId} failed (${failures} in a row; `
          + `${delay === null ? 'refills paused until a start of it succeeds' : `next try in ${Math.round(delay / 1000)} s`}): ${(err as Error).message}`);
      })
      .finally(() => {
        const n = (this.refillInFlight.get(appId) ?? 1) - 1;
        if (n <= 0) this.refillInFlight.delete(appId);
        else this.refillInFlight.set(appId, n);
      });
  }

  // ============================== Reconciler ==============================
  // A 5s heartbeat that converges AppManager state to the OS reality. Without
  // this loop, leaks/crashes/squatters can drift state silently and the proxy
  // ends up routing requests to whoever happens to own the port. Three checks
  // per tick — keep them cheap so we can run them often.

  startReconciler(): void {
    if (this.reconcileTimer) return;
    this.reconcileTimer = setInterval(() => {
      if (this.reconcileRunning) return;
      this.reconcileRunning = true;
      this.reconcileOnce()
        .catch((err) => console.error('[AppManager] reconcile failed:', err))
        .finally(() => { this.reconcileRunning = false; });
    }, this.ports.timing?.reconcileIntervalMs ?? RECONCILE_INTERVAL_MS);
    if (typeof this.reconcileTimer.unref === 'function') this.reconcileTimer.unref();
  }

  /**
   * Stop background work. Used by the soft-restart endpoint before deleting
   * the globalThis singleton, so the next `getAppManager()` call constructs a
   * fresh instance against the latest @aura/core code.
   */
  dispose(): void {
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
  }

  /** One tick, in the order before the move: lifecycle step 0, the preview reap, lifecycle 1-3, the pool top-up (4), lifecycle 5-6. */
  private async reconcileOnce(): Promise<void> {
    const { lifecycle } = this.ports;
    await lifecycle.reconcileAdoption();
    await this.ports.previews.reapIdlePreviews().catch((err: unknown) => console.warn(`[AppManager] preview reaper failed: ${(err as Error).message}`));
    await lifecycle.reconcileInstances();

    // 4) Pool top-up — re-fill any opted-in app's warm pool back to its
    //    target after crashes, claims that haven't been refilled yet, or
    //    failed init-time refills. scheduleRefill is idempotent against the
    //    cap so calling it slack-times is safe.
    for (const m of this.ports.catalog.getManifests()) {
      if (m.warmPool <= 0 || m.instanceMode !== 'multi') continue;
      if (lifecycle.refillPaused(m.id)) continue;   // don't respawn mid-uninstall or mid-update
      // A disabled app: no top-up, and an idle member that is still there (in flight at the disable, adopted) is drained.
      if (!this.ports.catalog.isEnabled(m.id)) {
        if (this.countPool(m.id) > 0) await this.drainPool(m.id, 'app disabled');
        continue;
      }
      const inPool   = this.countPool(m.id);
      const inFlight = this.refillInFlight.get(m.id) ?? 0;
      const slack = m.warmPool - (inPool + inFlight);
      for (let i = 0; i < slack; i++) this.scheduleRefill(m.id);
    }

    await lifecycle.reconcileLeftovers();
    // D100 (8.DS): the sidecar and mount desired state, once per tick (none is handed in yet).
    if (this.ports.desiredState) await this.ports.desiredState.reconcile();
  }
}

export function createServiceSupervisor(ports: SupervisorPorts): ServiceSupervisor {
  return new Supervisor(ports);
}
