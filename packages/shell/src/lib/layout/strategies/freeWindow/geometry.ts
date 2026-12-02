/**
 * Free Window geometry — pure functions over plain rects in activities-area
 * CSS pixels. No DOM; unit-tested in test/layout-free-window.test.ts.
 */

export interface Rect { x: number; y: number; w: number; h: number }
export interface Size { w: number; h: number }

/** Strip of chrome that must stay inside the area on every side so an activity
 *  can always be grabbed back (title bar is 28px). */
export const EDGE_MARGIN = 32;
export const MIN_W = 240;
export const MIN_H = 140;
/** An activity's own size limits (0 = none), combined with MIN_W / MIN_H. */
export interface SizeLimits { minW: number; minH: number; maxW: number; maxH: number }

function bounds(l?: SizeLimits): { minW: number; minH: number; maxW: number; maxH: number } {
  const minW = Math.max(MIN_W, l?.minW ?? 0);
  const minH = Math.max(MIN_H, l?.minH ?? 0);
  return {
    minW, minH,
    maxW: l?.maxW ? Math.max(minW, l.maxW) : Infinity,
    maxH: l?.maxH ? Math.max(minH, l.maxH) : Infinity,
  };
}

/** Below this width the layout behaves as "mobile": new activities fill the
 *  area and only the full-area dock zone exists. */
export const MOBILE_BP = 640;

export function defaultRect(index: number, area: Size): Rect {
  if (area.w < MOBILE_BP) {
    return { x: 8, y: 8, w: Math.max(MIN_W, area.w - 16), h: Math.max(MIN_H, area.h - 16) };
  }
  return { x: 24 + index * 40, y: 24 + index * 40, w: 560, h: 400 };
}

/** Offset of an activity opened from another one (its opener), so both stay distinguishable. */
export const OPENER_STEP = 32;

/**
 * Where an activity opened from another activity (`opener`, e.g. a native
 * application's new window) goes: one cascade step right and down from the
 * opener at the opener's size (the default size when the opener is a docked
 * or tiny box), shifted back up-left when that would push it past the
 * area's right or bottom edge. Callers clamp the result (clampRect).
 */
export function nearRect(opener: Rect, area: Size): Rect {
  const w = opener.w >= MIN_W ? opener.w : 560;
  const h = opener.h >= MIN_H ? opener.h : 400;
  let x = opener.x + OPENER_STEP;
  let y = opener.y + OPENER_STEP;
  if (x + w > area.w) x = Math.max(0, opener.x - OPENER_STEP);
  if (y + h > area.h) y = Math.max(0, opener.y - OPENER_STEP);
  return { x, y, w, h };
}

/** Keep an activity reachable: at least EDGE_MARGIN of it inside
 *  horizontally and its title bar inside vertically, never above the top
 *  edge. The size stays within [min, max] (its own limits included) and is
 *  never limited by the area: an activity may be larger than the desktop
 *  and hang out of it. */
export function clampRect(r: Rect, area: Size, limits?: SizeLimits): Rect {
  const b = bounds(limits);
  const w = Math.max(b.minW, Math.min(r.w, b.maxW));
  const h = Math.max(b.minH, Math.min(r.h, b.maxH));
  const x = Math.max(EDGE_MARGIN - w, Math.min(r.x, area.w - EDGE_MARGIN));
  const y = Math.max(0, Math.min(r.y, area.h - EDGE_MARGIN));
  return { x, y, w, h };
}

export type Handle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
export const HANDLES: readonly Handle[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];

/**
 * Resize `start` by dragging `handle` by (dx, dy). The opposite edge stays
 * put; the min and max size (its own limits included) win over the pointer.
 * The area never limits a resize (an edge may leave the desktop), except
 * that the top edge never goes above it (the title bar stays reachable).
 */
export function resizeRect(start: Rect, handle: Handle, dx: number, dy: number, _area: Size, limits?: SizeLimits): Rect {
  const b = bounds(limits);
  let { x, y, w, h } = start;
  const right = start.x + start.w;
  const bottom = start.y + start.h;
  const clampW = (v: number) => Math.max(b.minW, Math.min(v, b.maxW));
  const clampH = (v: number) => Math.max(b.minH, Math.min(v, b.maxH));
  if (handle.includes('e')) {
    w = clampW(start.w + dx);
  }
  if (handle.includes('w')) {
    w = clampW(start.w - dx);
    x = right - w;
  }
  if (handle.includes('s')) {
    h = clampH(start.h + dy);
  }
  if (handle.includes('n')) {
    h = clampH(bottom - Math.max(start.y + dy, 0));
    y = Math.max(0, bottom - h);
  }
  return { x, y, w, h };
}
