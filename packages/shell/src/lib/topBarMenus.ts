/**
 * Top-bar dropdowns (workspaces, layout, user menu): one of them open at a
 * time, each under its trigger button.
 *
 *   • Placement is in body-local px (`rectToLocal`): the shell zooms <body>
 *     with `transform: scale()`, and the menus are `position: fixed`
 *     children of the bar, so their containing block is the (scaled) body.
 *   • While any menu is open the auto-hidden top bar stays up
 *     (`pinBar(true)`), so it never slides away under an open menu.
 *   • Closing: the trigger again, a click outside every `.tb-menu`, Esc,
 *     focus moving into an app frame, or the bar hiding anyway.
 */
import { rectToLocal, localViewport } from './keyboard/floatGesture.ts';
import { anyContextMenuOpen } from './contextMenu.ts';

interface Entry {
  menu: HTMLElement;
  button: HTMLElement;
  alignRight: boolean;
  onOpen?: () => void;
  onClose?: () => void;
}

export interface TopBarMenus {
  /** Adds a dropdown with its trigger; the trigger toggles it. */
  add(menu: HTMLElement, button: HTMLElement, opts?: { alignRight?: boolean; onOpen?: () => void; onClose?: () => void }): void;
  open(menu: HTMLElement): void;
  /** Closes every dropdown except `except`. */
  closeAll(except?: HTMLElement): void;
  isOpen(menu: HTMLElement): boolean;
  anyOpen(): boolean;
  /** Re-anchors open dropdowns (zoom, resize, a re-fit moved their buttons). */
  placeOpen(): void;
}

const EDGE_PX = 4;
const BOTTOM_ROOM_PX = 8;

/** Puts a fixed menu under `anchor`, inside the body, capped to the room below. */
export function placeUnder(menu: HTMLElement, anchor: HTMLElement, alignRight = false): void {
  const a = rectToLocal(anchor.getBoundingClientRect());
  const view = localViewport();
  menu.style.maxHeight = '';
  const width = menu.offsetWidth;
  let left = alignRight ? a.left + a.width - width : a.left;
  left = Math.max(EDGE_PX, Math.min(left, view.width - width - EDGE_PX));
  const top = a.top + a.height + 4;
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  menu.style.maxHeight = `${Math.max(64, Math.floor(view.height - top - BOTTOM_ROOM_PX))}px`;
}

export function createTopBarMenus(opts: { pinBar(on: boolean): void }): TopBarMenus {
  const entries: Entry[] = [];
  let pinned = false;
  const find = (menu: HTMLElement) => entries.find((e) => e.menu === menu);
  const isOpen = (menu: HTMLElement) => !menu.hidden;
  const anyOpen = () => entries.some((e) => isOpen(e.menu));

  function syncPin(): void {
    const want = anyOpen();
    if (want === pinned) return;
    pinned = want;
    opts.pinBar(want);
  }

  function closeAll(except?: HTMLElement): void {
    for (const e of entries) {
      if (e.menu === except || !isOpen(e.menu)) continue;
      e.menu.hidden = true;
      e.button.setAttribute('aria-expanded', 'false');
      e.onClose?.();
    }
    syncPin();
  }

  function open(menu: HTMLElement): void {
    const e = find(menu);
    if (!e) return;
    closeAll(menu);
    const was = isOpen(menu);
    e.onOpen?.();
    menu.hidden = false;
    e.button.setAttribute('aria-expanded', 'true');
    placeUnder(menu, e.button, e.alignRight);
    if (!was) syncPin();
  }

  function placeOpen(): void {
    for (const e of entries) if (isOpen(e.menu)) placeUnder(e.menu, e.button, e.alignRight);
  }

  function add(menu: HTMLElement, button: HTMLElement, o: { alignRight?: boolean; onOpen?: () => void; onClose?: () => void } = {}): void {
    entries.push({ menu, button, alignRight: !!o.alignRight, ...(o.onOpen ? { onOpen: o.onOpen } : {}), ...(o.onClose ? { onClose: o.onClose } : {}) });
    button.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (isOpen(menu)) closeAll(); else open(menu);
    });
  }

  // Outside click. composedPath() is read at dispatch time: a click that
  // re-renders its own row has a detached target by the time this runs.
  document.addEventListener('click', (ev) => {
    if (!anyOpen()) return;
    const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [ev.target];
    const inside = path.some((n) => n instanceof HTMLElement
      && (n.classList.contains('tb-menu') || entries.some((e) => e.button === n)));
    if (!inside) closeAll();
  });

  // Esc closes the open dropdown and returns focus to its trigger. A
  // context menu over it goes first (it has its own Esc), and a text field
  // in the menu (rename) handles its own Esc.
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape' || anyContextMenuOpen()) return;
    const open = entries.find((e) => isOpen(e.menu));
    if (!open) return;
    const t = ev.target as HTMLElement | null;
    if (t?.closest?.('input, textarea') && open.menu.contains(t)) return;
    ev.stopPropagation();
    closeAll();
    open.button.focus();
  }, true);

  // Clicking into an app window gives no click here, only focus leaving the
  // page for the frame.
  window.addEventListener('blur', () => {
    setTimeout(() => {
      if (document.activeElement instanceof HTMLIFrameElement) closeAll();
    }, 0);
  });

  // The bar hid anyway (the edge badge's peek ran out): take the menus with it.
  new MutationObserver(() => {
    const b = document.body.dataset;
    if (b['autohideBars'] === 'on' && b['showTop'] === 'false' && b['keepTop'] !== 'true') closeAll();
  }).observe(document.body, { attributes: true, attributeFilter: ['data-show-top'] });

  window.addEventListener('resize', placeOpen);

  return { add, open, closeAll, isOpen, anyOpen, placeOpen };
}
