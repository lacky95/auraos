// Right-click menu for the terminal: Copy / Paste / Select All / Paste dialog.
//
// The browser's own context menu pastes only through a trick: on
// `contextmenu`, xterm moves its hidden textarea under the pointer so the
// menu's "Paste" lands there. While the program has mouse tracking on
// (full-screen TUIs: agent CLIs, editors, …) xterm also cancels the mousedown
// and reports the click to the program, and the browser's Paste then reaches
// nothing. This menu doesn't depend on any of that: Paste reads the clipboard
// itself (the click is the user gesture) and hands the text to `term.paste`,
// which brackets it when the program asked for bracketed paste. Same path as
// the touch selection bar's Paste, so it behaves the same for every program.
//
// While the program has mouse tracking on, the right button never reaches it
// (xterm would report the press, and a TUI clears its own selection on it):
// right-click is the menu's. Left button, drag and wheel still go to the program.
// And while there is a terminal selection (Select All, Shift+drag), plain
// mouse movement isn't reported either: xterm counts every report as user
// input and clears its selection on it, so moving to the right-click lost it.
//
// Shift + right-click keeps the browser's native menu (Inspect, …). A
// contextmenu that something else already cancelled (the long-press drop for
// touch in index.astro) is left alone.
//
// No DOM globals at import time: the tests drive it with plain EventTargets.

export type MenuAction = 'copy' | 'paste' | 'all' | 'dialog';

export interface MenuElement extends EventTarget {
  style: { display: string; left: string; top: string };
  readonly offsetWidth: number;
  readonly offsetHeight: number;
  contains(node: unknown): boolean;
  querySelector(sel: string): { style: { display: string } } | null;
}

export interface TerminalMenuOptions {
  /** Is there a selection to copy? The Copy item shows only then. */
  hasSelection(): boolean;
  /** Does the program have mouse tracking on? Its right button presses are then held back. */
  programMouse?(): boolean;
  /** Is there a terminal (xterm) selection to keep? Motion reports are then held back. */
  keepSelection?(): boolean;
  /** Run an item. Called synchronously from the click (keeps the user gesture). */
  run(action: MenuAction): void;
  /** Where outside pointerdowns / Esc are watched; defaults to `document`. */
  doc?: EventTarget;
  /** Viewport (size, blur, resize); defaults to `window`. */
  win?: EventTarget & { innerWidth: number; innerHeight: number };
}

const actionOf = (el: unknown): MenuAction | null => {
  const a = (el as Element | null)?.closest?.('[data-menu]')?.getAttribute('data-menu');
  return a === 'copy' || a === 'paste' || a === 'all' || a === 'dialog' ? a : null;
};

export function attachTerminalMenu(host: EventTarget, menu: MenuElement, opts: TerminalMenuOptions) {
  const doc = opts.doc ?? document;
  const win = opts.win ?? window;
  let open = false;

  function hide() {
    if (!open) return;
    open = false;
    menu.style.display = 'none';
  }

  function show(x: number, y: number) {
    const copy = menu.querySelector('[data-menu="copy"]');
    if (copy) copy.style.display = opts.hasSelection() ? '' : 'none';
    menu.style.display = 'flex';
    open = true;
    // At the pointer, kept inside the viewport.
    const mw = menu.offsetWidth, mh = menu.offsetHeight;
    menu.style.left = Math.max(4, Math.min(x, win.innerWidth - mw - 4)) + 'px';
    menu.style.top = Math.max(4, Math.min(y, win.innerHeight - mh - 4)) + 'px';
  }

  // Capture on the host: runs before xterm's own contextmenu listener, and
  // stopPropagation keeps xterm from moving its textarea for a native paste.
  host.addEventListener('contextmenu', (ev) => {
    const e = ev as MouseEvent;
    if (e.shiftKey || e.defaultPrevented) return;
    e.preventDefault();
    e.stopPropagation();
    show(e.clientX, e.clientY);
  }, { capture: true });

  // Before xterm's mousedown (it lives below the host): a right press would be
  // reported to the program. The mouseup is only reported after a reported press.
  host.addEventListener('mousedown', (ev) => {
    const e = ev as MouseEvent;
    if (e.button === 2 && !e.shiftKey && opts.programMouse?.()) e.stopPropagation();
  }, { capture: true });

  host.addEventListener('mousemove', (ev) => {
    const e = ev as MouseEvent;
    if (e.buttons === 0 && opts.programMouse?.() && opts.keepSelection?.()) e.stopPropagation();
  }, { capture: true });

  // Keep focus in xterm (mouse); the action runs on click.
  menu.addEventListener('pointerdown', (e) => e.preventDefault());
  menu.addEventListener('mousedown', (e) => e.preventDefault());
  menu.addEventListener('click', (e) => {
    const act = actionOf(e.target);
    if (!act) return;
    hide();
    opts.run(act);
  });

  doc.addEventListener('pointerdown', (e) => {
    if (open && !menu.contains(e.target)) hide();
  }, { capture: true });
  doc.addEventListener('keydown', (e) => {
    if (open && (e as KeyboardEvent).key === 'Escape') { e.preventDefault(); e.stopPropagation(); hide(); }
  }, { capture: true });
  win.addEventListener('blur', hide);
  win.addEventListener('resize', hide);

  return { hide, isOpen: () => open };
}

export type TerminalMenu = ReturnType<typeof attachTerminalMenu>;
