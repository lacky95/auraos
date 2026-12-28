/**
 * App overlays, the server half (owner, 2026-12-23: the Shell Overlay API, a
 * complete and reusable platform capability). DOM-free.
 *
 * An app instance asks for an overlay (`POST /api/overlays`); this module
 * validates it against core's contract (core presentation/overlays.ts),
 * sanitizes HTML content (lib/presentation/overlays/sanitize.ts), keeps it in
 * memory and announces it content-free (`overlay:changed`); the desktop's
 * overlay layer (components/shell/overlays/OverlayLayer.astro) refetches and
 * draws it. What the user does comes back through `…/interact` from the
 * desktop (`overlay:interacted`), and the app reads it from its SSE stream or
 * a long-poll.
 *
 * Who owns an overlay is the verified caller's instance (`{appId,
 * instanceId}` from lib/auth.ts, never a field of the request). An app reads,
 * changes and removes only its own; any other id answers 404 as if it did not
 * exist. The owner's desktop reads every overlay drawn for its user and may
 * dismiss any (the user can always dismiss). Who may call at all is the route
 * access manifest's (routeManifest.ts `overlays`: `shell.overlays`, requested
 * and owner-granted).
 *
 * Cleanup (the flight service and `attachSystemModalRelease` precedent): an
 * overlay goes when its app removes it, the user dismisses it, its `ttlMs`
 * passes, its instance stops, its app is removed or disabled, or the owner
 * revokes `shell.overlays`. State lives in memory only: a shell restart
 * starts with none (apps see their stream end and create them again).
 *
 * Listeners live on the process-wide OsEventBus; a hot-swapped shell build
 * disposes the previous generation's listeners and adopts its overlays.
 */
import * as core from '@aura/core';
import type {
  OverlayInteraction, OverlayRecord, OverlayRemoveReason, OverlaySpec,
} from '@aura/core';
import { SHELL_ANCHOR_IDS } from '../presentation/anchors.ts';
import { sanitizeOverlayHtml } from '../presentation/overlays/sanitize.ts';

/** The verified owner of an overlay: the calling instance. */
export interface OverlayOwner {
  appId: string;
  instanceId: string;
  userId?: string;
}

/** The desktop drawing overlays: the signed-in user. */
export interface OverlayViewer {
  userId: string;
  role?: string;
}

/** An overlay as the shell reports it; a removed one stays readable by its owner for a short while. */
export type OverlayState = OverlayRecord & { state: 'active' | 'removed'; removedReason?: OverlayRemoveReason; removedAt?: number };

export class OverlayError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: unknown) {
    super(message);
    this.name = 'OverlayError';
  }
}

type Issues = Array<{ path: (string | number)[]; message: string }>;

/** What the service needs from core's contract (injected in tests; core's own exports live). */
export interface OverlayContract {
  /** Every boundary parse gives zod 3's messages (D62). */
  safeParse3(schema: unknown, input: unknown): { success: true; data: any } | { success: false; issues: Issues };
  OverlaySpecSchema: unknown;
  OverlayPatchSchema: unknown;
  OverlayInteractionSchema: unknown;
  OVERLAY_LIMITS: { perInstance: number; rateMax: number; rateWindowMs: number };
  OVERLAY_ACTION_DATA_BYTES: number;
  OVERLAYS_PERMISSION: string;
}

type Bus = { on(ev: string, fn: (p: any) => void): void; off(ev: string, fn: (p: any) => void): void; emit(ev: string, p: unknown): void };

export interface OverlayServiceDeps {
  bus: Bus;
  /** Null while the running core predates the overlay contract (a restart is pending). */
  contract: () => OverlayContract | null;
  now?: () => number;
  newId?: () => string;
  /** The app's display name and icon, for the desktop's attribution chip. */
  appInfo?: (appId: string) => { name: string; icon?: string } | null;
  /** Whether the instance still runs (an overlay of a gone instance is dropped). */
  instanceAlive?: (instanceId: string) => boolean;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

/** How long a removed overlay can still be read by its owner (waitForInteraction learns why it went). */
export const REMOVED_KEEP_MS = 60_000;
/** Stopped states: the instance's overlays go. */
const STOPPED = new Set(['stopping', 'stopped', 'destroying', 'destroyed', 'error']);
const ANCHORS: ReadonlySet<string> = new Set(SHELL_ANCHOR_IDS);

function issuesOf(err: { issues: Issues }): Array<{ path: string; message: string }> {
  return err.issues.slice(0, 10).map((i) => ({ path: i.path.join('.'), message: i.message }));
}

function randomId(): string {
  const b = new Uint8Array(9);
  globalThis.crypto.getRandomValues(b);
  return `ovl_${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;
}

export class OverlayService {
  private readonly items = new Map<string, OverlayState>();
  private readonly timers = new Map<string, unknown>();
  private readonly writes = new Map<string, number[]>();
  private readonly waiters = new Set<{ id: string; fn: () => void }>();
  private readonly listeners: Array<[string, (p: any) => void]> = [];
  private readonly now: () => number;

  constructor(private readonly deps: OverlayServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  start(): void {
    this.on('app:stateChanged', (ev) => {
      if (typeof ev?.instanceId === 'string' && STOPPED.has(String(ev.state))) this.dropWhere((o) => o.instanceId === ev.instanceId, 'instance-stopped');
    });
    this.on('app:removed', (ev) => { if (typeof ev?.appId === 'string') this.dropWhere((o) => o.appId === ev.appId, 'app-removed'); });
    this.on('app:enabledChanged', (ev) => {
      if (ev?.enabled === false && typeof ev.appId === 'string') this.dropWhere((o) => o.appId === ev.appId, 'app-disabled');
    });
    this.on('permissions:changed', (ev) => {
      const permission = this.deps.contract()?.OVERLAYS_PERMISSION ?? 'shell.overlays';
      if (ev?.permission !== permission || ev.subjectKind !== 'app' || ev.change === 'granted') return;
      this.revokeApp(String(ev.subjectId));
    });
  }

  /** The app lost `shell.overlays`: every overlay of all its instances goes. */
  revokeApp(appId: string): number {
    return this.dropWhere((o) => o.appId === appId, 'permission-revoked');
  }

  dispose(): void {
    for (const [ev, fn] of this.listeners) this.deps.bus.off(ev, fn);
    this.listeners.length = 0;
    for (const t of this.timers.values()) this.clearTimer(t);
    this.timers.clear();
    for (const w of [...this.waiters]) w.fn();
  }

  /** Keep a previous generation's overlays (a hot swap of this module). */
  adopt(prev: OverlayService): void {
    const old = (prev as unknown as { items?: Map<string, OverlayState> }).items;
    for (const [id, o] of old ?? []) {
      this.items.set(id, o);
      if (o.state === 'active') this.schedule(o);
      else this.forgetLater(id, (o.removedAt ?? this.now()) + REMOVED_KEEP_MS - this.now());
    }
  }

  private on(ev: string, fn: (p: any) => void): void {
    const safe = (p: any) => { try { fn(p); } catch (err) { console.warn(`[overlays] ${ev}: ${(err as Error).message}`); } };
    this.deps.bus.on(ev, safe);
    this.listeners.push([ev, safe]);
  }

  private setTimer(fn: () => void, ms: number): unknown {
    return (this.deps.setTimer ?? ((f, m) => { const t = setTimeout(f, m); (t as { unref?: () => void }).unref?.(); return t; }))(fn, Math.max(0, ms));
  }

  private clearTimer(t: unknown): void {
    (this.deps.clearTimer ?? ((x) => clearTimeout(x as ReturnType<typeof setTimeout>)))(t);
  }

  private contract(): OverlayContract {
    const c = this.deps.contract();
    if (!c) throw new OverlayError(503, 'overlays-unavailable', 'App overlays need a newer AuraOS core: an aura-shell restart is pending');
    return c;
  }

  // ── the app's own overlays ───────────────────────────────────────────────

  /** Count a write of this instance; 429 over the rate. */
  private countWrite(owner: OverlayOwner, c: OverlayContract): void {
    const t = this.now();
    const list = (this.writes.get(owner.instanceId) ?? []).filter((x) => t - x < c.OVERLAY_LIMITS.rateWindowMs);
    if (list.length >= c.OVERLAY_LIMITS.rateMax) {
      this.writes.set(owner.instanceId, list);
      throw new OverlayError(429, 'rate-limited', `More than ${c.OVERLAY_LIMITS.rateMax} overlay changes in ${c.OVERLAY_LIMITS.rateWindowMs / 1000} s: slow down`);
    }
    list.push(t);
    this.writes.set(owner.instanceId, list);
  }

  /** Validate and normalize a whole spec: the contract, the public anchors, sanitized HTML. */
  private validate(raw: unknown, c: OverlayContract): OverlaySpec {
    const r = c.safeParse3(c.OverlaySpecSchema, raw);
    if (!r.success) throw new OverlayError(400, 'invalid-overlay', 'The overlay is not valid', issuesOf(r));
    const spec = r.data as OverlaySpec;
    const pos = spec.position as { anchor?: string };
    if (pos.anchor !== undefined && !ANCHORS.has(pos.anchor)) {
      throw new OverlayError(400, 'unknown-anchor', `'${pos.anchor}' is not a public shell anchor (see osClient.shell.anchors.ids)`);
    }
    if (spec.content?.mode === 'html') spec.content = { ...spec.content, html: sanitizeOverlayHtml(spec.content.html) };
    return spec;
  }

  private live(owner: OverlayOwner): OverlayState[] {
    return [...this.items.values()].filter((o) => o.state === 'active' && o.instanceId === owner.instanceId && o.appId === owner.appId);
  }

  private ownOrNotFound(owner: OverlayOwner, id: string, opts: { removed?: boolean } = {}): OverlayState {
    const o = this.items.get(id);
    // Another app's (or instance's) overlay: exactly as if it did not exist.
    if (!o || o.appId !== owner.appId || o.instanceId !== owner.instanceId || (o.state !== 'active' && !opts.removed)) {
      throw new OverlayError(404, 'not-found', 'No such overlay');
    }
    return o;
  }

  create(owner: OverlayOwner, body: unknown): OverlayState {
    const c = this.contract();
    this.prune();
    this.countWrite(owner, c);
    const spec = this.validate(body, c);
    if (this.live(owner).length >= c.OVERLAY_LIMITS.perInstance) {
      throw new OverlayError(429, 'too-many-overlays', `At most ${c.OVERLAY_LIMITS.perInstance} overlays per app instance at a time: remove one first`);
    }
    const t = this.now();
    const id = (this.deps.newId ?? randomId)();
    const o: OverlayState = {
      id, appId: owner.appId, instanceId: owner.instanceId, ...(owner.userId ? { userId: owner.userId } : {}),
      spec, createdAt: t, updatedAt: t, ...(spec.ttlMs ? { expiresAt: t + spec.ttlMs } : {}), state: 'active',
    };
    this.items.set(id, o);
    this.schedule(o);
    this.announce(o, 'created');
    return o;
  }

  update(owner: OverlayOwner, id: string, body: unknown): OverlayState {
    const c = this.contract();
    const o = this.ownOrNotFound(owner, id);
    this.countWrite(owner, c);
    const p = c.safeParse3(c.OverlayPatchSchema, body);
    if (!p.success) throw new OverlayError(400, 'invalid-overlay', 'The change is not valid', issuesOf(p));
    const patch = p.data as Record<string, unknown>;
    const merged: Record<string, unknown> = { ...o.spec };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      if (v === null) delete merged[k]; else merged[k] = v;
    }
    const spec = this.validate(merged, c);
    const t = this.now();
    o.spec = spec;
    o.updatedAt = t;
    if ('ttlMs' in patch) {
      if (spec.ttlMs) o.expiresAt = t + spec.ttlMs; else delete o.expiresAt;
      this.schedule(o);
    }
    this.announce(o, 'updated');
    return o;
  }

  remove(owner: OverlayOwner, id: string): OverlayState {
    const c = this.contract();
    const o = this.ownOrNotFound(owner, id);
    this.countWrite(owner, c);
    this.drop(o, 'removed');
    return o;
  }

  /** Remove the caller's overlays (one group, or all). Returns how many went. */
  removeAll(owner: OverlayOwner, filter: { group?: string } = {}): number {
    const c = this.contract();
    this.countWrite(owner, c);
    const mine = this.live(owner).filter((o) => filter.group === undefined || o.spec.group === filter.group);
    for (const o of mine) this.drop(o, 'removed');
    return mine.length;
  }

  get(owner: OverlayOwner, id: string): OverlayState {
    this.contract();
    return this.ownOrNotFound(owner, id, { removed: true });
  }

  list(owner: OverlayOwner): OverlayState[] {
    this.contract();
    this.prune();
    return this.live(owner).sort((a, b) => a.createdAt - b.createdAt);
  }

  /**
   * Resolve once the overlay has an interaction newer than `after` or is gone,
   * or after `timeoutMs` (whatever it is then). 404 for an id that is not the
   * caller's.
   */
  async waitFor(owner: OverlayOwner, id: string, opts: { after?: number; timeoutMs: number; signal?: AbortSignal }): Promise<{ overlay: OverlayState; reason: 'interaction' | 'removed' | 'timeout' }> {
    const first = this.get(owner, id);
    const after = opts.after ?? first.lastInteraction?.at ?? 0;
    const check = (): 'interaction' | 'removed' | null => {
      const o = this.items.get(id);
      if (!o || o.state !== 'active') return 'removed';
      return (o.lastInteraction?.at ?? 0) > after ? 'interaction' : null;
    };
    const now = check();
    if (now) return { overlay: this.items.get(id) ?? first, reason: now };
    return await new Promise((resolve) => {
      let done = false;
      const finish = (reason: 'interaction' | 'removed' | 'timeout') => {
        if (done) return;
        done = true;
        this.waiters.delete(waiter);
        this.clearTimer(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        resolve({ overlay: this.items.get(id) ?? first, reason });
      };
      const waiter = { id, fn: () => finish(check() ?? 'timeout') };
      const onAbort = () => finish('timeout');
      this.waiters.add(waiter);
      const timer = this.setTimer(() => finish('timeout'), opts.timeoutMs);
      opts.signal?.addEventListener('abort', onAbort);
    });
  }

  // ── the desktop ──────────────────────────────────────────────────────────

  /** Every active overlay the viewer's desktop draws (its user's instances; the owner also those without a user). */
  listForViewer(viewer: OverlayViewer): OverlayState[] {
    this.contract();
    this.prune();
    return [...this.items.values()]
      .filter((o) => o.state === 'active' && (o.userId ? o.userId === viewer.userId : viewer.role !== 'member'))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  private visibleTo(o: OverlayState | undefined, viewer: OverlayViewer): o is OverlayState {
    return !!o && o.state === 'active' && (o.userId ? o.userId === viewer.userId : viewer.role !== 'member');
  }

  /** The user closed it (`dismissed`), or hid every app overlay (`force-hidden`). */
  dismiss(viewer: OverlayViewer, id: string, reason: 'dismissed' | 'force-hidden' = 'dismissed'): OverlayState {
    this.contract();
    const o = this.items.get(id);
    if (!this.visibleTo(o, viewer)) throw new OverlayError(404, 'not-found', 'No such overlay');
    this.drop(o, reason);
    return o;
  }

  /** The user used the overlay (a native button, the frame's action, the anchor going out of sight). */
  interact(viewer: OverlayViewer, id: string, body: unknown): OverlayState {
    const c = this.contract();
    const o = this.items.get(id);
    if (!this.visibleTo(o, viewer)) throw new OverlayError(404, 'not-found', 'No such overlay');
    const r = c.safeParse3(c.OverlayInteractionSchema, body);
    if (!r.success) throw new OverlayError(400, 'invalid-interaction', 'Not a valid interaction', issuesOf(r));
    const input = r.data as { kind: string; id?: string; data?: unknown };
    const content = o.spec.content;
    if (input.kind === 'button' && !(content?.mode === 'native' && content.buttons.some((b) => b.id === input.id))) {
      throw new OverlayError(400, 'unknown-button', 'The overlay has no such button');
    }
    if (input.kind === 'action') {
      if (content?.mode !== 'frame') throw new OverlayError(400, 'not-a-frame', 'Only a frame overlay sends actions');
      if (input.data !== undefined && JSON.stringify(input.data).length > c.OVERLAY_ACTION_DATA_BYTES) {
        throw new OverlayError(413, 'action-too-large', `An action's data is at most ${c.OVERLAY_ACTION_DATA_BYTES} bytes of JSON`);
      }
    }
    const interaction = { ...input, at: Math.max(this.now(), (o.lastInteraction?.at ?? 0) + 1) } as OverlayInteraction;
    o.lastInteraction = interaction;
    this.deps.bus.emit('overlay:interacted', { id: o.id, appId: o.appId, instanceId: o.instanceId, interaction });
    this.wake(o.id);
    return o;
  }

  // ── internals ────────────────────────────────────────────────────────────

  private announce(o: OverlayState, change: 'created' | 'updated' | 'removed', reason?: OverlayRemoveReason): void {
    this.deps.bus.emit('overlay:changed', { id: o.id, appId: o.appId, instanceId: o.instanceId, change, ...(reason ? { reason } : {}) });
    this.wake(o.id);
  }

  private wake(id: string): void {
    for (const w of [...this.waiters]) if (w.id === id) w.fn();
  }

  private schedule(o: OverlayState): void {
    const old = this.timers.get(o.id);
    if (old !== undefined) { this.clearTimer(old); this.timers.delete(o.id); }
    if (!o.expiresAt) return;
    this.timers.set(o.id, this.setTimer(() => {
      this.timers.delete(o.id);
      const cur = this.items.get(o.id);
      if (cur?.state === 'active') this.drop(cur, 'expired');
    }, o.expiresAt - this.now()));
  }

  private forgetLater(id: string, ms: number): void {
    this.timers.set(id, this.setTimer(() => {
      this.timers.delete(id);
      if (this.items.get(id)?.state === 'removed') this.items.delete(id);
    }, ms));
  }

  private drop(o: OverlayState, reason: OverlayRemoveReason): void {
    if (o.state !== 'active') return;
    const old = this.timers.get(o.id);
    if (old !== undefined) { this.clearTimer(old); this.timers.delete(o.id); }
    o.state = 'removed';
    o.removedReason = reason;
    o.removedAt = this.now();
    this.forgetLater(o.id, REMOVED_KEEP_MS);
    this.announce(o, 'removed', reason);
  }

  private dropWhere(pred: (o: OverlayState) => boolean, reason: OverlayRemoveReason): number {
    let n = 0;
    for (const o of [...this.items.values()]) if (o.state === 'active' && pred(o)) { this.drop(o, reason); n++; }
    return n;
  }

  /** Drop the overlays of instances that are gone (a stop the bus did not report). */
  private prune(): void {
    const alive = this.deps.instanceAlive;
    if (!alive) return;
    this.dropWhere((o) => !alive(o.instanceId), 'instance-stopped');
  }
}

// ── the live service ───────────────────────────────────────────────────────

const KEY = Symbol.for('aura.overlay.service');
type G = typeof globalThis & { [KEY]?: OverlayService };

/** Core's overlay contract, or null while the running core build predates it. */
export function liveOverlayContract(): OverlayContract | null {
  const c = core as unknown as Partial<OverlayContract>;
  return c.OverlaySpecSchema && c.OverlayPatchSchema && c.OverlayInteractionSchema && c.OVERLAY_LIMITS ? c as OverlayContract : null;
}

function liveDeps(): OverlayServiceDeps {
  return {
    bus: core.OsEventBus as unknown as Bus,
    contract: liveOverlayContract,
    appInfo: (appId) => {
      const m = core.getAppManager().getManifest(appId);
      return m ? { name: m.name, ...(m.icon ? { icon: m.icon } : {}) } : null;
    },
    instanceAlive: (instanceId) => {
      const inst = core.getAppManager().getInstance(instanceId);
      return !!inst && !STOPPED.has(inst.state);
    },
  };
}

/** Start (or restart, after a hot swap) the overlay service. */
export function startOverlayService(deps: OverlayServiceDeps = liveDeps()): OverlayService {
  const g = globalThis as G;
  const prev = g[KEY];
  try { prev?.dispose(); } catch { /* an older build's object */ }
  const s = new OverlayService(deps);
  g[KEY] = s;
  if (prev) {
    try { s.adopt(prev); } catch (err) { console.warn(`[overlays] could not adopt the previous service: ${(err as Error).message}`); }
  }
  s.start();
  return s;
}

let generation: OverlayService | null = null;

/** The live overlay service (started on first use, once per shell build). */
export function overlayService(): OverlayService {
  const g = globalThis as G;
  // This build's first use starts its generation (taking over the previous one's overlays);
  // later, whichever generation is current serves (another module copy may have started it).
  if (!generation) generation = startOverlayService();
  else if (g[KEY] !== generation) generation = g[KEY] ?? startOverlayService();
  return generation;
}

/** The app view of an overlay (what the owning app reads). */
export function overlayView(o: OverlayState): Record<string, unknown> {
  const { userId: _u, ...rest } = o;
  return rest;
}

/** The desktop view: the app's name and icon added from the shell's own records, for the attribution chip. */
export function overlayDesktopView(o: OverlayState, info: OverlayServiceDeps['appInfo'] = liveDeps().appInfo): Record<string, unknown> {
  const app = info?.(o.appId) ?? null;
  return {
    id: o.id, appId: o.appId, instanceId: o.instanceId, appName: app?.name ?? o.appId, ...(app?.icon ? { appIcon: app.icon } : {}),
    spec: o.spec, createdAt: o.createdAt, updatedAt: o.updatedAt,
  };
}
