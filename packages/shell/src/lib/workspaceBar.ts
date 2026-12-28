/**
 * The top bar's workspace controls, wired to workspaceClient (the same
 * module-scoped cache the desktop uses):
 *
 *   • #ws-collapse-btn  the workspace selector: the active name (and number in
 *                       the mini bar); opens #ws-menu, the workspace list.
 *   • #ws-pills         the number strip: every workspace, free horizontal
 *                       scroll (wheel too), the active one revealed.
 *   • ‹ ›               step the workspace. The highlight moves at once, the
 *                       switch commits 300 ms after the last tap, so rapid
 *                       taps only switch to the final target.
 *   • #layout-selector  the active workspace's layout; opens #layout-menu.
 *   • #ws-ctx           Move / Rename / Delete for one workspace: right-click,
 *                       long-press, Shift+F10 or the ContextMenu key.
 *   • drag              reorders the strip (x) and the list (y): a mouse drags
 *                       after 5 px; touch and pen hold 450 ms to arm (released
 *                       without moving, the hold opens the context menu).
 *                       `moveWorkspace` runs once, on drop.
 *   • window drag       a window dropped on a number or a list row moves to
 *                       that workspace; in the mini bar the list opens for the
 *                       whole drag.
 *
 * Ids kept from the previous bar are a contract with the notification
 * DialogLayer (`#ws-pills`, `.ws-pill[data-ws-id]`, `#ws-bundle[data-fold]`,
 * `#ws-collapse-btn`) and lib/nativeSurface.ts.
 *
 * Coordinates: the menus and the drag ghost are fixed children of the
 * transformed <body>, so they are placed in body-local px (toLocal /
 * rectToLocal); hit tests compare client rects with client pointer px.
 */
import * as workspaceClient from './workspaceClient';
import { registerDropTarget, retrackWindowDrag, WINDOW_DRAG_EVENT } from './windowDrag';
import { registerContextMenu, closeContextMenus, isMenuKey, LONG_PRESS_MS } from './contextMenu.ts';
import { toLocal } from './keyboard/floatGesture.ts';
import { fitTopBar } from './topBarFit.ts';
import { placeUnder, type TopBarMenus } from './topBarMenus.ts';
import { scrollMotion } from './motion.ts';

export interface LayoutMeta { id: string; name: string; icon?: string; description?: string }

export interface WorkspaceBar {
  /** Re-fit the bar now (tiers, strip placement, open menus). */
  fit(): void;
  /** Layouts from /api/os/layouts (or the fallback until it answers). */
  layouts(): LayoutMeta[];
}

const SCRUB_DELAY_MS = 300;
const WS_PEEK_MS = 2000;
const DRAG_START_PX = 5;
const EDGE_SCROLL_PX = 36;
/** A window dragged onto the selector opens the workspace list after this. */
const DRAG_OPEN_DWELL_MS = 350;
const NAME_MAX = 40;

const FALLBACK_LAYOUTS: LayoutMeta[] = [
  { id: 'tiling', name: 'Tiling', icon: 'layout-grid' },
  { id: 'fullscreen', name: 'Fullscreen', icon: 'square' },
  { id: 'stack', name: 'Free Window', icon: 'layout-template' },
];

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const warn = (what: string) => (err: unknown) => console.warn(`[StatusBar] ${what} failed`, err);

function el<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`[workspaceBar] #${id} is missing`);
  return node as T;
}

/** Layout ids from the API are Lucide names; a strict allowlist keeps odd ones out of the markup. */
function layoutIconSvg(name: string | undefined): string {
  const safe = name && /^[a-z0-9-]+$/.test(name) ? name : 'layout-template';
  return `<svg class="aura-icon" aria-hidden="true"><use href="/api/os/icons.svg#lucide-${safe}"/></svg>`;
}

export function installWorkspaceBar(o: { menus: TopBarMenus }): WorkspaceBar {
  const { menus } = o;
  const bar = el('statusbar');
  const right = bar.querySelector<HTMLElement>('.right')!;
  const bundle = el('ws-bundle');
  const selector = el<HTMLButtonElement>('ws-collapse-btn');
  const wsNav = el('ws-nav');
  const pillsEl = el('ws-pills');
  const layoutSel = el<HTMLButtonElement>('layout-selector');
  const wsMenu = el('ws-menu');
  const wsMenuStrip = el('ws-menu-strip');
  const listEl = el('ws-list');
  const countEl = el('ws-foot-count');
  const expandBtn = el<HTMLButtonElement>('ws-expand');
  const layoutMenu = el('layout-menu');
  const layoutList = el('layout-list');
  const layoutMenuWs = el('layout-menu-ws');
  const ctxEl = el('ws-ctx');
  const ctxTitle = el('ws-ctx-title');
  const ctxSlot = el<HTMLInputElement>('ws-ctx-slot');
  const ctxDelete = el<HTMLButtonElement>('ws-ctx-delete');
  const ghost = el('ws-ghost');

  // Icons for rows built at runtime: inline copies from the server-rendered
  // <template id="tb-icons"> (a sprite <use> stays blank until the sprite has
  // loaded, which at boot queues behind the app windows).
  const icons = (document.getElementById('tb-icons') as HTMLTemplateElement | null)?.content;
  const icon = (name: string) => icons?.querySelector(`[data-icon="${name}"]`)?.innerHTML ?? '';

  const state = () => workspaceClient.getCached();

  // ── Active workspace and the debounced ‹ › scrub ──────────────────────
  let pendingActiveId: string | null = null;
  let pendingTimer = 0;
  function effectiveId(s: workspaceClient.WorkspaceState): string {
    return pendingActiveId && s.workspaces.some((w) => w.id === pendingActiveId) ? pendingActiveId : s.activeWorkspaceId;
  }
  function clearPending(): void {
    clearTimeout(pendingTimer);
    pendingActiveId = null;
  }
  function switchTo(id: string): void {
    clearPending();
    workspaceClient.setActive(id).catch(warn('setActive'));
  }
  function step(dir: 1 | -1): void {
    const s = state();
    if (!s) return;
    const idx = s.workspaces.findIndex((w) => w.id === effectiveId(s));
    const next = s.workspaces[Math.max(0, Math.min(s.workspaces.length - 1, idx + dir))];
    if (idx < 0 || !next || next.id === effectiveId(s)) return;
    pendingActiveId = next.id;
    clearTimeout(pendingTimer);
    pendingTimer = window.setTimeout(() => {
      const target = pendingActiveId;
      pendingActiveId = null;
      if (target) workspaceClient.setActive(target).catch(warn('setActive'));
    }, SCRUB_DELAY_MS);
    render();
  }

  // ── Peek: the short mini-bar list turns see-through for a moment on a switch ─
  let peekTimer = 0;
  function clearPeek(): void {
    clearTimeout(peekTimer);
    delete wsMenu.dataset['peek'];
  }
  function peek(): void {
    if (!menus.isOpen(wsMenu) || wsMenu.dataset['compact'] !== 'true') return;
    wsMenu.dataset['peek'] = 'true';
    clearTimeout(peekTimer);
    peekTimer = window.setTimeout(clearPeek, WS_PEEK_MS);
  }

  // ── Number strip ───────────────────────────────────────────────────────
  let stripActiveId: string | null = null;   // the workspace the strip last revealed
  let stripTouching = false;                 // a finger is on the strip: no auto-scroll
  // Right after load the bar is still settling (viewport zoom, fonts, fits):
  // a smooth scroll started then gets cut off by the next fit. Until this
  // passes, reveals are instant and repeat after each fit and strip resize.
  // Opening the dropdown starts a short window too: in the mini bar the strip
  // is in there and only gets its size once the menu shows.
  let settleUntil = performance.now() + 2000;
  const settling = (): boolean => performance.now() < settleUntil;
  const settleFor = (ms: number): void => { settleUntil = Math.max(settleUntil, performance.now() + ms); };

  /**
   * Scrolls the strip so the active number is in view, with a neighbour on
   * each side when they fit (the next tap is then one tap away); in a strip
   * too narrow for that, the active number is centred. Moves only as far as
   * needed, so a strip the user scrolled stays put while the number shows.
   */
  function revealActive(smooth: boolean): void {
    if (stripTouching) return;
    const btn = pillsEl.querySelector<HTMLElement>('.ws-pill[data-active="true"]');
    const cw = pillsEl.clientWidth;
    if (!btn || cw <= 0) return;
    // Client rects are scaled by the body zoom, scrollLeft is not: divide by
    // the strip's own rect / layout ratio. Content starts inside the border.
    const box = pillsEl.getBoundingClientRect();
    const scale = box.width / (pillsEl.offsetWidth || box.width) || 1;
    const origin = box.left + pillsEl.clientLeft * scale;
    const at = (el: HTMLElement) => {
      const r = el.getBoundingClientRect();
      return { l: (r.left - origin) / scale + pillsEl.scrollLeft, r: (r.right - origin) / scale + pillsEl.scrollLeft };
    };
    const a = at(btn);
    const lo = at((btn.previousElementSibling as HTMLElement | null) ?? btn).l;
    const hi = at((btn.nextElementSibling as HTMLElement | null) ?? btn).r;
    const cur = pillsEl.scrollLeft;
    let target = cur;
    if (hi - lo > cw) {
      target = (a.l + a.r) / 2 - cw / 2;
    } else {
      if (hi > target + cw) target = hi - cw;
      if (lo < target) target = lo;
    }
    target = Math.max(0, Math.min(target, pillsEl.scrollWidth - cw));
    if (Math.abs(target - cur) > 0.5) pillsEl.scrollTo({ left: target, behavior: smooth ? scrollMotion() : 'auto' });
  }

  // One reveal per frame, after the render or fit that asked for it has
  // finished laying out. Instant wins over smooth when both are asked.
  let revealQueued: 'smooth' | 'instant' | null = null;
  function queueReveal(smooth: boolean): void {
    const mode = smooth ? 'smooth' : 'instant';
    if (revealQueued) { if (mode === 'instant') revealQueued = 'instant'; return; }
    revealQueued = mode;
    requestAnimationFrame(() => {
      const m = revealQueued;
      revealQueued = null;
      revealActive(m === 'smooth');
      updateStripEdges();
    });
  }

  function updateStripEdges(): void {
    const max = pillsEl.scrollWidth - pillsEl.clientWidth;
    pillsEl.dataset['moreLeft'] = String(pillsEl.scrollLeft > 1);
    pillsEl.dataset['moreRight'] = String(pillsEl.scrollLeft < max - 1);
  }
  pillsEl.addEventListener('scroll', updateStripEdges, { passive: true });
  // A vertical wheel scrolls the strip sideways.
  pillsEl.addEventListener('wheel', (e) => {
    if (pillsEl.scrollWidth <= pillsEl.clientWidth) return;
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (!delta) return;
    e.preventDefault();
    pillsEl.scrollLeft += e.deltaMode === 1 ? delta * 16 : delta;
  }, { passive: false });
  // The strip's width changes with the bar (the selector's name, the fit
  // tiers, the dropdown opening): keep the active number in view.
  if (typeof ResizeObserver !== 'undefined') {
    let lastWidth = -1;
    new ResizeObserver(() => {
      if (pillsEl.clientWidth === lastWidth) return;
      lastWidth = pillsEl.clientWidth;
      queueReveal(false);
    }).observe(pillsEl);
  }
  void document.fonts?.ready.then(() => { if (settling()) queueReveal(false); });
  pillsEl.addEventListener('touchstart', () => { stripTouching = true; }, { passive: true });
  pillsEl.addEventListener('touchend', () => { stripTouching = false; }, { passive: true });
  pillsEl.addEventListener('touchcancel', () => { stripTouching = false; }, { passive: true });

  function stripSqueezed(): boolean {
    const max = parseFloat(getComputedStyle(pillsEl).maxWidth);
    return pillsEl.scrollWidth > pillsEl.clientWidth && pillsEl.clientWidth < max - 1;
  }

  /** The strip lives in the bar; in the mini bar it moves to the top of the list (same element). */
  let stripMoved = false;                    // placeStrip moved it during this fit (that resets its scroll)
  function placeStrip(inMenu: boolean): void {
    const host = inMenu ? wsMenuStrip : wsNav;
    wsMenuStrip.hidden = !inMenu;
    if (pillsEl.parentElement !== host) { host.appendChild(pillsEl); stripMoved = true; }
  }

  // ── Render ─────────────────────────────────────────────────────────────
  let lastActiveId: string | null = null;
  let renderDeferred = false;

  function render(): void {
    const s = state();
    if (!s) return;
    // A press on a number or row waits: a re-render would swap the element
    // the pointer (and a touch's events) are bound to.
    if (drag) { renderDeferred = true; return; }
    const activeId = effectiveId(s);
    const idx = s.workspaces.findIndex((w) => w.id === activeId);
    const total = s.workspaces.length;

    // Same count: update the numbers in place. Rebuilding them would make the
    // browser re-lay the strip, and writing its scroll back would cancel a
    // smooth reveal still on its way (the ‹ › scrub commits mid-scroll).
    const pills = [...pillsEl.children] as HTMLElement[];
    const intact = pills.length === total
      && pills.every((b, i) => b.classList.contains('ws-pill') && b.dataset['wsIdx'] === String(i) && b.textContent === String(i + 1));
    if (intact) {
      s.workspaces.forEach((w, i) => {
        const b = pills[i]!;
        const n = w.members.length;
        b.dataset['wsId'] = w.id;
        b.dataset['active'] = String(w.id === activeId);
        b.dataset['empty'] = String(n === 0);
        if (pendingActiveId === w.id) b.dataset['pending'] = 'true'; else delete b.dataset['pending'];
        b.title = `${w.name} (${plural(n, 'window')})`;
      });
    } else {
      const keep = pillsEl.scrollLeft;
      pillsEl.innerHTML = s.workspaces.map((w, i) => {
        const n = w.members.length;
        return `<button type="button" class="ws-pill" data-ws-id="${esc(w.id)}" data-ws-idx="${i}" data-active="${w.id === activeId}" data-empty="${n === 0}"${pendingActiveId === w.id ? ' data-pending="true"' : ''} title="${esc(w.name)} (${plural(n, 'window')})">${i + 1}</button>`;
      }).join('');
      if (pillsEl.scrollLeft !== keep) pillsEl.scrollLeft = keep;
    }
    if (stripActiveId !== activeId) {
      stripActiveId = activeId;
      queueReveal(!settling());
    }
    updateStripEdges();

    for (const b of bar.querySelectorAll<HTMLButtonElement>('[data-ws-action="prev"]')) b.disabled = idx <= 0;
    for (const b of bar.querySelectorAll<HTMLButtonElement>('[data-ws-action="next"]')) b.disabled = idx < 0 || idx >= total - 1;
    const compactable = workspaceClient.canCompact(s);
    for (const b of bar.querySelectorAll<HTMLButtonElement>('[data-ws-action="compact"]')) b.disabled = !compactable;

    const shown = s.workspaces[idx];
    selector.querySelector('.tb-select-num')!.textContent = idx >= 0 ? String(idx + 1) : '';
    selector.querySelector('.tb-select-name')!.textContent = shown?.name ?? '';
    selector.title = shown ? `Workspace ${idx + 1}: ${shown.name}` : 'Workspaces';
    renderLayoutSelector(s);

    if (lastActiveId !== null && activeId !== lastActiveId) peek();
    lastActiveId = activeId;
    if (menus.isOpen(wsMenu)) renderWsList();
    if (menus.isOpen(layoutMenu)) renderLayoutList();
    placeCtx();
  }

  // ── Workspace list (#ws-menu) ──────────────────────────────────────────
  let editingId: string | null = null;
  let wsExpanded = false;

  function syncCompact(): void {
    const mini = bar.dataset['nums'] === 'off';
    wsMenu.dataset['compact'] = String(mini && !wsExpanded);
    expandBtn.setAttribute('aria-pressed', String(wsExpanded));
    const label = wsExpanded ? 'Show only the active workspace' : 'Show all workspaces';
    expandBtn.title = label;
    expandBtn.setAttribute('aria-label', label);
  }

  function renderWsList(): void {
    const s = state();
    if (!s) return;
    if (drag) { renderDeferred = true; return; }
    const activeId = effectiveId(s);
    const total = s.workspaces.length;
    countEl.textContent = plural(total, 'workspace');
    if (editingId && !s.workspaces.some((w) => w.id === editingId)) editingId = null;
    // An in-progress rename survives re-renders (a sync from another tab).
    const input = listEl.querySelector<HTMLInputElement>('.ws-rename');
    const typed = input && editingId ? { value: input.value, start: input.selectionStart, end: input.selectionEnd, focused: document.activeElement === input } : null;

    listEl.innerHTML = s.workspaces.map((w, i) => {
      const id = esc(w.id);
      if (w.id === editingId) {
        return `<div class="ws-row" data-ws-id="${id}" data-ws-idx="${i}" data-editing="true">
          <span class="ws-row-num">${i + 1}</span>
          <input class="tb-input ws-rename" type="text" maxlength="${NAME_MAX}" value="${esc(w.name)}" aria-label="Workspace name" spellcheck="false" autocomplete="off" />
          <button type="button" class="tb-btn tb-ok" data-edit="ok" title="Save (Enter)" aria-label="Save">${icon('check')}</button>
          <button type="button" class="tb-btn" data-edit="cancel" title="Cancel (Esc)" aria-label="Cancel">${icon('x')}</button>
        </div>`;
      }
      const active = w.id === activeId;
      const arrows = active ? `<span class="ws-row-arrows">
          <button type="button" class="tb-btn" data-ws-action="prev" title="Previous workspace" aria-label="Previous workspace"${i === 0 ? ' disabled' : ''}>${icon('chevron-left')}</button>
          <button type="button" class="tb-btn" data-ws-action="next" title="Next workspace" aria-label="Next workspace"${i === total - 1 ? ' disabled' : ''}>${icon('chevron-right')}</button>
        </span>` : '';
      const edit = active ? `<button type="button" class="tb-btn ws-row-edit" data-ws-rename title="Rename workspace" aria-label="Rename workspace">${icon('pencil')}</button>` : '';
      return `<div class="ws-row" role="menuitemradio" tabindex="-1" aria-checked="${active}" data-ws-id="${id}" data-ws-idx="${i}" data-active="${active}" title="Click: switch · right-click or hold: actions · drag: reorder">
        <span class="ws-row-grip">${icon('grip-vertical')}</span>${arrows}
        <span class="ws-row-num">${i + 1}</span>
        <span class="ws-row-name">${esc(w.name)}</span>
        <span class="ws-row-count" title="${plural(w.members.length, 'window')}">${w.members.length}</span>${edit}
      </div>`;
    }).join('');

    const fresh = listEl.querySelector<HTMLInputElement>('.ws-rename');
    if (fresh && typed) {
      fresh.value = typed.value;
      if (typed.focused) { fresh.focus(); fresh.setSelectionRange(typed.start, typed.end); }
    }
  }

  function startEdit(id: string): void {
    if (!menus.isOpen(wsMenu)) menus.open(wsMenu);
    editingId = id;
    renderWsList();
    const input = listEl.querySelector<HTMLInputElement>('.ws-rename');
    if (!input) return;
    input.focus();
    input.select();
    input.closest('.ws-row')?.scrollIntoView({ block: 'nearest' });
    menus.placeOpen();
  }
  function finishEdit(save: boolean): void {
    if (editingId === null) return;
    const id = editingId;
    const name = listEl.querySelector<HTMLInputElement>('.ws-rename')?.value.trim().slice(0, NAME_MAX);
    editingId = null;
    const ws = state()?.workspaces.find((w) => w.id === id);
    // A blank name is never stored.
    if (save && name && ws && name !== ws.name) workspaceClient.patchWorkspace(id, { name }).catch(warn('rename'));
    renderWsList();
    listEl.querySelector<HTMLElement>(`.ws-row[data-ws-id="${CSS.escape(id)}"]`)?.focus();
  }
  function cancelEdit(): void {
    if (editingId === null) return;
    editingId = null;
    renderWsList();
  }

  menus.add(wsMenu, selector, {
    onOpen: () => {
      wsExpanded = false;
      syncCompact();
      clearPeek();
      renderWsList();
      // In the mini bar the strip is in here: it could not scroll while hidden.
      settleFor(600);
      queueReveal(false);
    },
    onClose: () => { cancelEdit(); clearPeek(); },
  });

  expandBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    wsExpanded = !wsExpanded;
    syncCompact();
    clearPeek();
    menus.placeOpen();
    listEl.querySelector('.ws-row[data-active="true"]')?.scrollIntoView({ block: 'nearest' });
  });

  listEl.addEventListener('keydown', (e) => {
    const t = e.target as HTMLElement;
    if (t.classList.contains('ws-rename')) {
      if (e.key === 'Enter') { e.preventDefault(); finishEdit(true); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finishEdit(false); }
      return;
    }
    const row = t.closest<HTMLElement>('.ws-row[data-ws-id]');
    if (!row || row !== t) return;
    if (isMenuKey(e)) { e.preventDefault(); openCtx(row.dataset['wsId']!, 'list', true); return; }
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); switchTo(row.dataset['wsId']!); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      const rows = [...listEl.querySelectorAll<HTMLElement>('.ws-row[data-ws-id]:not([data-editing])')].filter((r) => r.offsetParent !== null);
      rows[rows.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
    }
  });

  let suppressClick = false;   // set after a drag or a hold, eaten by the next click
  function suppressNextClick(): void {
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 400);
  }

  listEl.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const edit = t.closest<HTMLElement>('[data-edit]')?.dataset['edit'];
    if (edit) { finishEdit(edit === 'ok'); return; }
    if (t.closest('[data-editing]')) return;
    if (suppressClick) { suppressClick = false; e.stopPropagation(); return; }
    const row = t.closest<HTMLElement>('.ws-row[data-ws-id]');
    if (!row) return;
    if (t.closest('[data-ws-rename]')) { startEdit(row.dataset['wsId']!); return; }
    if (t.closest('[data-ws-action]')) return;   // ‹ › in the row: the bar's handler steps
    // Switching from the list keeps it open, so several can be visited in a row.
    switchTo(row.dataset['wsId']!);
  });

  pillsEl.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('.ws-pill[data-ws-id]');
    if (!b) return;
    if (suppressClick) { suppressClick = false; e.stopPropagation(); return; }
    switchTo(b.dataset['wsId']!);
  });

  bar.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-ws-action]');
    if (!btn || btn.disabled) return;
    switch (btn.dataset['wsAction']) {
      case 'prev': step(-1); break;
      case 'next': step(1); break;
      case 'new':
        // Keep the outside-click closer from closing the rename row it opens.
        e.stopPropagation();
        clearPending();
        workspaceClient.createWorkspace().then((ws) => startEdit(ws.id)).catch(warn('createWorkspace'));
        break;
      case 'compact':
        clearPending();
        workspaceClient.compactWorkspaces().catch(warn('compactWorkspaces'));
        break;
    }
  });

  // ── Layout selector and menu ───────────────────────────────────────────
  let availableLayouts: LayoutMeta[] = FALLBACK_LAYOUTS;
  const layoutName = (m: LayoutMeta | undefined, id: string) => (m?.name ?? id).split('/')[0]!.trim();

  function renderLayoutSelector(s: workspaceClient.WorkspaceState): void {
    const active = s.workspaces.find((w) => w.id === s.activeWorkspaceId);
    const meta = active ? availableLayouts.find((m) => m.id === active.layoutId) : undefined;
    const name = active ? layoutName(meta, active.layoutId) : '';
    layoutSel.querySelector('.tb-select-icon')!.innerHTML = layoutIconSvg(meta?.icon ?? 'layout-grid');
    layoutSel.querySelector('.tb-select-name')!.textContent = name;
    layoutSel.title = name ? `Workspace layout: ${name}` : 'Workspace layout';
  }

  function renderLayoutList(): void {
    const s = state();
    const active = s?.workspaces.find((w) => w.id === s.activeWorkspaceId);
    layoutMenuWs.textContent = active?.name ?? '';
    layoutList.innerHTML = availableLayouts.map((l) => {
      const cur = l.id === active?.layoutId;
      const hint = l.description ? `<span class="lm-hint">${esc(l.description)}</span>` : '';
      return `<button type="button" class="lm-row" role="menuitemradio" aria-checked="${cur}" data-layout-id="${esc(l.id)}"${l.description ? ` title="${esc(l.description)}"` : ''}>
        <span class="lm-icon">${layoutIconSvg(l.icon)}</span>
        <span class="lm-text"><span class="lm-name">${esc(layoutName(l, l.id))}</span>${hint}</span>
        <span class="lm-check">${cur ? icon('check') : ''}</span>
      </button>`;
    }).join('');
  }
  menus.add(layoutMenu, layoutSel, { onOpen: renderLayoutList });

  layoutList.addEventListener('click', (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('[data-layout-id]');
    const s = state();
    const active = s?.workspaces.find((w) => w.id === s.activeWorkspaceId);
    if (!row || !active) return;
    menus.closeAll();
    const layoutId = row.dataset['layoutId']!;
    if (layoutId !== active.layoutId) workspaceClient.patchWorkspace(active.id, { layoutId }).catch(warn('patchWorkspace'));
  });
  layoutList.addEventListener('keydown', (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('.lm-row');
    if (!row || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
    e.preventDefault();
    e.stopPropagation();
    const rows = [...layoutList.querySelectorAll<HTMLElement>('.lm-row')];
    rows[rows.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
  });

  // Settings autoStarts in parallel with the shell's first paint, so this can
  // land before the providers are registered: five short tries on a 404.
  (async () => {
    for (let i = 0; i < 5; i++) {
      try {
        const r = await fetch('/api/os/layouts');
        if (r.ok) {
          const list = await r.json() as LayoutMeta[];
          if (Array.isArray(list) && list.length > 0) {
            availableLayouts = list;
            render();
          }
          return;
        }
        if (r.status !== 404) return;
      } catch { return; }
      await new Promise((res) => setTimeout(res, 400));
    }
  })();

  // ── Context menu (#ws-ctx) ─────────────────────────────────────────────
  let ctxId: string | null = null;
  let ctxFrom: 'strip' | 'list' = 'strip';
  const ctxAnchor = () => (ctxId
    ? (ctxFrom === 'list' ? listEl : pillsEl).querySelector<HTMLElement>(`[data-ws-id="${CSS.escape(ctxId)}"]`)
    : null);

  function ctxPanel(which: 'move' | 'delete' | null): void {
    for (const name of ['move', 'delete'] as const) {
      ctxEl.querySelector(`[data-ws-ctx="${name}"]`)?.setAttribute('aria-expanded', String(name === which));
      el(`ws-ctx-${name}-panel`).hidden = name !== which;
    }
    if (which === 'move') { ctxSlot.focus(); ctxSlot.select(); }
    placeCtx();
  }

  function openCtx(id: string, from: 'strip' | 'list', focus = false): void {
    const s = state();
    const i = s?.workspaces.findIndex((w) => w.id === id) ?? -1;
    if (!s || i < 0) return;
    closeContextMenus(ctxEl);
    ctxId = id;
    ctxFrom = from;
    ctxTitle.textContent = `Workspace ${i + 1} · ${s.workspaces[i]!.name}`;
    // deleteWorkspace() never removes the last one: say so in the menu.
    ctxDelete.disabled = s.workspaces.length <= 1;
    ctxSlot.value = String(i + 1);
    syncStepBounds();
    ctxEl.hidden = false;
    ctxPanel(null);
    if (!ctxEl.hidden && focus) ctxEl.querySelector<HTMLElement>('.tb-menu-item:not(:disabled)')?.focus();
  }
  function closeCtx(refocus = false): void {
    if (ctxEl.hidden) return;
    const anchor = refocus ? ctxAnchor() : null;
    ctxEl.hidden = true;
    ctxId = null;
    anchor?.focus();
  }
  /** Keeps the menu under its workspace across re-renders; closes it when that one is gone. */
  function placeCtx(): void {
    if (ctxEl.hidden) return;
    const s = state();
    const i = s?.workspaces.findIndex((w) => w.id === ctxId) ?? -1;
    const anchor = ctxAnchor();
    if (!s || i < 0 || !anchor || anchor.offsetParent === null) { closeCtx(); return; }
    ctxTitle.textContent = `Workspace ${i + 1} · ${s.workspaces[i]!.name}`;
    ctxDelete.disabled = s.workspaces.length <= 1;
    placeUnder(ctxEl, anchor);
  }
  registerContextMenu(ctxEl, () => closeCtx());

  function onContext(e: MouseEvent, from: 'strip' | 'list'): void {
    const item = (e.target as HTMLElement).closest<HTMLElement>('[data-ws-id]');
    if (!item || item.dataset['editing']) return;
    e.preventDefault();
    e.stopPropagation();
    // A touch hold is the drag code's to decide (menu on release, drag on move).
    if (drag?.touch) return;
    openCtx(item.dataset['wsId']!, from);
  }
  pillsEl.addEventListener('contextmenu', (e) => onContext(e, 'strip'));
  listEl.addEventListener('contextmenu', (e) => onContext(e, 'list'));
  // No browser menu inside the bar's chrome; text fields keep theirs.
  bar.addEventListener('contextmenu', (e) => {
    if (!(e.target as HTMLElement).closest('input')) e.preventDefault();
  });
  pillsEl.addEventListener('keydown', (e) => {
    const pill = (e.target as HTMLElement).closest<HTMLElement>('.ws-pill[data-ws-id]');
    if (!pill || !isMenuKey(e)) return;
    e.preventDefault();
    openCtx(pill.dataset['wsId']!, 'strip', true);
  });

  const slot = () => {
    const total = state()?.workspaces.length ?? 1;
    return Math.min(total, Math.max(1, parseInt(ctxSlot.value, 10) || 1));
  };
  function syncStepBounds(): void {
    const n = Number(ctxSlot.value);
    const total = state()?.workspaces.length ?? 1;
    ctxEl.querySelector<HTMLButtonElement>('[data-ws-ctx="dec"]')!.disabled = !Number.isFinite(n) || n <= 1;
    ctxEl.querySelector<HTMLButtonElement>('[data-ws-ctx="inc"]')!.disabled = !Number.isFinite(n) || n >= total;
  }
  ctxEl.addEventListener('click', (e) => {
    e.stopPropagation();
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-ws-ctx]');
    if (!btn || btn.disabled || !ctxId) return;
    const id = ctxId;
    switch (btn.dataset['wsCtx']) {
      case 'move':
      case 'delete': {
        const which = btn.dataset['wsCtx'] as 'move' | 'delete';
        ctxPanel(btn.getAttribute('aria-expanded') === 'true' ? null : which);
        syncStepBounds();
        return;
      }
      case 'dec': ctxSlot.value = String(Math.max(1, slot() - 1)); syncStepBounds(); return;
      case 'inc': ctxSlot.value = String(Math.min(state()?.workspaces.length ?? 1, slot() + 1)); syncStepBounds(); return;
      case 'move-ok': {
        const to = slot() - 1;
        closeCtx();
        workspaceClient.moveWorkspace(id, to).catch(warn('moveWorkspace'));
        return;
      }
      case 'rename': closeCtx(); startEdit(id); return;
      case 'delete-no': ctxPanel(null); return;
      case 'delete-yes':
        closeCtx();
        workspaceClient.deleteWorkspace(id).catch(warn('deleteWorkspace'));
        return;
    }
  });
  // Digits only; an empty field is fine while typing and resolves on commit.
  ctxSlot.addEventListener('input', () => {
    const digits = ctxSlot.value.replace(/\D+/g, '');
    if (digits !== ctxSlot.value) ctxSlot.value = digits;
    syncStepBounds();
  });
  ctxSlot.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); ctxEl.querySelector<HTMLButtonElement>('[data-ws-ctx="move-ok"]')?.click(); }
  });
  // Esc closes the context menu first. The dropdowns' Esc (topBarMenus) is
  // registered before this one and stands back while a context menu is open.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || ctxEl.hidden) return;
    e.preventDefault();
    e.stopPropagation();
    closeCtx(true);
  }, true);

  // ── Drag to reorder (strip: x, list: y; mouse, touch and pen) ─────────
  interface Drag {
    id: string; idx: number; item: HTMLElement; container: HTMLElement; axis: 'x' | 'y'; from: 'strip' | 'list';
    x: number; y: number; touch: boolean; armed: boolean; started: boolean; timer: number; to: number;
  }
  let drag: Drag | null = null;
  let indicator: HTMLElement | null = null;
  let lastX = 0;
  let lastY = 0;
  let edgeRaf = 0;

  /** A press that ends without a drag: forget it and catch up on renders it held back. */
  function dropPress(): void {
    drag = null;
    flushRender();
  }
  function flushRender(): void {
    if (!renderDeferred) return;
    renderDeferred = false;
    render();
  }

  function beginDrag(e: PointerEvent, container: HTMLElement, axis: 'x' | 'y', from: 'strip' | 'list'): void {
    const item = (e.target as HTMLElement).closest<HTMLElement>('[data-ws-id]');
    if (!item || !container.contains(item) || item.dataset['editing'] || e.button !== 0) return;
    if ((e.target as HTMLElement).closest('[data-ws-rename], [data-ws-action], [data-edit]')) return;
    const id = item.dataset['wsId']!;
    const idx = state()?.workspaces.findIndex((w) => w.id === id) ?? -1;
    if (idx < 0) return;
    const touch = e.pointerType !== 'mouse';
    const d: Drag = { id, idx, item, container, axis, from, x: e.clientX, y: e.clientY, touch, armed: !touch, started: false, timer: 0, to: -1 };
    drag = d;
    // Holding still opens the context menu (mouse); on touch / pen it arms the drag.
    d.timer = window.setTimeout(() => {
      if (drag !== d || d.started) return;
      if (d.touch) { d.armed = true; d.item.dataset['armed'] = 'true'; navigator.vibrate?.(10); }
      else { suppressNextClick(); dropPress(); openCtx(d.id, d.from); }
    }, LONG_PRESS_MS);
  }
  pillsEl.addEventListener('pointerdown', (e) => beginDrag(e, pillsEl, 'x', 'strip'));
  listEl.addEventListener('pointerdown', (e) => beginDrag(e, listEl, 'y', 'list'));

  // Once a hold has armed a touch drag, the strip and the list stop
  // scrolling under the finger (the drag scrolls them near their edges).
  // Only on these two: touchmove goes to the element the touch started on,
  // and a page-wide non-passive listener would hold up every touch scroll.
  const holdScroll = (e: TouchEvent) => { if (drag?.touch && drag.armed) e.preventDefault(); };
  pillsEl.addEventListener('touchmove', holdScroll, { passive: false });
  listEl.addEventListener('touchmove', holdScroll, { passive: false });

  window.addEventListener('pointermove', (e) => {
    const d = drag;
    if (!d) return;
    if (!d.started) {
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < DRAG_START_PX) return;
      clearTimeout(d.timer);
      if (!d.armed) { delete d.item.dataset['armed']; dropPress(); return; }   // a swipe, not a drag
      d.started = true;
      closeContextMenus();
      d.item.dataset['dragging'] = 'true';
      document.body.dataset['wsDrag'] = 'true';
      const ws = state()?.workspaces[d.idx];
      ghost.querySelector('.ws-ghost-num')!.textContent = String(d.idx + 1);
      ghost.querySelector('.ws-ghost-name')!.textContent = ws?.name ?? '';
      ghost.dataset['touch'] = String(d.touch);
      ghost.hidden = false;
      indicator = document.createElement(d.axis === 'y' ? 'div' : 'span');
      indicator.className = d.axis === 'y' ? 'ws-insert' : 'ws-insert-bar';
      if (d.axis === 'y') indicator.textContent = 'Insert workspace here';
      edgeRaf = requestAnimationFrame(edgeScroll);
    }
    e.preventDefault();
    lastX = e.clientX;
    lastY = e.clientY;
    const p = toLocal(lastX, lastY);
    ghost.style.left = `${p.x}px`;
    ghost.style.top = `${p.y}px`;
    placeIndicator();
  }, { passive: false });

  /** Drop slot: before the first item whose middle lies past the pointer. */
  function placeIndicator(): void {
    const d = drag;
    if (!d || !indicator) return;
    const items = [...d.container.querySelectorAll<HTMLElement>(':scope > [data-ws-id]')].filter((x) => x !== d.item);
    const pos = d.axis === 'y' ? lastY : lastX;
    const before = items.find((x) => {
      const r = x.getBoundingClientRect();
      return pos < (d.axis === 'y' ? r.top + r.height / 2 : r.left + r.width / 2);
    }) ?? null;
    // Only touch the DOM when the slot changes (no jitter while scrolling).
    if (indicator.parentElement !== d.container || indicator.nextElementSibling !== before) {
      if (before) d.container.insertBefore(indicator, before);
      else d.container.appendChild(indicator);
    }
    const last = items[items.length - 1];
    const target = before ? Number(before.dataset['wsIdx']) : (last ? Number(last.dataset['wsIdx']) + 1 : d.idx);
    d.to = target > d.idx ? target - 1 : target;
  }

  /** Near an edge of the strip or the list, scroll it, faster the closer the pointer gets. */
  function edgeScroll(): void {
    const d = drag;
    if (!d?.started) return;
    const box = d.container;
    const r = box.getBoundingClientRect();
    const y = d.axis === 'y';
    const pos = y ? lastY : lastX;
    const start = y ? r.top : r.left;
    const end = y ? r.bottom : r.right;
    const room = y ? box.scrollHeight - box.clientHeight : box.scrollWidth - box.clientWidth;
    let v = 0;
    if (room > 0) {
      if (pos < start + EDGE_SCROLL_PX) v = -Math.min(1, (start + EDGE_SCROLL_PX - pos) / EDGE_SCROLL_PX);
      else if (pos > end - EDGE_SCROLL_PX) v = Math.min(1, (pos - end + EDGE_SCROLL_PX) / EDGE_SCROLL_PX);
    }
    if (v) {
      const before = y ? box.scrollTop : box.scrollLeft;
      if (y) box.scrollTop += v * 12; else box.scrollLeft += v * 12;
      if ((y ? box.scrollTop : box.scrollLeft) !== before) placeIndicator();
    }
    edgeRaf = requestAnimationFrame(edgeScroll);
  }

  function endDrag(cancel: boolean): void {
    const d = drag;
    if (!d) return;
    clearTimeout(d.timer);
    drag = null;
    delete d.item.dataset['armed'];
    if (!d.started) {
      flushRender();
      // Touch: a hold released without moving opens the context menu.
      if (d.touch && d.armed && !cancel) { suppressNextClick(); openCtx(d.id, d.from); }
      return;
    }
    suppressNextClick();
    cancelAnimationFrame(edgeRaf);
    ghost.hidden = true;
    indicator?.remove();
    indicator = null;
    delete document.body.dataset['wsDrag'];
    delete d.item.dataset['dragging'];
    renderDeferred = false;
    // One write, on drop (a 409 replay mid-drag would fight a live reorder).
    if (!cancel && d.to >= 0 && d.to !== d.idx) workspaceClient.moveWorkspace(d.id, d.to).catch(warn('moveWorkspace'));
    render();
  }
  window.addEventListener('pointerup', () => endDrag(false));
  window.addEventListener('pointercancel', () => endDrag(true));

  // ── Windows dropped onto a workspace ───────────────────────────────────
  // Numbers and list rows are re-rendered constantly, so the target resolves
  // by `data-ws-id` from the element under the pointer.
  registerDropTarget({
    id: 'workspace-pill',
    resolve(target, src) {
      const item = target.closest<HTMLElement>('.ws-pill[data-ws-id], .ws-row[data-ws-id]:not([data-editing])');
      const wsId = item?.dataset['wsId'];
      if (!item || !wsId) return null;
      if (workspaceClient.findOwner(src.viewId)?.id === wsId) return null;
      return { el: item, data: wsId };
    },
    drop(src, data) {
      return workspaceClient.addMemberToWorkspace(data as string, src.viewId);
    },
  });
  // While a window is dragged, the bar helps it reach any workspace:
  //  • near an end of the number strip (in the bar or in the dropdown) the
  //    strip scrolls, faster the closer the pointer gets; resting on ‹ ›
  //    scrolls it that way too;
  //  • resting on the selector opens the full workspace list (the mini bar
  //    opens it at once, its numbers live there); near the list's top or
  //    bottom edge the list scrolls;
  //  • a list opened for the drag closes when the drag ends.
  // The drop hover follows the scrolling content (retrackWindowDrag).
  let openedForWindowDrag = false;
  let windowDragging = false;
  let wx = 0;
  let wy = 0;
  let windowRaf = 0;
  let selectorTimer = 0;

  function openForWindowDrag(): void {
    if (menus.isOpen(wsMenu)) return;
    menus.open(wsMenu);
    wsExpanded = true;
    syncCompact();
    menus.placeOpen();
    openedForWindowDrag = true;
  }
  /** One step of edge scrolling for `box` along an axis; true when it moved. */
  function edgeStep(box: HTMLElement, y: boolean, pos: number, start: number, end: number): boolean {
    const room = y ? box.scrollHeight - box.clientHeight : box.scrollWidth - box.clientWidth;
    if (room <= 0) return false;
    let v = 0;
    if (pos < start + EDGE_SCROLL_PX) v = -Math.min(1, (start + EDGE_SCROLL_PX - pos) / EDGE_SCROLL_PX);
    else if (pos > end - EDGE_SCROLL_PX) v = Math.min(1, (pos - end + EDGE_SCROLL_PX) / EDGE_SCROLL_PX);
    if (!v) return false;
    const before = y ? box.scrollTop : box.scrollLeft;
    if (y) box.scrollTop += v * 12; else box.scrollLeft += v * 12;
    return (y ? box.scrollTop : box.scrollLeft) !== before;
  }
  function windowDragTick(): void {
    if (!windowDragging) return;
    let moved = false;
    if (pillsEl.clientWidth > 0) {
      // A band around the strip: a little above and below, and past its ends,
      // so a pointer that overshoots the last number keeps scrolling.
      const r = pillsEl.getBoundingClientRect();
      if (wy >= r.top - 8 && wy <= r.bottom + 8 && wx >= r.left - 48 && wx <= r.right + 48) {
        moved = edgeStep(pillsEl, false, wx, r.left, r.right);
      }
    }
    const arrow = document.elementFromPoint(wx, wy)?.closest<HTMLButtonElement>('[data-ws-action="prev"], [data-ws-action="next"]');
    if (arrow && bar.contains(arrow) && !arrow.closest('.ws-row')) {
      const before = pillsEl.scrollLeft;
      pillsEl.scrollLeft += arrow.dataset['wsAction'] === 'prev' ? -8 : 8;
      moved = moved || pillsEl.scrollLeft !== before;
    }
    if (menus.isOpen(wsMenu) && listEl.clientHeight > 0) {
      const r = listEl.getBoundingClientRect();
      if (wx >= r.left && wx <= r.right && wy >= r.top - 24 && wy <= r.bottom + 24) {
        moved = edgeStep(listEl, true, wy, r.top, r.bottom) || moved;
      }
    }
    if (moved) { updateStripEdges(); retrackWindowDrag(); }
    windowRaf = requestAnimationFrame(windowDragTick);
  }
  function onWindowDragMove(e: PointerEvent): void {
    wx = e.clientX;
    wy = e.clientY;
    const overSelector = !!document.elementFromPoint(wx, wy)?.closest('#ws-collapse-btn');
    if (overSelector && !menus.isOpen(wsMenu)) {
      if (!selectorTimer) selectorTimer = window.setTimeout(() => { selectorTimer = 0; if (windowDragging) openForWindowDrag(); }, DRAG_OPEN_DWELL_MS);
    } else if (selectorTimer) {
      clearTimeout(selectorTimer);
      selectorTimer = 0;
    }
  }
  window.addEventListener(WINDOW_DRAG_EVENT, (e) => {
    const active = (e as CustomEvent<{ active: boolean }>).detail?.active === true;
    if (active) {
      windowDragging = true;
      window.addEventListener('pointermove', onWindowDragMove, { capture: true, passive: true });
      cancelAnimationFrame(windowRaf);
      windowRaf = requestAnimationFrame(windowDragTick);
      if (bar.dataset['nums'] === 'off') openForWindowDrag();
    } else {
      windowDragging = false;
      window.removeEventListener('pointermove', onWindowDragMove, { capture: true });
      cancelAnimationFrame(windowRaf);
      clearTimeout(selectorTimer);
      selectorTimer = 0;
      if (openedForWindowDrag) {
        openedForWindowDrag = false;
        menus.closeAll();
      }
    }
  });

  // ── Fit ────────────────────────────────────────────────────────────────
  function fit(): void {
    // The fit measures with the strip in the bar, so it may move out and
    // back; if it ends where it was, its scroll stays put.
    const host = pillsEl.parentElement;
    const scroll = pillsEl.scrollLeft;
    stripMoved = false;
    fitTopBar({
      bar, right, render, stripSqueezed, placeStrip,
      selectorWidth: () => selector.offsetWidth,
      done: () => {
        // Moving the strip resets its scroll: put it back if it ended where it
        // was, then show the active number again (instant: a smooth reveal in
        // flight was cut off by the move). An unmoved strip is left alone, so
        // a reveal on its way keeps going.
        if (stripMoved) {
          if (pillsEl.parentElement === host) pillsEl.scrollLeft = scroll;
          queueReveal(false);
        } else if (settling()) {
          queueReveal(false);
        }
        // The notification DialogLayer reads this: 'all' = the numbers are not in the bar.
        bundle.dataset['fold'] = bar.dataset['nums'] === 'off' ? 'all' : 'none';
        syncCompact();
        menus.placeOpen();
        placeCtx();
      },
    });
  }

  return { fit, layouts: () => availableLayouts };
}
