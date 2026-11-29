/**
 * The Process Manager panel's list: rendering (cards / list), search, view
 * mode, section filter pills, arrow navigation, row actions, "Show" peek and
 * the per-process inspector. Loaded with a dynamic import on the first open
 * (ProcessManager.astro): none of it runs while the panel has never been
 * opened, so the boot path only parses the toggle, its badge dot and the
 * commands. Everything here is the code that used to sit in that script.
 */
import { fuzzyScore } from '../../lib/fuzzyMatch.ts';
import { getAppsSnapshot } from '../../lib/appsSnapshot.ts';
import { mark } from '../../lib/bootTimeline.ts';

interface InstanceListItem {
  instanceId: string;
  appId: string;
  state: string;
  pid: number | null;
  port: number | null;
  /** True for AppManager warm-pool members; not shown in this panel. */
  inPool?: boolean;
  sandbox?: 'proot' | 'container';
  /** Sidecars attached to this instance (OS cache; details via /sidecars). */
  sidecarCount?: number;
}
interface ResourceUsage { memBytes: number | null; cpuPct: number | null }
interface SidecarDetail {
  id: string;
  service: string;
  backend: string;
  state: string;
  image?: string;
  usage: ResourceUsage | null;
}
interface InspectData {
  instance: { usage: ResourceUsage | null };
  sidecars: SidecarDetail[];
  totalMemBytes: number | null;
}
type InspectState =
  | { status: 'loading' }
  | { status: 'ok'; data: InspectData }
  | { status: 'error'; message: string };
interface ActivityListItem {
  activityId: string;
  parentInstanceId: string;
  appId: string;
  path: string;
  title?: string;
}
interface ManifestLite {
  id: string;
  name: string;
  activityMode: 'none' | 'multi';
  backgroundService: boolean;
  themeStrategy?: 'inherit' | 'themed' | 'override';
  /** 'activity' (default) or 'service' — services render under their own header. */
  componentType?: 'activity' | 'service';
  /** Single glyph/emoji shown when the app has no icon asset. */
  icon?: string;
}

export type FilterKey = 'apps' | 'services';

/** What the panel needs from the always-loaded part (ProcessManager.astro). */
export interface PanelHost {
  panel: HTMLElement;
  toggleBtn: HTMLButtonElement;
  closeBtn: HTMLButtonElement;
  /** Shared, mutable: the commands and the pills change the same object. */
  filters: Record<FilterKey, boolean>;
  saveFilters(): void;
  isOpen(): boolean;
}

export interface Panel {
  /** Re-read /api/apps; renders while open, else only the badge dot. */
  refreshList(opts?: { fresh?: boolean; retry?: boolean }): Promise<void>;
  /** The panel was just shown: clean search, fresh list, inspector poll, focus. */
  opened(): Promise<void>;
  /** The panel was just hidden. */
  closed(): void;
  /** The filters changed from outside (a command): pills + list. */
  filtersChanged(): void;
}

export function mountPanel(host: PanelHost): Panel {
  const { panel, toggleBtn, closeBtn, filters, saveFilters, isOpen } = host;

  const list        = document.getElementById('pm-list') as HTMLUListElement;
  const count       = document.getElementById('pm-count') as HTMLElement;
  const refresh     = document.getElementById('pm-refresh') as HTMLButtonElement;
  const searchInput = document.getElementById('pm-search-input') as HTMLInputElement | null;
  const searchClear = document.getElementById('pm-search-clear') as HTMLButtonElement | null;
  const viewBtns    = document.querySelectorAll<HTMLButtonElement>('.pm-view-btn');
  const filterBtns  = document.querySelectorAll<HTMLButtonElement>('.pm-filter-btn');
  // Lazy-getters: the panel HTML may not have been parsed yet at module
  // init time (Vite SSR + island hydration ordering), and a cached null
  // would persist forever. Re-query each refresh so a late-mounted node
  // is still found.
  const filterCount = {
    get apps()     { return document.getElementById('pm-filter-count-apps'); },
    get services() { return document.getElementById('pm-filter-count-services'); },
  };

  let manifests = new Map<string, ManifestLite>();

  // Cache the last fetched payload so toggling the view doesn't trigger a
  // fresh /api/apps fetch.
  let lastInstances:  InstanceListItem[] = [];
  let lastActivities: ActivityListItem[] = [];

  // ── Fuzzy filter (top-of-panel search) ─────────────────────
  // Scored matching via lib/fuzzyMatch (substring / word start / initials, no
  // scattered subsequences — "term" used to match "te-l-e-g-r-a-m"). Scores
  // rank the visible rows so the obvious hit is first. Reset on each open.
  let searchQuery = '';

  /** Total score for an instance, or null if some token matches nothing. */
  function searchScore(inst: InstanceListItem): number | null {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return 0;
    const m = manifests.get(inst.appId);
    const acts = lastActivities.filter(a => a.parentInstanceId === inst.instanceId);
    // Per-field weight: what the user sees on the card (the name) beats ids,
    // which beat a hit buried in an activity's title or path.
    const fields: Array<[string | undefined, number]> = [
      [m?.name, 10], [inst.appId, 0], [inst.instanceId, -5],
      ...acts.flatMap(a => [[a.title, -15], [a.path, -20], [a.activityId, -20]] as Array<[string | undefined, number]>),
    ];
    return fuzzyScore(query, fields);
  }

  /** Matching instances, best match first while searching (stable otherwise). */
  function applySearchFilter(list: InstanceListItem[]): InstanceListItem[] {
    if (!searchQuery.trim()) return list;
    return list
      .map(inst => ({ inst, sc: searchScore(inst) }))
      .filter((r): r is { inst: InstanceListItem; sc: number } => r.sc !== null)
      .sort((a, b) => b.sc - a.sc)
      .map(r => r.inst);
  }

  type ViewMode = 'cards' | 'list';
  const VIEW_STORAGE_KEY = 'aura.pm.viewMode';
  let viewMode: ViewMode = (() => {
    try {
      const saved = localStorage.getItem(VIEW_STORAGE_KEY);
      return saved === 'list' ? 'list' : 'cards';
    } catch { return 'cards'; }
  })();
  list.dataset['view'] = viewMode;
  viewBtns.forEach(b => {
    b.dataset['active'] = (b.dataset['view'] === viewMode) ? 'true' : 'false';
  });

  function setViewMode(mode: ViewMode) {
    if (mode === viewMode) return;
    viewMode = mode;
    list.dataset['view'] = mode;
    viewBtns.forEach(b => {
      b.dataset['active'] = (b.dataset['view'] === mode) ? 'true' : 'false';
    });
    try { localStorage.setItem(VIEW_STORAGE_KEY, mode); } catch {}
    render(lastInstances, lastActivities);
  }

  viewBtns.forEach(b => {
    b.addEventListener('click', () => setViewMode(b.dataset['view'] as ViewMode));
  });


  function applyFilterButtonState() {
    filterBtns.forEach(b => {
      const key = b.dataset['filter'] as FilterKey;
      b.dataset['active'] = filters[key] ? 'true' : 'false';
    });
  }
  applyFilterButtonState();
  filterBtns.forEach(b => {
    b.addEventListener('click', () => {
      const key = b.dataset['filter'] as FilterKey;
      filters[key] = !filters[key];
      applyFilterButtonState();
      saveFilters();
      render(lastInstances, lastActivities);
    });
  });

  // "Show" makes the panel briefly see-through so the revealed window is
  // visible behind it, then restores. Click-through during the fade.
  function flashTransparent(): void {
    panel.classList.add('pm-see-through');
    window.setTimeout(() => panel.classList.remove('pm-see-through'), 1500);
  }

  refresh.addEventListener('click', () => { void refreshList({ fresh: true }); });

  // Fuzzy search: filter live from the cached lists (no refetch).
  function applySearch(q: string): void {
    searchQuery = q;
    if (searchClear) searchClear.hidden = q.trim() === '';
    render(lastInstances, lastActivities);
  }
  searchInput?.addEventListener('input', () => applySearch(searchInput.value));
  searchInput?.addEventListener('keydown', (e) => {
    // Esc clears a non-empty query (and keeps the panel open); an empty query
    // lets Esc bubble to the panel-close handler.
    if (e.key === 'Escape' && searchInput.value !== '') {
      e.stopPropagation();
      searchInput.value = '';
      applySearch('');
    }
  });
  searchClear?.addEventListener('click', () => {
    if (searchInput) { searchInput.value = ''; searchInput.focus(); }
    applySearch('');
  });

  // ─── Row-aware arrow navigation ───────────────────────────────────────
  // The panel is a 2D grid of buttons: a header row (filter / view-toggle /
  // close), one row per process (its action buttons), an extra row per
  // activity (focus / close-activity), and a footer row (refresh).
  // ArrowUp/Down moves between rows preserving X position (closest centre),
  // ArrowLeft/Right walks the buttons within the focused row.
  function pmFocusables(): HTMLButtonElement[] {
    return Array.from(panel.querySelectorAll<HTMLButtonElement>('button'))
      .filter((b) => !b.disabled && b.offsetParent !== null)
      .filter((b) => !b.closest('[aria-hidden="true"]'));
  }
  type Cell = { btn: HTMLButtonElement; rect: DOMRect };
  type Row  = { y: number; cells: Cell[] };
  function pmGroupRows(buttons: HTMLButtonElement[]): Row[] {
    const cells: Cell[] = buttons.map((b) => ({ btn: b, rect: b.getBoundingClientRect() }));
    cells.sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);
    const rows: Row[] = [];
    for (const c of cells) {
      const last = rows[rows.length - 1];
      // Same row if vertical centres overlap within half the button height.
      const tol = Math.max(c.rect.height, last?.cells[0]?.rect.height ?? 0) * 0.6;
      const lastY = last ? last.cells[0]!.rect.top : -Infinity;
      if (last && Math.abs(lastY - c.rect.top) <= tol) last.cells.push(c);
      else rows.push({ y: c.rect.top, cells: [c] });
    }
    for (const r of rows) r.cells.sort((a, b) => a.rect.left - b.rect.left);
    return rows;
  }
  function pmClosestCol(currentRect: DOMRect, row: Row): HTMLButtonElement | null {
    const cx = currentRect.left + currentRect.width / 2;
    let best: HTMLButtonElement | null = null;
    let bestD = Infinity;
    for (const c of row.cells) {
      const ccx = c.rect.left + c.rect.width / 2;
      const d = Math.abs(cx - ccx);
      if (d < bestD) { bestD = d; best = c.btn; }
    }
    return best;
  }
  panel.addEventListener('keydown', (e) => {
    if (panel.getAttribute('aria-hidden') === 'true') return;
    const current = (e.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!current || !panel.contains(current)) return;
    if (!(e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight')) return;
    const rows = pmGroupRows(pmFocusables());
    let rowIdx = -1, colIdx = -1;
    for (let i = 0; i < rows.length; i++) {
      const j = rows[i]!.cells.findIndex((c) => c.btn === current);
      if (j >= 0) { rowIdx = i; colIdx = j; break; }
    }
    if (rowIdx < 0) return;
    let target: HTMLButtonElement | null = null;
    if (e.key === 'ArrowLeft')  target = rows[rowIdx]!.cells[colIdx - 1]?.btn ?? null;
    else if (e.key === 'ArrowRight') target = rows[rowIdx]!.cells[colIdx + 1]?.btn ?? null;
    else {
      const dir = e.key === 'ArrowUp' ? -1 : 1;
      const nextRow = rows[rowIdx + dir];
      if (nextRow) target = pmClosestCol(current.getBoundingClientRect(), nextRow);
    }
    if (target) {
      target.focus();
      target.scrollIntoView({ block: 'nearest' });
      e.preventDefault();
      e.stopPropagation();
    }
  });

  // The list is only rendered while the panel is open; closed, a refresh
  // just updates the toggle's badge dot and leaves the list for the next open.
  async function refreshList(opts: { fresh?: boolean; retry?: boolean } = {}) {
    try {
      const apps = await getAppsSnapshot({ fresh: opts.fresh ?? isOpen() }) as unknown as Array<{
        manifest: ManifestLite;
        instances: InstanceListItem[];
        activities: ActivityListItem[];
      }>;
      manifests = new Map(apps.map(a => [a.manifest.id, a.manifest]));
      // Filter out warm-pool members — they aren't user-owned and shouldn't
      // appear as processes in the manager. The /api/admin/reap-orphans
      // endpoint still surfaces them for diagnostics.
      lastInstances  = apps.flatMap(a => a.instances).filter(i => !i.inPool);
      lastActivities = apps.flatMap(a => a.activities);
      mark('procman:list', { apps: apps.length, instances: lastInstances.length, open: isOpen() });
      if (isOpen()) render(lastInstances, lastActivities);
      else toggleBtn.dataset['hasInstances'] = lastInstances.length > 0 ? 'true' : 'false';
    } catch (err) {
      console.error('[ProcessManager] refresh failed', err);
      // An open panel must not stay on its empty placeholder because one read
      // failed (e.g. while the shell restarts): try once more.
      if (isOpen() && !opts.retry) setTimeout(() => { void refreshList({ fresh: true, retry: true }); }, 1000);
    }
  }

  // Map verbose lifecycle states to a short 3-4 char chip label
  function stateLabel(state: string): string {
    switch (state) {
      case 'resumed':    return 'RUN';
      case 'paused':     return 'PSE';
      case 'pausing':    return 'PSE';
      case 'creating':   return 'BOOT';
      case 'created':    return 'BOOT';
      case 'starting':   return 'BOOT';
      case 'started':    return 'BOOT';
      case 'resuming':   return 'BOOT';
      case 'stopping':   return 'STOP';
      case 'stopped':    return 'STOP';
      case 'destroying': return 'TERM';
      case 'destroyed':  return 'OFF';
      case 'error':      return 'ERR';
      case 'crashed':    return 'ERR';
      default:           return state.toUpperCase().slice(0, 4);
    }
  }

  function escapeHtml(s: string): string {
    return s.replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    } as Record<string, string>)[c]!);
  }

  /** Dispatcher: updates header counters + the empty state, then delegates
   *  to the active view's renderer.
   */
  // Capture the keyboard-focused button BEFORE re-rendering the list so
  // we can restore focus to "the same thing or the next-closest thing"
  // after innerHTML is replaced. Without this, killing a process via
  // Enter on KILL drops focus to <body>, breaking the arrow-nav chain.
  type FocusSnap = {
    instanceId: string | null;
    activityId: string | null;
    action:     string | null;
    rowIndex:   number;       // position of the row in the rendered list
  };
  function snapshotFocus(): FocusSnap | null {
    const active = document.activeElement as HTMLElement | null;
    if (!active || !panel.contains(active)) return null;
    const btn = active.closest<HTMLButtonElement>('button');
    if (!btn) return null;
    const action  = btn.dataset['action'] ?? null;
    // Possible row classes:
    //   .pm-card                 — card-view instance row
    //   .pm-listrow              — list-view instance row (may also have
    //                              .pm-listrow-act = an activity row)
    //   .pm-activity             — card-view activity sub-row (nested
    //                              under its parent .pm-card)
    const row = btn.closest<HTMLElement>('.pm-card, .pm-listrow, .pm-activity');
    const isActivity = !!row && (
      row.classList.contains('pm-activity') ||
      row.classList.contains('pm-listrow-act') ||
      row.hasAttribute('data-activity-id')
    );
    const actId = isActivity ? (row!.dataset['activityId'] ?? null) : null;
    // Instance id: direct attr on the row, OR ancestor with one (activity
    // sub-row nested under a card), OR `data-parent-id` (list-view
    // activity rows are flat siblings, not nested).
    const instId =
      row?.dataset['instanceId'] ??
      row?.closest<HTMLElement>('[data-instance-id]')?.dataset['instanceId'] ??
      row?.dataset['parentId'] ??
      null;
    // Index among all the panel's process rows (cards + listrows) so we
    // can fall back to the "same slot" when the original row is gone.
    const allRows = Array.from(panel.querySelectorAll<HTMLElement>('.pm-card, .pm-listrow'));
    const idxRow  = row?.closest<HTMLElement>('.pm-card, .pm-listrow') ?? null;
    const rowIndex = idxRow ? allRows.indexOf(idxRow) : -1;
    return { instanceId: instId, activityId: actId, action, rowIndex };
  }
  function restoreFocus(snap: FocusSnap | null): void {
    if (!snap) return;
    if (panel.getAttribute('aria-hidden') === 'true') return;
    // 1) Same activity + same action.
    if (snap.activityId && snap.action) {
      const t = panel.querySelector<HTMLButtonElement>(
        `[data-activity-id="${cssEsc(snap.activityId)}"] [data-action="${cssEsc(snap.action)}"]`,
      );
      if (t) { t.focus(); return; }
    }
    // 2) Same instance + same action.
    if (snap.instanceId && snap.action) {
      const t = panel.querySelector<HTMLButtonElement>(
        `[data-instance-id="${cssEsc(snap.instanceId)}"] [data-action="${cssEsc(snap.action)}"]`,
      );
      if (t) { t.focus(); return; }
    }
    // 3) Same instance, any action (prefer focus → first available).
    if (snap.instanceId) {
      const t = panel.querySelector<HTMLButtonElement>(
        `[data-instance-id="${cssEsc(snap.instanceId)}"] [data-action]`,
      );
      if (t) { t.focus(); return; }
    }
    // 4) Slot fallback: take the row at the same index in the new list
    //    (or the last row if there are fewer rows now). Restores the
    //    "killed row gone, focus the row that took its place" feel.
    const allRows = Array.from(panel.querySelectorAll<HTMLElement>('.pm-card, .pm-listrow'));
    if (allRows.length > 0) {
      const target = allRows[Math.min(snap.rowIndex, allRows.length - 1)] ?? allRows[0]!;
      const action = target.querySelector<HTMLButtonElement>(
        `[data-action="${cssEsc(snap.action ?? 'focus')}"]`,
      ) ?? target.querySelector<HTMLButtonElement>('[data-action="focus"]')
        ?? target.querySelector<HTMLButtonElement>('button');
      if (action) { action.focus(); return; }
    }
    // 5) Nothing left in the list — focus the close button so arrow nav
    //    still has somewhere to live.
    closeBtn?.focus();
  }
  function cssEsc(s: string): string {
    return (window as any).CSS?.escape ? CSS.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  function render(instances: InstanceListItem[], activities: ActivityListItem[]) {
    pruneInspect(instances);
    const snap = snapshotFocus();
    const totalInst = instances.length;
    const totalAct  = activities.length;

    // Split into apps + services so the panel can group them under separate
    // headers. Services are headless background processes — they don't take
    // a `+ ACTIVITY` action, and visually distinguishing them keeps the user
    // from thinking they're stuck in an unusable BOOT state.
    const isService = (i: InstanceListItem) => manifests.get(i.appId)?.componentType === 'service';
    const appInstancesAll     = instances.filter(i => !isService(i));
    const serviceInstancesAll = instances.filter(isService);
    // Fuzzy search narrows and ranks what's shown; the APPS/SVC pill counts below stay
    // on the full on-disk sets so you still see how many exist while filtering.
    const appInstances     = applySearchFilter(appInstancesAll);
    const serviceInstances = applySearchFilter(serviceInstancesAll);

    // Pill counts: always reflect totals on disk, not what's currently
    // rendered, so the user sees `SVC 2` even when SVC is toggled off.
    // Defensive null-check: the script runs once at module init and caches
    // these elements, but in some startup orderings (or after a Vite HMR
    // re-import where the panel hasn't re-rendered yet) the cached nodes
    // can be null. Without the guard, `refresh()` throws and the whole
    // ProcessManager is wedged.
    if (filterCount.apps)     filterCount.apps.textContent     = String(appInstancesAll.length);
    if (filterCount.services) filterCount.services.textContent = String(serviceInstancesAll.length);

    // Footer + toggle-button dot use the *visible* set so a hidden section's
    // running services don't make the badge pulse.
    const visibleApps     = filters.apps     ? appInstances     : [];
    const visibleServices = filters.services ? serviceInstances : [];
    const visibleCount    = visibleApps.length + visibleServices.length;
    count.textContent = `${visibleCount} INST · ${totalAct} ACT`;
    toggleBtn.dataset['hasInstances'] = totalInst > 0 ? 'true' : 'false';

    if (visibleCount === 0) {
      const allHidden = totalInst > 0 && !filters.apps && !filters.services;
      const searching = searchQuery.trim() !== '';
      const emptyText = searching ? 'NO MATCHES' : allHidden ? 'ALL SECTIONS HIDDEN' : 'NO ACTIVE PROCESSES';
      const emptyHint = searching ? '// ADJUST FILTER' : allHidden ? '// ENABLE APPS OR SVC ABOVE' : '// LAUNCH AN APP TO BEGIN';
      list.innerHTML = `
        <li class="pm-empty">
          <div class="pm-empty-icon"><svg class="aura-icon" aria-hidden="true"><use href="/api/os/icons.svg#lucide-circle"/></svg></div>
          <div class="pm-empty-text">${emptyText}</div>
          <div class="pm-empty-hint">${emptyHint}</div>
        </li>`;
      restoreFocus(snap);
      return;
    }

    const actByInstance = new Map<string, ActivityListItem[]>();
    for (const a of activities) {
      const arr = actByInstance.get(a.parentInstanceId) ?? [];
      arr.push(a);
      actByInstance.set(a.parentInstanceId, arr);
    }

    if (viewMode === 'list') renderList(visibleApps, visibleServices, actByInstance);
    else                     renderCards(visibleApps, visibleServices, actByInstance);
    restoreFocus(snap);
  }

  function renderSectionHeader(label: string, count: number): string {
    return `<li class="pm-section-head"><span>${label}</span><span class="pm-section-count">${count}</span></li>`;
  }

  function renderCards(appInstances: InstanceListItem[], serviceInstances: InstanceListItem[], actByInstance: Map<string, ActivityListItem[]>) {
    const cardForInstance = (inst: InstanceListItem) => {
      const manifest = manifests.get(inst.appId);
      const name = manifest?.name ?? inst.appId;
      const supportsActivities = manifest?.activityMode === 'multi';
      const isBg = manifest?.backgroundService === true;
      const acts = actByInstance.get(inst.instanceId) ?? [];
      const initial = (manifest?.icon ?? name.charAt(0)).toUpperCase();
      const initialLen = initial.length;

      const activitiesBlock = acts.length === 0 ? '' : `
        <div class="pm-activities">
          <div class="pm-activities-head">ACTIVITIES · ${acts.length}</div>
          <ul class="pm-activity-list">
            ${acts.map(act => {
              const label = act.title ?? `↳ ${act.activityId.split('#').pop()}`;
              const sub = `${escapeHtml(act.activityId)}${act.path && act.path !== '/' ? ` · ${escapeHtml(act.path)}` : ''}`;
              return `
                <li class="pm-activity" data-activity-id="${escapeHtml(act.activityId)}" data-parent-id="${escapeHtml(inst.instanceId)}">
                  <div class="pm-activity-info">
                    <div class="pm-activity-title">${escapeHtml(label)}</div>
                    <div class="pm-activity-id">${sub}</div>
                  </div>
                  <div class="pm-activity-actions">
                    <button class="pm-action-btn pm-icon-btn" data-action="focus-activity" title="Show this activity"><svg class="aura-icon" aria-hidden="true"><use href="/api/os/icons.svg#lucide-circle-dot"/></svg></button>
                    <button class="pm-action-btn pm-icon-btn" data-action="close-activity" data-variant="warn" title="Close this activity"><svg class="aura-icon" aria-hidden="true"><use href="/api/os/icons.svg#lucide-x"/></svg></button>
                  </div>
                </li>`;
            }).join('')}
          </ul>
        </div>`;

      const metaParts: string[] = [
        `<span data-label="ID">${escapeHtml(inst.instanceId)}</span>`,
      ];
      if (inst.pid !== null)  metaParts.push(`<span data-label="PID">${inst.pid}</span>`);
      if (inst.port !== null) metaParts.push(`<span data-label="PORT">${inst.port}</span>`);

      return `
        <li class="pm-card" data-instance-id="${escapeHtml(inst.instanceId)}">
          <div class="pm-card-head">
            <div class="pm-card-initial" data-len="${initialLen}">${escapeHtml(initial)}</div>
            <div class="pm-card-title">
              <div class="pm-card-name">
                <span>${escapeHtml(name)}</span>
                ${isBg ? '<span class="pm-bg-badge" title="Background service">BG</span>' : ''}
                ${sidecarChip(inst)}
              </div>
              <div class="pm-card-meta">${metaParts.join('')}</div>
            </div>
            <div class="pm-state-chip" data-state="${escapeHtml(inst.state)}" title="${escapeHtml(inst.state)}">
              <span class="pm-state-dot"></span>
              <span>${stateLabel(inst.state)}</span>
            </div>
          </div>
          ${activitiesBlock}
          ${inspectBlock(inst)}
          <div class="pm-card-actions">
            <button class="pm-action-btn" data-action="focus" title="Show — jump to its workspace and highlight it"><svg class="aura-icon" aria-hidden="true"><use href="/api/os/icons.svg#lucide-circle-dot"/></svg> Show</button>
            ${supportsActivities ? '<button class="pm-action-btn" data-action="new-activity" title="Open a new activity on this instance"><span class="pm-plus">+</span> ACTIVITY</button>' : ''}
            ${inspectButton(inst, false)}
            <span class="pm-action-btn-spacer"></span>
            <button class="pm-action-btn" data-action="app-close" data-variant="warn" title="Standard close — runs full lifecycle: onPause → onStop → onDestroy → SIGTERM"><svg class="aura-icon" aria-hidden="true"><use href="/api/os/icons.svg#lucide-square"/></svg> STOP</button>
            <button class="pm-action-btn" data-action="task-kill" data-variant="danger" title="Force kill — immediate SIGKILL, no lifecycle hooks (only if app hangs)"><svg class="aura-icon" aria-hidden="true"><use href="/api/os/icons.svg#lucide-circle-x"/></svg> KILL</button>
          </div>
        </li>`;
    };
    const sections: string[] = [];
    if (appInstances.length > 0) {
      sections.push(renderSectionHeader('APPS', appInstances.length));
      sections.push(appInstances.map(cardForInstance).join(''));
    }
    if (serviceInstances.length > 0) {
      sections.push(renderSectionHeader('SERVICES', serviceInstances.length));
      sections.push(serviceInstances.map(cardForInstance).join(''));
    }
    list.innerHTML = sections.join('');
  }

  /** Dense, ps-like list view: one row per instance, indented activity rows
   *  beneath their parent. Action labels collapse to icon-only buttons.
   */
  function renderList(appInstances: InstanceListItem[], serviceInstances: InstanceListItem[], actByInstance: Map<string, ActivityListItem[]>) {
    const rowForInstance = (inst: InstanceListItem) => {
      const manifest = manifests.get(inst.appId);
      const name = manifest?.name ?? inst.appId;
      const supportsActivities = manifest?.activityMode === 'multi';
      const isBg = manifest?.backgroundService === true;
      const acts = actByInstance.get(inst.instanceId) ?? [];

      const metaParts: string[] = [`<span>${escapeHtml(inst.instanceId)}</span>`];
      if (inst.pid  !== null) metaParts.push(`<span>PID ${inst.pid}</span>`);
      if (inst.port !== null) metaParts.push(`<span>:${inst.port}</span>`);

      const instRow = `
        <li class="pm-listrow" data-instance-id="${escapeHtml(inst.instanceId)}" data-state="${escapeHtml(inst.state)}">
          <span class="pm-listrow-dot" title="${escapeHtml(inst.state)}"></span>
          <div class="pm-listrow-info">
            <div class="pm-listrow-line1">
              <span>${escapeHtml(name)}</span>
              ${isBg ? '<span class="pm-bg-badge" title="Background service">BG</span>' : ''}
              ${sidecarChip(inst)}
              <span class="pm-listrow-state-label">${stateLabel(inst.state)}</span>
            </div>
            <div class="pm-listrow-line2">${metaParts.join('')}</div>
          </div>
          <div class="pm-listrow-actions">
            <button class="pm-action-btn pm-icon-btn" data-action="focus"        title="Show"><svg class="aura-icon" aria-hidden="true"><use href="/api/os/icons.svg#lucide-circle-dot"/></svg></button>
            ${supportsActivities ? '<button class="pm-action-btn pm-icon-btn" data-action="new-activity" title="+ Activity"><span class="pm-plus">+</span></button>' : ''}
            ${inspectButton(inst, true)}
            <button class="pm-action-btn pm-icon-btn" data-action="app-close"   data-variant="warn"   title="Stop (graceful)"><svg class="aura-icon" aria-hidden="true"><use href="/api/os/icons.svg#lucide-square"/></svg></button>
            <button class="pm-action-btn pm-icon-btn" data-action="task-kill"   data-variant="danger" title="Kill (SIGKILL)"><svg class="aura-icon" aria-hidden="true"><use href="/api/os/icons.svg#lucide-circle-x"/></svg></button>
          </div>
        </li>`;

      const actRows = acts.map(act => {
        const label = act.title ?? act.activityId.split('#').pop() ?? act.activityId;
        const sub = `${escapeHtml(act.activityId)}${act.path && act.path !== '/' ? ` · ${escapeHtml(act.path)}` : ''}`;
        return `
          <li class="pm-listrow pm-listrow-act" data-activity-id="${escapeHtml(act.activityId)}" data-parent-id="${escapeHtml(inst.instanceId)}">
            <span class="pm-listrow-arrow"><svg class="aura-icon" aria-hidden="true"><use href="/api/os/icons.svg#lucide-corner-down-right"/></svg></span>
            <div class="pm-listrow-info">
              <div class="pm-listrow-line1">${escapeHtml(label)}</div>
              <div class="pm-listrow-line2">${sub}</div>
            </div>
            <div class="pm-listrow-actions">
              <button class="pm-action-btn pm-icon-btn" data-action="focus-activity" title="Show"><svg class="aura-icon" aria-hidden="true"><use href="/api/os/icons.svg#lucide-circle-dot"/></svg></button>
              <button class="pm-action-btn pm-icon-btn" data-action="close-activity" data-variant="warn" title="Close"><svg class="aura-icon" aria-hidden="true"><use href="/api/os/icons.svg#lucide-x"/></svg></button>
            </div>
          </li>`;
      }).join('');

      // The inspect block is its own row so it spans the full width under the
      // process line; it keeps data-instance-id so its buttons (retry) route
      // through the same delegated handler.
      const inspectRow = expanded.has(inst.instanceId)
        ? `<li class="pm-listrow-inspect" data-instance-id="${escapeHtml(inst.instanceId)}">${inspectBlock(inst)}</li>`
        : '';
      return instRow + inspectRow + actRows;
    };
    const sections: string[] = [];
    if (appInstances.length > 0) {
      sections.push(renderSectionHeader('APPS', appInstances.length));
      sections.push(appInstances.map(rowForInstance).join(''));
    }
    if (serviceInstances.length > 0) {
      sections.push(renderSectionHeader('SERVICES', serviceInstances.length));
      sections.push(serviceInstances.map(rowForInstance).join(''));
    }
    list.innerHTML = sections.join('');
  }

  // ─── Inspect: sidecars + resource usage per process ───────────────────
  // A sidecar is an OS abstraction (container today, maybe a VM later), so
  // the UI only speaks service / kind / state / usage — never docker terms.
  // Rows show a cheap count from /api/apps; the detail (which queries live
  // usage on the backend) is fetched only for expanded rows, and polled only
  // while the panel is open. Expanded ids + last data survive re-renders so
  // an app:* refresh never collapses or blanks an open inspector.
  const INSPECT_POLL_MS = 5_000;
  const expanded     = new Set<string>();
  const inspectState = new Map<string, InspectState>();
  const inspectInFlight = new Set<string>();
  let inspectTimer: ReturnType<typeof setInterval> | null = null;

  function inspectDomId(instanceId: string): string {
    return 'pm-inspect-' + instanceId.replace(/[^a-zA-Z0-9_-]/g, '_');
  }

  function sidecarChip(inst: InstanceListItem): string {
    const n = inst.sidecarCount ?? 0;
    if (n === 0) return '';
    return `<span class="pm-sidecar-chip" title="${n} sidecar${n === 1 ? '' : 's'} running next to this process">⧉ ${n}</span>`;
  }

  function inspectButton(inst: InstanceListItem, compact: boolean): string {
    const open = expanded.has(inst.instanceId);
    const attrs = `data-action="inspect" aria-expanded="${open}" aria-controls="${inspectDomId(inst.instanceId)}" title="Inspect sidecars and resource usage"`;
    return compact
      ? `<button class="pm-action-btn pm-icon-btn" ${attrs}><span class="pm-inspect-chev"><svg class="aura-icon" aria-hidden="true"><use href="/api/os/icons.svg#lucide-chevron-right"/></svg></span></button>`
      : `<button class="pm-action-btn" ${attrs}><span class="pm-inspect-chev"><svg class="aura-icon" aria-hidden="true"><use href="/api/os/icons.svg#lucide-chevron-right"/></svg></span>&nbsp;INSPECT</button>`;
  }

  function formatBytes(bytes: number | null | undefined): string {
    if (bytes == null) return '—';
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
    if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
    return `${Math.round(bytes / 1024)} KB`;
  }
  function formatCpu(pct: number | null | undefined): string {
    return pct == null ? '—' : `${pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`;
  }

  function inspectRow(name: string, sub: string, kind: string, state: string, stateText: string, usage: ResourceUsage | null): string {
    return `
      <tr>
        <td title="${escapeHtml(sub)}"><div class="pm-inspect-name">${escapeHtml(name)}</div>${sub ? `<div class="pm-inspect-sub">${escapeHtml(sub)}</div>` : ''}</td>
        <td class="pm-inspect-kind">${escapeHtml(kind)}</td>
        <td class="pm-inspect-state" data-state="${escapeHtml(state)}">${escapeHtml(stateText)}</td>
        <td class="pm-inspect-num">${formatBytes(usage?.memBytes)}</td>
        <td class="pm-inspect-num">${formatCpu(usage?.cpuPct)}</td>
      </tr>`;
  }

  function inspectBlock(inst: InstanceListItem): string {
    if (!expanded.has(inst.instanceId)) return '';
    const st = inspectState.get(inst.instanceId) ?? { status: 'loading' as const };
    let body: string;
    if (st.status === 'loading') {
      body = '<div class="pm-inspect-status" data-kind="loading">READING USAGE…</div>';
    } else if (st.status === 'error') {
      body = `<div class="pm-inspect-status" data-kind="error">
          <span>${escapeHtml(st.message)}</span>
          <button class="pm-action-btn" data-action="inspect-retry">RETRY</button>
        </div>`;
    } else {
      const { data } = st;
      const instState = inst.state === 'resumed' ? 'running'
        : inst.state === 'error' || inst.state === 'crashed' ? 'error' : 'starting';
      const rows = [
        inspectRow('app', inst.instanceId, inst.sandbox ?? '—', instState, stateLabel(inst.state).toLowerCase(), data.instance.usage),
        ...data.sidecars.map((s) => inspectRow(s.service, s.image ?? s.id, s.backend, s.state, s.state, s.usage)),
      ].join('');
      const note = data.instance.usage == null
        ? `<div class="pm-inspect-note">Usage for ${escapeHtml(inst.sandbox ?? 'this')} sandboxes is not measured.</div>`
        : '';
      body = `
        <table class="pm-inspect-table">
          <thead><tr><th>SERVICE</th><th class="pm-inspect-kind">KIND</th><th class="pm-inspect-state">STATE</th><th class="pm-inspect-num">RAM</th><th class="pm-inspect-num">CPU</th></tr></thead>
          <tbody>${rows}</tbody>
          <tfoot><tr><td colspan="3">TOTAL</td><td class="pm-inspect-num">${formatBytes(data.totalMemBytes)}</td><td class="pm-inspect-num"></td></tr></tfoot>
        </table>${note}`;
    }
    const n = inst.sidecarCount ?? 0;
    return `
      <div class="pm-inspect" id="${inspectDomId(inst.instanceId)}" data-inspect-for="${escapeHtml(inst.instanceId)}">
        <div class="pm-inspect-head">INSPECT · ${n} SIDECAR${n === 1 ? '' : 'S'}</div>
        ${body}
      </div>`;
  }

  /** Swap one open inspector in place (poll tick) without a full list render. */
  function patchInspect(instanceId: string): void {
    const el = list.querySelector<HTMLElement>(`[data-inspect-for="${cssEsc(instanceId)}"]`);
    const inst = lastInstances.find((i) => i.instanceId === instanceId);
    if (!el || !inst) return;
    const snap = snapshotFocus();
    el.outerHTML = inspectBlock(inst);
    restoreFocus(snap);
  }

  async function loadInspect(instanceId: string, showLoading = false): Promise<void> {
    if (inspectInFlight.has(instanceId)) return;
    inspectInFlight.add(instanceId);
    if (showLoading) { inspectState.set(instanceId, { status: 'loading' }); patchInspect(instanceId); }
    try {
      const res = await fetch(`/api/instances/${encodeURIComponent(instanceId)}/sidecars`);
      const body = await res.json().catch(() => null) as (InspectData & { error?: string }) | null;
      if (!res.ok || !body) {
        inspectState.set(instanceId, { status: 'error', message: body?.error ?? `Inspect failed (HTTP ${res.status})` });
      } else {
        inspectState.set(instanceId, { status: 'ok', data: body });
      }
    } catch (err) {
      inspectState.set(instanceId, { status: 'error', message: `Inspect failed: ${(err as Error).message}` });
    } finally {
      inspectInFlight.delete(instanceId);
    }
    if (expanded.has(instanceId)) patchInspect(instanceId);
  }

  function toggleInspect(instanceId: string): void {
    if (expanded.has(instanceId)) {
      expanded.delete(instanceId);
      inspectState.delete(instanceId);
    } else {
      expanded.add(instanceId);
      inspectState.set(instanceId, { status: 'loading' });
      void loadInspect(instanceId);
    }
    render(lastInstances, lastActivities);
    syncInspectPoll();
  }

  /** Forget inspectors for processes that are gone; refetch when the sidecar set changed. */
  function pruneInspect(instances: InstanceListItem[]): void {
    const byId = new Map(instances.map((i) => [i.instanceId, i]));
    for (const id of Array.from(expanded)) {
      const inst = byId.get(id);
      if (!inst) { expanded.delete(id); inspectState.delete(id); continue; }
      const st = inspectState.get(id);
      if (st?.status === 'ok' && st.data.sidecars.length !== (inst.sidecarCount ?? 0)) void loadInspect(id);
    }
    syncInspectPoll();
  }

  function syncInspectPoll(): void {
    const want = isOpen() && expanded.size > 0;
    if (want && !inspectTimer) {
      // A hidden tab skips the tick: nobody reads the numbers, and the
      // backend measures live usage per call.
      inspectTimer = setInterval(() => {
        if (document.hidden) return;
        for (const id of expanded) void loadInspect(id);
      }, INSPECT_POLL_MS);
    } else if (!want && inspectTimer) {
      clearInterval(inspectTimer);
      inspectTimer = null;
    }
  }

  list.addEventListener('click', async (e) => {
    const btn = (e.target as HTMLElement).closest('[data-action]') as HTMLButtonElement | null;
    if (!btn) return;
    const action = btn.dataset['action']!;
    // "Show" (focus / focus-activity) is driven by pointer hold/tap below.
    if (action === 'focus' || action === 'focus-activity') return;
    // Inspect is a pure view toggle — no request to guard, and disabling the
    // button would drop keyboard focus across the re-render.
    if (action === 'inspect' || action === 'inspect-retry') {
      const instanceId = btn.closest<HTMLElement>('[data-instance-id]')?.dataset['instanceId'];
      if (!instanceId) return;
      if (action === 'inspect') toggleInspect(instanceId);
      else void loadInspect(instanceId, true);
      return;
    }
    btn.disabled = true;
    try {
      // Activity-level actions: row carries data-activity-id
      const actRow = btn.closest('[data-activity-id]') as HTMLElement | null;
      if (actRow) {
        const activityId       = actRow.dataset['activityId']!;
        const parentInstanceId = actRow.dataset['parentId']!;
        if (action === 'focus-activity') {
          (window as any).auraRevealInstance?.(parentInstanceId, activityId);
          flashTransparent();
        } else if (action === 'close-activity') {
          await fetch(`/api/activities/${encodeURIComponent(activityId)}/close`, { method: 'POST' });
          (window as any).auraRemoveViewByActivity?.(activityId);
          await refreshList();
        }
        return;
      }

      // Instance-level actions: row carries data-instance-id
      const row = btn.closest('[data-instance-id]') as HTMLElement | null;
      if (!row) return;
      const instanceId = row.dataset['instanceId']!;
      if (action === 'focus') {
        (window as any).auraRevealInstance?.(instanceId);
        flashTransparent();
      } else if (action === 'new-activity') {
        await (window as any).auraOpenActivityOnInstance?.(instanceId);
        await refreshList();
      } else if (action === 'app-close') {
        await fetch(`/api/instances/${encodeURIComponent(instanceId)}/stop`, { method: 'POST' });
        (window as any).auraRemoveViewsByInstance?.(instanceId);
        await refreshList();
      } else if (action === 'task-kill') {
        await fetch(`/api/instances/${encodeURIComponent(instanceId)}/kill`, { method: 'POST' });
        (window as any).auraRemoveViewsByInstance?.(instanceId);
        await refreshList();
      }
    } finally {
      btn.disabled = false;
    }
  });

  // ── "Show" tap-vs-hold ─────────────────────────────────────────────────
  // Tap = jump to the window's workspace and STAY (highlight lingers ~1.5s).
  // Press-and-hold = peek while held, then jump back on release.
  // The release is caught via a full-window overlay + a window listener: a bare
  // window listener misses a mouseup that lands on an app iframe (the iframe
  // swallows it), which previously left the peek stuck.
  let peekHeld = false;
  let peekDownTs = 0;
  const PEEK_TAP_MS = 250;
  function endPeek() {
    if (!peekHeld) return;
    peekHeld = false;
    const commit = (Date.now() - peekDownTs) < PEEK_TAP_MS;   // tap = stay, hold = revert
    (window as any).auraPeekEnd?.(commit);
    if (commit) window.setTimeout(() => panel.classList.remove('pm-see-through'), 1500);
    else panel.classList.remove('pm-see-through');
  }
  function noWindowFeedback(btn: HTMLElement) {
    btn.classList.remove('pm-noshow'); void btn.offsetWidth; // restart the flash
    btn.classList.add('pm-noshow');
    window.setTimeout(() => btn.classList.remove('pm-noshow'), 900);
  }
  list.addEventListener('pointerdown', (e) => {
    const btn = (e.target as HTMLElement).closest('[data-action="focus"], [data-action="focus-activity"]') as HTMLElement | null;
    if (!btn) return;
    e.preventDefault();
    const actRow  = btn.closest('[data-activity-id]') as HTMLElement | null;
    const instRow = btn.closest('[data-instance-id]') as HTMLElement | null;
    const activityId = actRow?.dataset['activityId'];
    const instanceId = actRow ? actRow.dataset['parentId'] : instRow?.dataset['instanceId'];
    if (!instanceId) return;
    // No live window for this process/activity → in-panel feedback, no peek.
    if (!(window as any).auraHasWindow?.(instanceId, activityId)) { noWindowFeedback(btn); return; }
    peekHeld = true;
    peekDownTs = Date.now();
    (window as any).auraPeekStart?.(instanceId, activityId);
    panel.classList.add('pm-see-through');
    // Transparent capture overlay so the release is never swallowed by an iframe.
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483646;cursor:pointer;background:transparent;';
    document.body.appendChild(overlay);
    let ended = false;
    const done = () => {
      if (ended) return; ended = true;
      window.removeEventListener('pointerup', done);
      window.removeEventListener('pointercancel', done);
      overlay.remove();
      endPeek();
    };
    window.addEventListener('pointerup', done);
    window.addEventListener('pointercancel', done);
  });

  return {
    refreshList,
    async opened() {
      // Start each open with a clean filter so a stale query never hides rows.
      searchQuery = '';
      if (searchInput) searchInput.value = '';
      if (searchClear) searchClear.hidden = true;
      await refreshList({ fresh: true });
      syncInspectPoll();
      // Land focus on the search box for type-to-find. The panel's arrow-nav
      // tracks only <button>s and its handler early-returns on non-button
      // targets, so a focused text input doesn't disturb arrow navigation.
      if (searchInput) searchInput.focus({ preventScroll: true });
      else {
        const firstAction = panel.querySelector<HTMLButtonElement>('.pm-card [data-action="focus"], .pm-listrow [data-action="focus"]');
        if (firstAction) firstAction.focus({ preventScroll: true });
        else closeBtn.focus({ preventScroll: true });
      }
    },
    closed() { syncInspectPoll(); },
    filtersChanged() {
      applyFilterButtonState();
      render(lastInstances, lastActivities);
    },
  };
}
