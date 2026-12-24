/**
 * The presentation arbiter: one registry of what the shell presents over the
 * desktop, and the rules between those surfaces (owner, 2026-12-23: every
 * dialog that comes from the shell goes through one generic mechanism; the
 * designs stay as they are).
 *
 * Each surface has a class, highest first:
 *   - `lock`: the lock screen (LockScreenOverlay.astro);
 *   - `security`: the owner dialog (approvals, password, policy, secrets,
 *     grants: lib/approvals/ownerDialog.ts);
 *   (both are watched in the page rather than registered, see WATCHED);
 *   - `system`: system modals, last window, terminal share, About, Viewport;
 *   - `app`: notification dialogues and, later, app overlays.
 *
 * The rules:
 *   - `lock` pauses everything else;
 *   - an active surface of a higher class pauses every `app` surface (an
 *     overlay hides and goes inert while a dialog is up);
 *   - nothing below `security` takes the focus while a security surface is
 *     open;
 *   - a surface waits (`isBlocked`) while a higher class is active, and an
 *     `exclusive` one also while another exclusive surface of its own class
 *     is: one shell dialog of a class at a time, queued by class.
 *
 * Registering is not showing: a surface registers once (or per mount) and
 * says when it is active. Paused is what the rules make of it; a surface with
 * `onPause` hears about its own changes. Module state, no global: only the
 * shell's own modules reach it. Web Shell sector: no server imports.
 */

export type SurfaceClass = 'lock' | 'security' | 'system' | 'app';

const RANK: Record<SurfaceClass, number> = { app: 0, system: 1, security: 2, lock: 3 };

export interface SurfaceSpec {
  /** Unique while registered: `owner-dialog`, `last-window`, later `overlay:<appId>:<id>`. */
  id: string;
  cls: SurfaceClass;
  /** Its element, for focus and occlusion questions (looked up when asked). */
  element?: () => Element | null;
  /** Covers the whole screen when active (a modal dialog, its backdrop). Else only its element's box. */
  modal?: boolean;
  /** One at a time per class: waits while another exclusive surface of its class is active. */
  exclusive?: boolean;
  /** Only the owner answers it (D17): counts as an open shell dialog (lib/shellDialog.ts). Default: `security`. */
  ownerOnly?: boolean;
  /** The name a covered native surface hears (lib/nativeSurface.ts `occludedBy`). Default: the id. */
  label?: string;
  /** The surface's own paused state changed (it hides and goes inert while paused). */
  onPause?: (paused: boolean) => void;
  /** Free-form facts for later consumers (the overlay layer's app id, for instance). */
  meta?: Readonly<Record<string, unknown>>;
}

export interface Surface {
  readonly id: string;
  readonly cls: SurfaceClass;
  readonly active: boolean;
  readonly paused: boolean;
  readonly spec: Readonly<SurfaceSpec>;
}

export interface SurfaceHandle extends Surface {
  /** Shown (true) or hidden (false). Idempotent. */
  setActive(on: boolean): void;
  /** May this surface take the focus now? */
  mayTakeFocus(): boolean;
  /** Must it wait now (a higher class is up, or another exclusive one of its class)? */
  blocked(): boolean;
  unregister(): void;
}

interface Entry { spec: SurfaceSpec; active: boolean; paused: boolean; seq: number }

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let seq = 0;

// ── surfaces the arbiter watches itself ───────────────────────────────────

/**
 * Two surfaces register by being in the page: the lock screen, whose script
 * has no import by design, and the owner dialog, which must count from the
 * first moment whatever order the modules load in (a system modal mounted
 * before ownerDialog.ts ran still yields to it). Their state is read live
 * from the DOM; an attribute observer and the dialog's `close` event report
 * their changes.
 */
interface Watched {
  spec: SurfaceSpec;
  elementId: string;
  isActive: (el: Element) => boolean;
  attrs: string[];
}
const WATCHED: readonly Watched[] = [
  {
    // The same test as notifications/placement.ts `isLocked`.
    spec: { id: 'lockscreen', cls: 'lock', modal: true, label: 'lockscreen' },
    elementId: 'lockscreen',
    isActive: (el) => el.getAttribute('aria-hidden') === 'false',
    attrs: ['aria-hidden'],
  },
  {
    spec: { id: 'owner-dialog', cls: 'security', modal: true, ownerOnly: true, label: 'ownerDialog' },
    elementId: 'aura-owner-password',
    isActive: (el) => (el as HTMLDialogElement).open === true || el.hasAttribute('open'),
    attrs: ['open'],
  },
];
interface WatchState { el: Element | null; off: (() => void) | null; was: boolean }
const watchState = new Map<string, WatchState>();

function byId(id: string): Element | null {
  return typeof document === 'undefined' ? null : document.getElementById(id);
}

function watchedActive(w: Watched): boolean {
  const el = byId(w.elementId);
  return !!el && w.isActive(el);
}

/** Is the lock screen up? */
export function lockActive(): boolean {
  return watchedActive(WATCHED[0]!);
}

/** Watch the current elements (a test or a re-render may replace one). */
function watchPage(): void {
  for (const w of WATCHED) {
    const st = watchState.get(w.spec.id) ?? { el: null, off: null, was: false };
    watchState.set(w.spec.id, st);
    const el = byId(w.elementId);
    if (el === st.el) continue;
    st.off?.();
    st.off = null;
    st.el = el;
    st.was = !!el && w.isActive(el);
    if (!el) continue;
    const check = () => {
      const now = w.isActive(el);
      if (now === st.was) return;
      st.was = now;
      changed();
    };
    const mo = typeof MutationObserver === 'undefined' ? null : new MutationObserver(check);
    mo?.observe(el, { attributes: true, attributeFilter: w.attrs });
    // A dialog's close is reported at once, even when its showModal was not seen
    // yet (the observer waits for a microtask).
    const closed = () => { st.was = w.isActive(el); changed(); };
    el.addEventListener('close', closed);
    st.off = () => { mo?.disconnect(); el.removeEventListener('close', closed); };
  }
}

/** The watched surfaces as entries, active or not; only those in the page. */
function watchedEntries(): Entry[] {
  const out: Entry[] = [];
  for (const w of WATCHED) {
    if (entries.has(w.spec.id)) continue;
    const el = byId(w.elementId);
    if (!el) continue;
    out.push({ spec: { ...w.spec, element: () => byId(w.elementId) }, active: w.isActive(el), paused: false, seq: -1 });
  }
  return out;
}

const allEntries = (): Entry[] => [...entries.values(), ...watchedEntries()];

// ── the rules ──────────────────────────────────────────────────────────────

function activeRank(except?: string): number {
  let top = -1;
  for (const e of allEntries()) if (e.active && e.spec.id !== except && RANK[e.spec.cls] > top) top = RANK[e.spec.cls];
  return top;
}

function pausedNow(e: Entry): boolean {
  if (e.spec.cls === 'lock') return false;
  if (lockActive()) return true;
  return e.spec.cls === 'app' && activeRank(e.spec.id) > RANK.app;
}

function ownerOnly(spec: SurfaceSpec): boolean {
  return spec.ownerOnly ?? spec.cls === 'security';
}

/** The page-level mark the shell's inline receiver script reads (lib/shellDialog.ts SHELL_DIALOG_SELECTOR). */
export const OWNER_ONLY_ATTR = 'data-aura-shell-dialog-open';

let notifying = false;
let again = false;
function changed(): void {
  // A listener that changes a surface re-runs the round instead of nesting it.
  if (notifying) { again = true; return; }
  notifying = true;
  try {
    do {
      again = false;
      for (const e of entries.values()) {
        const p = pausedNow(e);
        if (p === e.paused) continue;
        e.paused = p;
        try { e.spec.onPause?.(p); } catch (err) { console.warn('[presentation] onPause failed', e.spec.id, err); }
      }
      if (typeof document !== 'undefined') {
        document.documentElement?.toggleAttribute(OWNER_ONLY_ATTR, allEntries().some((e) => e.active && ownerOnly(e.spec)));
      }
      for (const fn of [...listeners]) {
        try { fn(); } catch (err) { console.warn('[presentation] listener failed', err); }
      }
    } while (again);
  } finally {
    notifying = false;
  }
}

/** Is a surface of `cls` to wait now? `self`: the asking surface, which never blocks itself. */
export function isBlocked(cls: SurfaceClass, self?: string): boolean {
  watchPage();
  if (cls === 'lock') return false;
  if (lockActive()) return true;
  if (activeRank(self) > RANK[cls]) return true;
  const mine = self ? entries.get(self) : undefined;
  if (!mine?.spec.exclusive) return false;
  for (const [id, e] of entries) if (id !== self && e.active && e.spec.exclusive && e.spec.cls === cls) return true;
  return false;
}

/** May a surface of `cls` take the focus now? Not under the lock, and nothing below `security` while one is open. */
export function mayTakeFocus(cls: SurfaceClass): boolean {
  watchPage();
  if (cls === 'lock') return true;
  if (lockActive()) return false;
  if (RANK[cls] >= RANK.security) return true;
  for (const e of allEntries()) if (e.active && RANK[e.spec.cls] >= RANK.security) return false;
  return true;
}

function view(e: Entry): Surface {
  return { id: e.spec.id, cls: e.spec.cls, active: e.active, paused: e.paused, spec: e.spec };
}

/** The active surfaces, highest class first, latest first within a class. The lock screen is one while it is up. */
export function activeSurfaces(filter?: { cls?: SurfaceClass; above?: SurfaceClass; ownerOnly?: boolean }): Surface[] {
  watchPage();
  return allEntries().filter((e) => e.active)
    .filter((e) => (!filter?.cls || e.spec.cls === filter.cls)
      && (!filter?.above || RANK[e.spec.cls] > RANK[filter.above])
      && (filter?.ownerOnly === undefined || ownerOnly(e.spec) === filter.ownerOnly))
    .sort((a, b) => RANK[b.spec.cls] - RANK[a.spec.cls] || b.seq - a.seq)
    .map(view);
}

/** Every registered surface (active or not): what a modal keeps out of `inert`, for instance. */
export function registeredSurfaces(filter?: { above?: SurfaceClass }): Surface[] {
  watchPage();
  return allEntries().filter((e) => !filter?.above || RANK[e.spec.cls] > RANK[filter.above]).map(view);
}

/** The element of the open owner-only surface (the owner dialog), or null. */
export function ownerOnlyElement(): Element | null {
  for (const s of activeSurfaces({ ownerOnly: true })) {
    const el = s.spec.element?.();
    if (el) return el;
  }
  return null;
}

function intersects(a: { x: number; y: number; width: number; height: number }, b: DOMRect): boolean {
  return a.x < b.right && b.left < a.x + a.width && a.y < b.bottom && b.top < a.y + a.height;
}

/**
 * Which active, unpaused surface covers `rect` (top-level CSS px), or null:
 * a modal one always, another where its element's box intersects. For
 * lib/nativeSurface.ts, which cannot draw under a native view.
 */
export function occluderOf(rect: { x: number; y: number; width: number; height: number }): string | null {
  for (const s of activeSurfaces()) {
    if (s.paused) continue;
    const label = s.spec.label ?? s.id;
    if (s.spec.modal) return label;
    const el = s.spec.element?.();
    if (el && intersects(rect, el.getBoundingClientRect())) return label;
  }
  return null;
}

/** Called after every change (a surface shown, hidden, (un)registered, paused; the lock screen up or down). */
export function onPresentationChange(fn: () => void): () => void {
  watchPage();
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/**
 * Register a surface. Registering again with the same id replaces the old
 * entry (a re-mount). The handle is how its owner says when it is shown.
 */
export function register(spec: SurfaceSpec): SurfaceHandle {
  watchPage();
  const entry: Entry = { spec: { ...spec }, active: false, paused: false, seq: ++seq };
  entry.paused = pausedNow(entry);
  const had = entries.get(spec.id);
  entries.set(spec.id, entry);
  if (had?.active) changed();
  const live = () => entries.get(spec.id) === entry;
  return {
    get id() { return entry.spec.id; },
    get cls() { return entry.spec.cls; },
    get active() { return entry.active; },
    get paused() { return entry.paused; },
    get spec() { return entry.spec; },
    setActive(on: boolean) {
      if (!live() || entry.active === on) return;
      entry.active = on;
      if (on) entry.seq = ++seq;
      changed();
    },
    mayTakeFocus: () => mayTakeFocus(entry.spec.cls),
    blocked: () => isBlocked(entry.spec.cls, entry.spec.id),
    unregister() {
      if (!live()) return;
      entries.delete(spec.id);
      if (entry.active) changed();
    },
  };
}

/** Tests only: forget every surface and listener. */
export function resetPresentationForTests(): void {
  entries.clear();
  listeners.clear();
  for (const st of watchState.values()) st.off?.();
  watchState.clear();
  document.documentElement?.removeAttribute(OWNER_ONLY_ATTR);
}
