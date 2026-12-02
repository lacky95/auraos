/**
 * The ADI presentation scene as a pure projection (no DOM): native surfaces
 * in stacking order plus, for each, the rects of whatever the Shell paints
 * above it, become one `AdiScene` with z ranks and clipped patches.
 *
 * Composition model (Aura Native M1): the Shell page is one surface at the
 * bottom; native surfaces sit above it; a patch re-shows a region of the Shell
 * page above the native surfaces it covers. Native surface i (bottom to top)
 * gets z = 2(i+1); a patch computed against surface i gets z = 2(i+1)+1, so
 * it covers surface i and stays below every native surface above it. Where a
 * Shell element covers several native surfaces, it is reported against each
 * one it is above, and the patch for the topmost of them wins there.
 *
 * Coordinates: integer CSS pixels of the top-level Shell page (after its
 * zoom). See `@aura/core/adi` for the wire contract.
 *
 * Clipping: a native body partly outside what the Shell paints (a window
 * dragged past the desktop edge) is clipped. For an ADI 3 provider the
 * surface keeps its full rect and the shown part travels as `clip`, so the
 * native content moves out with its window; an ADI 2 provider gets the shown
 * part as the rect (its content shrinks to it). Patches are always clipped
 * to the shown part.
 */
import type { AdiRect, AdiScene, AdiScenePatch, AdiSceneSurface } from '@aura/core/adi';

export type Rect = AdiRect;

/** One native activity, as measured. */
export interface NativeSlotMeasure {
  /** The activity id the native surface is bound to. */
  id: string;
  /** The shown part of the slot body in top-level CSS px, or null when it is not painted (other workspace, minimized, scrolled out). */
  body: Rect | null;
  /** The full, unclipped body when it differs from `body` (partly clipped). */
  full?: Rect;
  /** Rects of Shell elements painted above this body (unclipped). */
  above: Rect[];
}

export function intersect(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const r = Math.min(a.x + a.width, b.x + b.width);
  const btm = Math.min(a.y + a.height, b.y + b.height);
  return r > x && btm > y ? { x, y, width: r - x, height: btm - y } : null;
}

/** True when `outer` covers `inner` completely. */
function contains(outer: Rect, inner: Rect): boolean {
  return outer.x <= inner.x && outer.y <= inner.y
    && outer.x + outer.width >= inner.x + inner.width && outer.y + outer.height >= inner.y + inner.height;
}

/** Round a measured box outward to whole pixels (a patch must never leave a sliver uncovered). */
export function roundOut(r: { x: number; y: number; width: number; height: number }): Rect {
  const x = Math.floor(r.x);
  const y = Math.floor(r.y);
  return { x, y, width: Math.ceil(r.x + r.width) - x, height: Math.ceil(r.y + r.height) - y };
}

/** Round a native surface's box to the nearest whole pixels. */
export function roundNear(r: { x: number; y: number; width: number; height: number }): Rect {
  const x = Math.round(r.x);
  const y = Math.round(r.y);
  return { x, y, width: Math.max(0, Math.round(r.x + r.width) - x), height: Math.max(0, Math.round(r.y + r.height) - y) };
}

/**
 * Keep a native surface clear of its own slot's chrome: an element of the
 * slot that runs along an edge of the body (at least half that edge long,
 * touching it: an edge resize zone, a border strip) shrinks the body by its
 * depth instead of covering native content. Whatever else of the slot lies
 * over the body (a corner grip) stays, returned as patches.
 */
export function insetForOwnChrome(body: Rect, own: Rect[]): { body: Rect; patches: Rect[] } {
  const right = body.x + body.width;
  const bottom = body.y + body.height;
  let l = 0, r = 0, t = 0, b = 0;
  const patches: Rect[] = [];
  for (const o of own) {
    const c = intersect(o, body);
    if (!c) continue;
    const tall = c.height >= body.height / 2;
    const wide = c.width >= body.width / 2;
    if (tall && c.x <= body.x) l = Math.max(l, c.x + c.width - body.x);
    else if (tall && c.x + c.width >= right) r = Math.max(r, right - c.x);
    else if (wide && c.y <= body.y) t = Math.max(t, c.y + c.height - body.y);
    else if (wide && c.y + c.height >= bottom) b = Math.max(b, bottom - c.y);
    else patches.push(c);
  }
  const inset = { x: body.x + l, y: body.y + t, width: Math.max(0, body.width - l - r), height: Math.max(0, body.height - t - b) };
  return { body: inset, patches };
}

/** Clip `rects` to `body`; drop empty and duplicate pieces and pieces inside another piece. */
export function clipAll(rects: Rect[], body: Rect): Rect[] {
  const clipped = rects.map((r) => intersect(r, body)).filter((r): r is Rect => r !== null);
  // Largest first, so a piece already covered by a kept one is dropped.
  clipped.sort((a, b) => b.width * b.height - a.width * a.height);
  const out: Rect[] = [];
  for (const r of clipped) if (!out.some((k) => contains(k, r))) out.push(r);
  return out;
}

export interface SceneOptions {
  /** ADI 3: full rects plus `clip` instead of clipped rects. */
  clip?: boolean;
}

/**
 * Build the scene. `natives` is bottom-to-top (stacking order of their
 * slots); `focus` is the focused activity id or null.
 */
export function buildScene(natives: NativeSlotMeasure[], focus: string | null, serial: number, scale: number, opts: SceneOptions = {}): AdiScene {
  const surfaces: AdiSceneSurface[] = [];
  const patches: AdiScenePatch[] = [];
  natives.forEach((n, i) => {
    const z = 2 * (i + 1);
    const visible = !!n.body && n.body.width > 0 && n.body.height > 0;
    if (!visible) surfaces.push({ id: n.id, rect: { x: 0, y: 0, width: 0, height: 0 }, z: 0, visible });
    else if (opts.clip && n.full) surfaces.push({ id: n.id, rect: n.full, clip: n.body!, z, visible });
    else surfaces.push({ id: n.id, rect: n.body!, z, visible });
    if (visible) for (const rect of clipAll(n.above, n.body!)) patches.push({ rect, z: z + 1 });
  });
  const focused = focus !== null && surfaces.some((s) => s.id === focus && s.visible) ? focus : null;
  return { serial, scale, surfaces, patches, focus: focused };
}

/** Equality of two scenes ignoring `serial` (publish only on change). */
export function sameScene(a: AdiScene | null, b: AdiScene): boolean {
  if (!a) return false;
  const { serial: _a, ...ra } = a;
  const { serial: _b, ...rb } = b;
  return JSON.stringify(ra) === JSON.stringify(rb);
}
