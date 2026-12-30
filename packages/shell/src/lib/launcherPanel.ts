/**
 * The launcher panel's content: tag strip, grid / list of app tiles (the
 * first one is "New app", lib/newAppWizard.ts, hidden while searching), the
 * per-app context menu (Open, Open in workspace ›, Start new instance,
 * Pin / Unpin, Clone app… (lib/newAppWizard.ts), Edit tags ›,
 * App details ›) and the tag context menu (Show,
 * Rename… with merge confirmation, Move, Delete…). Tags reorder by drag,
 * the workspace strip's gestures (lib/workspaceBar.ts): a mouse drags after
 * a few px; touch and pen hold to arm (released without moving, the hold
 * opens the tag menu). LauncherOverlay.astro owns
 * opening and closing, the search box's keys, the SDK commands and the
 * keyboard inset; this module renders and handles what is inside.
 *
 * Data: lib/appCatalog.ts (apps, live install / remove / enable), tags
 * from lib/launcherTags.ts (built-in = manifest category, user tags = pref
 * `launcher-tags`), pins from lib/dockPins.ts. The view (grid / list) is a
 * device preference in localStorage.
 */
import { getCatalog, onCatalog, type CatalogApp } from './appCatalog.ts';
import {
  BUILTIN_TAGS, addTag, builtinTag, deleteTag, existingUserTag, getUserTags, isBuiltinTag, moveTag, onUserTags,
  placeTag, renameTag, stripOrder, toggleTag, updateUserTags, cleanTagName,
} from './launcherTags.ts';
import { isPinned, onDockPins, setPinned } from './dockPins.ts';
import { fuzzyScore } from './fuzzyMatch.ts';
import { closeContextMenus, heldRecently, isMenuKey, LONG_PRESS_MS, onLongPress, registerContextMenu } from './contextMenu.ts';
import { DRAG_START_PX, edgeScrollStep, insertSlot } from './dragReorder.ts';
import { markRunning, runningInstances, watchRunningApps } from './runningApps.ts';
import './runDotHint.ts';
import { processStateLabel, runProcessAction, type ProcessAction } from './processActions.ts';
import { toLocal } from './keyboard/floatGesture.ts';
import { esc } from './iconTemplate.ts';
import { scrollMotion } from './motion.ts';
import { lastPointerKind } from './pointerKind.ts';
import { openAppWizard } from './newAppWizard.ts';

type View = 'grid' | 'list';
const VIEW_KEY = 'aura.launcher.view';
type LaunchOpts = { workspaceId?: string; newInstance?: boolean };

export interface LauncherPanel {
  /** Filters by `q` (name, id, tags), mirrors it into the box, returns what is shown. */
  filter(q: string): Array<{ appId: string; name: string }>;
  /** Fresh state for an opening panel: menu closed, empty search. */
  reset(): void;
  ctxOpen(): boolean;
  closeCtx(refocus?: boolean): void;
  /** The tile buttons in display order. */
  tiles(): HTMLButtonElement[];
}

export function installLauncherPanel(opts: {
  panel: HTMLElement;
  grid: HTMLElement;
  search: HTMLInputElement;
  clear: HTMLButtonElement;
  count: HTMLElement;
  tagRow: HTMLElement;
  empty: HTMLElement;
  ctx: HTMLElement;
  icon: (name: string) => string;
  /** Launch and close the panel. */
  launch: (appId: string, o?: LaunchOpts) => void;
}): LauncherPanel {
  const { panel, grid, search, clear, count, tagRow, empty, ctx, icon, launch } = opts;
  let activeTag: string | null = null;
  let view: View = 'grid';
  try { if (localStorage.getItem(VIEW_KEY) === 'list') view = 'list'; } catch { /* no storage */ }

  const apps = () => getCatalog().filter((a) => a.enabled);
  const userTagsOf = (id: string) => getUserTags().assigned[id] ?? [];
  const tagsOf = (a: CatalogApp) => [builtinTag(a.category), ...userTagsOf(a.id)];
  /** Built-in tags any shown app has, in their default order. */
  function shownBuiltins(): string[] {
    const cats = new Set(apps().map((a) => a.category));
    const builtins = BUILTIN_TAGS.filter(([c]) => cats.has(c)).map(([, l]) => l);
    const extra = [...cats].filter((c) => !BUILTIN_TAGS.some(([k]) => k === c)).map(builtinTag);
    return [...builtins, ...extra];
  }
  /** The strip: those built-in tags, then the user's, in the user's stored order. */
  const stripTags = () => stripOrder(getUserTags(), shownBuiltins());

  // ── Tag strip ──────────────────────────────────────────────────────
  function renderTags(): void {
    // Not under a press or a drag: the chip holds the pointer (and a touch's
    // events). The drop renders what was held back.
    if (tagDrag) { tagsDeferred = true; return; }
    const tags = stripTags();
    if (activeTag !== null && !tags.includes(activeTag)) activeTag = null;
    const chip = (tag: string | null, label: string) =>
      `<button type="button" class="lo-tag" data-tag="${tag === null ? '' : esc(tag)}"${tag !== null && isBuiltinTag(tag) ? ' data-builtin="true"' : ''} aria-pressed="${activeTag === tag}">${esc(label)}</button>`;
    const keep = tagRow.scrollLeft;
    tagRow.innerHTML = chip(null, 'All apps') + tags.map((t) => chip(t, t)).join('');
    tagRow.scrollLeft = keep;
    revealTag();
    requestAnimationFrame(updateTagSteps);
  }
  // Scrolling only moves the row, a tap selects; the selected tag (with a
  // neighbour) is kept in view.
  function revealTag(): void {
    const on = tagRow.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!on) return;
    const first = (on.previousElementSibling as HTMLElement | null) ?? on;
    const last = (on.nextElementSibling as HTMLElement | null) ?? on;
    const left = first.offsetLeft - tagRow.offsetLeft;
    const right = last.offsetLeft - tagRow.offsetLeft + last.offsetWidth;
    let target = tagRow.scrollLeft;
    if (right > target + tagRow.clientWidth) target = right - tagRow.clientWidth;
    if (left < target) target = left;
    if (target !== tagRow.scrollLeft) tagRow.scrollTo({ left: target, behavior: scrollMotion() });
  }
  // ‹ › at the row's ends, only while there is more that way. Hidden with
  // data-off + visibility (never [hidden]), so they keep their space and the
  // tags never shift sideways.
  const tagSteps = [...panel.querySelectorAll<HTMLButtonElement>('[data-tags-step]')];
  function updateTagSteps(): void {
    const max = tagRow.scrollWidth - tagRow.clientWidth;
    for (const b of tagSteps) {
      const dir = Number(b.dataset['tagsStep']);
      const off = max <= 1 || (dir < 0 ? tagRow.scrollLeft <= 1 : tagRow.scrollLeft >= max - 1);
      b.dataset['off'] = String(off);
      b.setAttribute('aria-hidden', String(off));
      b.tabIndex = off ? -1 : 0;
    }
  }
  for (const b of tagSteps) {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      tagRow.scrollBy({ left: Number(b.dataset['tagsStep']) * Math.max(60, tagRow.clientWidth * 0.7), behavior: scrollMotion() });
    });
  }
  tagRow.addEventListener('scroll', updateTagSteps, { passive: true });
  new ResizeObserver(updateTagSteps).observe(tagRow);
  // Mouse wheel: vertical input scrolls the row sideways.
  tagRow.addEventListener('wheel', (e) => {
    if (tagRow.scrollWidth <= tagRow.clientWidth) return;
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (!delta) return;
    e.preventDefault();
    tagRow.scrollLeft += e.deltaMode === 1 ? delta * 16 : delta;
  }, { passive: false });
  tagRow.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-tag]');
    if (!b) return;
    if (suppressTagClick) { suppressTagClick = false; e.stopPropagation(); return; }
    const tag = b.dataset['tag'] || null;
    // The active tag again (or All apps) shows the whole catalog.
    activeTag = tag === activeTag ? null : tag;
    render();
  });
  const tagChip = (t: EventTarget | null) => {
    const c = (t as HTMLElement).closest<HTMLElement>('.lo-tag');
    return c && c.dataset['tag'] ? c : null;
  };
  tagRow.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const c = tagChip(e.target);
    // A touch hold is the drag code's to decide (menu on release, drag on
    // move); Android sends its own contextmenu during the hold.
    if (!c || tagDrag?.touch) return;
    const kb = e.clientX === 0 && e.clientY === 0;
    openCtx('', kb ? c : null, e.clientX, e.clientY, c.dataset['tag']!);
  });
  tagRow.addEventListener('keydown', (e) => {
    const c = tagChip(e.target);
    if (c && isMenuKey(e)) { e.preventDefault(); openCtx('', c, 0, 0, c.dataset['tag']!); }
  });

  // ── Drag to reorder the tags (mouse, touch and pen) ────────────────
  // As the workspace strip (lib/workspaceBar.ts): a mouse drags after
  // DRAG_START_PX, and held still it opens the tag menu; touch and pen hold
  // LONG_PRESS_MS to arm, then a move drags and a release opens the menu; a
  // move before the hold is a scroll. Every tag moves, built-in ones too;
  // "All apps" stays first. Near the strip's ends the drag scrolls it.
  // One write, on drop; Esc or pointercancel puts the tag back.
  interface TagDrag {
    tag: string; chip: HTMLElement; x: number; y: number; touch: boolean; armed: boolean; started: boolean; timer: number; to: number;
  }
  let tagDrag: TagDrag | null = null;
  let tagsDeferred = false;   // a render held back by a press or a drag
  let suppressTagClick = false;   // set after a drag or a hold, eaten by the next click
  let tagIndicator: HTMLElement | null = null;
  let tagGhost: HTMLElement | null = null;
  let dragX = 0;
  let dragY = 0;
  let tagEdgeRaf = 0;

  function suppressNextTagClick(): void {
    suppressTagClick = true;
    setTimeout(() => { suppressTagClick = false; }, 400);
  }
  /** A press that ends without a drag: forget it and catch up on a render it held back. */
  function dropTagPress(): void {
    tagDrag = null;
    if (tagsDeferred) { tagsDeferred = false; renderTags(); }
  }
  tagRow.addEventListener('pointerdown', (e) => {
    const chip = tagChip(e.target);
    if (!chip || e.button !== 0 || tagDrag) return;
    const touch = e.pointerType !== 'mouse';
    const d: TagDrag = { tag: chip.dataset['tag']!, chip, x: e.clientX, y: e.clientY, touch, armed: !touch, started: false, timer: 0, to: -1 };
    tagDrag = d;
    d.timer = window.setTimeout(() => {
      if (tagDrag !== d || d.started) return;
      if (d.touch) { d.armed = true; chip.dataset['armed'] = 'true'; navigator.vibrate?.(10); }
      else { suppressNextTagClick(); dropTagPress(); openCtx('', null, d.x, d.y, d.tag); }
    }, LONG_PRESS_MS);
  });
  // Once a hold has armed a touch drag the row stops scrolling under the
  // finger (the drag scrolls it near its ends). Only on the row: a page-wide
  // non-passive touchmove would hold up every touch scroll.
  tagRow.addEventListener('touchmove', (e) => { if (tagDrag?.touch && tagDrag.armed) e.preventDefault(); }, { passive: false });

  window.addEventListener('pointermove', (e) => {
    const d = tagDrag;
    if (!d) return;
    if (!d.started) {
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < DRAG_START_PX) return;
      clearTimeout(d.timer);
      if (!d.armed) { delete d.chip.dataset['armed']; dropTagPress(); return; }   // a swipe, not a drag
      d.started = true;
      closeContextMenus();
      d.chip.dataset['dragging'] = 'true';
      document.body.dataset['loTagDrag'] = 'true';
      tagGhost = document.createElement('div');
      tagGhost.className = 'lo-tag-ghost';
      tagGhost.dataset['touch'] = String(d.touch);
      tagGhost.textContent = d.tag;
      document.body.appendChild(tagGhost);
      tagIndicator = document.createElement('span');
      tagIndicator.className = 'lo-tag-insert';
      tagEdgeRaf = requestAnimationFrame(tagEdgeScroll);
    }
    e.preventDefault();
    dragX = e.clientX;
    dragY = e.clientY;
    if (tagGhost) {
      const p = toLocal(dragX, dragY);
      tagGhost.style.left = `${p.x}px`;
      tagGhost.style.top = `${p.y}px`;
    }
    placeTagIndicator();
  }, { passive: false });

  /** Drop slot: before the first other tag whose middle lies past the pointer, never before "All apps". */
  function placeTagIndicator(): void {
    const d = tagDrag;
    if (!d || !tagIndicator) return;
    const chips = [...tagRow.querySelectorAll<HTMLElement>(':scope > .lo-tag:not([data-tag=""])')].filter((c) => c !== d.chip);
    const slot = insertSlot(chips.map((c) => { const r = c.getBoundingClientRect(); return r.left + r.width / 2; }), dragX);
    const before = chips[slot] ?? null;
    // Only touch the DOM when the slot changes (no jitter while scrolling).
    if (tagIndicator.parentElement !== tagRow || tagIndicator.nextElementSibling !== before) {
      if (before) tagRow.insertBefore(tagIndicator, before);
      else tagRow.appendChild(tagIndicator);
    }
    d.to = slot;   // the chips without the dragged one: the slot is its new index
  }

  /** Near an end of the row (or past it, over ‹ ›), scroll it, faster the closer the pointer gets. */
  function tagEdgeScroll(): void {
    if (!tagDrag?.started) return;
    const r = tagRow.getBoundingClientRect();
    if (edgeScrollStep(tagRow, false, dragX, r.left, r.right)) placeTagIndicator();
    tagEdgeRaf = requestAnimationFrame(tagEdgeScroll);
  }

  function endTagDrag(cancel: boolean): void {
    const d = tagDrag;
    if (!d) return;
    clearTimeout(d.timer);
    delete d.chip.dataset['armed'];
    if (!d.started) {
      dropTagPress();
      // Touch: a hold released without moving opens the tag menu.
      if (d.touch && d.armed && !cancel) { suppressNextTagClick(); openCtx('', null, d.x, d.y, d.tag); }
      return;
    }
    tagDrag = null;
    suppressNextTagClick();
    cancelAnimationFrame(tagEdgeRaf);
    tagGhost?.remove();
    tagGhost = null;
    tagIndicator?.remove();
    tagIndicator = null;
    delete document.body.dataset['loTagDrag'];
    delete d.chip.dataset['dragging'];
    tagsDeferred = false;
    const builtins = shownBuiltins();
    if (!cancel && d.to >= 0 && d.to !== stripTags().indexOf(d.tag)) updateUserTags((s) => placeTag(s, builtins, d.tag, d.to));
    renderTags();
  }
  window.addEventListener('pointerup', () => endTagDrag(false));
  window.addEventListener('pointercancel', () => endTagDrag(true));
  // Esc puts a dragged tag back; before the launcher's own Esc (it would close the panel).
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !tagDrag?.started) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    endTagDrag(true);
  }, true);

  // ── Apps ───────────────────────────────────────────────────────────
  /** What the grid shows: a query searches every app (best first), else the tag filter applies. */
  function shownApps(): CatalogApp[] {
    const q = search.value.trim();
    if (q) {
      const scored: Array<[CatalogApp, number]> = [];
      for (const a of apps()) {
        const sc = fuzzyScore(q, [[a.name, 20], [a.id, 0], ...tagsOf(a).map((t): [string, number] => [t, 10])]);
        if (sc !== null) scored.push([a, sc]);
      }
      return scored.sort((x, y) => y[1] - x[1] || x[0].name.localeCompare(y[0].name)).map(([a]) => a);
    }
    return apps().filter((a) => activeTag === null || tagsOf(a).includes(activeTag));
  }
  // While a tag or a search narrows the list: one last tile that clears both
  // and shows every app again.
  function showAllTile(): string {
    if (activeTag === null && search.value.trim() === '') return '';
    const total = apps().length;
    return `<div class="lo-tile lo-tile-all">
        <button type="button" class="lo-app lo-show-all" data-lo-show-all title="Show all apps (clears the tag and the search)">
          <span class="lo-app-initial">${icon('layout-grid')}</span>
          <span class="lo-app-text"><span class="lo-app-name">Show all apps</span><span class="lo-app-id">${total} apps · clears the filter</span></span>
        </button>
      </div>`;
  }
  // "New app": the first tile, solid primary. Not while searching: the list
  // is then the search's matches only.
  function newAppTile(): string {
    if (search.value.trim() !== '') return '';
    return `<div class="lo-tile lo-tile-new">
        <button type="button" class="lo-app" data-lo-new title="Create a new app">
          <span class="lo-app-initial">${icon('plus')}</span>
          <span class="lo-app-text"><span class="lo-app-name">New app</span></span>
        </button>
      </div>`;
  }
  function showAll(): void {
    search.value = '';
    activeTag = null;
    render();
    // Keyboard users land on the first app; a tap leaves focus alone.
    if (lastPointerKind() !== 'touch') grid.querySelector<HTMLElement>('.lo-tile[data-app-id] .lo-app')?.focus({ preventScroll: true });
    grid.scrollTop = 0;
  }

  function renderApps(): CatalogApp[] {
    grid.dataset['view'] = view;
    const shown = shownApps();
    const focusId = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('.lo-tile[data-app-id]')?.dataset['appId'];
    grid.innerHTML = newAppTile() + shown.map((a) => `<div class="lo-tile" data-app-id="${esc(a.id)}">
        <span class="app-run-dot" aria-hidden="true"></span>
        <button type="button" class="lo-app" title="${esc(a.name)}">
          <span class="lo-app-initial" data-len="${a.glyph.length}">${esc(a.glyph)}</span>
          <span class="lo-app-text"><span class="lo-app-name">${esc(a.name)}</span><span class="lo-app-id">${esc(a.id)}</span></span>
        </button>
        <button type="button" class="lo-more" aria-label="Actions for ${esc(a.name)}" title="Actions" aria-haspopup="menu">${icon('ellipsis')}</button>
      </div>`).join('') + showAllTile();
    markRunning(grid);
    if (focusId) grid.querySelector<HTMLElement>(`.lo-tile[data-app-id="${CSS.escape(focusId)}"] .lo-app`)?.focus({ preventScroll: true });
    empty.hidden = shown.length > 0;
    const total = apps().length;
    const filtered = shown.length !== total;
    count.textContent = filtered ? `${shown.length} / ${total}` : String(total);
    count.dataset['filtered'] = String(filtered);
    clear.hidden = search.value === '';
    for (const b of panel.querySelectorAll<HTMLElement>('[data-lo-view]')) b.setAttribute('aria-pressed', String(b.dataset['loView'] === view));
    // A tile that was focused and is gone: back to the search box.
    // Not for a finger: focusing the field would pop the on-screen keyboard.
    if (focusId && !grid.contains(document.activeElement) && panel.getAttribute('aria-hidden') === 'false' && ctx.hidden && lastPointerKind() !== 'touch') search.focus({ preventScroll: true });
    return shown;
  }
  function render(): CatalogApp[] { renderTags(); return renderApps(); }

  search.addEventListener('input', () => { renderApps(); });
  clear.addEventListener('click', () => { search.value = ''; renderApps(); search.focus(); });
  panel.addEventListener('click', (e) => {
    const v = (e.target as HTMLElement).closest<HTMLElement>('[data-lo-view]')?.dataset['loView'];
    if (v !== 'grid' && v !== 'list') return;
    view = v;
    try { localStorage.setItem(VIEW_KEY, v); } catch { /* no storage */ }
    renderApps();
  });

  grid.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    if (t.closest('[data-lo-show-all]')) { showAll(); return; }
    if (t.closest('[data-lo-new]')) { void openAppWizard({ mode: 'new' }); return; }
    const tile = t.closest<HTMLElement>('.lo-tile[data-app-id]');
    if (!tile) return;
    const id = tile.dataset['appId']!;
    const more = t.closest<HTMLElement>('.lo-more');
    if (more) { e.stopPropagation(); openCtx(id, more); return; }
    launch(id);
  });
  grid.addEventListener('contextmenu', (e) => {
    const tile = (e.target as HTMLElement).closest<HTMLElement>('.lo-tile[data-app-id]');
    if (!tile) return;
    e.preventDefault();
    if (heldRecently(tile)) return; // Android also sends contextmenu after the hold
    const kb = e.clientX === 0 && e.clientY === 0;
    openCtx(tile.dataset['appId']!, kb ? tile.querySelector<HTMLElement>('.lo-more') : null, e.clientX, e.clientY);
  });
  // Long press (touch / pen) opens the menu too; the click that follows is swallowed.
  onLongPress(grid, '.lo-tile[data-app-id]', (tile, x, y) => openCtx(tile.dataset['appId']!, null, x, y));

  // Keyboard in the grid: arrows move between apps (3 per row in the grid
  // view), Home / End, ArrowUp from the first row back to the search box,
  // the menu key or Shift+F10 opens the app's menu. Enter launches (native).
  const tiles = () => [...grid.querySelectorAll<HTMLButtonElement>('.lo-app')];
  grid.addEventListener('keydown', (e) => {
    const list = tiles();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    const onMore = (document.activeElement as HTMLElement | null)?.closest('.lo-more');
    if (i < 0 && !onMore) return;
    const at = i >= 0 ? i : list.indexOf((onMore!.parentElement!.querySelector('.lo-app')) as HTMLButtonElement);
    if (isMenuKey(e)) {
      e.preventDefault();
      const tile = list[at]?.closest<HTMLElement>('.lo-tile');
      if (tile?.dataset['appId']) openCtx(tile.dataset['appId'], tile.querySelector<HTMLElement>('.lo-more'));
      return;
    }
    const cols = view === 'grid' ? 3 : 1;
    let next = -1;
    if (e.key === 'ArrowRight' && cols > 1) next = Math.min(at + 1, list.length - 1);
    else if (e.key === 'ArrowLeft' && cols > 1) next = Math.max(at - 1, 0);
    else if (e.key === 'ArrowDown') next = Math.min(at + cols, list.length - 1);
    else if (e.key === 'ArrowUp') {
      if (at - cols < 0) { e.preventDefault(); e.stopPropagation(); search.focus(); search.select(); return; }
      next = at - cols;
    } else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = list.length - 1;
    if (next >= 0) {
      e.preventDefault();
      e.stopPropagation();
      list[next]!.focus();
      list[next]!.scrollIntoView({ block: 'nearest' });
    }
  });

  // ── Context menu (app or tag) ──────────────────────────────────────
  type CtxView = 'main' | 'ws' | 'process' | 'tags' | 'details' | 'tag' | 'tag-rename' | 'tag-merge' | 'tag-delete';
  let ctxApp = '';
  let ctxView: CtxView = 'main';
  let ctxTag = '';
  let mergeInto = '';
  let ctxReturn: HTMLElement | null = null;
  let wsList: Array<{ id: string; name: string; active: boolean }> = [];

  function openCtx(appId: string, anchor: HTMLElement | null, x = 0, y = 0, tag = ''): void {
    closeContextMenus(ctx);
    ctxApp = appId;
    ctxTag = tag;
    ctxView = tag ? 'tag' : 'main';
    ctxReturn = anchor ?? (document.activeElement as HTMLElement | null);
    renderCtx();
    ctx.hidden = false;
    // Inside the panel, under the anchor (right-aligned) or at the pointer.
    const p = panel.getBoundingClientRect();
    const s = toLocal(0, 0).scale;
    let left: number;
    let top: number;
    if (anchor) {
      const a = anchor.getBoundingClientRect();
      left = (a.right - p.left) / s - ctx.offsetWidth;
      top = (a.bottom - p.top) / s + 2;
    } else {
      left = (x - p.left) / s;
      top = (y - p.top) / s;
    }
    left = Math.max(6, Math.min(left, panel.offsetWidth - ctx.offsetWidth - 6));
    ctx.style.left = `${left}px`;
    ctx.style.top = `${Math.max(6, top)}px`;
    fitCtx();
    focusFirst();
  }
  // Keeps the menu inside the panel: moves it up first, then caps its height.
  function fitCtx(): void {
    ctx.style.maxHeight = '';
    const room = panel.clientHeight - 6;
    let top = parseFloat(ctx.style.top) || 0;
    if (top + ctx.offsetHeight > room) top = Math.max(6, room - ctx.offsetHeight);
    ctx.style.top = `${top}px`;
    ctx.style.maxHeight = `${room - top}px`;
  }
  function closeCtx(refocus = false): void {
    if (ctx.hidden) return;
    ctx.hidden = true;
    if (refocus && ctxReturn?.isConnected) ctxReturn.focus({ preventScroll: true });
  }
  registerContextMenu(ctx, () => closeCtx());
  const focusFirst = () => ctx.querySelector<HTMLElement>('.lo-ctx-list button:not(:disabled), .lo-ctx-back')?.focus({ preventScroll: true });
  const item = (act: string, ic: string, label: string, extra = '', disabled = false) =>
    `<button type="button" class="lo-ctx-item" role="menuitem" data-ctx="${act}"${disabled ? ' disabled' : ''}>${icon(ic)}<span>${label}</span>${extra}</button>`;
  const note = (t: string) => `<span class="lo-ctx-note">${esc(t)}</span>`;
  const chev = () => `<span class="lo-ctx-chev">${icon('chevron-right')}</span>`;
  const backRow = (act: string, sub: string) =>
    `<button type="button" class="lo-ctx-back" data-ctx="${act}">${icon('chevron-left')}<span>Back</span><span class="lo-ctx-sub">${esc(sub)}</span></button>`;
  const chips = (list: string[]) => list.length ? list.map((t) => `<span class="lo-ctx-chip">${esc(t)}</span>`).join('') : '<i>none</i>';
  const appById = (id: string) => getCatalog().find((a) => a.id === id);

  function renderCtx(): void {
    if (ctxTag) { renderTagCtx(); return; }
    const app = appById(ctxApp);
    if (!app) { closeCtx(); return; }
    let head = `<div class="lo-ctx-title">${esc(app.name)}<span>${esc(app.id)}</span></div>`;
    let body = '';
    let foot = '';
    if (ctxView === 'main') {
      const pinned = isPinned(app.id);
      const multi = app.instanceMode === 'multi';
      body = [
        item('open', 'play', 'Open'),
        item('ws', 'layout-grid', 'Open in workspace', chev()),
        item('new', 'copy-plus', 'Start new instance', multi ? '' : note('single'), !multi),
        // Only while it runs: stop or kill its instances.
        runningInstances(app.id).length ? item('process', 'activity', 'Process', `<span class="lo-ctx-trail">${note(String(runningInstances(app.id).length))}${chev()}</span>`) : '',
        item('pin', pinned ? 'pin-off' : 'pin', pinned ? 'Unpin from dock' : 'Pin to dock'),
        item('clone', 'copy', 'Clone app…'),
        item('tags', 'tag', 'Edit tags', chev()),
        item('details', 'info', 'App details', chev()),
      ].join('');
    } else if (ctxView === 'ws') {
      head = backRow('back', app.name);
      body = wsList.length
        ? wsList.map((w, i) =>
          `<button type="button" class="lo-ctx-ws" role="menuitem" data-ctx="ws-pick" data-ws-id="${esc(w.id)}" data-active="${w.active}" title="Launch in ${esc(w.name)}"><span class="lo-ctx-ws-slot">${i + 1}</span><span class="lo-ctx-ws-name">${esc(w.name)}</span><span class="lo-ctx-mark">${w.active ? icon('check') : ''}</span></button>`,
        ).join('')
        : '<p class="lo-ctx-q">No workspaces.</p>';
    } else if (ctxView === 'process') {
      head = backRow('back', app.name);
      // Per instance: its id and state, then Stop (graceful) and Kill (at once).
      const procBtn = (act: ProcessAction, inst: string) => act === 'stop'
        ? `<button type="button" class="lo-ctx-item" role="menuitem" data-ctx="proc-stop" data-inst="${esc(inst)}" title="Graceful stop: onPause, onStop, onDestroy, then SIGTERM">${icon('square')}<span>Stop</span></button>`
        : `<button type="button" class="lo-ctx-item lo-ctx-danger" role="menuitem" data-ctx="proc-kill" data-inst="${esc(inst)}" title="Kill at once (SIGKILL), no lifecycle hooks">${icon('octagon-x')}<span>Kill</span></button>`;
      body = runningInstances(app.id).map((i) =>
        `<div class="lo-ctx-proc"><span class="lo-ctx-proc-id">${esc(i.instanceId)}</span><span class="lo-ctx-note">${esc(processStateLabel(i.state))}</span></div>`
        + procBtn('stop', i.instanceId) + procBtn('kill', i.instanceId),
      ).join('') || '<p class="lo-ctx-q">No running instance.</p>';
      foot = '<p class="lo-ctx-hint" data-proc-hint hidden></p>';
    } else if (ctxView === 'tags') {
      head = backRow('back', app.name);
      const mine = userTagsOf(app.id);
      const builtin = builtinTag(app.category);
      body = `<div class="lo-ctx-tag lo-ctx-tag-fixed" title="Built-in tag (app category)"><span class="lo-ctx-box" data-on="true">${icon('check')}</span><span>${esc(builtin)}</span>${note('built-in')}</div>`
        + getUserTags().tags.map((t) =>
          `<button type="button" class="lo-ctx-tag" role="menuitemcheckbox" aria-checked="${mine.includes(t)}" data-ctx="tag-toggle" data-tag="${esc(t)}"><span class="lo-ctx-box">${icon('check')}</span><span>${esc(t)}</span></button>`,
        ).join('');
      foot = `<p class="lo-ctx-hint" data-tag-hint hidden></p><form class="lo-ctx-newtag" data-ctx-form="tag"><input class="lo-ctx-input" name="tag" type="text" maxlength="24" placeholder="New tag" aria-label="New tag" autocomplete="off" spellcheck="false" /><button type="submit" class="lo-ctx-add">Add</button></form>`;
    } else {
      head = backRow('back', app.name);
      const shape = `${app.componentType} · ${app.instanceMode} instance${app.activityMode === 'multi' ? ' · multi activity' : ''}`;
      body = `<dl class="lo-ctx-details">
        <dt>App ID</dt><dd>${esc(app.id)}</dd>
        ${app.version ? `<dt>Version</dt><dd>${esc(app.version)}</dd>` : ''}
        ${app.description ? `<dt>About</dt><dd>${esc(app.description)}</dd>` : ''}
        ${app.scopeId ? `<dt>Scope</dt><dd>${esc(app.scopeId)}</dd>` : ''}
        <dt>Shape</dt><dd>${esc(shape)}</dd>
        <dt>Category</dt><dd>${chips([builtinTag(app.category)])}</dd>
        <dt>Tags</dt><dd>${chips(userTagsOf(app.id))}</dd>
      </dl>`;
    }
    ctx.innerHTML = `<div class="lo-ctx-head">${head}</div><div class="lo-ctx-list" role="menu">${body}</div>${foot ? `<div class="lo-ctx-foot">${foot}</div>` : ''}`;
  }

  const appsWith = (tag: string) => apps().filter((a) => tagsOf(a).includes(tag)).length;
  const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  // A tag's menu: show its apps, rename, move it in the row, delete it.
  // Built-in tags (categories) can only be shown and moved.
  function renderTagCtx(): void {
    const tag = ctxTag;
    const builtin = isBuiltinTag(tag);
    const strip = stripTags();
    const at = strip.indexOf(tag);
    const n = appsWith(tag);
    let head = `<div class="lo-ctx-title">${esc(tag)}<span>${builtin ? 'Built-in tag' : 'Your tag'} · ${plural(n, 'app')}</span></div>`;
    let body = '';
    let foot = '';
    if (ctxView === 'tag-rename') {
      head = backRow('tag-back', tag);
      body = '<p class="lo-ctx-q">New name for this tag.</p><p class="lo-ctx-hint" data-tag-hint hidden></p>';
      foot = `<form class="lo-ctx-newtag" data-ctx-form="rename"><input class="lo-ctx-input" name="tag" type="text" maxlength="24" value="${esc(tag)}" aria-label="Tag name" autocomplete="off" spellcheck="false" /><button type="submit" class="lo-ctx-add">Save</button></form>`;
    } else if (ctxView === 'tag-merge') {
      // The double check: a rename onto an existing tag merges the two.
      head = backRow('tag-rename', tag);
      const s = getUserTags();
      const both = Object.values(s.assigned).filter((l) => l.includes(tag) && l.includes(mergeInto)).length;
      const into = appsWith(mergeInto);
      body = `<p class="lo-ctx-q">"${esc(mergeInto)}" exists already. Merge "${esc(tag)}" into it? "${esc(tag)}" goes away; its ${plural(n, 'app')} get "${esc(mergeInto)}" instead${both ? ` (${both} ha${both === 1 ? 's' : 've'} both already)` : ''}, ${plural(into, 'app')} ha${into === 1 ? 's' : 've'} it now.</p>`
        + item('tag-merge-ok', 'check', `Merge into "${esc(mergeInto)}"`)
        + item('tag-rename', 'pencil', 'Choose another name');
    } else if (ctxView === 'tag-delete') {
      head = backRow('tag-back', tag);
      body = `<p class="lo-ctx-q">Delete "${esc(tag)}"? ${n ? `It comes off ${plural(n, 'app')}; the apps stay.` : 'No app has it.'}</p>`
        + item('tag-delete-ok', 'trash-2', 'Delete tag');
    } else {
      body = [
        item('tag-show', 'filter', activeTag === tag ? 'Show all apps' : 'Show its apps', note(String(n))),
        item('tag-rename', 'pencil', 'Rename…', builtin ? note('built-in') : '', builtin),
        item('tag-left', 'chevron-left', 'Move left', '', at <= 0),
        item('tag-right', 'chevron-right', 'Move right', '', at < 0 || at >= strip.length - 1),
        item('tag-delete', 'trash-2', 'Delete tag…', builtin ? note('built-in') : '', builtin),
      ].join('');
    }
    ctx.innerHTML = `<div class="lo-ctx-head">${head}</div><div class="lo-ctx-list" role="menu">${body}</div>${foot ? `<div class="lo-ctx-foot">${foot}</div>` : ''}`;
    ctx.querySelector('[data-ctx="tag-delete-ok"]')?.classList.add('lo-ctx-danger');
  }
  function go(v: CtxView): void {
    ctxView = v;
    renderCtx();
    fitCtx();
    focusFirst();
  }
  function onTagCtx(act: string): void {
    const tag = ctxTag;
    if (act === 'tag-back') go('tag');
    else if (act === 'tag-merge-ok') {
      // Filter and menu follow the tag first: the store's listener re-renders.
      const into = mergeInto;
      if (activeTag === tag) activeTag = into;
      ctxTag = into;
      mergeInto = '';
      updateUserTags((s) => renameTag(s, tag, into));
      render();
      go('tag');
    } else if (act === 'tag-show') { activeTag = activeTag === tag ? null : tag; closeCtx(); render(); }
    else if (act === 'tag-rename') { go('tag-rename'); const i = ctx.querySelector<HTMLInputElement>('input[name="tag"]'); i?.focus(); i?.select(); }
    else if (act === 'tag-delete') go('tag-delete');
    else if (act === 'tag-left' || act === 'tag-right') {
      const builtins = shownBuiltins();
      updateUserTags((s) => moveTag(s, builtins, tag, act === 'tag-left' ? -1 : 1));
      renderTags();
      renderCtx();
      (ctx.querySelector<HTMLElement>(`[data-ctx="${act}"]:not(:disabled)`) ?? null)?.focus({ preventScroll: true }) ?? focusFirst();
    } else if (act === 'tag-delete-ok') {
      updateUserTags((s) => deleteTag(s, tag));
      if (activeTag === tag) activeTag = null;
      closeCtx(true);
      render();
    }
  }
  async function showWorkspaces(): Promise<void> {
    const ws = await import('./workspaceClient.ts');
    const state = ws.getCached() ?? (await ws.refresh().catch(() => null));
    wsList = state ? state.workspaces.map((w) => ({ id: w.id, name: w.name, active: w.id === state.activeWorkspaceId })) : [];
    if (!ctx.hidden && !ctxTag) go('ws');
  }

  ctx.addEventListener('click', (e) => {
    e.stopPropagation();
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-ctx]');
    const act = b?.dataset['ctx'];
    if (!b || !act) return;
    if (ctxTag) { onTagCtx(act); return; }
    const id = ctxApp;
    if (act === 'back') go('main');
    else if (act === 'open') { closeCtx(); launch(id); }
    else if (act === 'ws') void showWorkspaces();
    else if (act === 'tags' || act === 'details' || act === 'process') go(act);
    else if ((act === 'proc-stop' || act === 'proc-kill') && b.dataset['inst']) {
      const inst = b.dataset['inst'];
      for (const x of ctx.querySelectorAll<HTMLButtonElement>(`[data-inst="${CSS.escape(inst)}"]`)) x.disabled = true;
      void runProcessAction(inst, act === 'proc-stop' ? 'stop' : 'kill').then((err) => {
        if (!err) return;   // the running list refreshes from app:* events and re-renders this view
        const hint = ctx.querySelector<HTMLElement>('[data-proc-hint]');
        if (hint) { hint.textContent = `${act === 'proc-stop' ? 'Stop' : 'Kill'} failed: ${err}`; hint.hidden = false; }
        for (const x of ctx.querySelectorAll<HTMLButtonElement>(`[data-inst="${CSS.escape(inst)}"]`)) x.disabled = false;
      });
    }
    else if (act === 'ws-pick') { const ws = b.dataset['wsId']; closeCtx(); if (ws) launch(id, { workspaceId: ws }); }
    else if (act === 'new') { closeCtx(); launch(id, { newInstance: true }); }
    else if (act === 'clone') { closeCtx(true); void openAppWizard({ mode: 'clone', sourceAppId: id }); }
    else if (act === 'pin') { setPinned(id, !isPinned(id)); renderCtx(); ctx.querySelector<HTMLElement>('[data-ctx="pin"]')?.focus({ preventScroll: true }); }
    else if (act === 'tag-toggle') {
      const tag = b.dataset['tag']!;
      updateUserTags((s) => toggleTag(s, id, tag));
      renderCtx();
      renderApps();
      ctx.querySelector<HTMLElement>(`[data-tag="${CSS.escape(tag)}"]`)?.focus({ preventScroll: true });
    }
  });
  ctx.addEventListener('submit', (e) => {
    e.preventDefault();
    const input = ctx.querySelector<HTMLInputElement>('input[name="tag"]');
    if (!input) return;
    const name = cleanTagName(input.value);
    if (!name || isBuiltinTag(name)) { input.focus(); return; }
    if (ctxTag) {
      const other = existingUserTag(getUserTags(), name, ctxTag);
      if (other) { mergeInto = other; go('tag-merge'); return; } // ask first
      const from = ctxTag;
      if (activeTag === from) activeTag = name;
      ctxTag = name;
      updateUserTags((s) => renameTag(s, from, name));
      render();
      go('tag');
      return;
    }
    // An existing tag is reused whatever its capitalization.
    updateUserTags((s) => addTag(s, ctxApp, name));
    render();
    renderCtx();
    fitCtx();
    ctx.querySelector<HTMLInputElement>('input[name="tag"]')?.focus();
  });
  // Typing a tag name that exists already says so before anything happens:
  // renaming turns into a merge (asked again), "New tag" adds the existing one.
  ctx.addEventListener('input', (e) => {
    const input = e.target as HTMLInputElement;
    if (input.name !== 'tag') return;
    const form = input.closest<HTMLElement>('form');
    const btn = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
    const hint = ctx.querySelector<HTMLElement>('[data-tag-hint]');
    if (!form || !btn || !hint) return;
    const renaming = form.dataset['ctxForm'] === 'rename';
    const typed = cleanTagName(input.value);
    const builtin = typed !== '' && isBuiltinTag(typed);
    const other = builtin ? '' : existingUserTag(getUserTags(), typed, renaming ? ctxTag : '');
    hint.hidden = !other && !builtin;
    btn.disabled = builtin;
    if (builtin) hint.textContent = `"${typed}" is a built-in tag (an app category); pick another name.`;
    else if (renaming) {
      btn.textContent = other ? 'Merge…' : 'Save';
      if (other) hint.textContent = `"${other}" exists already: saving merges the two tags (you will be asked).`;
    } else {
      btn.textContent = other ? 'Use' : 'Add';
      if (other) hint.textContent = userTagsOf(ctxApp).includes(other) ? `"${other}" exists and this app has it already.` : `"${other}" exists already: Add gives this app that tag.`;
    }
    fitCtx();
  });
  ctx.addEventListener('keydown', (e) => {
    const inInput = (e.target as HTMLElement).tagName === 'INPUT';
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      const home: CtxView = ctxTag ? 'tag' : 'main';
      if (ctxView === 'tag-merge') go('tag-rename');
      else if (ctxView !== home) go(home);
      else closeCtx(true);
      return;
    }
    if (inInput) return;
    if (e.key === 'ArrowLeft' && ctxView !== (ctxTag ? 'tag' : 'main')) { e.preventDefault(); go(ctxTag ? 'tag' : 'main'); return; }
    if (e.key === 'ArrowRight') {
      const sub = (document.activeElement as HTMLElement | null)?.dataset['ctx'];
      if (sub === 'ws') { e.preventDefault(); void showWorkspaces(); }
      else if (sub === 'tags' || sub === 'details' || sub === 'process') { e.preventDefault(); go(sub); }
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const list = [...ctx.querySelectorAll<HTMLElement>('button:not(:disabled), input')];
    const i = list.indexOf(document.activeElement as HTMLElement);
    list[(i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]?.focus();
  });
  ctx.addEventListener('contextmenu', (e) => e.preventDefault());

  // ── Live updates ───────────────────────────────────────────────────
  onCatalog(() => { render(); if (!ctx.hidden) { renderCtx(); fitCtx(); } });
  onUserTags(() => { render(); if (!ctx.hidden && ctxView !== 'tag-rename' && ctxView !== 'tags') renderCtx(); });
  onDockPins(() => { if (!ctx.hidden && !ctxTag && ctxView === 'main') renderCtx(); });
  watchRunningApps((set) => {
    markRunning(grid, set);
    // An open menu follows: the Process entry comes and goes, the Process view
    // drops stopped instances (and goes back once none is left).
    if (ctx.hidden || ctxTag) return;
    if (ctxView === 'process') { if (runningInstances(ctxApp).length) { renderCtx(); fitCtx(); } else go('main'); }
    else if (ctxView === 'main') renderCtx();
  });
  render();

  return {
    filter(q: string) {
      if (search.value !== q) search.value = q;
      return renderApps().map((a) => ({ appId: a.id, name: a.name }));
    },
    reset() { closeCtx(); search.value = ''; render(); },
    ctxOpen: () => !ctx.hidden,
    closeCtx,
    tiles,
  };
}
