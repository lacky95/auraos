/**
 * The UI Anchor Registry: named attachment points for floating UI (owner,
 * 2026-12-23: Shell Overlay API and UI Anchoring; anchor ids are a public,
 * documented contract, and referencing one needs no permission).
 *
 * A component registers its element under a name next to the element's own
 * markup; floating UI (the notification list and pop-ups, the keyboard, later
 * app overlays) attaches to the name, not to the element, so a later layout
 * can move or rebuild the element without touching them.
 *
 * Two kinds of names:
 *   - the public ids, `shell.*`: one list, SHELL_ANCHOR_IDS below, a copy of
 *     the SDK's SHELL_ANCHORS (packages/app-sdk/src/anchors.ts; the shell
 *     does not depend on the SDK, test/presentation-anchors.test.ts keeps the
 *     two equal);
 *   - internal names: `notifications` and `keyboard`, the names the
 *     notification and keyboard code used before the public ids, kept as
 *     aliases (the components register both).
 *
 * Resolution: `rect(id)` and `isVisible(id)` answer for the element as it is
 * now; `watchAnchor(id, fn, { layout: true })` also calls back when its box
 * or visibility changes, through the same triggers `watchPlacement` uses
 * (`observeLayout` below, the one layout watcher).
 *
 * The registry lives on globalThis so every bundled <script> (and a module
 * reloaded by HMR) shares it. Registering and watching are generic over the
 * element type and stay DOM-free (tests pass plain objects); `rect` and
 * `isVisible` answer null and false for anything that is not an Element.
 * Web Shell sector: no server imports.
 */
export type AnchorListener<T> = (el: T | null) => void;

interface Registry {
  els: Map<string, unknown>;
  listeners: Map<string, Set<AnchorListener<unknown>>>;
}

const KEY = '__auraShellAnchors';

function registry(): Registry {
  const g = globalThis as typeof globalThis & { [KEY]?: Registry };
  return (g[KEY] ??= { els: new Map(), listeners: new Map() });
}

function notify(name: string, el: unknown): void {
  for (const fn of [...(registry().listeners.get(name) ?? [])]) {
    try { fn(el); } catch (err) { console.warn('[anchor] listener threw', err); }
  }
}

/** Register `el` as anchor `name`. Returns an unregister function. */
export function registerAnchor<T>(name: string, el: T): () => void {
  const r = registry();
  r.els.set(name, el);
  notify(name, el);
  return () => {
    if (r.els.get(name) !== el) return;
    r.els.delete(name);
    notify(name, null);
  };
}

/**
 * Register the element with DOM id `elementId` as anchor `name`, if the page
 * has it (a standalone route without that part registers nothing). Returns an
 * unregister function either way.
 */
export function registerAnchorById(name: string, elementId: string): () => void {
  const el = typeof document === 'undefined' ? null : document.getElementById(elementId);
  return el ? registerAnchor(name, el) : () => {};
}

export function getAnchor<T>(name: string): T | null {
  return (registry().els.get(name) as T | undefined) ?? null;
}

export interface WatchAnchorOptions {
  /** Also call back when the anchor's box or visibility changes (coalesced per frame). */
  layout?: boolean;
}

/**
 * Called with the current anchor right away, then on every change. With
 * `layout`, also whenever `rect(name)` or `isVisible(name)` changes.
 */
export function watchAnchor<T>(name: string, fn: AnchorListener<T>, opts: WatchAnchorOptions = {}): () => void {
  const r = registry();
  let set = r.listeners.get(name);
  if (!set) { set = new Set(); r.listeners.set(name, set); }
  const call = (el: T | null) => {
    try { fn(el); } catch (err) { console.warn('[anchor] listener threw', err); }
  };
  if (!opts.layout || typeof window === 'undefined') {
    set.add(fn as AnchorListener<unknown>);
    call(getAnchor<T>(name));
    return () => { set!.delete(fn as AnchorListener<unknown>); };
  }

  // Layout mode: one observer per watch, re-pointed when the element changes.
  let current: T | null = null;
  let last = '';
  const key = () => `${isVisible(name)}|${JSON.stringify(rect(name))}`;
  const layout = observeLayout(() => {
    const k = key();
    if (k === last) return;
    last = k;
    call(current);
  });
  const onEl: AnchorListener<unknown> = (el) => {
    if (current instanceof Element) layout.unobserve(current);
    current = el as T | null;
    if (current instanceof Element) layout.observe(current);
    last = key();
    call(current);
  };
  set.add(onEl);
  onEl(getAnchor<T>(name));
  return () => { set!.delete(onEl); layout.dispose(); };
}

/** Every registered anchor, for the shell's own introspection (not an app API). */
export function listAnchors(): Array<{ id: string; el: unknown; visible: boolean; rect: AnchorRect | null }> {
  return [...registry().els.entries()]
    .map(([id, el]) => ({ id, el, visible: isVisible(id), rect: rect(id) }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

// ── resolution ─────────────────────────────────────────────────────────────

/** A box in viewport (CSS) px, as getBoundingClientRect reports it. */
export interface AnchorRect {
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

const isElement = (x: unknown): x is Element =>
  typeof Element !== 'undefined' && x instanceof Element;

function union(a: AnchorRect, b: AnchorRect): AnchorRect {
  const left = Math.min(a.left, b.left), top = Math.min(a.top, b.top);
  const right = Math.max(a.right, b.right), bottom = Math.max(a.bottom, b.bottom);
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

function boxOf(el: Element): AnchorRect | null {
  // `display: contents` has no box of its own (#ws-bundle): its children's union.
  if (getComputedStyle(el).display === 'contents') {
    let u: AnchorRect | null = null;
    for (const child of Array.from(el.children)) {
      const b = boxOf(child);
      if (b) u = u ? union(u, b) : b;
    }
    return u;
  }
  const r = el.getBoundingClientRect();
  if (!(r.width > 0 || r.height > 0)) return null;
  return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
}

/**
 * The anchor's box in viewport px, or null: not registered, not an element,
 * not in the document, or no box (display: none somewhere above it). A box
 * does not mean visible; ask `isVisible` for that.
 */
export function rect(name: string): AnchorRect | null {
  const el = getAnchor<unknown>(name);
  if (!isElement(el) || !el.isConnected) return null;
  return boxOf(el);
}

/**
 * True when the anchor is something a user can see now: in the document,
 * displayed, not `visibility: hidden`, a box of non-zero size, and not inside
 * a `hidden`, `inert` or `aria-hidden="true"` element (a closed panel, the
 * desktop behind a modal).
 */
export function isVisible(name: string): boolean {
  const el = getAnchor<unknown>(name);
  if (!isElement(el) || !el.isConnected) return false;
  if (el.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
  const cs = getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden') return false;
  const r = boxOf(el);
  return !!r && r.width > 0 && r.height > 0;
}

// ── layout changes ─────────────────────────────────────────────────────────

export interface LayoutWatch {
  /** Also schedule on size changes of `el`, and (with `attributes`, the default) on its visibility. */
  observe(el: Element, attributes?: boolean): void;
  unobserve(el: Element): void;
  /** Schedule a run on the next frame, as a trigger would. */
  schedule(): void;
  dispose(): void;
}

const containsAny = (t: Node, els: Set<Element>): boolean => {
  for (const el of els) if (t === el || t.contains(el)) return true;
  return false;
};

/**
 * The shell's one layout watcher: calls `schedule` (once per frame at most)
 * when the page's size, the zoom, the on-screen keyboard or an observed
 * element changes. The triggers are watchPlacement's: a ResizeObserver on
 * <body> and the observed elements, <body>'s style and data-autohide-bars
 * (zoom rewrites body's inline transform and width), window resize (browser
 * zoom too) and visualViewport resize and scroll.
 *
 * Elements observed with `attributes` also schedule when they or an ancestor
 * turn hidden, inert or aria-hidden (a panel closing), when their own class or
 * style change, and when a transition on them or an ancestor ends (a panel
 * sliding in changes no size).
 */
export function observeLayout(schedule: () => void): LayoutWatch {
  let raf = 0;
  const run = () => { raf = 0; schedule(); };
  const tick = () => { if (!raf) raf = requestAnimationFrame(run); };
  const ro = new ResizeObserver(tick);
  ro.observe(document.body);
  const mo = new MutationObserver(tick);
  mo.observe(document.body, { attributes: true, attributeFilter: ['style', 'data-autohide-bars'] });
  window.addEventListener('resize', tick);
  const vv = window.visualViewport;
  vv?.addEventListener('resize', tick);
  vv?.addEventListener('scroll', tick);

  // Visibility of the `attributes` elements, made on the first one.
  const watched = new Set<Element>();
  const own = new Map<Element, MutationObserver>();
  let tree: MutationObserver | null = null;
  const onTransition = (e: Event) => {
    if (e.target instanceof Node && containsAny(e.target, watched)) tick();
  };
  const startTree = () => {
    tree = new MutationObserver((records) => {
      if (records.some((r) => containsAny(r.target, watched))) tick();
    });
    tree.observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['hidden', 'inert', 'aria-hidden'] });
    document.addEventListener('transitionend', onTransition, true);
  };
  return {
    observe(el, attributes = true) {
      ro.observe(el);
      if (!attributes || watched.has(el)) return;
      watched.add(el);
      if (!tree) startTree();
      const amo = new MutationObserver(tick);
      amo.observe(el, { attributes: true, attributeFilter: ['class', 'style'] });
      own.set(el, amo);
    },
    unobserve(el) {
      ro.unobserve(el);
      watched.delete(el);
      own.get(el)?.disconnect();
      own.delete(el);
    },
    schedule: tick,
    dispose() {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      mo.disconnect();
      tree?.disconnect();
      for (const amo of own.values()) amo.disconnect();
      own.clear();
      watched.clear();
      window.removeEventListener('resize', tick);
      vv?.removeEventListener('resize', tick);
      vv?.removeEventListener('scroll', tick);
      document.removeEventListener('transitionend', onTransition, true);
    },
  };
}

// ── names ──────────────────────────────────────────────────────────────────

/** Internal alias of `shell.notifications` (the notification list and pop-ups attach here). */
export const NOTIFICATIONS_ANCHOR = 'notifications';
/** Internal alias of `shell.keyboard`. */
export const KEYBOARD_ANCHOR = 'keyboard';

/**
 * The public anchor ids, in the SDK's order: a copy of SHELL_ANCHORS in
 * packages/app-sdk/src/anchors.ts (test/presentation-anchors.test.ts keeps
 * them equal, and checks that each is registered by its component).
 */
export const SHELL_ANCHOR_IDS = [
  'shell.statusbar',
  'shell.about',
  'shell.workspace-bar',
  'shell.clock',
  'shell.zoom',
  'shell.settings',
  'shell.user-menu',
  'shell.dock',
  'shell.launcher',
  'shell.dock.apps',
  'shell.launcher.panel',
  'shell.launcher.search',
  'shell.process-manager',
  'shell.process-manager.panel',
  'shell.notifications',
  'shell.notification-center',
  'shell.keyboard',
  'shell.desktop',
] as const;

export type ShellAnchorId = typeof SHELL_ANCHOR_IDS[number];
