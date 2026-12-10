/**
 * The per-frame GEOMETRY pass of the scene publisher: bounding rects of the
 * native bodies, of the other window slots and of the candidates discovery
 * cached (occlusion.ts `discoverAbove`), turned into scene measures. No hit
 * testing and no computed styles here: during a drag this runs every frame
 * and must stay well under 2 ms.
 */
import { insetForOwnChrome, intersect, roundNear, roundOut, type NativeSlotMeasure, type Rect } from './scene.ts';

/** One native activity with its cached discovery result. */
export interface NativeFrameInput {
  id: string;
  slot: Element;
  body: Element;
  /** Overlays above the body (discovery). */
  others: readonly Element[];
  /** The slot's own elements over its body (discovery). */
  own: readonly Element[];
  /** Ancestors that clip the body (discovery, occlusion.ts clipAncestors). */
  clips?: readonly Element[];
  /**
   * ANDI 4 window hierarchy: where the activity's dialogs and popups are drawn
   * (provider `child-surfaces`, client px). When set, the measure keeps
   * slots, overlays and own grips apart (scene.ts decides what is patched
   * over children).
   */
  children?: { dialogs: readonly Rect[]; popups: readonly Rect[] };
}

type RectOf = (el: Element) => { x: number; y: number; width: number; height: number };

function inlineZ(el: Element): number {
  const z = parseInt((el as HTMLElement).style?.zIndex ?? '', 10);
  return Number.isFinite(z) ? z : 0;
}

/**
 * Paint order of two window slots (siblings in the activities area): inline
 * z-index (every layout writes stacking there: free windows, maximized
 * slots), then document order. Cheap enough to run per frame, so a window
 * raised at the start of a drag is ordered correctly at once.
 */
export function compareSlots(a: Element, b: Element): number {
  const d = inlineZ(a) - inlineZ(b);
  if (d) return d;
  if (a === b) return 0;
  return a.compareDocumentPosition(b) & 4 ? -1 : 1;
}

const nonEmpty = (r: { width: number; height: number }) => r.width > 0 && r.height > 0;
const plain = (r: { x: number; y: number; width: number; height: number }): Rect => ({ x: r.x, y: r.y, width: r.width, height: r.height });

/** The painted part of an element: its rect inside every clipping ancestor, or null. */
export function visibleRect(el: Element, clips: readonly Element[], rectOf: RectOf): Rect | null {
  let r: Rect | null = plain(rectOf(el));
  if (!nonEmpty(r)) return null;
  for (const c of clips) {
    r = intersect(r, plain(rectOf(c)));
    if (!r) return null;
  }
  return r;
}

const same = (a: Rect, b: Rect) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/**
 * Natives bottom to top with their body (inset by their own edge chrome;
 * `body` is the part painted, `full` the whole body when it is clipped) and
 * the rects above it: every other slot stacked above it, the cached
 * overlays, and own chrome that is not an edge strip.
 */
export function measureFrame(natives: readonly NativeFrameInput[], slots: readonly Element[], rectOf: RectOf): NativeSlotMeasure[] {
  const ordered = [...natives].sort((a, b) => compareSlots(a.slot, b.slot));
  return ordered.map((n) => {
    // One rect read of the body: its whole box, then what its clipping ancestors leave of it.
    const box = plain(rectOf(n.body));
    let r: Rect | null = nonEmpty(box) ? box : null;
    for (const c of n.clips ?? []) { if (!r) break; r = intersect(r, plain(rectOf(c))); }
    if (!r) return { id: n.id, body: null, above: [] };
    const shown = roundNear(r);
    const whole = roundNear(box);
    if (!nonEmpty(shown) || !nonEmpty(whole)) return { id: n.id, body: null, above: [] };
    const above: Rect[] = [];
    const slotsAbove: Rect[] = [];
    for (const s of slots) {
      if (s === n.slot || compareSlots(s, n.slot) <= 0) continue;
      const sr = rectOf(s);
      if (nonEmpty(sr)) (n.children ? slotsAbove : above).push(roundOut(sr));
    }
    for (const el of n.others) {
      const er = rectOf(el);
      if (nonEmpty(er)) above.push(roundOut(er));
    }
    const own = insetForOwnChrome(whole, n.own.map((el) => rectOf(el)).filter(nonEmpty).map(plain).map(roundOut));
    const body = intersect(own.body, shown);
    if (!body) return { id: n.id, body: null, above: [] };
    const out: NativeSlotMeasure = n.children
      ? { id: n.id, body, above, slotsAbove, ownAbove: own.patches, dialogs: [...n.children.dialogs], popups: [...n.children.popups] }
      : { id: n.id, body, above: [...above, ...own.patches] };
    if (!same(body, own.body)) out.full = own.body;
    return out;
  });
}
