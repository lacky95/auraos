/**
 * Shared context-menu plumbing for the shell chrome (top bar, dock,
 * launcher, process manager):
 *
 *   • A registry of open menus. While one is open, a primary click elsewhere
 *     only closes it: it does not also launch, switch or open what was under
 *     the pointer. `closeContextMenus()` closes them all, e.g. when a drag
 *     starts.
 *   • `onLongPress`: the touch / pen equivalent of right-click (450 ms, 8 px
 *     slop, a scroll cancels, the click after the hold is swallowed).
 *   • `isMenuKey`: Shift+F10 and the ContextMenu key, the keyboard
 *     equivalent.
 *
 * Menus inside the body are positioned in body-local px with
 * `toLocal` / `rectToLocal` (lib/keyboard/floatGesture.ts), since the shell
 * zooms <body> with a transform.
 */

export const LONG_PRESS_MS = 450;
const SLOP_PX = 8;

interface Entry { el: HTMLElement; close: () => void }
const menus: Entry[] = [];
let armed = false;

const isOpen = (el: HTMLElement): boolean => el.isConnected && !el.hidden && el.getAttribute('aria-hidden') !== 'true';
const openMenus = (): Entry[] => menus.filter((m) => isOpen(m.el));

/** Adds a menu element; `close` hides it and does its own cleanup. */
export function registerContextMenu(el: HTMLElement, close: () => void): void {
  if (!menus.some((m) => m.el === el)) menus.push({ el, close });
}

/** Closes every open context menu except `except`. */
export function closeContextMenus(except?: HTMLElement): void {
  for (const m of openMenus()) if (m.el !== except) m.close();
}

export function anyContextMenuOpen(): boolean {
  return openMenus().length > 0;
}

function installGuard(): void {
  // Primary button only: a right-click elsewhere opens that spot's own menu.
  // composedPath() is read at dispatch time: a re-render can detach the target.
  window.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const shown = openMenus();
    if (!shown.length) { armed = false; return; }
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
    armed = !shown.some((m) => path.includes(m.el));
  }, true);
  window.addEventListener('click', (e) => {
    if (!armed) return;
    armed = false;
    const shown = openMenus();
    if (!shown.length) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    for (const m of shown) m.close();
  }, true);
}
if (typeof window !== 'undefined') installGuard();

/** Shift+F10 or the ContextMenu key. */
export function isMenuKey(e: KeyboardEvent): boolean {
  return e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10');
}

/**
 * Touch / pen long-press on elements matching `selector` inside `root`.
 * `fire` gets the element and the press point in client px. Mouse users get
 * the same menus from the `contextmenu` event.
 */
export function onLongPress(
  root: HTMLElement,
  selector: string,
  fire: (el: HTMLElement, clientX: number, clientY: number) => void,
  ms = LONG_PRESS_MS,
): void {
  let timer = 0;
  let sx = 0;
  let sy = 0;
  let fired = false;
  const cancel = () => clearTimeout(timer);
  root.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    const el = (e.target as Element | null)?.closest<HTMLElement>(selector);
    if (!el || !root.contains(el)) return;
    sx = e.clientX;
    sy = e.clientY;
    fired = false;
    cancel();
    timer = window.setTimeout(() => {
      fired = true;
      navigator.vibrate?.(10);
      markHeld(el);
      fire(el, sx, sy);
      // No click may follow (the finger was lifted elsewhere): reset.
      window.setTimeout(() => { fired = false; }, 600);
    }, ms);
  });
  root.addEventListener('pointermove', (e) => {
    if (Math.hypot(e.clientX - sx, e.clientY - sy) > SLOP_PX) cancel();
  }, { passive: true });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave'] as const) root.addEventListener(ev, cancel, { passive: true });
  root.addEventListener('scroll', cancel, { passive: true, capture: true });
  // Android fires its own `contextmenu` for a hold (~400 ms), often before our
  // timer: that one opens the menu, and our pending timer is dropped so it
  // doesn't open it a second time.
  root.addEventListener('contextmenu', (e) => {
    if ((e.target as Element | null)?.closest(selector)) cancel();
  }, true);
  root.addEventListener('click', (e) => {
    if (!fired) return;
    fired = false;
    e.stopImmediatePropagation();
    e.preventDefault();
  }, true);
}

/** True while a long-press just fired on `el` (Android also sends `contextmenu`). */
export function heldRecently(el: HTMLElement): boolean {
  return Number(el.dataset['heldAt'] ?? 0) > Date.now() - 1000;
}
function markHeld(el: HTMLElement): void {
  el.dataset['heldAt'] = String(Date.now());
}
