/**
 * The dock's app tiles: pinned apps first (user order, pref `dock-pins`),
 * then recently used ones (lib/dockPins.ts), with
 *
 *   • the responsive cascade (lib/dockFit.ts) and the +N tile, whose
 *     drop-up lists the recent apps without room and the folded pins in one
 *     scrolling body capped to the room above the dock;
 *   • a context menu per tile (right-click, touch / pen long-press,
 *     Shift+F10 / ContextMenu): Open, Start new instance, Pin / Unpin, Move
 *     left / right; over the open drop-up it opens as a second menu on top;
 *   • drag to reorder the pins across the bar and the drop-up as one list
 *     (holding the dragged copy over +N opens the drop-up after 250 ms);
 *   • the compact name hint (touch: first tap shows the name, second
 *     launches; mouse / pen: hover shows it, one click launches);
 *   • the running dot (lib/runningApps.ts).
 *
 * Launches go through `window.auraLaunchApp` (pages/index.astro). The shell
 * zooms <body> with a transform, so everything placed on screen (menus, the
 * hint, the drag copy) is positioned in body-local px (floatGesture.ts).
 */
import { catalogApp, getCatalog, onCatalog, type CatalogApp } from './appCatalog.ts';
import { getPins, isPinned, movePin, onDockPins, recentIds, setPinned, setPinOrder, RECENT_MAX } from './dockPins.ts';
import { fitDock, type DockLayout } from './dockFit.ts';
import { closeContextMenus, heldRecently, isMenuKey, onLongPress, registerContextMenu } from './contextMenu.ts';
import { lastPointerKind } from './pointerKind.ts';
import { markRunning, runningInstances, watchRunningApps } from './runningApps.ts';
import './runDotHint.ts';
import { processStateLabel, runProcessAction } from './processActions.ts';
import { localViewport, rectToLocal, toLocal } from './keyboard/floatGesture.ts';
import { esc } from './iconTemplate.ts';

type LaunchOpts = { workspaceId?: string; newInstance?: boolean };
const launch = (id: string, opts?: LaunchOpts) =>
  (window as unknown as { auraLaunchApp?: (id: string, o?: LaunchOpts) => unknown }).auraLaunchApp?.(id, opts);
const pinBar = (on: boolean) =>
  (window as unknown as { auraPinBar?: (w: 'top' | 'bottom', k: string, p: boolean) => void }).auraPinBar?.('bottom', 'dock-menu', on);

/** Fewer recent tiles than this in the bar while some lack room: +N shows them. */
const MORE_BELOW_RECENT = 2;
const HOLD_MS = 450;

export function installDock(opts: { dock: HTMLElement; items: HTMLElement; icon: (name: string) => string }): void {
  const { dock, items, icon } = opts;
  const shown = (id: string) => catalogApp(id)?.enabled === true;
  const shownPins = () => getPins().filter(shown);
  const recentList = () => recentIds(shown, RECENT_MAX);
  let layout: DockLayout = { recent: RECENT_MAX, compact: false, hidden: 0 };
  const hiddenPins = () => { const p = shownPins(); return layout.hidden ? p.slice(p.length - layout.hidden) : []; };

  // ── Render ──────────────────────────────────────────────────────────
  const tileHtml = (a: CatalogApp, kind: 'pinned' | 'recent') =>
    `<button type="button" class="dock-item" data-app-id="${esc(a.id)}" data-kind="${kind}" title="${esc(a.name)} · ${kind === 'pinned' ? 'Pinned' : 'Recently used'}">`
    + `<span class="app-run-dot" aria-hidden="true"></span><span class="app-initial" data-len="${a.glyph.length}">${esc(a.glyph)}</span><span class="app-label">${esc(a.name)}</span></button>`;

  function draw(l: DockLayout): void {
    layout = l;
    const pins = shownPins();
    const recent = recentList();
    const visible = pins.slice(0, pins.length - l.hidden);
    // +N holds the folded pins and the recent apps without room. It also shows
    // while the pins all fit but fewer than two recent tiles do, so those stay
    // one tap away.
    const lostRecent = recent.length - l.recent;
    const n = l.hidden + lostRecent;
    const what = [l.hidden ? `${l.hidden} pinned` : '', lostRecent ? `${lostRecent} recent` : ''].filter(Boolean).join(', ');
    const more = l.hidden || (l.recent < MORE_BELOW_RECENT && lostRecent > 0)
      ? `<button type="button" class="dock-item dock-more" data-dock-more data-kind="${l.hidden ? 'pinned' : 'recent'}" title="More apps: ${what}" aria-haspopup="menu" aria-expanded="${moreOpen()}"><span class="app-initial">+${n}</span><span class="app-label">More</span></button>`
      : '';
    const focusedId = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('#dock-items [data-app-id], #dock-items [data-dock-more]');
    const refocus = focusedId?.dataset['appId'] ?? (focusedId?.hasAttribute('data-dock-more') ? '+' : null);
    items.dataset['compact'] = String(l.compact);
    items.innerHTML = visible.map((id) => tileHtml(catalogApp(id)!, 'pinned')).join('') + more
      + recent.slice(0, l.recent).map((id) => tileHtml(catalogApp(id)!, 'recent')).join('');
    markRunning(items);
    if (refocus) {
      const el = refocus === '+' ? items.querySelector<HTMLElement>('[data-dock-more]') : items.querySelector<HTMLElement>(`[data-app-id="${CSS.escape(refocus)}"]`);
      el?.focus({ preventScroll: true });
    }
  }
  // A few px of slack before the next element (the bell, pushed right by its
  // auto margin), as in the mock: a tile only comes back with room to spare,
  // never touching the bell. Layout px (offset*), so zoom does not matter.
  const TILE_SLACK = 6;
  const overflowing = () => {
    if (dock.scrollWidth > dock.clientWidth + 1) return true;
    const next = items.nextElementSibling as HTMLElement | null;
    if (!next || next.offsetParent !== items.offsetParent) return false;
    const gap = parseFloat(getComputedStyle(dock).columnGap) || 0;
    return items.offsetLeft + items.offsetWidth + gap + TILE_SLACK > next.offsetLeft;
  };
  // A press on a tile (the hold before a menu or a drag, not only a started
  // drag) waits: a re-render would swap the held element, the touch's events
  // would stop reaching the dock and pointercancel would end the hold.
  let renderDeferred = false;
  function flushDeferred(): void {
    if (!renderDeferred) return;
    renderDeferred = false;
    requestAnimationFrame(render);
  }
  function render(): void {
    if (drag) { renderDeferred = true; return; }
    dock.dataset['tight'] = 'false';
    fitDock({
      pins: shownPins().length,
      recent: recentList().length,
      draw,
      overflowing,
      tiered: Array.from(dock.querySelectorAll<HTMLElement>('[data-dock-tiers]')),
    });
    // Last resort on the smallest phones, once every pin is in +N: tighter
    // spacing around the fixed buttons, so the bell and the keyboard stay on screen.
    if (overflowing()) dock.dataset['tight'] = 'true';
  }
  let queued = 0;
  const refit = () => { if (!queued) queued = requestAnimationFrame(() => { queued = 0; render(); }); };

  // ── Menus: the tile menu / +N drop-up, and the tile menu over the drop-up ──
  const ctx = document.createElement('div');
  ctx.className = 'tb-menu dock-ctx';
  ctx.setAttribute('role', 'menu');
  ctx.hidden = true;
  const sub = document.createElement('div');
  sub.className = 'tb-menu dock-ctx dock-sub-ctx';
  sub.setAttribute('role', 'menu');
  sub.hidden = true;
  const hint = document.createElement('div');
  hint.className = 'dock-hint';
  hint.setAttribute('role', 'tooltip');
  hint.hidden = true;
  document.body.append(ctx, sub, hint);

  let ctxApp = '';
  let subApp = '';
  let ctxReturn: HTMLElement | null = null;
  const moreOpen = () => !ctx.hidden && ctx.classList.contains('dock-more-menu');
  const syncMoreBtn = () => items.querySelector('[data-dock-more]')?.setAttribute('aria-expanded', String(moreOpen()));

  type MenuView = 'main' | 'process';
  /** The tile menu (and the one over the drop-up): the main list, or the Process view. */
  function ctxBody(id: string, view: MenuView = 'main'): string {
    const app = catalogApp(id);
    if (!app) return '';
    const it = (act: string, ic: string, label: string, disabled = false, trail = '') =>
      `<button type="button" class="tb-menu-item" role="menuitem" data-dock="${act}"${disabled ? ' disabled' : ''}>${icon(ic)}<span>${label}</span>${trail}</button>`;
    const procs = runningInstances(id);
    if (view === 'process' && procs.length) {
      // Like the launcher's Process submenu: Back, then per instance its id and
      // state, Stop (graceful) and Kill (at once).
      const btn = (act: 'stop' | 'kill', inst: string) => act === 'stop'
        ? `<button type="button" class="tb-menu-item" role="menuitem" data-dock="proc-stop:${esc(inst)}" title="Graceful stop: onPause, onStop, onDestroy, then SIGTERM">${icon('square')}<span>Stop</span></button>`
        : `<button type="button" class="tb-menu-item tb-danger dock-ctx-kill" role="menuitem" data-dock="proc-kill:${esc(inst)}" title="Kill at once (SIGKILL), no lifecycle hooks">${icon('octagon-x')}<span>Kill</span></button>`;
      return `<button type="button" class="tb-menu-item dock-ctx-back" role="menuitem" data-dock="back">${icon('chevron-left')}<span>Back</span><span class="dock-ctx-sub">${esc(app.name)}</span></button>`
        + procs.map((i) =>
          `<div class="dock-ctx-proc"><span>${esc(i.instanceId)}</span><span class="tb-menu-tag">${esc(processStateLabel(i.state))}</span></div>`
          + btn('stop', i.instanceId) + btn('kill', i.instanceId),
        ).join('')
        + '<p class="dock-ctx-hint" data-proc-hint hidden></p>';
    }
    const pins = shownPins();
    const pinned = isPinned(id);
    const at = pins.indexOf(id);
    return `<div class="tb-menu-head">${esc(app.name)} · ${pinned ? 'pinned' : 'recent'}</div>`
      + it('open', 'play', 'Open')
      + it('new', 'copy-plus', 'Start new instance', app.instanceMode !== 'multi')
      // Only while it runs: its instances, Stop and Kill, in a submenu.
      + (procs.length ? it('process', 'activity', 'Process', false, `<span class="dock-ctx-trail"><span class="tb-menu-tag">${procs.length}</span>${icon('chevron-right')}</span>`) : '')
      + it('pin', pinned ? 'pin-off' : 'pin', pinned ? 'Unpin from dock' : 'Pin to dock')
      + (pinned ? it('left', 'chevron-left', 'Move left', at <= 0) + it('right', 'chevron-right', 'Move right', at < 0 || at >= pins.length - 1) : '');
  }
  /** Shows `view` in a menu that stays open (the Process submenu and Back). */
  let ctxView: MenuView = 'main';
  let subView: MenuView = 'main';
  function showView(menu: HTMLElement, view: MenuView, focusAct?: string): void {
    const onSub = menu === sub;
    const id = onSub ? subApp : ctxApp;
    if (view === 'process' && !runningInstances(id).length) view = 'main';
    if (onSub) subView = view; else ctxView = view;
    menu.innerHTML = ctxBody(id, view);
    if (!onSub) { const tile = ctxReturn; if (tile?.isConnected) placeAbove(ctx, tile); }
    const target = focusAct ? menu.querySelector<HTMLElement>(`[data-dock="${focusAct}"]`) : null;
    (target ?? menu.querySelector<HTMLElement>('button:not(:disabled)'))?.focus({ preventScroll: true });
  }
  /** Stop / Kill from the Process view: the menu stays; the running list updates it. */
  function runProcFromMenu(menu: HTMLElement, act: string): boolean {
    const proc = /^proc-(stop|kill):(.+)$/.exec(act);
    if (!proc) return false;
    const inst = proc[2]!;
    for (const b of menu.querySelectorAll<HTMLButtonElement>(`[data-dock$=":${CSS.escape(inst)}"]`)) b.disabled = true;
    void runProcessAction(inst, proc[1] as 'stop' | 'kill').then((err) => {
      if (!err) return;
      const hint = menu.querySelector<HTMLElement>('[data-proc-hint]');
      if (hint) { hint.textContent = `${proc[1] === 'stop' ? 'Stop' : 'Kill'} failed: ${err}`; hint.hidden = false; }
      for (const b of menu.querySelectorAll<HTMLButtonElement>(`[data-dock$=":${CSS.escape(inst)}"]`)) b.disabled = false;
    });
    return true;
  }
  function runCtx(act: string, id: string): void {
    if (act === 'open') void launch(id);
    else if (act === 'new') void launch(id, { newInstance: true });
    else if (act === 'pin') setPinned(id, !isPinned(id));
    else if (act === 'left' || act === 'right') movePin(id, act === 'left' ? -1 : 1, shownPins());
  }

  /** Above `anchor`, left-aligned with it, inside the screen, capped to the room above. */
  function placeAbove(menu: HTMLElement, anchor: HTMLElement): void {
    const r = rectToLocal(anchor.getBoundingClientRect());
    const vp = localViewport();
    menu.style.maxHeight = '';
    const room = Math.max(120, r.top - 14);
    menu.style.maxHeight = `${room}px`;
    const w = menu.offsetWidth;
    const h = Math.min(menu.offsetHeight, room);
    menu.style.left = `${Math.max(8, Math.min(r.left, vp.width - w - 8))}px`;
    menu.style.top = `${Math.max(8, r.top - h - 6)}px`;
  }
  const focusFirst = (menu: HTMLElement) => menu.querySelector<HTMLElement>('button:not(:disabled)')?.focus({ preventScroll: true });

  function openCtx(id: string, tile: HTMLElement): void {
    if (!catalogApp(id)) return;
    closeContextMenus(ctx);
    closeSub();
    hideHint();
    ctxApp = id;
    ctxReturn = tile;
    ctx.classList.remove('dock-more-menu');
    ctxView = 'main';
    ctx.innerHTML = ctxBody(id);
    ctx.hidden = false;
    pinBar(true);
    syncMoreBtn();
    placeAbove(ctx, tile);
    focusFirst(ctx);
  }
  function openMore(more: HTMLElement): void {
    closeContextMenus(ctx);
    closeSub();
    hideHint();
    ctxView = 'main';
    ctxReturn = more;
    const pinned = hiddenPins().map((id) => catalogApp(id)!).filter(Boolean);
    const recent = recentList().slice(layout.recent).map((id) => catalogApp(id)!).filter(Boolean);
    const cols = Math.max(1, Math.min(3, Math.max(pinned.length, recent.length)));
    const grid = (apps: CatalogApp[], kind: 'pinned' | 'recent') => `<div class="dmm-grid" data-cols="${cols}" data-kind="${kind}">${apps.map((a) =>
      `<button type="button" class="lo-app dmm-app" role="menuitem" data-kind="${kind}" data-app-id="${esc(a.id)}" title="${esc(a.name)} · ${kind === 'pinned' ? 'Pinned' : 'Recently used'}">`
      + `<span class="app-run-dot" aria-hidden="true"></span><span class="lo-app-initial">${esc(a.glyph)}</span>`
      + `<span class="lo-app-text"><span class="lo-app-name">${esc(a.name)}</span><span class="lo-app-id">${esc(a.id)}</span></span></button>`).join('')}</div>`;
    const section = (title: string, ic: string, apps: CatalogApp[], kind: 'pinned' | 'recent') => apps.length
      ? `<div class="dmm-head" data-kind="${kind}"><span class="dmm-title">${icon(ic)} ${title}</span><span class="dmm-count">${apps.length}</span></div>${grid(apps, kind)}`
      : '';
    ctx.classList.add('dock-more-menu');
    // Recent first, Pinned nearest the dock; one scroll body for both.
    ctx.innerHTML = `<div class="dmm-body">${section('Recent', 'history', recent, 'recent')}${section('Pinned', 'pin', pinned, 'pinned')}</div>`;
    ctx.hidden = false;
    pinBar(true);
    markRunning(ctx);
    syncMoreBtn();
    placeAbove(ctx, more);
    focusFirst(ctx);
  }
  function closeSub(): void {
    if (sub.hidden) return;
    sub.hidden = true;
    ctx.querySelector('[data-ctx-open]')?.removeAttribute('data-ctx-open');
  }
  function closeCtx(refocus = false): void {
    closeSub();
    if (ctx.hidden) return;
    ctx.hidden = true;
    pinBar(false);
    syncMoreBtn();
    if (refocus && ctxReturn?.isConnected) ctxReturn.focus({ preventScroll: true });
  }
  registerContextMenu(ctx, () => closeCtx());
  registerContextMenu(sub, () => closeCtx());

  /** An app's menu over the drop-up, at the pointer (or the tile's corner), inside the screen. */
  function openSub(tile: HTMLElement, x?: number, y?: number): void {
    const id = tile.dataset['appId'];
    if (!id) return;
    closeSub();
    subApp = id;
    subView = 'main';
    sub.innerHTML = ctxBody(id);
    sub.hidden = false;
    tile.dataset['ctxOpen'] = 'true';
    const r = tile.getBoundingClientRect();
    const p = toLocal(x ?? r.left + 12, y ?? r.top + 12);
    const vp = localViewport();
    const w = sub.offsetWidth;
    const h = sub.offsetHeight;
    sub.style.left = `${Math.max(8, Math.min(p.x, vp.width - w - 8))}px`;
    sub.style.top = `${p.y + h + 8 <= vp.height ? p.y : Math.max(8, p.y - h)}px`;
    focusFirst(sub);
  }

  sub.addEventListener('click', (e) => {
    e.stopPropagation();
    const act = (e.target as HTMLElement).closest<HTMLElement>('[data-dock]')?.dataset['dock'];
    if (!act) return;
    if (act === 'process') { showView(sub, 'process'); return; }
    if (act === 'back') { showView(sub, 'main', 'process'); return; }
    if (runProcFromMenu(sub, act)) return;
    const id = subApp;
    closeSub();
    if (act === 'open' || act === 'new') { closeCtx(); runCtx(act, id); return; }
    runCtx(act, id);
    // The refit may change what +N holds: show the drop-up afresh.
    requestAnimationFrame(() => {
      const more = items.querySelector<HTMLElement>('[data-dock-more]');
      if (more) openMore(more); else closeCtx();
    });
  });
  const menuKeys = (menu: HTMLElement, onEsc: () => void) => (e: KeyboardEvent) => {
    const inView = (menu === sub ? subView : ctxView) === 'process';
    if (e.key === 'ArrowRight' && (document.activeElement as HTMLElement | null)?.dataset['dock'] === 'process') {
      e.preventDefault(); e.stopPropagation(); showView(menu, 'process'); return;
    }
    if ((e.key === 'ArrowLeft' || e.key === 'Escape') && inView) {
      e.preventDefault(); e.stopPropagation(); showView(menu, 'main', 'process'); return;
    }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onEsc(); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    e.stopPropagation();
    const list = [...menu.querySelectorAll<HTMLElement>('button:not(:disabled)')];
    const i = list.indexOf(document.activeElement as HTMLElement);
    list[(i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]?.focus();
  };
  sub.addEventListener('keydown', menuKeys(sub, () => {
    const tile = ctx.querySelector<HTMLElement>('[data-ctx-open]');
    closeSub();
    tile?.focus({ preventScroll: true });
  }));
  ctx.addEventListener('keydown', (e) => {
    const tile = (e.target as HTMLElement).closest<HTMLElement>('.dmm-app[data-app-id]');
    if (tile && isMenuKey(e)) { e.preventDefault(); e.stopPropagation(); openSub(tile); return; }
    menuKeys(ctx, () => closeCtx(true))(e);
  });
  ctx.addEventListener('click', (e) => {
    e.stopPropagation();
    // A tap beside the menu over the drop-up only closes that menu.
    if (!sub.hidden) { closeSub(); return; }
    const pick = (e.target as HTMLElement).closest<HTMLElement>('.dmm-app[data-app-id]')?.dataset['appId'];
    if (pick) { closeCtx(); void launch(pick); return; }
    const act = (e.target as HTMLElement).closest<HTMLElement>('[data-dock]')?.dataset['dock'];
    if (!act) return;
    if (act === 'process') { showView(ctx, 'process'); return; }
    if (act === 'back') { showView(ctx, 'main', 'process'); return; }
    if (runProcFromMenu(ctx, act)) return;
    const id = ctxApp;
    closeCtx();
    runCtx(act, id);
  });
  // Hold (touch / pen) or right-click on a drop-up tile: its menu on top.
  onLongPress(ctx, '.dmm-app[data-app-id]', (el, x, y) => {
    openSub(el, x, y);
    // A held pinned tile: moving on drags it (the menu closes).
    if (drag && drag.item === el && !drag.started && el.dataset['kind'] === 'pinned') { drag.armed = true; el.dataset['armed'] = 'true'; }
  });
  ctx.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const tile = (e.target as HTMLElement).closest<HTMLElement>('.dmm-app[data-app-id]');
    if (!tile || heldRecently(tile)) return;
    // The keyboard's menu key has no pointer position: use the tile.
    const kb = e.clientX === 0 && e.clientY === 0;
    openSub(tile, kb ? undefined : e.clientX, kb ? undefined : e.clientY);
  });
  sub.addEventListener('contextmenu', (e) => e.preventDefault());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !ctx.hidden && !ctx.contains(document.activeElement) && !sub.contains(document.activeElement)) closeCtx();
  });

  items.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const more = t.closest<HTMLElement>('[data-dock-more]');
    if (more) {
      e.stopPropagation();
      if (moreOpen()) closeCtx(); else openMore(more);
      return;
    }
    const id = t.closest<HTMLElement>('.dock-item[data-app-id]')?.dataset['appId'];
    if (id) void launch(id);
  });
  items.addEventListener('contextmenu', (e) => {
    const item = (e.target as HTMLElement).closest<HTMLElement>('.dock-item');
    if (!item) return;
    e.preventDefault();
    if (holdFired) return; // Android also sends contextmenu after the hold
    if (item.hasAttribute('data-dock-more')) { openMore(item); return; }
    openCtx(item.dataset['appId']!, item);
  });
  items.addEventListener('keydown', (e) => {
    const item = (e.target as HTMLElement).closest<HTMLElement>('.dock-item');
    if (!item || !isMenuKey(e)) return;
    e.preventDefault();
    if (item.hasAttribute('data-dock-more')) openMore(item); else openCtx(item.dataset['appId']!, item);
  });

  // ── Drag to reorder the pins, across the bar and the drop-up ───────────
  // One list: the bar's pinned tiles, then the folded ones. Mouse: press and
  // move. Touch / pen: hold (opens the menu, arms the drag), then move (the
  // menu closes). A free copy follows the pointer, a dashed slot marks where
  // it lands, the other tiles glide aside. Slot decisions use the tiles'
  // resting rects, so they don't chase tiles still gliding (no jitter).
  type Zone = 'bar' | 'more';
  let drag: {
    id: string; src: Zone; item: HTMLElement; x: number; y: number; dx: number; dy: number;
    touch: boolean; armed: boolean; started: boolean; timer: number; ghost: HTMLElement | null;
    barSlot: HTMLElement | null; moreSlot: HTMLElement | null; zone: Zone; moreTimer: number;
  } | null = null;
  let suppress = false;
  let holdFired = false;
  let dropToEnd = false;
  const scale = () => toLocal(0, 0).scale;
  const pinnedTiles = () => [...items.querySelectorAll<HTMLElement>('.dock-item[data-app-id][data-kind="pinned"]')];
  const moreGrid = () => (moreOpen() ? ctx.querySelector<HTMLElement>('.dmm-grid[data-kind="pinned"]') : null);
  const moreTiles = () => [...(moreGrid()?.querySelectorAll<HTMLElement>('[data-app-id]') ?? [])];

  function restRect(t: HTMLElement): { left: number; right: number; top: number; bottom: number; width: number } {
    const r = t.getBoundingClientRect();
    const tf = getComputedStyle(t).transform;
    if (!tf || tf === 'none') return r;
    const m = new DOMMatrixReadOnly(tf);
    const s = scale();
    return { left: r.left - m.e * s, right: r.right - m.e * s, top: r.top - m.f * s, bottom: r.bottom - m.f * s, width: r.width };
  }
  // FLIP: after a DOM move, `tiles` glide from where they were.
  function glide(tiles: HTMLElement[], move: () => void): void {
    const before = new Map(tiles.map((t) => [t, t.getBoundingClientRect()]));
    move();
    const s = scale();
    for (const t of tiles) {
      if (!t.isConnected) continue;
      const b = before.get(t)!;
      const r = t.getBoundingClientRect();
      const dx = (b.left - r.left) / s;
      const dy = (b.top - r.top) / s;
      if (!dx && !dy) continue;
      t.style.transition = 'none';
      t.style.transform = `translate(${dx}px, ${dy}px)`;
      requestAnimationFrame(() => { t.style.transition = 'transform 0.16s ease-out'; t.style.transform = ''; });
    }
  }
  function placeBarSlot(slot: HTMLElement, ref: HTMLElement | null): void {
    const tiles = pinnedTiles().filter((t) => t !== slot);
    glide(tiles, () => {
      if (ref) items.insertBefore(slot, ref);
      else if (tiles.length) tiles[tiles.length - 1]!.after(slot);
      else items.prepend(slot);
    });
  }
  function placeMoreSlot(slot: HTMLElement, ref: HTMLElement | null): void {
    const grid = moreGrid();
    if (!grid) return;
    glide(moreTiles().filter((t) => t !== slot), () => { if (ref) grid.insertBefore(slot, ref); else grid.append(slot); });
  }
  const fromHtml = (html: string) => { const t = document.createElement('div'); t.innerHTML = html; return t.firstElementChild as HTMLElement; };
  const makeBarSlot = (id: string) => {
    const el = fromHtml(tileHtml(catalogApp(id)!, 'pinned'));
    el.dataset['dragging'] = 'true';
    return el;
  };
  const makeMoreSlot = (id: string) => {
    const a = catalogApp(id)!;
    const el = document.createElement('div');
    el.className = 'lo-app dmm-app';
    el.dataset['kind'] = 'pinned';
    el.dataset['appId'] = id;
    el.dataset['dragging'] = 'true';
    el.innerHTML = `<span class="lo-app-initial">${esc(a.glyph)}</span><span class="lo-app-text"><span class="lo-app-name">${esc(a.name)}</span><span class="lo-app-id">${esc(a.id)}</span></span>`;
    return el;
  };
  function beginDrag(e: PointerEvent, item: HTMLElement, id: string, src: Zone): void {
    const touch = e.pointerType !== 'mouse';
    const r = item.getBoundingClientRect();
    drag = {
      id, src, item, x: e.clientX, y: e.clientY, dx: e.clientX - r.left, dy: e.clientY - r.top, touch, armed: !touch,
      started: false, timer: 0, ghost: null, barSlot: src === 'bar' ? item : null, moreSlot: src === 'more' ? item : null, zone: src, moreTimer: 0,
    };
  }
  items.addEventListener('pointerdown', (e) => {
    const item = (e.target as HTMLElement).closest<HTMLElement>('.dock-item[data-app-id]');
    if (!item || e.button !== 0) return;
    const id = item.dataset['appId']!;
    beginDrag(e, item, id, 'bar');
    holdFired = false;
    if (drag!.touch) {
      drag!.timer = window.setTimeout(() => {
        if (!drag || drag.started) return;
        suppress = true;
        holdFired = true;
        setTimeout(() => { holdFired = false; }, 1000);
        openCtx(id, item);
        navigator.vibrate?.(10);
        if (isPinned(id)) { drag.armed = true; item.dataset['armed'] = 'true'; }
      }, HOLD_MS);
    }
  });
  // From the drop-up: pinned tiles only (touch arms on the hold that opens the menu).
  ctx.addEventListener('pointerdown', (e) => {
    const item = (e.target as HTMLElement).closest<HTMLElement>('.dmm-app[data-kind="pinned"][data-app-id]');
    if (!item || e.button !== 0 || !moreOpen()) return;
    beginDrag(e, item, item.dataset['appId']!, 'more');
  });
  window.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!drag.started) {
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 6) return;
      clearTimeout(drag.timer);
      if (!drag.armed || !isPinned(drag.id)) { delete drag.item.dataset['armed']; drag = null; flushDeferred(); return; }
      drag.started = true;
      hideHint();
      // From the bar the drop-up closes (it reopens over +N); from the
      // drop-up only the app's menu over it. Every other context menu too.
      if (drag.src === 'bar') closeCtx(); else closeSub();
      closeContextMenus(drag.src === 'more' ? ctx : undefined);
      const ghost = makeBarSlot(drag.id);
      ghost.className = 'dock-item dock-ghost';
      delete ghost.dataset['dragging'];
      const s = scale();
      if (drag.src === 'bar') {
        ghost.style.width = `${drag.item.offsetWidth}px`;
        ghost.style.height = `${drag.item.offsetHeight}px`;
      } else {
        // A dock tile's copy, held where the finger took the drop-up tile.
        drag.dx = Math.min(drag.dx, 40 * s);
        drag.dy = Math.min(drag.dy, 18 * s);
      }
      document.body.append(ghost);
      drag.ghost = ghost;
      delete drag.item.dataset['armed'];
      drag.item.dataset['dragging'] = 'true';
      document.body.classList.add('dock-dragging', 'aura-stack-dragging');
    }
    e.preventDefault();
    const d = drag;
    // The copy rides with the pointer, free (the way up to the drop-up never feels held back).
    const p = toLocal(e.clientX - d.dx, e.clientY - d.dy);
    d.ghost!.style.left = `${p.x}px`;
    d.ghost!.style.top = `${p.y}px`;

    const moreTile = items.querySelector<HTMLElement>('[data-dock-more]');
    const mr = moreTile?.getBoundingClientRect();
    const s = scale();
    // +N's hot area reaches up a little, toward where the drop-up opens.
    const overMore = !!mr && e.clientX >= mr.left - 6 * s && e.clientX <= mr.right + 6 * s && e.clientY >= mr.top - 48 * s && e.clientY <= mr.bottom + 12 * s;
    if (overMore && layout.hidden > 0 && !moreOpen()) {
      if (!d.moreTimer) d.moreTimer = window.setTimeout(() => {
        if (!drag?.started || !moreTile?.isConnected) return;
        openMore(moreTile);
        delete moreTile.dataset['dropTarget'];
      }, 250);
    } else if (d.moreTimer) { clearTimeout(d.moreTimer); d.moreTimer = 0; }
    dropToEnd = overMore && layout.hidden > 0 && !moreOpen();
    if (moreTile) moreTile.dataset['dropTarget'] = String(dropToEnd);
    if (dropToEnd) return;

    const grid = moreGrid();
    const cr = moreOpen() ? ctx.getBoundingClientRect() : null;
    const inMore = !!grid && !!cr && e.clientX >= cr.left && e.clientX <= cr.right && e.clientY >= cr.top && e.clientY <= cr.bottom;
    if (inMore) {
      // Into the drop-up: the bar slot goes (the row closes up), a slot opens in the grid in reading order.
      if (d.zone === 'bar' && d.barSlot?.isConnected) glide(pinnedTiles().filter((t) => t !== d.barSlot), () => d.barSlot!.remove());
      d.zone = 'more';
      d.moreSlot ??= makeMoreSlot(d.id);
      const others = moreTiles().filter((t) => t !== d.moreSlot);
      const ref = others.find((t) => {
        const r = restRect(t);
        return e.clientY < r.top || (e.clientY <= r.bottom && e.clientX < r.left + r.width / 2);
      }) ?? null;
      if (!d.moreSlot.isConnected || d.moreSlot.nextElementSibling !== ref) placeMoreSlot(d.moreSlot, ref);
      // Near the drop-up's top or bottom edge its body scrolls.
      const body = ctx.querySelector<HTMLElement>('.dmm-body');
      if (body) {
        const br = body.getBoundingClientRect();
        if (e.clientY < br.top + 28 * s) body.scrollTop -= 8;
        else if (e.clientY > br.bottom - 28 * s) body.scrollTop += 8;
      }
      return;
    }
    // Over the bar: the slot moves among the visible pinned tiles.
    if (d.zone === 'more' && d.moreSlot?.isConnected) {
      const slot = d.moreSlot;
      glide(moreTiles().filter((t) => t !== slot), () => slot.remove());
    }
    d.zone = 'bar';
    d.barSlot ??= makeBarSlot(d.id);
    const others = pinnedTiles().filter((t) => t !== d.barSlot);
    const ref = others.find((t) => { const r = restRect(t); return e.clientX < r.left + r.width / 2; }) ?? null;
    const now = d.barSlot.nextElementSibling as HTMLElement | null;
    const nowRef = now?.dataset['appId'] && now.dataset['kind'] === 'pinned' ? now : null;
    if (!d.barSlot.isConnected || ref !== nowRef) placeBarSlot(d.barSlot, ref);
  }, { passive: false });

  const endDrag = () => {
    if (!drag) return;
    clearTimeout(drag.timer);
    clearTimeout(drag.moreTimer);
    const d = drag;
    drag = null;
    delete d.item.dataset['armed'];
    flushDeferred();
    // A hold that ends without a click must not swallow the next one.
    if (suppress) setTimeout(() => { suppress = false; }, 400);
    if (!d.started) return;
    suppress = true;
    setTimeout(() => { suppress = false; }, 400);
    document.body.classList.remove('dock-dragging', 'aura-stack-dragging');
    const moreTile = items.querySelector<HTMLElement>('[data-dock-more]');
    if (moreTile) delete moreTile.dataset['dropTarget'];
    // The new order: bar tiles, then the drop-up's (or the folded ones).
    const barIds = pinnedTiles().map((t) => t.dataset['appId']!);
    const moreIds = moreGrid() ? moreTiles().map((t) => t.dataset['appId']!) : hiddenPins();
    let order = d.zone === 'bar'
      ? [...new Set([...barIds, ...moreIds.filter((x) => x !== d.id)])]
      : [...new Set([...barIds.filter((x) => x !== d.id), ...moreIds])];
    if (dropToEnd) order = [...order.filter((x) => x !== d.id), d.id];
    dropToEnd = false;
    const wasOpen = moreOpen();
    // The copy settles into its slot, then the order is saved and the dock re-fits.
    const ghost = d.ghost!;
    const slot = d.zone === 'bar' ? d.barSlot : d.moreSlot;
    if (slot?.isConnected) {
      const r = rectToLocal(slot.getBoundingClientRect());
      ghost.classList.add('dock-ghost-drop');
      ghost.style.left = `${r.left}px`;
      ghost.style.top = `${r.top}px`;
    }
    setTimeout(() => {
      ghost.remove();
      delete d.item.dataset['dragging'];
      setPinOrder(order); // no change: no write
      render();
      if (!wasOpen) return;
      const more = items.querySelector<HTMLElement>('[data-dock-more]');
      if (more && layout.hidden > 0) openMore(more); else closeCtx();
    }, 140);
  };
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);
  for (const el of [items, ctx]) el.addEventListener('touchmove', (e) => { if (drag?.armed) e.preventDefault(); }, { passive: false });
  // The click that ends a drag or a hold does not launch (nor close the drop-up).
  window.addEventListener('click', (e) => {
    if (!suppress) return;
    suppress = false;
    e.stopImmediatePropagation();
    e.preventDefault();
  }, true);

  // ── Compact name hint ──────────────────────────────────────────────
  let hintFor: HTMLElement | null = null;
  let hintTimer = 0;
  const compactTile = (t: EventTarget | null) =>
    items.dataset['compact'] === 'true' ? (t as HTMLElement).closest<HTMLElement>('.dock-item[data-app-id]') : null;
  function hideHint(): void {
    clearTimeout(hintTimer);
    hint.hidden = true;
    hintFor = null;
  }
  function showHint(tile: HTMLElement): void {
    const app = catalogApp(tile.dataset['appId'] ?? '');
    if (!app) return;
    hint.textContent = app.name;
    hint.dataset['kind'] = tile.dataset['kind'] ?? '';
    hint.hidden = false;
    hintFor = tile;
    const r = rectToLocal(tile.getBoundingClientRect());
    const vp = localViewport();
    const w = hint.offsetWidth;
    const h = hint.offsetHeight;
    const left = Math.max(6, Math.min(r.left + r.width / 2 - w / 2, vp.width - w - 6));
    hint.style.left = `${left}px`;
    hint.style.top = `${r.top - h - 6}px`;
    hint.style.setProperty('--hint-arrow', `${r.left + r.width / 2 - left}px`);
    clearTimeout(hintTimer);
    if (lastPointerKind() === 'touch') hintTimer = window.setTimeout(hideHint, 3000);
  }
  items.addEventListener('click', (e) => {
    const tile = compactTile(e.target);
    // e.detail 0: a keyboard click (Enter / Space) launches at once.
    if (!tile || lastPointerKind() !== 'touch' || e.detail === 0) { hideHint(); return; }
    if (hintFor === tile) { hideHint(); return; } // second tap: the launch goes on
    e.stopImmediatePropagation();
    e.preventDefault();
    showHint(tile);
  }, true);
  const hovers = (e: PointerEvent) => e.pointerType === 'mouse' || e.pointerType === 'pen';
  items.addEventListener('pointerover', (e) => {
    if (!hovers(e) || drag?.started) return;
    const tile = compactTile(e.target);
    if (tile && tile !== hintFor) showHint(tile);
  });
  items.addEventListener('pointerleave', (e) => { if (hovers(e)) hideHint(); });
  document.addEventListener('pointerdown', (e) => { if (!items.contains(e.target as Node)) hideHint(); }, true);
  items.addEventListener('contextmenu', hideHint, true);
  // Keyboard focus on a compact tile shows its name too.
  items.addEventListener('focusin', (e) => {
    const tile = compactTile(e.target);
    if (tile && (e.target as HTMLElement).matches(':focus-visible')) showHint(tile); else if (!tile) hideHint();
  });
  items.addEventListener('focusout', () => { if (lastPointerKind() !== 'touch') hideHint(); });
  new MutationObserver(() => { if (hintFor && !hintFor.isConnected) hideHint(); }).observe(items, { childList: true });

  // ── Live updates ───────────────────────────────────────────────────
  onDockPins(() => { refit(); if (moreOpen()) closeCtx(); });
  onCatalog(refit);
  watchRunningApps((set) => {
    markRunning(items, set);
    if (!ctx.hidden) markRunning(ctx, set);
    // An open Process view follows: stopped instances drop out; with none
    // left it goes back to the main list.
    if (!sub.hidden && subView === 'process') showView(sub, runningInstances(subApp).length ? 'process' : 'main', runningInstances(subApp).length ? undefined : 'process');
    if (!ctx.hidden && !ctx.classList.contains('dock-more-menu') && ctxView === 'process') showView(ctx, runningInstances(ctxApp).length ? 'process' : 'main', runningInstances(ctxApp).length ? undefined : 'process');
  });
  new ResizeObserver(refit).observe(dock);
  // Tiered chrome (the bell) asks for a refit when its content width may change.
  document.addEventListener('aura:dock.refit', refit);
  getCatalog();
  // Layout isn't final at script-eval time (fonts still loading).
  requestAnimationFrame(render);
}
