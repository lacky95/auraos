/**
 * Shared pieces of the pointer drag-to-reorder strips: the workspace numbers
 * and list (lib/workspaceBar.ts) and the launcher's tag chips
 * (lib/launcherPanel.ts). Each strip keeps its own gesture state; this holds
 * the thresholds, the drop slot math and the edge auto-scroll, so both move
 * and scroll alike.
 */

/** A mouse press becomes a drag once it has moved this far. */
export const DRAG_START_PX = 5;
/** Within this distance of a strip's edge a drag scrolls it. */
export const EDGE_SCROLL_PX = 36;
/** Edge scroll per animation frame at full speed (the pointer on or past the edge). */
export const EDGE_SCROLL_STEP_PX = 12;

/**
 * Edge scroll speed for a pointer at `pos` on a strip from `start` to `end`:
 * -1 (full speed back) .. 0 (outside the edge bands) .. 1 (full speed on),
 * faster the closer the pointer gets; at or past an edge it is full speed.
 */
export function edgeVelocity(pos: number, start: number, end: number, band = EDGE_SCROLL_PX): number {
  if (pos < start + band) return -Math.min(1, (start + band - pos) / band);
  if (pos > end - band) return Math.min(1, (pos - end + band) / band);
  return 0;
}

/**
 * The drop slot for a pointer at `pos`: the index of the first item whose
 * middle lies past it, else the end. `mids` are the middles of the items in
 * order, without the dragged one, so the slot is the dragged item's new index.
 */
export function insertSlot(mids: readonly number[], pos: number): number {
  const i = mids.findIndex((m) => pos < m);
  return i < 0 ? mids.length : i;
}

/** One frame of edge scrolling for `box` along an axis; true when it moved. */
export function edgeScrollStep(box: HTMLElement, y: boolean, pos: number, start: number, end: number): boolean {
  const room = y ? box.scrollHeight - box.clientHeight : box.scrollWidth - box.clientWidth;
  if (room <= 0) return false;
  const v = edgeVelocity(pos, start, end);
  if (!v) return false;
  const before = y ? box.scrollTop : box.scrollLeft;
  if (y) box.scrollTop += v * EDGE_SCROLL_STEP_PX; else box.scrollLeft += v * EDGE_SCROLL_STEP_PX;
  return (y ? box.scrollTop : box.scrollLeft) !== before;
}
