/**
 * The window-flight tracker (D97 Phase 8, stream D2): the flight region that
 * was AppManager's (`updateFlight` … `getFlights`, `assertMayFly`,
 * `emitFlight`, the validation helpers), behind `FlightTracker & FlightRules`
 * (types.ts). A flight is an activity with `presentation: 'flight'`; this
 * module writes its `flight` field only through `ActivityFlightPort.setFlight`.
 * Only the `desktop` composition builds it (`bootSystem()` hands
 * `createFlightTracker` to the AppManager); kernel sectors import this module
 * type-only (`kernel-presentation`).
 */
import { OsEventBus } from '../ipc/OsEventBus.js';
import { FLIGHT_MODES } from '../types/activity.js';
import type { AppActivity, FlightAction, FlightBadge, FlightEdge, FlightEdgeSize, FlightMode, FlightNotice, FlightPatch, FlightRect, FlightState } from '../types/activity.js';
import type { AppManifest } from '../types/manifest.js';
import { cleanNotice, patchOpensFlight, noticeClearsOnOpen } from './flight-notice.js';
import type { FlightErrorCode, FlightPorts, FlightRules, FlightTracker } from './types.js';

/** A coded error (`code` from FLIGHT_ERROR_CODES); the message is the one AppManager threw. */
function fail(code: FlightErrorCode, message: string): never {
  throw Object.assign(new Error(message), { code });
}

export function createFlightTracker(ports: FlightPorts): FlightTracker & FlightRules {
  const { activities, catalog, grants } = ports;

  /** Rejects unless the app holds `shell.flight` (`grants.mayFly`: requested and granted by the owner) and is below its flight cap. */
  async function assertMayFly(appId: string, manifest: AppManifest, except?: string): Promise<void> {
    if (!(await grants.mayFly(appId))) {
      fail('flight-not-permitted', `App ${appId} may not open flights (needs the shell.flight permission, requested in app.manifest.json and granted by the owner: aura grant notif-perms ${appId} shell.flight)`);
    }
    assertFlightRoom(appId, manifest, except);
  }

  /** The flight cap alone. Synchronous: asked again right where the flight is written, since others may have started during an await. */
  function assertFlightRoom(appId: string, manifest: AppManifest, except?: string): void {
    const max = manifest.flight?.maxPerApp ?? 1;
    const live = activities.getAllActivities().filter((a) => a.appId === appId && a.presentation === 'flight' && a.activityId !== except).length;
    if (live >= max) fail('flight-limit', `App ${appId} reached its flight limit (flight.maxPerApp=${max})`);
  }

  /** `flight` is what the event carries (a landing reports the state it left). */
  function emitFlight(a: AppActivity, change: 'update' | 'land' | 'takeoff' | 'notice', by?: string, flight = a.flight): void {
    OsEventBus.emit('activity:flightChanged', {
      activityId: a.activityId,
      parentInstanceId: a.parentInstanceId,
      appId: a.appId,
      path: a.path,
      presentation: a.presentation === 'flight' ? 'flight' : 'window',
      change,
      ...(flight ? { flight: cloneFlight(flight) } : {}),
      ...(a.title !== undefined ? { title: a.title } : {}),
      ...(by ? { by } : {}),
    });
  }

  /** The activity as a flight, or null when it is unknown or not a flight. */
  function flightOf(activityId: string): { a: AppActivity; f: FlightState } | null {
    const a = activities.getActivity(activityId);
    if (!a || a.presentation !== 'flight' || !a.flight) return null;
    return { a, f: a.flight };
  }

  return {
    assertMayFly,
    assertFlightRoom,
    normalize: normalizeFlight,
    clone: cloneFlight,

    /**
     * Move / perch / re-label a flight. Returns the new state, or null when the
     * activity is unknown or not a flight. Throws on invalid input (and then
     * changes nothing: the patch applies to a copy).
     */
    updateFlight(activityId: string, patch: FlightPatch, by?: string): FlightState | null {
      const cur = flightOf(activityId);
      if (!cur) return null;
      const { a } = cur;
      const f = cloneFlight(cur.f);
      if (patch.rect !== undefined) f.rect = patch.rect === null ? null : cleanRect(patch.rect);
      // `perch` is the compatibility alias of anchor + folded.
      if (patch.perch !== undefined) {
        if (patch.perch === null) f.folded = false;
        else { f.anchor = cleanPerch(patch.perch); f.folded = true; }
      }
      if (patch.anchor !== undefined) f.anchor = cleanPerch(patch.anchor);
      if (patch.folded !== undefined) f.folded = patch.folded === true;
      // Opening it (from its tab, or docking/floating open) acknowledges a notice that allows it.
      if (patchOpensFlight(patch) && noticeClearsOnOpen(f.notice)) delete f.notice;
      if (patch.mode !== undefined) {
        const allowed = f.modes ?? FLIGHT_MODES;
        if (!allowed.includes(patch.mode)) fail('flight-invalid', `flight: mode '${String(patch.mode)}' is not one of ${allowed.join(', ')}`);
        // Docking (free → edge) keeps `anchor`: the drawer opens where the
        // badge was put last, whichever mode it was moved in.
        f.mode = patch.mode;
      }
      if (f.mode === 'edge') f.edgeAnchor = { ...f.anchor };
      if (patch.edgeSize !== undefined) f.edgeSize = cleanEdgeSize({ ...f.edgeSize, ...patch.edgeSize });
      f.perch = f.folded ? { ...f.anchor } : null;
      if (patch.badge !== undefined) {
        if (patch.badge === null) delete f.badge; else f.badge = cleanBadge(patch.badge);
      }
      if (patch.actions !== undefined) {
        if (patch.actions === null) delete f.actions; else f.actions = cleanActions(patch.actions);
      }
      if (patch.minSize !== undefined) {
        if (patch.minSize === null) delete f.minSize; else f.minSize = cleanSize(patch.minSize);
      }
      if (typeof patch.title === 'string') activities.setTitle(activityId, patch.title.slice(0, 200));
      if (!activities.setFlight(activityId, f)) return null;
      emitFlight(a, 'update', by);
      return cloneFlight(f);
    },

    /**
     * Ask for attention on a flight's tab — flight-only, separate from the
     * notification API. Replaces the previous notice; `null` clears. Each call
     * stamps `at`, so the shell blinks again. Returns the new state, or null
     * when the activity is not a flight. Throws on invalid input.
     */
    notifyFlight(activityId: string, notice: FlightNotice | null, by?: string): FlightState | null {
      const cur = flightOf(activityId);
      if (!cur) return null;
      const f = cloneFlight(cur.f);
      if (notice === null) delete f.notice; else f.notice = invalidAs(() => cleanNotice(notice, Date.now()));
      if (!activities.setFlight(activityId, f)) return null;
      emitFlight(cur.a, 'notice', by);
      return cloneFlight(f);
    },

    /** Flight → normal window (the shell adds it to the active workspace). */
    landFlight(activityId: string, by?: string): boolean {
      const a = activities.getActivity(activityId);
      if (!a || a.presentation !== 'flight') return false;
      const left = a.flight;
      // Geometry is the window layout's business from here on.
      if (!activities.setFlight(activityId, null)) return false;
      emitFlight(a, 'land', by, left);
      return true;
    },

    /** Window → flight, starting at `init.rect` (the window's current rect). */
    async takeOffActivity(activityId: string, init: Partial<FlightState> = {}, by?: string): Promise<FlightState> {
      const a = activities.getActivity(activityId);
      if (!a) fail('activity-not-found', `Activity not found: ${activityId}`);
      if (a.presentation === 'flight' && a.flight) return cloneFlight(a.flight);
      const manifest = catalog.getManifest(a.appId);
      if (!manifest) throw new Error(`Manifest gone for ${a.appId}`);
      await assertMayFly(a.appId, manifest, activityId);
      // The activity may have closed or taken off while the grant was read.
      const now = activities.getActivity(activityId);
      if (!now) fail('activity-not-found', `Activity not found: ${activityId}`);
      if (now.presentation === 'flight' && now.flight) return cloneFlight(now.flight);
      // A window takes off as a free flight at its own rect (when the app allows free).
      const f = normalizeFlight({ mode: 'free', ...init }, manifest.flight);
      assertFlightRoom(a.appId, manifest, activityId);
      if (!activities.setFlight(activityId, f)) fail('activity-not-found', `Activity not found: ${activityId}`);
      emitFlight(a, 'takeoff', by);
      return cloneFlight(f);
    },

    getFlights(): AppActivity[] {
      return activities.getAllActivities().filter((a) => a.presentation === 'flight');
    },
  };
}

/** flight-notice throws plain errors; here they are `flight-invalid`. */
function invalidAs<T>(fn: () => T): T {
  try { return fn(); } catch (err) { throw Object.assign(err as Error, { code: 'flight-invalid' satisfies FlightErrorCode }); }
}

// ─── Flight helpers (validation; every input may come from an app) ─────────

const FLIGHT_EDGES = new Set(['left', 'right', 'top', 'bottom']);
const finite = (v: unknown, name: string): number => {
  if (typeof v !== 'number' || !Number.isFinite(v)) fail('flight-invalid', `flight: ${name} must be a finite number`);
  return v;
};
function cleanRect(r: FlightRect): FlightRect {
  return {
    x: Math.round(finite(r?.x, 'rect.x')), y: Math.round(finite(r?.y, 'rect.y')),
    w: Math.max(80, Math.round(finite(r?.w, 'rect.w'))), h: Math.max(60, Math.round(finite(r?.h, 'rect.h'))),
  };
}
function cleanSize(s: { w: number; h: number }): { w: number; h: number } {
  return { w: Math.max(80, Math.round(finite(s?.w, 'w'))), h: Math.max(60, Math.round(finite(s?.h, 'h'))) };
}
function cleanPerch(p: { edge: string; pos: number }): { edge: FlightEdge; pos: number } {
  if (!p || !FLIGHT_EDGES.has(p.edge)) fail('flight-invalid', 'flight: perch.edge must be left|right|top|bottom');
  return { edge: p.edge as FlightEdge, pos: Math.min(1, Math.max(0, finite(p.pos, 'perch.pos'))) };
}
function cleanBadge(b: FlightBadge): FlightBadge {
  const out: FlightBadge = {};
  if (typeof b?.label === 'string' && b.label) out.label = b.label.slice(0, 12);
  if (typeof b?.count === 'number' && Number.isFinite(b.count) && b.count > 0) out.count = Math.min(9999, Math.round(b.count));
  if (typeof b?.progress === 'number' && Number.isFinite(b.progress)) out.progress = Math.min(1, Math.max(0, b.progress));
  // Colour only — no url()/expressions into the shell's CSS.
  if (typeof b?.tint === 'string' && /^(#[0-9a-fA-F]{3,8}|(rgb|hsl)a?\([\d\s.,%/-]+\)|[a-zA-Z]{3,20})$/.test(b.tint)) out.tint = b.tint;
  return out;
}
function cleanActions(list: FlightAction[]): FlightAction[] {
  if (!Array.isArray(list)) fail('flight-invalid', 'flight: actions must be an array');
  return list.slice(0, 2)
    .filter((x) => x && typeof x.id === 'string' && x.id && typeof x.label === 'string' && x.label)
    .map((x) => ({ id: x.id.slice(0, 64), label: x.label.slice(0, 32) }));
}
function cleanEdgeSize(e: Partial<FlightEdgeSize> | undefined): FlightEdgeSize {
  const length = e?.length === 'full' ? 'full' : Math.max(120, Math.round(finite(e?.length ?? 480, 'edgeSize.length')));
  return { length, depth: Math.max(120, Math.round(finite(e?.depth ?? 360, 'edgeSize.depth'))) };
}
function normalizeFlight(req: Partial<FlightState>, defaults?: AppManifest['flight']): FlightState {
  const modes = cleanModes(req.modes ?? defaults?.modes);
  const want = req.mode ?? defaults?.defaultMode ?? 'free';
  if (req.mode !== undefined && !FLIGHT_MODES.includes(req.mode)) fail('flight-invalid', `flight: unknown mode '${String(req.mode)}'`);
  const mode = modes.includes(want) ? want : modes[0]!;
  // Older state (and the compat alias) has only `perch`.
  const anchor = req.anchor ? cleanPerch(req.anchor) : req.perch ? cleanPerch(req.perch) : { edge: 'right' as FlightEdge, pos: 0.5 };
  const folded = typeof req.folded === 'boolean' ? req.folded : !!req.perch;
  const f: FlightState = {
    mode,
    rect: req.rect ? cleanRect(req.rect) : null,
    anchor,
    ...(req.edgeAnchor ? { edgeAnchor: cleanPerch(req.edgeAnchor) } : mode === 'edge' ? { edgeAnchor: { ...anchor } } : {}),
    folded,
    edgeSize: cleanEdgeSize(req.edgeSize ?? defaults?.edgeSize),
    perch: folded ? { ...anchor } : null,
  };
  if (req.modes || defaults?.modes) f.modes = modes;
  const size = req.size ?? defaults?.defaultSize;
  if (size) f.size = cleanSize(size);
  const min = req.minSize ?? defaults?.minSize;
  if (min) f.minSize = cleanSize(min);
  if (req.badge) f.badge = cleanBadge(req.badge);
  // Restored state keeps its `at`: the shell then shows the notice without blinking again.
  const notice = req.notice;
  if (notice) f.notice = invalidAs(() => cleanNotice(notice, typeof notice.at === 'number' ? notice.at : Date.now()));
  if (req.actions) f.actions = cleanActions(req.actions);
  return f;
}
function cleanModes(list: unknown): FlightMode[] {
  if (!Array.isArray(list)) return [...FLIGHT_MODES];
  const out = FLIGHT_MODES.filter((m) => list.includes(m));
  return out.length ? out : [...FLIGHT_MODES];
}
function cloneFlight(f: FlightState): FlightState {
  return JSON.parse(JSON.stringify(f)) as FlightState;
}
