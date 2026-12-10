/**
 * ANDI module `presentation` (ANDI 2, native windows ANDI 3, window hierarchy
 * ANDI 4 additive): the client
 * publishes the desired scene of its native surfaces and receives the
 * provider's events. Public through `andi.ts` only.
 *
 * Coordinates are CSS pixels of the client's top-level document (the Web
 * Shell page), origin at its top-left, after the client's own page zoom
 * (`scale` reports that zoom). A provider maps them to its own output space.
 * Surface ids are opaque strings chosen by the client (AuraOS activity ids).
 */
import { ANDI_VERSION } from './core.js';
import type { AndiOperationRow, AndiRequest } from './core.js';

/**
 * Capability keys of this module, in display order. `presentation.scene`
 * covers apply, close and subscribe; `presentation.windows` (ANDI 3) covers
 * bindWindow and windowState and says the provider sends the ANDI 3 window
 * events; `presentation.clip` (ANDI 3, no operation of its own) says the
 * provider shows a surface's full `rect` cut to its `clip`, so the surface
 * moves with the rect instead of shrinking. Without it a client sends the
 * visible part (rect ∩ clip) as the rect (Aura Native ADR 0067).
 * `presentation.hierarchy` (ANDI 4, additive, no operation of its own) says
 * the provider sends `child-surfaces` (extents and modal state of a
 * surface's dialogs and popups) and the optional `opener` of
 * `window-opened` (Aura Native ADR 0076). Without it a client sees neither.
 */
export const ANDI_PRESENTATION_CAPABILITIES = ['presentation.scene', 'presentation.windows', 'presentation.clip', 'presentation.hierarchy'] as const;

/** Operations of this module. */
export const ANDI_PRESENTATION_OPERATIONS = [
  { operation: 'presentation.apply', since: 2, capability: 'presentation.scene' },
  { operation: 'presentation.close', since: 2, capability: 'presentation.scene' },
  { operation: 'presentation.subscribe', since: 2, capability: 'presentation.scene' },
  { operation: 'presentation.bindWindow', since: 3, capability: 'presentation.windows' },
  { operation: 'presentation.windowState', since: 3, capability: 'presentation.windows' },
] as const satisfies readonly AndiOperationRow[];

/** A rectangle in top-level client CSS pixels; integers, width and height >= 0. */
export interface AndiRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One native surface the client wants shown (or hidden) inside its own presentation. */
export interface AndiSceneSurface {
  /** The client's id for the surface (an AuraOS activity id). */
  id: string;
  /**
   * Where the surface's content goes. Ignored while `visible` is false. With
   * `clip` (ANDI 3) this is the full, unclipped rect: it may extend beyond the
   * client's page (negative coordinates allowed) and the surface moves with
   * it instead of shrinking.
   */
  rect: AndiRect;
  /**
   * ANDI 3, optional: the part of `rect` that is shown (same coordinates);
   * absent = all of `rect`. A scene that uses it is sent with version 3.
   */
  clip?: AndiRect;
  /** Stacking order shared by surfaces and patches; higher is closer to the viewer. */
  z: number;
  visible: boolean;
}

/**
 * A region of the client's own presentation that must stay above every
 * surface with a lower `z` (other windows, menus, panels, notifications…),
 * for rendering and for input.
 */
export interface AndiScenePatch {
  rect: AndiRect;
  z: number;
}

/**
 * The complete desired scene. Each scene replaces the previous one (not
 * incremental). `serial` increases with every scene the client sends.
 */
export interface AndiScene {
  serial: number;
  /** The client's page zoom (1 = none); informational, rects already include it. */
  scale: number;
  surfaces: AndiSceneSurface[];
  patches: AndiScenePatch[];
  /** The surface that gets keyboard focus, or null for the client itself. */
  focus: string | null;
}

/**
 * ANDI 4 (`presentation.hierarchy`): one child surface of a native surface, a
 * dialog or a popup (menu, tooltip) of its application. Never a surface of
 * its own: it belongs to the surface it is reported for, is placed by the
 * provider and stacked with it (dialogs) or above all native surfaces
 * (popups); the client only learns where it is drawn.
 */
export type AndiChildSurfaceKind = 'dialog' | 'popup';
export interface AndiChildSurface {
  /** Opaque provider reference, stable while the child exists. */
  ref: string;
  kind: AndiChildSurfaceKind;
  /** A dialog that blocks its parent's input (always false for popups). */
  modal: boolean;
  /** Where it is drawn, client coordinates; may lie (partly) outside the surface's rect. */
  rect: AndiRect;
}

/** Upper bounds a provider enforces on one scene (`invalid-request` beyond them). */
export const ANDI_SCENE_LIMITS = Object.freeze({ surfaces: 256, patches: 4096, idLength: 256 });

/** Most children one `child-surfaces` event lists; a longer list is not an event (ignored). */
const MAX_CHILD_SURFACES = 64;

/** `presentation.apply`: answered with `AndiApplied` once the scene is visible (or after the provider's own timeout). */
export interface AndiApplyRequest extends AndiRequest {
  operation: 'presentation.apply';
  target: string;
  scene: AndiScene;
}
export interface AndiApplied {
  serial: number;
}

/** `presentation.close`: asks the surface bound to `id` to close; answered with `{}`. The `unmapped` event follows. */
export interface AndiCloseRequest extends AndiRequest {
  operation: 'presentation.close';
  target: string;
  id: string;
}

/**
 * `presentation.bindWindow` (ANDI 3): makes the independent window announced
 * by `window-opened` the main window of the surface id `id` (a new AuraOS
 * activity). Answered `{}`; `mapped` (and `size-hints`) follow for `id`. The
 * window reference is used up: no `window-closed` follows for it.
 */
export interface AndiBindWindowRequest extends AndiRequest {
  operation: 'presentation.bindWindow';
  target: string;
  window: string;
  id: string;
}

/**
 * `presentation.windowState` (ANDI 3): tells the window bound to `id` how the
 * client shows it, so its own controls match (restore instead of maximize).
 * Geometry still comes only from the scene. Answered `{}`. A client sends it
 * after acting on (or refusing) a request event, and again for every
 * adopted surface after a reload.
 */
export interface AndiWindowStateRequest extends AndiRequest {
  operation: 'presentation.windowState';
  target: string;
  id: string;
  maximized: boolean;
  fullscreen: boolean;
}

/** The edges a `resize-requested` names. */
export const ANDI_RESIZE_EDGES = ['top', 'bottom', 'left', 'right', 'top-left', 'top-right', 'bottom-left', 'bottom-right'] as const;
export type AndiResizeEdges = (typeof ANDI_RESIZE_EDGES)[number];

/**
 * `presentation.subscribe`: a persistent answer stream, one event per
 * message, until the client cancels it or the provider ends it with a
 * refusal. At most one subscription per client is expected.
 *
 * Replay: surfaces outlive the client (a client reload does not close them).
 * A provider first sends one `mapped` event for every surface currently
 * mapped, then live events. A client adopts a replayed id instead of
 * starting it again, and closes a replayed id it no longer has an activity
 * for.
 *
 * ANDI never starts applications (execution is ARI, ADR 0024): a surface
 * appears as `mapped` for an id bound by whatever started it.
 *
 * ANDI 3 events (all advisory; the client decides, and ignoring one is safe):
 *   - `window-opened`: a further window of the surface `id`'s application
 *     that is not a dialog. `window` is an opaque reference, `appHint` an
 *     opaque matching hint (may be empty). The client may bind it to a new
 *     id (`presentation.bindWindow`); until then it stays with `id`.
 *     `window-closed` (no `id`) when it goes away unbound.
 *   - `size-hints`: the surface's minimum and maximum content size in
 *     surface pixels, 0 = unconstrained.
 *   - `move-requested`, `resize-requested`: the user started moving or
 *     resizing the window from its own content; `x`, `y` are the pointer in
 *     client coordinates (may be negative). The pointer then reports to the
 *     client until the button is released; `pointer-drag-ended` follows.
 *   - `maximize-requested`, `minimize-requested`, `fullscreen-requested`,
 *     `window-menu-requested`: the window's own controls.
 * Replay on subscribe additionally sends `size-hints` for mapped surfaces
 * with a constraint and `window-opened` for every unbound window; requests
 * and drags are never replayed.
 *
 * ANDI 4 window hierarchy (only when the provider declares
 * `presentation.hierarchy`; additive, a client without it ignores both):
 *   - `child-surfaces`: the complete current state of the surface `id`'s
 *     children, replacing the previous one: `surfaces` (dialogs and popups
 *     drawn now, bottom to top; empty while the surface is hidden) and
 *     `modal` (a modal dialog blocks the surface's input; also while it is
 *     hidden). Coalesced to at most one per frame and sent only on change;
 *     replayed on subscribe for mapped surfaces with children or `modal`.
 *     Children belong to their surface: a client keeps the surface's z band
 *     for dialogs (its own UI above the surface stays above them) and its UI
 *     that must stay above popups (panels, docks) above popups; the provider
 *     shows popups above every native surface.
 *   - `window-opened` may carry `opener`: the surface whose window the user
 *     was working in when the window opened (may equal `id`), so the client
 *     can place a new activity near it (a hint, not a requirement).
 */
export type AndiPresentationEvent =
  | { type: 'applied'; serial: number }
  | { type: 'mapped'; id: string; title: string; width: number; height: number }
  | { type: 'title'; id: string; title: string }
  /** `reason`: `closed` (the surface closed itself or was closed), `exited` or `crashed` (its application ended). */
  | { type: 'unmapped'; id: string; reason: string }
  /** The user interacted with the surface (pointer); the client decides whether it gets focus. */
  | { type: 'focus-requested'; id: string }
  | { type: 'window-opened'; id: string; window: string; title: string; appHint: string; opener?: string }
  | { type: 'window-closed'; window: string }
  | { type: 'size-hints'; id: string; minWidth: number; minHeight: number; maxWidth: number; maxHeight: number }
  | { type: 'move-requested'; id: string; x: number; y: number }
  | { type: 'resize-requested'; id: string; edges: AndiResizeEdges; x: number; y: number }
  | { type: 'pointer-drag-ended'; id: string }
  | { type: 'maximize-requested'; id: string; maximized: boolean }
  | { type: 'minimize-requested'; id: string }
  | { type: 'fullscreen-requested'; id: string; fullscreen: boolean }
  | { type: 'window-menu-requested'; id: string; x: number; y: number }
  | { type: 'child-surfaces'; id: string; modal: boolean; surfaces: AndiChildSurface[] };

export type AndiPresentationEventType = AndiPresentationEvent['type'];

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= ANDI_SCENE_LIMITS.idLength;
/** An opaque provider reference (an independent window). */
const isRef = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isSize = (v: unknown): v is number => isInt(v) && v >= 0;
function isRect(v: unknown): v is AndiRect {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return isInt(r.x) && isInt(r.y) && isInt(r.width) && isInt(r.height) && (r.width as number) >= 0 && (r.height as number) >= 0;
}

/** True when a scene uses a field introduced by ANDI 3 (`clip`). */
export function andiSceneNeedsVersion3(scene: AndiScene): boolean {
  return scene.surfaces.some((s) => s.clip !== undefined);
}

/**
 * Why `value` is not a valid `AndiScene`, or null when it is one. `version`
 * is the request's version: `clip` needs 3.
 */
export function andiSceneProblem(value: unknown, version: number = ANDI_VERSION): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'scene must be an object';
  const s = value as Record<string, unknown>;
  if (!isInt(s.serial) || (s.serial as number) < 0) return 'scene.serial must be a non-negative integer';
  if (typeof s.scale !== 'number' || !Number.isFinite(s.scale) || s.scale <= 0) return 'scene.scale must be a positive number';
  if (!Array.isArray(s.surfaces) || s.surfaces.length > ANDI_SCENE_LIMITS.surfaces) return 'scene.surfaces must be an array within the limit';
  if (!Array.isArray(s.patches) || s.patches.length > ANDI_SCENE_LIMITS.patches) return 'scene.patches must be an array within the limit';
  const ids = new Set<string>();
  for (const x of s.surfaces as unknown[]) {
    const f = (x ?? {}) as Record<string, unknown>;
    if (!isId(f.id) || !isRect(f.rect) || !isInt(f.z) || typeof f.visible !== 'boolean') return 'scene.surfaces[] needs id, rect, z and visible';
    if (f.clip !== undefined) {
      if (version < 3) return 'scene.surfaces[].clip needs ANDI 3';
      if (!isRect(f.clip)) return 'scene.surfaces[].clip must be a rect';
    }
    if (ids.has(f.id)) return 'scene.surfaces[] ids must be unique';
    ids.add(f.id);
  }
  for (const x of s.patches as unknown[]) {
    const p = (x ?? {}) as Record<string, unknown>;
    if (!isRect(p.rect) || !isInt(p.z)) return 'scene.patches[] needs rect and z';
  }
  if (s.focus !== null && !(typeof s.focus === 'string' && ids.has(s.focus))) return 'scene.focus must be null or the id of a surface in the scene';
  return null;
}

/**
 * Why a request for one of this module's operations lacks its own fields, or
 * null (also for operations of other modules). `andiRequestRefusal` calls it
 * after the generic checks; module-internal, not part of `@aura/core/andi`.
 */
export function andiPresentationRequestProblem(op: string, r: Record<string, unknown>): string | null {
  if (op === 'presentation.apply') return andiSceneProblem(r.scene, r.version as number);
  if (op === 'presentation.close' && !isId(r.id)) return `${op} needs an id`;
  if (op === 'presentation.bindWindow' && !(isId(r.id) && isRef(r.window))) return `${op} needs an id and a window`;
  if (op === 'presentation.windowState' && !(isId(r.id) && typeof r.maximized === 'boolean' && typeof r.fullscreen === 'boolean')) {
    return `${op} needs an id, maximized and fullscreen`;
  }
  return null;
}

/** One `child-surfaces` entry checked for shape (a plain copy), or null. */
function asChildSurface(v: unknown): AndiChildSurface | null {
  if (!v || typeof v !== 'object') return null;
  const c = v as Record<string, unknown>;
  if (!isRef(c.ref) || (c.kind !== 'dialog' && c.kind !== 'popup') || typeof c.modal !== 'boolean' || !isRect(c.rect)) return null;
  const r = c.rect;
  return { ref: c.ref, kind: c.kind, modal: c.modal, rect: { x: r.x, y: r.y, width: r.width, height: r.height } };
}

/** A presentation event checked for shape, or null when it is not one (clients ignore those). */
export function asAndiPresentationEvent(value: unknown): AndiPresentationEvent | null {
  if (!value || typeof value !== 'object') return null;
  const e = value as Record<string, unknown>;
  const str = (k: string) => typeof e[k] === 'string';
  switch (e.type) {
    case 'applied': return isInt(e.serial) ? { type: 'applied', serial: e.serial } : null;
    case 'mapped': return isId(e.id) && str('title') && isInt(e.width) && isInt(e.height)
      ? { type: 'mapped', id: e.id, title: e.title as string, width: e.width, height: e.height } : null;
    case 'title': return isId(e.id) && str('title') ? { type: 'title', id: e.id, title: e.title as string } : null;
    case 'unmapped': return isId(e.id) && str('reason') ? { type: 'unmapped', id: e.id, reason: e.reason as string } : null;
    case 'focus-requested': return isId(e.id) ? { type: 'focus-requested', id: e.id } : null;
    // ANDI 3
    case 'window-opened': {
      if (!(isId(e.id) && isRef(e.window) && str('title') && str('appHint'))) return null;
      const opened = { type: 'window-opened' as const, id: e.id, window: e.window, title: e.title as string, appHint: e.appHint as string };
      // ANDI 4 (presentation.hierarchy): optional opener.
      if (e.opener === undefined) return opened;
      return isId(e.opener) ? { ...opened, opener: e.opener } : null;
    }
    case 'window-closed': return isRef(e.window) ? { type: 'window-closed', window: e.window } : null;
    case 'size-hints': return isId(e.id) && isSize(e.minWidth) && isSize(e.minHeight) && isSize(e.maxWidth) && isSize(e.maxHeight)
      ? { type: 'size-hints', id: e.id, minWidth: e.minWidth, minHeight: e.minHeight, maxWidth: e.maxWidth, maxHeight: e.maxHeight } : null;
    case 'move-requested': return isId(e.id) && isInt(e.x) && isInt(e.y) ? { type: 'move-requested', id: e.id, x: e.x, y: e.y } : null;
    case 'resize-requested': return isId(e.id) && (ANDI_RESIZE_EDGES as readonly unknown[]).includes(e.edges) && isInt(e.x) && isInt(e.y)
      ? { type: 'resize-requested', id: e.id, edges: e.edges as AndiResizeEdges, x: e.x, y: e.y } : null;
    case 'pointer-drag-ended': return isId(e.id) ? { type: 'pointer-drag-ended', id: e.id } : null;
    case 'maximize-requested': return isId(e.id) && typeof e.maximized === 'boolean' ? { type: 'maximize-requested', id: e.id, maximized: e.maximized } : null;
    case 'minimize-requested': return isId(e.id) ? { type: 'minimize-requested', id: e.id } : null;
    case 'fullscreen-requested': return isId(e.id) && typeof e.fullscreen === 'boolean' ? { type: 'fullscreen-requested', id: e.id, fullscreen: e.fullscreen } : null;
    case 'window-menu-requested': return isId(e.id) && isInt(e.x) && isInt(e.y) ? { type: 'window-menu-requested', id: e.id, x: e.x, y: e.y } : null;
    // ANDI 4 (presentation.hierarchy)
    case 'child-surfaces': {
      if (!isId(e.id) || typeof e.modal !== 'boolean' || !Array.isArray(e.surfaces) || e.surfaces.length > MAX_CHILD_SURFACES) return null;
      const surfaces: AndiChildSurface[] = [];
      for (const x of e.surfaces as unknown[]) {
        const c = asChildSurface(x);
        if (!c) return null;
        surfaces.push(c);
      }
      return { type: 'child-surfaces', id: e.id, modal: e.modal, surfaces };
    }
    default: return null;
  }
}
