/**
 * Placement and keyboard handling for the process manager's context menu.
 *
 * The menu is a `position: fixed` child of <body>. The shell zooms <body>
 * with a transform, so a fixed child is laid out in body-local px, not in
 * the client px a pointer event reports: convert with `toLocal` and clamp to
 * `localViewport()` (lib/keyboard/floatGesture.ts).
 *
 * Opening, closing and the outside-click guard are lib/contextMenu.ts; this
 * module only places the menu and moves focus inside it.
 */
import { toLocal, localViewport } from './keyboard/floatGesture.ts';

const EDGE_PX = 8;

/** Shows `menu` with its top-left corner at a client-px point, kept on screen. */
export function showMenuAt(menu: HTMLElement, clientX: number, clientY: number): void {
  menu.hidden = false;
  menu.style.maxHeight = '';
  const vp = localViewport();
  const maxH = Math.max(0, vp.height - 2 * EDGE_PX);
  if (menu.offsetHeight > maxH) menu.style.maxHeight = `${maxH}px`;
  const p = toLocal(clientX, clientY);
  const w = menu.offsetWidth;
  const h = menu.offsetHeight;
  menu.style.left = `${Math.max(EDGE_PX, Math.min(p.x, vp.width - w - EDGE_PX))}px`;
  menu.style.top = `${Math.max(EDGE_PX, Math.min(p.y, vp.height - h - EDGE_PX))}px`;
}

/** Shows `menu` under `anchor` (keyboard open), flipping above it when there is no room below. */
export function showMenuAtElement(menu: HTMLElement, anchor: HTMLElement): void {
  const r = anchor.getBoundingClientRect();
  showMenuAt(menu, r.left, r.bottom);
  const vp = localViewport();
  const bottom = toLocal(r.left, r.bottom).y;
  const top = toLocal(r.left, r.top).y;
  if (bottom + menu.offsetHeight + EDGE_PX > vp.height && top - menu.offsetHeight >= EDGE_PX) {
    menu.style.top = `${top - menu.offsetHeight}px`;
  }
}

/** The items a user can reach right now (visible and enabled). */
export function menuItems(menu: HTMLElement): HTMLButtonElement[] {
  return Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    .filter((b) => !b.hidden && !b.disabled);
}

/**
 * Arrow keys, Home and End move between the items; Escape and Tab call
 * `close`. Returns true when the key was handled.
 */
export function handleMenuKey(menu: HTMLElement, e: KeyboardEvent, close: () => void): boolean {
  if (e.key === 'Escape' || e.key === 'Tab') { close(); return true; }
  const items = menuItems(menu);
  if (items.length === 0) return false;
  const at = items.indexOf(document.activeElement as HTMLButtonElement);
  let next = -1;
  if (e.key === 'ArrowDown') next = at < 0 ? 0 : (at + 1) % items.length;
  else if (e.key === 'ArrowUp') next = at < 0 ? items.length - 1 : (at - 1 + items.length) % items.length;
  else if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = items.length - 1;
  else return false;
  items[next]!.focus();
  return true;
}
