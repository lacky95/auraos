/**
 * Cross-container TCP port exposing — make one app's port reachable either on
 * ANOTHER running app's loopback, or on the real supervisor host, with no
 * restart of the app being exposed.
 *
 * ## Why this exists
 *
 * AuraOS apps each live in their own network namespace on the shared docker
 * network `aura-net`; they talk to each other by container name. That isolation
 * breaks software that assumes "one machine, one localhost": an OAuth
 * redirect_uri whitelisted as `http://localhost:5173`, a CLI with a hardcoded
 * loopback address, a browser that treats `localhost` as a special secure
 * origin. `aura port` restores the one-PC illusion on demand, without giving up
 * isolation by default.
 *
 * ## Mechanism
 *
 * The runtime realises an exposure through its `endpoints` group (5b-2 D-P;
 * the container module: forwarder containers, runtimes/container/endpoints.ts)
 * and is the record of what runs: `list()` rehydrates the live set after a
 * shell restart. This manager keeps the policy: ids, the running-source and
 * running-target checks, declarations, replay, and reaping exposures whose
 * owner is gone for good (`reconcile()`).
 *
 * ## Lifecycle & state
 *
 * Exposes are ephemeral by default. A `sticky` expose ALSO writes a declaration
 * to `<dataDir>/aura/ports/.state/<ownerInstanceId>.json`, which `reapply()`
 * replays after the owner's container comes back up (mirrors MountManager), as
 * far as the app holds `apps.port` at that moment. The declarations end with the
 * app's installation (`forgetApp`).
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AppRegistry } from '../catalog/index.js';
import type { ContainerPortBackend } from '../runtimes/container/backends.js';
import type { RuntimeEndpoints, RuntimeExposure } from '../runtimes/ari.js';

export type PortExposeKind = 'into' | 'host';

/** What the user ASKED for. Persisted verbatim for sticky/manifest replay. */
export interface ExposeSpec {
  kind: PortExposeKind;
  /** The app whose port is being exposed. */
  sourceAppId: string;
  /** The port inside the source app. */
  sourcePort: number;
  /**
   * Effective public port. For `into` it is the listen port on the target's
   * loopback; for `host` it is the published host port. Defaults to sourcePort.
   */
  port?: number;
  /** `host` only: which host address to bind. Default 127.0.0.1. */
  bindAddr?: string;
  /** Persist as a declaration so it survives an owner restart. */
  sticky?: boolean;
}

/** An exposure that IS running, as its runtime keeps it (`RuntimeExposure`). */
export type AuraPortExpose = RuntimeExposure;

interface PortManagerOpts {
  dataDir: string;
  runner: ContainerPortBackend;
  /** The runtime's `endpoints` group (the container module's). */
  endpoints: RuntimeEndpoints;
  registry: AppRegistry;
  /** Resolve an appId to its running instance (any running one). Null if none. */
  resolveRunningInstance(appId: string): { instanceId: string } | null;
  /** Whether the app holds `apps.port` now: what the port routes require of it for every caller, the owner included. */
  mayExpose(appId: string): boolean;
  /** The instance behind the id now: its app and this run of it (ids are reused). Null when there is none. */
  owner(instanceId: string): { appId: string; lifetime: string | null } | null;
}

/** How long after a boot an app never seen with `apps.port` keeps its exposures (`closeUnpermitted`). */
const UNSEEN_GRACE_MS = 60_000;
/** The pause after a failed read or close there: a runtime that hangs must not hold up every beat. */
const RETRY_MS = 30_000;

export class PortManager {
  /** Instances that may have live exposures, for the heartbeat: whether their app was seen with the permission. */
  private readonly watched = new Map<string, { held: boolean; since: number }>();
  /** The exposures that survived the last kernel were read into `watched`. */
  private adopted = false;
  private retryAt = 0;

  constructor(private readonly opts: PortManagerOpts) {}

  // ─── Declarations (sticky) ───────────────────────────────────────────────

  private declFile(instanceId: string): string {
    return join(this.opts.dataDir, 'aura', 'ports', '.state', `${instanceId}.json`);
  }

  private readDecls(instanceId: string): ExposeSpec[] {
    try {
      const raw = JSON.parse(readFileSync(this.declFile(instanceId), 'utf-8')) as unknown;
      return Array.isArray(raw) ? (raw as ExposeSpec[]) : [];
    } catch {
      return [];
    }
  }

  private writeDecls(instanceId: string, specs: ExposeSpec[]): void {
    try {
      mkdirSync(dirname(this.declFile(instanceId)), { recursive: true });
      if (specs.length === 0) rmSync(this.declFile(instanceId), { force: true });
      else writeFileSync(this.declFile(instanceId), JSON.stringify(specs, null, 2));
    } catch (err) {
      console.warn(`[PortManager] could not persist exposes for ${instanceId}: ${(err as Error).message}`);
    }
  }

  private addDecl(instanceId: string, spec: ExposeSpec): void {
    const id = this.specId(spec);
    const kept = this.readDecls(instanceId).filter((s) => this.specId(s) !== id);
    kept.push(spec);
    this.writeDecls(instanceId, kept);
  }

  private dropDecl(instanceId: string, portId: string): void {
    const kept = this.readDecls(instanceId).filter((s) => this.specId(s) !== portId);
    this.writeDecls(instanceId, kept);
  }

  /**
   * Drop the declarations of every instance of `appId`: its installation ended, with or without its data,
   * or another copy runs under the id now. An exposure was the owner's decision for that installation.
   * App ids hold no `-`, so `<appId>-` starts this app's instance ids only. Returns how many exposures ended.
   */
  forgetApp(appId: string): number {
    const dir = dirname(this.declFile(appId));
    let files: string[];
    try { files = readdirSync(dir); } catch { return 0; }
    let dropped = 0;
    for (const file of files) {
      if (file !== `${appId}.json` && !(file.startsWith(`${appId}-`) && file.endsWith('.json'))) continue;
      const instanceId = file.slice(0, -'.json'.length);
      const count = this.readDecls(instanceId).length;
      // A leftover that cannot be deleted would be replayed for the next app under the id.
      rmSync(join(dir, file), { force: true });
      dropped += count;
    }
    if (dropped) console.log(`[PortManager] ${appId}: dropped ${dropped} saved port exposure(s)`);
    return dropped;
  }

  // ─── Identity ────────────────────────────────────────────────────────────

  private specId(spec: ExposeSpec): string {
    const port = spec.port ?? spec.sourcePort;
    if (spec.kind === 'host') return `host-${spec.bindAddr ?? '127.0.0.1'}-${port}`;
    return `into-${port}`;
  }

  // ─── Queries ─────────────────────────────────────────────────────────────

  /** The live set, as the runtime keeps it (authoritative across shell restarts). */
  private snapshot(): AuraPortExpose[] {
    return this.opts.endpoints.list();
  }

  /** Exposes owned by one instance (or all, when no id is given). */
  list(instanceId?: string): AuraPortExpose[] {
    const all = this.snapshot();
    return instanceId ? all.filter((e) => e.ownerInstanceId === instanceId) : all;
  }

  // ─── Mutations ───────────────────────────────────────────────────────────

  async expose(ownerInstanceId: string, spec: ExposeSpec): Promise<AuraPortExpose> {
    // A replay runs before its own instance counts as running here, so an app's own saved `host` exposures (and
    // its manifest's `hostPublish`) do not come back at its start. On purpose for now: old saved ones, 0.0.0.0
    // among them, would open after an update with no notice. Restoring them needs a list, a way to remove one
    // and the owner's confirmation first.
    const source = this.opts.resolveRunningInstance(spec.sourceAppId);
    if (!source) throw new Error(`source app ${spec.sourceAppId} has no running instance to expose`);
    const id = this.specId(spec);
    const owner = this.opts.owner(ownerInstanceId);
    if (!owner) throw new Error(`instance ${ownerInstanceId} is not running`);

    // Already exposed? Deterministic ids make this a cheap check and give a
    // clean 409 upstream instead of a runtime name-conflict stack trace.
    if (this.list(ownerInstanceId).some((e) => e.id === id)) {
      throw new Error(`${id} is already exposed on ${ownerInstanceId}`);
    }
    if (spec.kind === 'into' && !this.opts.runner.isRunning(ownerInstanceId)) {
      throw new Error(`target instance ${ownerInstanceId} is not running`);
    }

    const record = await this.opts.endpoints.expose({
      id, kind: spec.kind, ownerInstanceId,
      sourceAppId: spec.sourceAppId, sourceInstanceId: source.instanceId,
      sourcePort: spec.sourcePort, port: spec.port ?? spec.sourcePort,
      ...(spec.kind === 'host' ? { bindAddr: spec.bindAddr ?? '127.0.0.1' } : {}),
      sticky: spec.sticky === true,
    });
    if (!this.watched.has(ownerInstanceId)) this.watched.set(ownerInstanceId, { held: true, since: Date.now() });
    // It took a while: the instance may have gone (an uninstall dropped its declarations: none may be written
    // again) or lost the permission. Then this exposure ends here.
    const now = this.opts.owner(ownerInstanceId);
    const ended = !now || now.lifetime !== owner.lifetime ? `${ownerInstanceId} stopped meanwhile`
      : !this.opts.mayExpose(owner.appId) ? `${owner.appId} lost 'apps.port' meanwhile` : null;
    if (ended) {
      try { this.opts.endpoints.remove(record.containerName); }
      catch (err) { throw new Error(`${ended}, and ${id} could not be closed again: ${(err as Error).message}`); }
      throw new Error(`${id} was closed again: ${ended}`);
    }
    if (record.sticky) this.addDecl(ownerInstanceId, spec);
    return record;
  }

  remove(ownerInstanceId: string, portId: string): void {
    const existing = this.list(ownerInstanceId).find((e) => e.id === portId);
    if (!existing) throw new Error(`${portId} is not exposed on ${ownerInstanceId}`);
    this.opts.endpoints.remove(existing.containerName);
    this.dropDecl(ownerInstanceId, portId);
  }

  /**
   * Tear down every forwarder owned by an instance. Called on stop/kill/crash.
   * Keeps the sticky declarations so a later restart re-establishes them.
   * Never throws — teardown paths must not be blocked.
   */
  removeAll(instanceId: string): void {
    for (const e of this.list(instanceId)) {
      try { this.opts.endpoints.remove(e.containerName); }
      catch (err) { console.warn(`[PortManager] remove ${e.id} failed: ${(err as Error).message}`); }
    }
  }

  /**
   * The app lost `apps.port`: close what `instanceId` has open. Unlike `removeAll` it throws when one is
   * still open or the runtime can't tell. The declarations stay (a replay asks for the permission).
   */
  revoke(instanceId: string): void {
    const failed: string[] = [];
    for (const e of this.opts.endpoints.list({ strict: true }).filter((x) => x.ownerInstanceId === instanceId)) {
      try { this.opts.endpoints.remove(e.containerName); }
      catch (err) { failed.push(`${e.id}: ${(err as Error).message}`); }
    }
    if (failed.length) throw new Error(`still open on ${instanceId}: ${failed.join('; ')}`);
    this.watched.delete(instanceId);
  }

  /**
   * Heartbeat: close the exposures of every app that does not hold `apps.port` any more, however it lost it
   * (an overlay or manifest change, a setup profile), and retry a close that failed. Cheap: the runtime is
   * asked only when there is something to close. An app this kernel never saw with the permission gets a
   * minute: after a boot a setup profile's permissions count only once the setup engine has recovered.
   */
  closeUnpermitted(now = Date.now()): void {
    if (now < this.retryAt) return;
    if (!this.adopted) {
      try {
        for (const e of this.opts.endpoints.list({ strict: true })) {
          if (!this.watched.has(e.ownerInstanceId)) this.watched.set(e.ownerInstanceId, { held: false, since: now });
        }
        this.adopted = true;
      } catch (err) {
        this.retryAt = now + RETRY_MS;
        console.warn(`[PortManager] ${(err as Error).message}; trying again`);
        return;
      }
    }
    for (const [instanceId, seen] of this.watched) {
      const owner = this.opts.owner(instanceId);
      if (!owner) continue; // gone, or not adopted yet: `reconcile` and the stop paths take care of it
      if (this.opts.mayExpose(owner.appId)) { seen.held = true; continue; }
      if (!seen.held && now - seen.since < UNSEEN_GRACE_MS) continue;
      try {
        this.revoke(instanceId);
        console.warn(`[PortManager] closed the port exposures of ${instanceId}: ${owner.appId} does not hold 'apps.port' any more`);
      } catch (err) {
        this.retryAt = now + RETRY_MS;
        console.warn(`[PortManager] ${owner.appId} does not hold 'apps.port' any more, but: ${(err as Error).message}; trying again`);
      }
    }
  }

  // ─── Replay & reconcile ──────────────────────────────────────────────────

  /**
   * Re-create declared exposes for an instance whose container just started.
   * `manifestSpecs` are the always-on exposes from the app's manifest — applied
   * every start but NOT persisted (the manifest is their source of truth).
   * Best-effort: a source that isn't up yet must not fail the spawn.
   *
   * Only what the app may do NOW: without `apps.port` nothing saved is replayed. The declarations stay,
   * so granting it again brings them back at the next start.
   */
  async reapply(instanceId: string, appId: string, manifestSpecs: ExposeSpec[] = []): Promise<{ restored: number; failed: number }> {
    let declared = this.readDecls(instanceId);
    if (declared.length && !this.opts.mayExpose(appId)) {
      console.warn(`[PortManager] ${instanceId}: not restoring ${declared.map((s) => this.specId(s)).join(', ')}: `
        + `${appId} does not hold 'apps.port' (aura grant perms ${appId} apps.port)`);
      declared = [];
    }
    // Manifest specs are always sticky-at-runtime but not re-persisted; dedupe
    // against declarations by id so a manifest expose the user also made sticky
    // isn't created twice.
    const byId = new Map<string, ExposeSpec>();
    for (const s of manifestSpecs) byId.set(this.specId(s), { ...s });
    for (const s of declared) byId.set(this.specId(s), s);
    const specs = [...byId.values()];
    if (specs.length === 0) return { restored: 0, failed: 0 };

    const live = new Set(this.list(instanceId).map((e) => e.id));
    let restored = 0;
    let failed = 0;
    for (const spec of specs) {
      if (live.has(this.specId(spec))) continue; // already up (adopted)
      try {
        await this.expose(instanceId, { ...spec, sticky: false }); // persistence already handled by decls
        restored++;
      } catch (err) {
        failed++;
        console.warn(`[PortManager] could not restore ${this.specId(spec)} on ${instanceId}: ${(err as Error).message}`);
      }
    }
    if (restored || failed) console.log(`[PortManager] reapply ${instanceId}: restored ${restored}, failed ${failed}`);
    return { restored, failed };
  }

  /**
   * Forwarders outlive the shell process (docker keeps them), so after a
   * restart some may belong to instances that are gone for good. Drop any whose
   * owner is not in the live set. No grace ticks: a forwarder is stateless and
   * trivially recreated, so reaping eagerly is safe and simpler than the
   * sidecar reaper's miss-counter.
   */
  reconcile(liveInstanceIds: Set<string>): { reaped: number } {
    let reaped = 0;
    for (const e of this.snapshot()) {
      if (liveInstanceIds.has(e.ownerInstanceId)) continue;
      try {
        this.opts.endpoints.remove(e.containerName);
        reaped++;
        console.log(`[PortManager] reaped orphan forwarder ${e.id} (dead owner ${e.ownerInstanceId})`);
      } catch (err) {
        console.warn(`[PortManager] could not reap ${e.containerName}: ${(err as Error).message}`);
      }
    }
    if (reaped) console.log(`[PortManager] reconcile: reaped ${reaped}`);
    return { reaped };
  }
}
