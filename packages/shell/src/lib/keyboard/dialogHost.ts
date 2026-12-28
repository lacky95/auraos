/**
 * The virtual keyboard inside a shell dialog (owner requirement 2026-11-29).
 *
 * The owner dialog (OwnerPasswordDialog.astro: every approval, fresh auth,
 * credential entry, change password, password rules) and the other shell
 * approval dialogs are modal `<dialog>`s in the browser's top layer. Everything
 * outside the open modal is inert, a popover or z-index included, so the one
 * keyboard (#virtual-keyboard, KeyboardOverlay.astro) moves INTO the dialog
 * while both are open and back to its place when either closes. Nothing is
 * rebuilt: the same element, island and layouts.
 *
 * A dialog opts in with `data-aura-keyboard-host`; a button inside it with
 * `data-aura-keyboard-toggle` opens and closes the keyboard (bottom-right).
 * The button is an ordinary button of that dialog, so the dialog's pointer
 * guard (1 s) swallows a tap on it like any other.
 *
 * While hosted:
 *   - AuraInputManager is scoped to the dialog (`setScope`): keys reach only a
 *     text field inside it, never an app frame or a pinned window (D29);
 *   - while the dialog carries `data-guarded` (its 3 s keyboard guard) the
 *     dialog drops a virtual key that decides the request (Enter, Esc, Space
 *     on a button); typing reaches its fields at once (owner, 2026-12-23);
 *   - `data-secret` is on the keyboard while the target is a password field:
 *     the keys show no pressed state, so nothing echoes what was typed;
 *   - the dialog gets `data-keyboard-open` and `--aura-vkb-height`, so it can
 *     sit in the space above the keyboard.
 * Nothing here logs, stores or sends a key.
 */
import type { AuraInputManager } from './AuraInputManager.ts';

export const HOST_SELECTOR = 'dialog[data-aura-keyboard-host]';
export const TOGGLE_SELECTOR = '[data-aura-keyboard-toggle]';

export interface DialogHostDeps {
  /** #virtual-keyboard. */
  el: HTMLElement;
  im: AuraInputManager;
  isOpen(): boolean;
  setOpen(open: boolean): void;
  /** The keyboard's open flag changed (subscribe). */
  onOpenChange(fn: () => void): void;
  /** Called after the keyboard moved in or out (the overlay re-lays itself out). */
  onHostChange?(host: HTMLDialogElement | null): void;
}

export interface DialogHost {
  /** The dialog the keyboard is in now, or null. */
  host(): HTMLDialogElement | null;
  /** The open host dialog, if any (topmost: the last open one in the document). */
  openDialog(): HTMLDialogElement | null;
  /** Move the keyboard to where it belongs now. Returns the host. */
  sync(): HTMLDialogElement | null;
}

const TEXT_INPUT = /^(text|search|email|url|tel|password|number|)$/i;

function isTextField(el: Element | null): el is HTMLInputElement | HTMLTextAreaElement {
  if (!el || el.closest('[hidden]') || el.closest('#virtual-keyboard')) return false;
  if (el instanceof HTMLTextAreaElement) return !el.disabled && !el.readOnly;
  return el instanceof HTMLInputElement && !el.disabled && !el.readOnly && TEXT_INPUT.test(el.type);
}

/** The field the keyboard types into when it opens: the focused one in the dialog, else the first shown one. */
export function fieldFor(dialog: HTMLElement): HTMLElement | null {
  const a = document.activeElement;
  if (isTextField(a) && dialog.contains(a)) return a;
  for (const el of dialog.querySelectorAll('input, textarea')) if (isTextField(el)) return el as HTMLElement;
  return null;
}

export function initDialogHost(deps: DialogHostDeps): DialogHost {
  const { el, im } = deps;
  /** Where the keyboard lives outside dialogs. */
  const home = { parent: el.parentNode, next: el.nextSibling };
  let current: HTMLDialogElement | null = null;
  /** The dialog the keyboard was opened from (its toggle, or opened while it was up): it closes with it. */
  let openedFor: HTMLDialogElement | null = null;
  let ro: ResizeObserver | null = null;

  const openDialog = (): HTMLDialogElement | null => {
    const open = [...document.querySelectorAll<HTMLDialogElement>(HOST_SELECTOR)].filter((d) => d.open);
    return open[open.length - 1] ?? null;
  };

  const setToggles = (dialog: HTMLDialogElement | null) => {
    for (const b of document.querySelectorAll<HTMLElement>(`${HOST_SELECTOR} ${TOGGLE_SELECTOR}`)) {
      b.setAttribute('aria-expanded', String(!!dialog && b.closest(HOST_SELECTOR) === dialog));
    }
  };

  const measure = () => {
    if (current) current.style.setProperty('--aura-vkb-height', `${Math.ceil(el.getBoundingClientRect().height)}px`);
  };

  /** Move without a disconnect where the browser can (keeps the island as it is). */
  const move = (parent: Node, before: Node | null) => {
    const p = parent as Node & { moveBefore?: (n: Node, ref: Node | null) => void };
    if (typeof p.moveBefore === 'function' && el.isConnected && (parent as Node).isConnected) {
      try { p.moveBefore(el, before); return; } catch { /* fall back */ }
    }
    parent.insertBefore(el, before);
  };

  function sync(): HTMLDialogElement | null {
    const dialog = openDialog();
    const want = deps.isOpen() && dialog ? dialog : null;
    if (want === current) { setToggles(current); return current; }
    if (current) {
      current.removeAttribute('data-keyboard-open');
      current.style.removeProperty('--aura-vkb-height');
    }
    // The scope first: what is held goes up where it went down; no key goes out of a dialog.
    im.setScope(want);
    if (want) {
      move(want, null);
      el.dataset['host'] = 'dialog';
      want.setAttribute('data-keyboard-open', '');
    } else {
      const parent = home.parent && (home.parent as Node).isConnected ? home.parent : document.body;
      move(parent, home.next && home.next.parentNode === parent ? home.next : null);
      delete el.dataset['host'];
    }
    current = want;
    ro?.disconnect();
    ro = null;
    if (current && typeof ResizeObserver !== 'undefined') { ro = new ResizeObserver(measure); ro.observe(el); }
    measure();
    setToggles(current);
    deps.onHostChange?.(current);
    return current;
  }

  // A dialog opening or closing (showModal / close set and clear `open`).
  new MutationObserver((records) => {
    if (!records.some((r) => (r.target as Element).matches?.(HOST_SELECTOR))) return;
    if (openedFor && (!openedFor.open || openDialog() !== openedFor)) {
      // The keyboard opened for that dialog closes with it.
      openedFor = null;
      if (deps.isOpen()) { deps.setOpen(false); return; }
    }
    // A keyboard that was open before the dialog came up moves in, and back out with it, still open.
    sync();
  }).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['open'] });

  deps.onOpenChange(() => {
    if (!deps.isOpen()) openedFor = null;
    else if (!openedFor) openedFor = openDialog();
    sync();
  });

  // The secret field: no pressed key shows what was typed.
  im.subscribe((t) => {
    const secret = t?.kind === 'shell' && t.element instanceof HTMLInputElement && t.element.type === 'password';
    el.toggleAttribute('data-secret', secret);
  });

  // The toggle never takes the focus from the field (mouse, and a touch's compatibility mousedown).
  document.addEventListener('mousedown', (e) => {
    if ((e.target as Element | null)?.closest?.(`${HOST_SELECTOR} ${TOGGLE_SELECTOR}`)) e.preventDefault();
  }, true);
  // Bubble phase: the dialog's own capture listener (its pointer guard) sees the click first and may end it there.
  document.addEventListener('click', (e) => {
    const button = (e.target as Element | null)?.closest?.(TOGGLE_SELECTOR);
    const dialog = button?.closest<HTMLDialogElement>(HOST_SELECTOR);
    if (!button || !dialog || !dialog.open || e.defaultPrevented) return;
    e.preventDefault();
    if (deps.isOpen() && current === dialog) { deps.setOpen(false); return; }
    fieldFor(dialog)?.focus({ preventScroll: true });
    openedFor = dialog;
    if (deps.isOpen()) sync();
    else deps.setOpen(true);
  });

  return { host: () => current, openDialog, sync };
}
