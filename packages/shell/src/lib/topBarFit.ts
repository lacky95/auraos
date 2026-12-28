/**
 * Fits the top bar to its width by switching tiers on #statusbar (no CSS
 * breakpoints: the bar's own layout width decides, so zoom and screen
 * margins count). Widths are layout px (`clientWidth` / `offsetWidth`),
 * which are body-local: the shell zooms <body> with a transform and
 * compensates its width, so a zoomed-in bar is simply narrower.
 *
 *   data-view    on | off      zoom, viewport, auto-hide, fullscreen (from 1100 px)
 *   data-gap     normal | tight
 *   data-names   on | off      the layout selector's name
 *   data-tools   on | new | off  compact + new workspace, then new only, then none
 *   data-nums    on | off      the number strip in the bar; off = the mini bar:
 *                              logo "A", strip inside the workspace dropdown
 *   data-arrows  on | off      the bar's ‹ ›; off = they live in the dropdown row
 *   data-clock   on | off      the clock, the very last thing to go
 *
 * Order: tighter spacing once the strip has to give up room, the layout
 * name below mid widths, compact before the mini bar, the mini bar on phone
 * widths, then an overflow cascade for whatever still does not fit.
 */

export const VIEW_TOOLS_FROM = 1100;
const LAYOUT_ICON_ONLY_BELOW = 820;
const COMPACT_HIDE_BELOW = 620;
export const MINI_BELOW = 540;
/** The workspace selector's big-screen width (StatusBar CSS); the mini bar keeps it as long as it can. */
const WS_SELECTOR_FULL = 151;
/** Below this the bar's ‹ › move into the workspace dropdown. */
const WS_SELECTOR_MIN = 120;

export interface TopBarFitHooks {
  bar: HTMLElement;
  /** The group whose overflow decides (`.right`). */
  right: HTMLElement;
  /** Render the bar for the current tiers (strip, selectors). */
  render(): void;
  /** The strip had to shrink below its preferred width and scrolls. */
  stripSqueezed(): boolean;
  /** Move the number strip into the workspace dropdown (mini bar) or back. */
  placeStrip(inMenu: boolean): void;
  selectorWidth(): number;
  /** After every fit: compact mode, re-anchoring open menus. */
  done(): void;
}

export function fitTopBar(h: TopBarFitHooks): void {
  const d = h.bar.dataset;
  const width = h.bar.clientWidth;
  const overflowing = () => h.right.scrollWidth > h.right.clientWidth + 1;
  h.placeStrip(false);
  d['gap'] = 'normal'; d['names'] = 'on'; d['nums'] = 'on'; d['clock'] = 'on';
  d['tools'] = 'on'; d['arrows'] = 'on';
  d['view'] = width >= VIEW_TOOLS_FROM ? 'on' : 'off';
  h.render();
  if (h.stripSqueezed() || overflowing()) d['gap'] = 'tight';
  if (width < LAYOUT_ICON_ONLY_BELOW) d['names'] = 'off';
  if (width < COMPACT_HIDE_BELOW) d['tools'] = 'new';
  if (width < MINI_BELOW) d['nums'] = 'off';
  for (const [key, value] of [['view', 'off'], ['names', 'off'], ['tools', 'new'], ['nums', 'off'], ['tools', 'off'], ['clock', 'off']] as const) {
    if (!overflowing()) break;
    d[key] = value;
  }
  h.placeStrip(d['nums'] === 'off');
  // Mini bar: the workspace selector keeps its big-screen width as long as
  // it can; the new workspace button gives way first.
  if (d['nums'] === 'off' && d['tools'] !== 'off' && h.selectorWidth() < WS_SELECTOR_FULL) d['tools'] = 'off';
  // Smallest phones: the dropdown takes the ‹ › in too (left of the active row).
  if (d['nums'] === 'off' && h.selectorWidth() < WS_SELECTOR_MIN) d['arrows'] = 'off';
  h.done();
}
