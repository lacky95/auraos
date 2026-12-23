/**
 * The dock's responsive cascade. The tiles get what room is left between the
 * dock's fixed buttons and the notification bell. Narrower, in order:
 *
 *   0. size-tiered chrome (`[data-dock-tiers]`, the bell) steps down, all of
 *      them one tier at a time, as before pins existed;
 *   1. recent tiles go, oldest first;
 *   2. every tile turns compact (glyph only; recent ones may come back);
 *   3. pinned tiles fold into +N from the end.
 *
 * `draw` renders one candidate, `overflowing` measures it. Each try is a real
 * render, so the measure is exact whatever the fonts and theme do.
 */
export interface DockLayout {
  /** Recent tiles shown in the bar. */
  recent: number;
  /** Glyph-only tiles. */
  compact: boolean;
  /** Pinned tiles folded into +N, from the end. */
  hidden: number;
}

export function fitDock(opts: {
  pins: number;
  recent: number;
  draw: (l: DockLayout) => void;
  overflowing: () => boolean;
  tiered: HTMLElement[];
}): DockLayout {
  const { pins, recent, draw, overflowing, tiered } = opts;
  const tiersOf = (el: HTMLElement) => (el.dataset['dockTiers'] ?? '').split(',').map((t) => t.trim()).filter(Boolean);
  // Every tiered element at the widest tier it wants right now.
  for (const el of tiered) {
    const tiers = tiersOf(el);
    const max = el.dataset['tierMax'];
    el.dataset['tier'] = max && tiers.includes(max) ? max : (tiers[0] ?? '');
  }
  const tryFit = (l: DockLayout) => { draw(l); return !overflowing(); };
  const full: DockLayout = { recent, compact: false, hidden: 0 };
  if (tryFit(full)) return full;
  // 0) Tiered chrome first.
  let stepped = true;
  while (stepped && overflowing()) {
    stepped = false;
    for (const el of tiered) {
      const tiers = tiersOf(el);
      const i = tiers.indexOf(el.dataset['tier'] ?? '');
      if (i >= 0 && i < tiers.length - 1) { el.dataset['tier'] = tiers[i + 1]!; stepped = true; }
    }
  }
  if (!overflowing()) return full;
  // 1) Names on, as many recent tiles as fit.
  for (let r = recent - 1; r >= 0; r--) if (tryFit({ recent: r, compact: false, hidden: 0 })) return { recent: r, compact: false, hidden: 0 };
  // 2) Compact; recent tiles may come back as squares.
  for (let r = recent; r >= 0; r--) if (tryFit({ recent: r, compact: true, hidden: 0 })) return { recent: r, compact: true, hidden: 0 };
  // 3) Pins fold into +N from the end (+N's own width counts in every try).
  for (let h = 1; h <= pins; h++) if (tryFit({ recent: 0, compact: true, hidden: h })) return { recent: 0, compact: true, hidden: h };
  const last = { recent: 0, compact: true, hidden: pins };
  draw(last);
  return last;
}
