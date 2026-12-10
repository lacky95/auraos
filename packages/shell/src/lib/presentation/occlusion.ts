/**
 * What the Shell paints above a native slot body: the DOM side of the scene
 * publisher (lib/presentation/scenePublisher.ts).
 *
 * Two phases, so a drag stays cheap: DISCOVERY (`discoverAbove`) finds the
 * candidate elements by hit testing and runs only when the DOM's structure or
 * state changes (debounced, outside gestures); the per-frame GEOMETRY pass
 * (frame.ts) only reads bounding rects of the cached candidates.
 *
 * Generic first: the body is sampled on a grid with `elementsFromPoint`
 * (hit testing follows the browser's real stacking, so any element above the
 * body is found without being registered anywhere). Each hit above the body
 * is widened to the largest box that still covers the sample point and
 * visibly paints (a menu, a panel, another window), and that box becomes a
 * candidate rect. Hit testing skips `pointer-events: none` elements and can
 * miss things smaller than the grid step, so a short selector registry of
 * known overlays (reused from lib/nativeSurface.ts plus a few more) is
 * checked as a complement.
 *
 * Limitation: an element smaller than the grid step (24 px or more; see
 * `sampleStep`) that lies between sample points, away from the body's
 * edges, is missed unless it is in the registry; native content then covers
 * it. Small Shell popups over native windows belong in the registry.
 *
 * Dimming backdrops (a translucent element covering the whole viewport, as
 * behind modal dialogs) are never a candidate: only the dialog's own box is.
 * Native content is therefore not dimmed under a modal (known limitation of
 * composition model C).
 */
import { OVERLAY_SELECTORS } from '../nativeSurface.ts';
import type { Rect } from './scene.ts';

/** Known overlays that hit testing may miss (pointer-events: none, small, animated in). */
export const PRESENTATION_OVERLAY_SELECTORS: readonly string[] = [
  ...OVERLAY_SELECTORS.map((o) => o.selector),
  '#flight-layer > *',
  '#notif-toasts > *',
  '.aura-vkb',
  '#clock-calendar',
  '[role="menu"]:not([hidden])',
  '[role="tooltip"]',
];

/** Everything DOM-specific, injectable for tests (happy-dom has no layout). */
export interface OcclusionEnv {
  hitTest(x: number, y: number): Element[];
  rectOf(el: Element): { x: number; y: number; width: number; height: number };
  styleOf(el: Element): Pick<CSSStyleDeclaration, 'backgroundColor' | 'backgroundImage' | 'borderTopWidth' | 'display' | 'visibility' | 'opacity' | 'zIndex' | 'overflowX' | 'overflowY'>;
  viewport(): { width: number; height: number };
  query(selector: string): Element[];
}

export function browserEnv(doc: Document = document): OcclusionEnv {
  return {
    hitTest: (x, y) => doc.elementsFromPoint(x, y),
    rectOf: (el) => el.getBoundingClientRect(),
    styleOf: (el) => getComputedStyle(el),
    viewport: () => ({ width: doc.documentElement.clientWidth || innerWidth, height: doc.documentElement.clientHeight || innerHeight }),
    query: (s) => [...doc.querySelectorAll(s)],
  };
}

/** Alpha of a computed CSS colour (`rgba(…)`, `rgb(…)`, `transparent`). */
export function alphaOf(color: string): number {
  const c = color.trim().toLowerCase();
  if (!c || c === 'transparent') return 0;
  const m = /^rgba?\(([^)]*)\)$/.exec(c);
  if (!m) return 1;
  const parts = m[1]!.split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 4) return 1;
  const a = parts[3]!;
  return a.endsWith('%') ? parseFloat(a) / 100 : parseFloat(a);
}

const REPLACED = new Set(['IFRAME', 'IMG', 'VIDEO', 'CANVAS', 'svg', 'SVG', 'INPUT', 'TEXTAREA', 'SELECT', 'BUTTON']);

/** The element paints a box of its own (opaque or tinted background, border, or replaced content). */
function paintsBox(el: Element, env: OcclusionEnv): boolean {
  if (REPLACED.has(el.tagName)) return true;
  const s = env.styleOf(el);
  return alphaOf(s.backgroundColor) > 0 || (!!s.backgroundImage && s.backgroundImage !== 'none') || parseFloat(s.borderTopWidth || '0') > 0;
}

function isPainted(el: Element, env: OcclusionEnv): boolean {
  const s = env.styleOf(el);
  return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
}

/** A dimming backdrop: covers the whole viewport and is translucent. */
export function isBackdrop(el: Element, env: OcclusionEnv): boolean {
  if (REPLACED.has(el.tagName)) return false;
  const r = env.rectOf(el);
  const vp = env.viewport();
  if (r.x > 1 || r.y > 1 || r.width < vp.width - 2 || r.height < vp.height - 2) return false;
  const s = env.styleOf(el);
  const hasImage = !!s.backgroundImage && s.backgroundImage !== 'none';
  return !hasImage && alphaOf(s.backgroundColor) < 1;
}

const covers = (r: { x: number; y: number; width: number; height: number }, x: number, y: number) =>
  x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height;

/**
 * Widen a hit to the box a user sees: climb while the ancestor still covers
 * the point, is not a container of the native slot and is not a backdrop;
 * keep the highest ancestor that paints a box of its own.
 */
function widen(el: Element, body: Element, x: number, y: number, env: OcclusionEnv): Element {
  let best: Element | null = paintsBox(el, env) ? el : null;
  let cur: Element = el;
  for (;;) {
    const p: Element | null = cur.parentElement;
    if (!p || p === p.ownerDocument.body || p === p.ownerDocument.documentElement) break;
    if (p.contains(body) || isBackdrop(p, env) || !covers(env.rectOf(p), x, y)) break;
    if (paintsBox(p, env)) best = p;
    cur = p;
  }
  return best ?? el;
}

/**
 * Grid step for discovery sampling: at least 24 px and at most ~250 grid
 * points (plus the perimeter), so one discovery stays around 300 hit tests.
 */
export function sampleStep(width: number, height: number): number {
  return Math.max(24, Math.ceil(Math.sqrt((width * height) / 250)));
}

/**
 * Sample points inside `r`: a grid of cell centres plus the perimeter, 1 px
 * inside every edge and corner, so thin elements along an edge (resize
 * handles, splitters, borders) are not missed between grid rows.
 */
export function samplePoints(r: Rect, step: number): Array<[number, number]> {
  const xs: number[] = [];
  const ys: number[] = [];
  for (let x = r.x + step / 2; x < r.x + r.width; x += step) xs.push(x);
  for (let y = r.y + step / 2; y < r.y + r.height; y += step) ys.push(y);
  const left = r.x + 1, right = r.x + r.width - 1, top = r.y + 1, bottom = r.y + r.height - 1;
  const pts: Array<[number, number]> = [];
  for (const y of ys) for (const x of xs) pts.push([x, y]);
  for (const x of [left, ...xs, right]) pts.push([x, top], [x, bottom]);
  for (const y of ys) pts.push([left, y], [right, y]);
  return pts;
}

/** What is painted above a native slot body, split by owner. */
export interface AboveBody {
  /** Elements of other windows and overlays. */
  others: Rect[];
  /** The native slot's own elements over its body (resize zones, grips). */
  own: Rect[];
}

/** Candidate elements above a native body (discovery result; geometry is read per frame). */
export interface AboveCandidates {
  /** Overlays and other Shell elements (not window slots, which are tracked separately). */
  others: Element[];
  /** The native slot's own elements over its body (resize zones, grips). */
  own: Element[];
}

/**
 * DISCOVERY (expensive: hit testing; run on structural change, never per
 * frame): the elements painted above `body` (the empty body of the native
 * slot `owner`). Only the body itself, its contents and its ancestors are
 * excluded; the slot's own elements are reported in `own`. Elements inside
 * one of `slots` (other windows) are skipped: the caller tracks whole slots.
 * Registry overlays are candidates whenever painted and above (`isAbove`),
 * wherever they are now, so a later move is caught by the per-frame geometry.
 */
export function discoverAbove(
  owner: Element, body: Element, bodyRect: Rect, env: OcclusionEnv,
  isAbove: (el: Element) => boolean, slots: readonly Element[] = [],
): AboveCandidates {
  const found = new Set<Element>();
  const inOtherSlot = (el: Element) => slots.some((s) => s !== owner && s.contains(el));
  const step = sampleStep(bodyRect.width, bodyRect.height);
  for (const [x, y] of samplePoints(bodyRect, step)) {
    const hits = env.hitTest(x, y);
    const idx = hits.indexOf(body);
    if (idx <= 0) continue;          // nothing above here (or the body is not hit at all)
    for (let i = 0; i < idx; i++) {
      const el = hits[i]!;
      if (body.contains(el) || el.contains(body) || inOtherSlot(el) || isBackdrop(el, env)) continue;
      found.add(widen(el, body, x, y, env));
    }
  }
  for (const sel of PRESENTATION_OVERLAY_SELECTORS) {
    for (const el of env.query(sel)) {
      if (found.has(el) || body.contains(el) || el.contains(body) || inOtherSlot(el)) continue;
      if (!isPainted(el, env) || isBackdrop(el, env)) continue;
      if (isAbove(el)) found.add(el);
    }
  }
  const out: AboveCandidates = { others: [], own: [] };
  for (const el of found) (owner.contains(el) ? out.own : out.others).push(el);
  return out;
}

/**
 * DISCOVERY for a native activity's children drawn outside its body (ANDI 4
 * window hierarchy: dialogs and popups, `rects` in client px): the elements
 * painted above the owner slot there. There is no body under those points,
 * so an element is a candidate when it is stacked above the owner slot
 * (`isAbove`, i.e. compareStacking), is not part of the owner slot or one
 * of its ancestors, not inside another window slot (slots are tracked
 * whole) and not a backdrop. Widened like body hits.
 */
export function discoverAboveRects(
  owner: Element, rects: readonly Rect[], env: OcclusionEnv,
  isAbove: (el: Element) => boolean, slots: readonly Element[] = [],
): Element[] {
  const found = new Set<Element>();
  const inSlot = (el: Element) => slots.some((s) => s.contains(el));
  const vp = env.viewport();
  for (const r of rects) {
    // Only what the page can paint: the part inside the viewport.
    const x0 = Math.max(0, r.x), y0 = Math.max(0, r.y);
    const x1 = Math.min(vp.width, r.x + r.width), y1 = Math.min(vp.height, r.y + r.height);
    if (x1 <= x0 || y1 <= y0) continue;
    const box = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    for (const [x, y] of samplePoints(box, sampleStep(box.width, box.height))) {
      for (const el of env.hitTest(x, y)) {
        if (owner.contains(el) || el.contains(owner) || inSlot(el) || isBackdrop(el, env)) continue;
        if (!isAbove(el)) continue;
        found.add(widen(el, owner, x, y, env));
      }
    }
  }
  return [...found];
}

/**
 * Discovery plus the current geometry, in one call (tests, one-off use):
 * rects of the candidates that currently intersect `bodyRect`, unclipped.
 */
export function elementsAbove(
  owner: Element, body: Element, bodyRect: Rect, env: OcclusionEnv,
  isAbove: (el: Element) => boolean,
): AboveBody {
  const c = discoverAbove(owner, body, bodyRect, env, isAbove);
  const rects = (els: Element[]) => els.map((el) => env.rectOf(el))
    .filter((r) => r.width > 0 && r.height > 0
      && r.x < bodyRect.x + bodyRect.width && bodyRect.x < r.x + r.width && r.y < bodyRect.y + bodyRect.height && bodyRect.y < r.y + r.height)
    .map((r) => ({ x: r.x, y: r.y, width: r.width, height: r.height }));
  return { others: rects(c.others), own: rects(c.own) };
}

/**
 * Ancestors of `body` that clip it (overflow other than visible), nearest
 * first. The body's bounding rect ignores them, but what is painted (and hit
 * by hit testing) is only the part inside all of them: a window hanging off
 * the desktop area must not be shown over the dock below it. Discovery
 * caches this list; the per-frame pass intersects their rects (frame.ts).
 */
export function clipAncestors(body: Element, env: OcclusionEnv): Element[] {
  const out: Element[] = [];
  const root = body.ownerDocument.documentElement;
  for (let p = body.parentElement; p && p !== root; p = p.parentElement) {
    const s = env.styleOf(p);
    if ((s.overflowX && s.overflowX !== 'visible') || (s.overflowY && s.overflowY !== 'visible')) out.push(p);
  }
  return out;
}

/** Numeric z-index chain from the root down to `el` (positioned elements with a z-index only). */
function stackPath(el: Element, env: OcclusionEnv): number[] {
  const path: number[] = [];
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    const z = parseInt(env.styleOf(cur).zIndex ?? '', 10);
    if (Number.isFinite(z)) path.unshift(z);
  }
  return path;
}

/**
 * Approximate paint order of two elements: compare their z-index chains,
 * then document order (later paints above). Used only to order native slots
 * and for registry overlays hit testing missed.
 */
export function compareStacking(a: Element, b: Element, env: OcclusionEnv): number {
  const pa = stackPath(a, env);
  const pb = stackPath(b, env);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  if (a === b) return 0;
  // DOCUMENT_POSITION_FOLLOWING (4): b follows a, so b paints above.
  return a.compareDocumentPosition(b) & 4 ? -1 : 1;
}
