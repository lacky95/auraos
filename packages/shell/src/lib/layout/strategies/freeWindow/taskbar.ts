/**
 * Free Window taskbar — a top-region contribution (see LayoutRegion): one
 * button per activity of the active workspace. Click: minimized → restore,
 * front activity → minimize, otherwise → bring to front.
 *
 * Right-click, a long-press (touch), or the Menu key / Shift+F10 on a button
 * opens a short menu with the classic window actions (taskMenuItems). It lives
 * in the layout's overlay (the bar scrolls and would clip it) and acts only
 * through the strategy (deps.run), which uses the generic LayoutHost controls.
 */
import type { LayoutHost, LayoutRegion } from '../../types.ts';

export type TaskAction = 'restore' | 'minimize' | 'maximize' | 'unmaximize' | 'close';

export interface TaskbarDeps {
  isFront(viewId: string): boolean;
  activate(viewId: string): void;
  isMaximized(viewId: string): boolean;
  run(viewId: string, action: TaskAction): void;
}

/** The menu for one activity, in order. Pure (tests). */
export function taskMenuItems(s: { minimized: boolean; maximized: boolean }): Array<{ action: TaskAction; label: string }> {
  return [
    s.minimized ? { action: 'restore', label: 'Restore' } : { action: 'minimize', label: 'Minimize' },
    s.maximized && !s.minimized ? { action: 'unmaximize', label: 'Restore down' } : { action: 'maximize', label: 'Maximize' },
    { action: 'close', label: 'Close' },
  ];
}

const LONGPRESS_MS = 500;
const LONGPRESS_SLOP_PX = 8;

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

export function createTaskbar(deps: TaskbarDeps): LayoutRegion {
  let bar: HTMLElement | null = null;
  let host: LayoutHost | null = null;
  let lastSig = '';

  // ---- context menu ----------------------------------------------------------
  let menu: HTMLElement | null = null;
  let menuFor: string | null = null;

  function closeMenu(): void {
    if (!menu) return;
    menu.remove();
    menu = null;
    menuFor = null;
    document.removeEventListener('pointerdown', onDocDown, true);
    document.removeEventListener('keydown', onMenuKey, true);
    window.removeEventListener('resize', closeMenu);
    window.removeEventListener('blur', closeMenu);
  }
  function onDocDown(e: PointerEvent): void {
    if (menu && !menu.contains(e.target as Node)) closeMenu();
  }
  function onMenuKey(e: KeyboardEvent): void {
    if (!menu) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const items = [...menu.querySelectorAll<HTMLElement>('[data-fw-act]')];
    const i = items.indexOf(document.activeElement as HTMLElement);
    items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
    e.preventDefault();
  }
  function openMenu(btn: HTMLElement, viewId: string): void {
    if (!host || (menu && menuFor === viewId)) return;
    closeMenu();
    const v = host.views().find((x) => x.viewId === viewId);
    if (!v) return;
    const label = v.userLabel || v.title || v.appId;
    const items = taskMenuItems({ minimized: v.minimized, maximized: deps.isMaximized(viewId) });
    menu = document.createElement('div');
    menu.className = 'fw-task-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', label);
    const title = document.createElement('div');
    title.className = 'fw-task-menu-title';
    title.textContent = label;
    menu.append(title, ...items.map((it) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'menuitem');
      b.className = 'fw-task-menu-item';
      b.dataset['fwAct'] = it.action;
      b.textContent = it.label;
      return b;
    }));
    menu.addEventListener('click', (e) => {
      const act = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-fw-act]')?.dataset['fwAct'] as TaskAction | undefined;
      if (!act) return;
      closeMenu();
      deps.run(viewId, act);
    });
    menu.addEventListener('contextmenu', (e) => e.preventDefault());
    host.overlay().appendChild(menu);
    menuFor = viewId;
    // Under the button, in layout px (the shell zooms <body>), kept inside the area.
    const r = btn.getBoundingClientRect();
    const p = host.toLocal(r.left, r.bottom);
    const maxX = host.container.clientWidth - menu.offsetWidth - 4;
    menu.style.left = Math.max(4, Math.min(p.x, maxX)) + 'px';
    menu.style.top = Math.max(4, p.y + 4) + 'px';
    document.addEventListener('pointerdown', onDocDown, true);
    document.addEventListener('keydown', onMenuKey, true);
    window.addEventListener('resize', closeMenu);
    window.addEventListener('blur', closeMenu);
    menu.querySelector<HTMLElement>('[data-fw-act]')?.focus({ preventScroll: true });
  }

  // ---- triggers ----------------------------------------------------------------
  const taskOf = (t: EventTarget | null) => (t as HTMLElement | null)?.closest<HTMLElement>('button[data-fw-view]') ?? null;

  // A long-press opened the menu: the click that follows its release must not
  // also activate the activity.
  let suppressClick = false;
  let lpTimer: ReturnType<typeof setTimeout> | null = null;
  let lpOrigin: { x: number; y: number } | null = null;
  const cancelLongPress = () => {
    if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; }
    lpOrigin = null;
  };

  const onClick = (e: MouseEvent) => {
    if (suppressClick) { suppressClick = false; e.preventDefault(); return; }
    const id = taskOf(e.target)?.dataset['fwView'];
    if (id) { e.preventDefault(); deps.activate(id); }
  };
  const onContextMenu = (e: MouseEvent) => {
    e.preventDefault();   // never the browser's menu inside the bar
    const btn = taskOf(e.target);
    const id = btn?.dataset['fwView'];
    if (btn && id) openMenu(btn, id);
  };
  const onPointerDown = (e: PointerEvent) => {
    suppressClick = false;
    cancelLongPress();
    if (e.button !== 0) return;
    const btn = taskOf(e.target);
    const id = btn?.dataset['fwView'];
    if (!btn || !id) return;
    lpOrigin = { x: e.clientX, y: e.clientY };
    lpTimer = setTimeout(() => {
      lpTimer = null;
      lpOrigin = null;
      suppressClick = true;
      openMenu(btn, id);
    }, LONGPRESS_MS);
  };
  const onPointerMove = (e: PointerEvent) => {
    if (lpOrigin && Math.hypot(e.clientX - lpOrigin.x, e.clientY - lpOrigin.y) > LONGPRESS_SLOP_PX) cancelLongPress();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'ContextMenu' && !(e.key === 'F10' && e.shiftKey)) return;
    const btn = taskOf(e.target);
    const id = btn?.dataset['fwView'];
    if (!btn || !id) return;
    e.preventDefault();
    openMenu(btn, id);
  };

  return {
    mount(container, h) {
      host = h;
      bar = document.createElement('div');
      bar.className = 'fw-taskbar';
      bar.setAttribute('role', 'toolbar');
      bar.setAttribute('aria-label', 'Activities');
      bar.addEventListener('click', onClick);
      bar.addEventListener('contextmenu', onContextMenu);
      bar.addEventListener('pointerdown', onPointerDown);
      bar.addEventListener('pointermove', onPointerMove);
      for (const ev of ['pointerup', 'pointercancel', 'pointerleave'] as const) bar.addEventListener(ev, cancelLongPress);
      bar.addEventListener('keydown', onKeyDown);
      container.appendChild(bar);
      lastSig = '';
    },
    update(h: LayoutHost) {
      host = h;
      if (!bar) return;
      // The activity the menu is for is gone: so is the menu.
      if (menuFor && !h.views().some((v) => v.viewId === menuFor)) closeMenu();
      const items = h.views().map((v) => ({
        id: v.viewId,
        label: v.userLabel || v.title || v.appId,
        min: v.minimized,
        front: !v.minimized && deps.isFront(v.viewId),
      }));
      const sig = JSON.stringify(items);
      if (sig === lastSig) return;
      lastSig = sig;
      bar.innerHTML = items.length === 0
        ? '<span class="fw-taskbar-empty">NO ACTIVITIES</span>'
        : items.map((it) => `<button type="button" class="fw-task" data-fw-view="${esc(it.id)}"`
            + ` data-min="${it.min ? '1' : '0'}" data-front="${it.front ? '1' : '0'}"`
            + ` aria-pressed="${it.front ? 'true' : 'false'}" aria-haspopup="menu"`
            + ` title="${esc(it.label)}${it.min ? ' (minimized)' : ''}">`
            + `<span class="fw-task-dot" aria-hidden="true"></span><span class="fw-task-label">${esc(it.label)}</span></button>`).join('');
    },
    unmount() {
      closeMenu();
      cancelLongPress();
      bar?.removeEventListener('click', onClick);
      bar?.removeEventListener('contextmenu', onContextMenu);
      bar?.removeEventListener('pointerdown', onPointerDown);
      bar?.removeEventListener('pointermove', onPointerMove);
      bar?.removeEventListener('keydown', onKeyDown);
      bar?.remove();
      bar = null;
      host = null;
    },
  };
}
