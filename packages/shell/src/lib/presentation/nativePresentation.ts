/**
 * Native presentation: the Shell side of ANDI presentation (Aura Native M1).
 *
 * Active only when the ANDI provider's `describe` reports `presentation.scene`
 * (lib/nativeConnectors.ts); in an ordinary browser nothing here is created.
 * ANDI never starts applications (ADR 0024).
 *
 * A native activity is an ordinary AuraOS activity of an app whose manifest
 * names a `nativeApp`. The desktop renders its slot with an empty body (no
 * iframe); this module
 *   - starts the native application for the activity id through the
 *     TEMPORARY development launcher (devLauncher.ts, not ANDI; the permanent
 *     path is an ARI runtime provider, open decision D5) when the host offers
 *     one — without it the slot says the application is not running — and
 *     closes the window when the activity's view is gone, by whatever path. Native windows survive a Shell reload: the
 *     provider replays its mapped surfaces on subscribe and they are adopted
 *     instead of launched again (reattach.ts);
 *   - publishes the scene: every native slot body, its stacking rank and the
 *     Shell regions painted above it (lib/presentation/occlusion.ts), at most
 *     once per frame and only when it changed. It is a projection of the
 *     rendered DOM: nothing is persisted;
 *   - routes provider events back to the desktop through `host`;
 *   - a launch the development launcher answers with an existing activity
 *     (single-instance application) is no error: the new, empty activity is
 *     closed (`host.ended(id, 'activated-existing')`) and the existing one
 *     focused.
 *
 * ANDI 3 (`windows`, only when the provider declares `presentation.windows`):
 *   - scene surfaces keep their full rect and carry `clip` (a window dragged
 *     past the desktop edge moves its content out instead of shrinking it);
 *   - `size-hints` and the window's own requests (move, resize, maximize,
 *     minimize, fullscreen) go to the host, which hands them to the Layout
 *     Manager; the Layout Manager stays authoritative. Afterwards, and for
 *     every surface once it is mapped (also after a reload), the state the
 *     Layout Manager shows it in is reported with `presentation.windowState`
 *     whenever it differs from what was last sent. `window-menu-requested`
 *     is ignored for now (no Shell window menu yet);
 *   - an independent window (`window-opened`) becomes a new activity of the
 *     same app (`host.openWindowActivity`, the kernel opens it), then
 *     `presentation.bindWindow`. While such an activity is being opened no
 *     native activity is started (its view must be bound, not started); a
 *     window that closes before it is bound closes the new activity again.
 *     Without ANDI 3 none of this is sent and old providers behave as before.
 *
 * ANDI 4 window hierarchy (only when the provider declares
 * `presentation.hierarchy`, additive; Aura Native ADR 0076):
 *   - `child-surfaces`: where a native activity's dialogs and popups are
 *     drawn and whether a modal dialog blocks it. The extents become part of
 *     the activity's native area for occlusion (scene.ts: Shell UI above the
 *     activity is patched over its dialogs; overlays stay above popups, slot
 *     chrome does not cut them); discovery also samples them. The modal
 *     state is kept only here (`isModal`); `host.modalChanged` says it
 *     changed, and the frame hint follows it (`applyModalHint`);
 *   - `requestClose(id)`: a user close of a native activity asks the app
 *     (`presentation.close`) and keeps the activity until `unmapped`, so a
 *     confirmation the app shows stays visible in it;
 *   - `window-opened` carries `opener`, handed to `host.openWindowActivity`
 *     so the Layout Manager can place the new activity near it.
 *
 * Coordinates are top-level Shell CSS pixels (after page zoom).
 */
import type { AndiPresentationEvent, AndiScene } from '@aura/core/andi';
import {
  presentationApply, presentationBindWindow, presentationClose, presentationSubscribe, presentationWindowState,
} from '../nativeConnectors.ts';
import type { DevLaunch } from './devLauncher.ts';
import { browserEnv, clipAncestors, compareStacking, discoverAbove, discoverAboveRects, type AboveCandidates, type OcclusionEnv } from './occlusion.ts';
import { measureFrame, visibleRect, type NativeFrameInput } from './frame.ts';
import { planSync } from './reattach.ts';
import { buildScene, roundNear, sameScene, type Rect } from './scene.ts';

/** One native activity as the desktop currently has it. */
export interface NativeViewRef {
  /** The activity id (the surface id in the scene). */
  id: string;
  /** The manifest's `nativeApp`. */
  app: string;
  /**
   * `runtime`: the app runs on a remote ARI runtime, so the kernel started
   * its window for this activity (ADR 0053 of the native host; the provider
   * launches it under the activity id). The Shell never dev-launches it; it
   * waits for the window and says so when none comes. Absent: the TEMPORARY
   * development launcher starts it, as before.
   */
  startedBy?: 'runtime';
  /** The slot element, when it exists. */
  slot: HTMLElement | null;
}

export interface NativePresentationHost {
  nativeViews(): NativeViewRef[];
  /** The desktop has a view for this activity id (native or not yet known). */
  activityExists(id: string): boolean;
  mapped(id: string, title: string): void;
  title(id: string, title: string): void;
  focusRequested(id: string): void;
  /** The native application ended (`closed`, `exited`, `crashed`). */
  ended(id: string, reason: string): void;
  /** No window for this activity: not started (no launcher) or the start failed. */
  notRunning(id: string, message: string): void;

  // ---- ANDI 3 (optional: a host without them ignores the events) ----
  /** The window's minimum and maximum content size in surface pixels (0 = unconstrained). */
  sizeHints?(id: string, hints: NativeSizeHints): void;
  /** The window asked to be moved, resized, maximized, minimized or made fullscreen (advisory). */
  windowRequest?(id: string, request: NativeWindowRequest): void;
  /** How the Layout Manager shows the activity now, or null when it has no view. */
  windowState?(id: string): NativeWindowState | null;
  /**
   * Open a new activity of the same app as activity `ownerId` for an
   * independent window; resolves to its activity id, or null when none was
   * opened (the window then stays with its owner).
   */
  openWindowActivity?(ownerId: string, title: string, opener?: string): Promise<string | null>;

  // ---- ANDI 4 hierarchy (optional) ----
  /** A modal dialog started (true) or stopped (false) blocking the activity; `isModal(id)` already says so. */
  modalChanged?(id: string, modal: boolean): void;
}

export interface NativeSizeHints { minWidth: number; minHeight: number; maxWidth: number; maxHeight: number }
export interface NativeWindowState { maximized: boolean; fullscreen: boolean }
export type NativeWindowRequest = Extract<AndiPresentationEvent, {
  type: 'move-requested' | 'resize-requested' | 'pointer-drag-ended' | 'maximize-requested' | 'minimize-requested' | 'fullscreen-requested';
}>;

export interface NativePresentationOptions {
  /** The provider declared ANDI 3 `presentation.windows`. */
  windows?: boolean;
  /** The provider declared ANDI 4 `presentation.hierarchy` (child extents, modal state, opener). */
  hierarchy?: boolean;
}

export interface NativePresentation {
  /** Re-read the native views: launch new ones, close vanished ones, publish. */
  sync(): void;
  /** Keyboard focus: a native activity id, or null for the Shell. */
  setFocus(id: string | null): void;
  /** Schedule a scene check on the next frame. */
  request(): void;
  /**
   * How much larger the activity's slot is than its native surface (chrome,
   * borders, edge zones) in top-level CSS px, from the last published scene;
   * null when the surface was not shown yet.
   */
  chromeOf(id: string): { w: number; h: number } | null;
  /**
   * A user close of a native activity: ask the application
   * (`presentation.close`) and keep the activity until it is `unmapped`
   * (the app may show a confirmation first). False when the window is not
   * mapped (the caller closes the activity itself).
   */
  requestClose(id: string): boolean;
  /** A close request for `id` is waiting for the application. */
  closeRequested(id: string): boolean;
  /** The activity is blocked by a modal dialog (ANDI 4 hierarchy). */
  isModal(id: string): boolean;
}

/** The selector of a native slot's body (set by the desktop on the empty body). */
/** How long to wait for the provider's replay of mapped surfaces after subscribing. */
export const REPLAY_SETTLE_MS = 300;

/** How long a user close request counts as pending when the app neither closes nor asks (`requestClose`). */
export const CLOSE_REQUEST_MS = 10_000;

/** Quiet time after the last structural DOM change before discovery runs. */
export const DISCOVERY_DEBOUNCE_MS = 100;

/** The window slots of the activities area (other windows are tracked whole). */
export const SLOT_SELECTOR = '#dynamic-layout > .app-slot[data-view-id]';

/** How long a runtime-started activity may wait for its window (the provider's own budget is 20 s). */
export const RUNTIME_START_MS = 25_000;

export const NATIVE_BODY_SELECTOR = '.slot-body[data-native-body]';

/**
 * The modal hint on a native activity's frame (ANDI 4 hierarchy):
 * `data-native-modal` on the slot (dimmed chrome) and the close button titled
 * "asks the application"; its title is restored when the modal state ends.
 * `modal` is `NativePresentation.isModal(id)`, the only modal state.
 */
export function applyModalHint(slot: HTMLElement, modal: boolean): void {
  slot.toggleAttribute('data-native-modal', modal);
  const close = slot.querySelector<HTMLButtonElement>('.slot-close-btn');
  if (!close) return;
  if (modal) {
    if (close.dataset['titleBeforeModal'] === undefined) close.dataset['titleBeforeModal'] = close.title;
    close.title = 'The application is asking something: close asks the application';
  } else if (close.dataset['titleBeforeModal'] !== undefined) {
    close.title = close.dataset['titleBeforeModal']!;
    delete close.dataset['titleBeforeModal'];
  }
}

export function startNativePresentation(
  target: string, host: NativePresentationHost, launch: DevLaunch | null, env: OcclusionEnv = browserEnv(),
  opts: NativePresentationOptions = {},
): NativePresentation {
  const windows = !!opts.windows;
  const hierarchy = windows && !!opts.hierarchy;
  /** ANDI 4: the latest child extents and modal state per mapped id. */
  const children = new Map<string, { modal: boolean; dialogs: Rect[]; popups: Rect[]; key: string }>();
  /** User close requests waiting for the application (`requestClose`). */
  const asked = new Set<string>();
  const askedAt = new Map<string, number>();
  let askSeq = 0;
  const launched = new Set<string>();
  const failed = new Set<string>();
  /** Surfaces the provider reports mapped (its replay on subscribe, then live). */
  const mapped = new Set<string>();
  const closing = new Set<string>();
  // Until the provider's replay of mapped surfaces has arrived, nothing is
  // launched, closed or published (a reload must adopt, not relaunch).
  let settled = false;
  let focus: string | null = null;
  let serial = 0;
  let last: AndiScene | null = null;
  let frame = 0;
  let gesture = false;
  let transitions = 0;
  // A transition whose element is removed never ends: stop sampling after this.
  let transitionsUntil = 0;
  let observer: MutationObserver | null = null;
  // ANDI 3 windows: announced independent windows not bound yet (window ref →
  // owner activity and title), those waiting for the replay to settle, the
  // number of activities being opened for them, and the activity ids bound
  // (or being bound) to one, until their `mapped` arrives.
  const unbound = new Map<string, { owner: string; title: string; opener?: string }>();
  const queued: string[] = [];
  let opening = 0;
  const binding = new Set<string>();
  /** The last `presentation.windowState` sent per mapped id. */
  const stateSent = new Map<string, string>();

  const log = (...a: unknown[]) => console.warn('[presentation]', ...a);

  // ---- events ----------------------------------------------------------------
  const onEvent = (ev: AndiPresentationEvent): void => {
    switch (ev.type) {
      case 'applied': return;
      case 'mapped':
        mapped.add(ev.id);
        binding.delete(ev.id);
        stateSent.delete(ev.id);   // report the Layout Manager's state to this (possibly adopted) window
        host.mapped(ev.id, ev.title);
        if (settled) sync(); else request();
        return;
      case 'title': host.title(ev.id, ev.title); return;
      case 'focus-requested': setFocus(ev.id); host.focusRequested(ev.id); return;
      case 'unmapped':
        mapped.delete(ev.id);
        closing.delete(ev.id);
        launched.delete(ev.id);
        binding.delete(ev.id);
        stateSent.delete(ev.id);
        asked.delete(ev.id);
        askedAt.delete(ev.id);
        if (children.delete(ev.id)) scheduleDiscovery();
        if (focus === ev.id) focus = null;
        host.ended(ev.id, ev.reason);
        request();
        return;
      // ---- ANDI 3 ----
      case 'size-hints':
        if (windows) host.sizeHints?.(ev.id, { minWidth: ev.minWidth, minHeight: ev.minHeight, maxWidth: ev.maxWidth, maxHeight: ev.maxHeight });
        return;
      case 'move-requested': case 'resize-requested': case 'pointer-drag-ended': case 'minimize-requested':
        if (windows) host.windowRequest?.(ev.id, ev);
        return;
      case 'maximize-requested': case 'fullscreen-requested':
        if (!windows) return;
        host.windowRequest?.(ev.id, ev);
        // Confirm what the Layout Manager decided, even when nothing changed.
        stateSent.delete(ev.id);
        request();
        return;
      case 'window-menu-requested': return;   // no Shell window menu yet
      case 'window-opened':
        if (!windows || !host.openWindowActivity) return;
        unbound.set(ev.window, { owner: ev.id, title: ev.title, ...(hierarchy && ev.opener ? { opener: ev.opener } : {}) });
        if (settled) void openForWindow(ev.window); else queued.push(ev.window);
        return;
      case 'window-closed': unbound.delete(ev.window); return;
      // ---- ANDI 4 hierarchy ----
      case 'child-surfaces': {
        if (!hierarchy) return;
        const dialogs = ev.surfaces.filter((c) => c.kind === 'dialog').map((c) => c.rect);
        const popups = ev.surfaces.filter((c) => c.kind === 'popup').map((c) => c.rect);
        const key = JSON.stringify([dialogs, popups]);
        const before = children.get(ev.id);
        if (dialogs.length || popups.length || ev.modal) children.set(ev.id, { modal: ev.modal, dialogs, popups, key });
        else children.delete(ev.id);
        if ((before?.modal ?? false) !== ev.modal) {
          // A confirmation that went away without the window: the close request was answered (cancelled).
          if (!ev.modal) { asked.delete(ev.id); askedAt.delete(ev.id); }
          host.modalChanged?.(ev.id, ev.modal);
        }
        // New places to sample (and the frame to re-measure).
        if ((before?.key ?? '[[],[]]') !== key) scheduleDiscovery();
        request();
        return;
      }
    }
  };
  const settle = (): void => {
    if (settled) return;
    settled = true;
    sync();
    for (const w of queued.splice(0)) void openForWindow(w);
  };

  /** An independent window becomes a new activity of its owner's app, then is bound to it. */
  async function openForWindow(window: string): Promise<void> {
    const entry = unbound.get(window);
    if (!entry || !host.activityExists(entry.owner)) return;   // gone, or its owner is closing: it stays where it is
    opening++;
    let id: string | null = null;
    try { id = await host.openWindowActivity!(entry.owner, entry.title, entry.opener); } catch { id = null; } finally { opening--; }
    if (!id) { sync(); return; }
    if (!unbound.has(window)) {
      // Closed while the activity was being opened: nothing to bind, close it again.
      host.ended(id, 'closed-unbound');
      sync();
      return;
    }
    unbound.delete(window);
    binding.add(id);
    launched.add(id);
    failed.delete(id);
    const r = await presentationBindWindow(target, window, id);
    if (!r.ok) {
      log('bindWindow refused:', r.refusal.code, r.refusal.message);
      binding.delete(id);
      launched.delete(id);
      host.ended(id, 'closed-unbound');
    }
    sync();
  }
  presentationSubscribe(target, onEvent, (r) => { log('event stream ended:', r.code, r.message); settle(); });
  setTimeout(settle, REPLAY_SETTLE_MS);

  // ---- launch / close ----------------------------------------------------------
  function sync(): void {
    if (!settled) return;
    const views = host.nativeViews();
    const ids = new Set(views.map((v) => v.id));
    for (const id of [...binding]) { if (host.activityExists(id)) ids.add(id); else binding.delete(id); }
    const plan = planSync([...ids], host.activityExists, { launched, failed, mapped, closing });
    for (const id of plan.adopt) { launched.add(id); failed.delete(id); }
    // An activity opened for an independent window must be bound, not started:
    // start nothing while one is being opened (sync runs again afterwards).
    if (opening > 0) plan.launch = [];
    for (const id of plan.launch) {
      const view = views.find((v) => v.id === id)!;
      if (view.startedBy === 'runtime') {
        // The kernel's runtime started it: only wait for its window.
        launched.add(id);
        setTimeout(() => {
          if (mapped.has(id) || !launched.has(id) || !host.activityExists(id)) return;
          launched.delete(id);
          failed.add(id);
          host.notRunning(id, 'native application did not start');
        }, RUNTIME_START_MS);
        continue;
      }
      const app = view.app;
      if (!launch) { failed.add(id); host.notRunning(id, 'native application not running'); continue; }
      launched.add(id);
      void launch(id, app).then((outcome) => {
        if (outcome === null) return;
        launched.delete(id);
        if ('existing' in outcome) { activatedExisting(id, outcome.existing); return; }
        failed.add(id);
        host.notRunning(id, outcome.error);
      });
    }
    for (const id of plan.close) {
      launched.delete(id);
      closing.add(id);
      void presentationClose(target, id);
    }
    for (const id of [...failed]) if (!ids.has(id)) failed.delete(id);
    if (focus !== null && !ids.has(focus)) focus = null;
    request();
  }

  /**
   * The launch of `id` was answered by the running activity `existing`
   * (single-instance application): no window comes for `id`. Not an error:
   * the now empty activity is closed and `existing` gets the focus.
   */
  function activatedExisting(id: string, existing: string): void {
    // Kept in `failed` (no status shown) so it is not started again while its
    // view is still closing; forgotten once the view is gone.
    failed.add(id);
    if (host.activityExists(id)) host.ended(id, 'activated-existing');
    if (host.activityExists(existing)) { setFocus(existing); host.focusRequested(existing); }
    sync();
  }

  function setFocus(id: string | null): void {
    if (focus === id) return;
    focus = id;
    request();
  }

  // ---- scene -----------------------------------------------------------------------
  // Discovery (hit testing, expensive) is cached per native body and redone
  // only after structural DOM changes, debounced and outside gestures; every
  // frame only reads bounding rects (frame.ts).
  const candidates = new Map<string, { body: Element; found: AboveCandidates; clips: Element[] }>();
  let discoveryTimer = 0;

  function slots(): Element[] {
    return [...document.querySelectorAll(SLOT_SELECTOR)];
  }

  function discover(v: NativeViewRef, body: Element, all: Element[]): void {
    const clips = clipAncestors(body, env);
    const r = visibleRect(body, clips, env.rectOf);
    // Not painted now: remember the clips, discover again when it shows.
    if (!r) { candidates.set(v.id, { body, clips, found: { others: [], own: [] } }); return; }
    const isAbove = (el: Element) => compareStacking(el, v.slot!, env) > 0;
    const found = discoverAbove(v.slot!, body, roundNear(r), env, isAbove, all);
    const c = children.get(v.id);
    if (c && (c.dialogs.length || c.popups.length)) {
      const more = discoverAboveRects(v.slot!, [...c.dialogs, ...c.popups], env, isAbove, all);
      for (const el of more) if (!found.others.includes(el)) found.others.push(el);
    }
    candidates.set(v.id, { body, found, clips });
  }

  function runDiscovery(): void {
    discoveryTimer = 0;
    if (gesture) return;   // the gesture's end schedules it again
    const all = slots();
    candidates.clear();
    for (const v of host.nativeViews()) {
      const body = v.slot?.querySelector(NATIVE_BODY_SELECTOR);
      if (body) discover(v, body, all);
    }
    request();
  }

  function scheduleDiscovery(): void {
    if (discoveryTimer) clearTimeout(discoveryTimer);
    discoveryTimer = window.setTimeout(() => {
      const ric = (window as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
      if (ric) ric(runDiscovery, { timeout: 200 }); else runDiscovery();
    }, DISCOVERY_DEBOUNCE_MS);
  }

  function measure(): AndiScene | null {
    const views = host.nativeViews();
    // With no native views, publish one explicit empty scene (also the first
    // scene of this document), then nothing until that changes.
    if (views.length === 0 && last && last.surfaces.length === 0 && last.patches.length === 0) return null;
    const all = slots();
    const inputs: NativeFrameInput[] = [];
    const hidden: string[] = [];
    for (const v of views) {
      const body = v.slot?.querySelector(NATIVE_BODY_SELECTOR) ?? null;
      if (!v.slot || !body) { hidden.push(v.id); continue; }
      let c = candidates.get(v.id);
      // A native body not discovered yet (just opened or shown): once, now.
      if (!c || c.body !== body) { discover(v, body, all); c = candidates.get(v.id); }
      const kids = hierarchy ? children.get(v.id) : undefined;
      inputs.push({
        id: v.id, slot: v.slot, body, others: c?.found.others ?? [], own: c?.found.own ?? [], clips: c?.clips ?? [],
        ...(hierarchy ? { children: { dialogs: kids?.dialogs ?? [], popups: kids?.popups ?? [] } } : {}),
      });
    }
    const natives = [...hidden.map((id) => ({ id, body: null, above: [] })), ...measureFrame(inputs, all, env.rectOf)];
    const b = document.body;
    const scale = b && b.offsetWidth > 0 ? Math.round((b.getBoundingClientRect().width / b.offsetWidth) * 1000) / 1000 : 1;
    return buildScene(natives, focus, serial + 1, scale || 1, { clip: windows });
  }

  /** ANDI 3: tell every mapped window how the Layout Manager shows it, when that changed. */
  function reportWindowStates(): void {
    if (!windows || !host.windowState) return;
    for (const id of mapped) {
      const st = host.windowState(id);
      if (!st) continue;
      const key = `${st.maximized ? 1 : 0}${st.fullscreen ? 1 : 0}`;
      if (stateSent.get(id) === key) continue;
      stateSent.set(id, key);
      void presentationWindowState(target, id, st).then((r) => { if (!r.ok) log('windowState refused:', r.refusal.code, r.refusal.message); });
    }
  }

  function tick(): void {
    frame = 0;
    if (!settled) return;
    const scene = measure();
    reportWindowStates();
    const active = host.nativeViews().length > 0;
    observe(active);
    if (scene && !sameScene(last, scene)) {
      serial = scene.serial;
      last = scene;
      void presentationApply(target, scene).then((r) => { if (!r.ok) log('apply refused:', r.refusal.code, r.refusal.message); });
    }
    if (transitions > 0 && performance.now() > transitionsUntil) transitions = 0;
    // Keep measuring every frame while something moves (drag, resize, slide-in): rects only.
    if (active && (gesture || transitions > 0)) request();
  }

  function request(): void {
    if (!frame) frame = requestAnimationFrame(tick);
  }

  // ---- triggers ----------------------------------------------------------------------
  function observe(on: boolean): void {
    if (on && !observer) {
      observer = new MutationObserver((records) => {
        // Geometry (inline style: drags, resizes) is read every frame; only
        // structure and state changes need a new discovery.
        let structural = false;
        for (const r of records) {
          if (r.type === 'attributes' ? r.attributeName !== 'style'
            : [...r.addedNodes, ...r.removedNodes].some((n) => n.nodeType === 1)) { structural = true; break; }
        }
        if (structural) scheduleDiscovery();
        request();
      });
      observer.observe(document.body, {
        subtree: true, childList: true, attributes: true,
        attributeFilter: ['style', 'class', 'hidden', 'aria-hidden', 'data-state', 'data-open', 'open'],
      });
    } else if (!on && observer) {
      observer.disconnect();
      observer = null;
    }
  }
  document.addEventListener('aura:views.changed', () => { scheduleDiscovery(); sync(); });
  window.addEventListener('resize', () => { scheduleDiscovery(); request(); });
  document.addEventListener('pointerdown', () => { gesture = true; request(); }, true);
  // Where the gesture left things (a moved window, a new overlap): rediscover.
  const endGesture = () => { gesture = false; scheduleDiscovery(); request(); };
  document.addEventListener('pointerup', endGesture, true);
  document.addEventListener('pointercancel', endGesture, true);
  document.addEventListener('transitionrun', () => { transitions++; transitionsUntil = performance.now() + 2000; request(); }, true);
  const endTransition = () => { transitions = Math.max(0, transitions - 1); request(); };
  document.addEventListener('transitionend', endTransition, true);
  document.addEventListener('transitioncancel', endTransition, true);

  // Native windows outlive this document: a reload adopts them again from the
  // provider's replay (planSync); nothing is closed on pagehide. The scene of
  // this document must not outlive it, though: best effort, an empty one.
  window.addEventListener('pagehide', () => {
    serial += 1;
    void presentationApply(target, { serial, scale: last?.scale ?? 1, surfaces: [], patches: [], focus: null });
  });
  function chromeOf(id: string): { w: number; h: number } | null {
    const surface = last?.surfaces.find((x) => x.id === id && x.visible);
    const slot = host.nativeViews().find((v) => v.id === id)?.slot;
    if (!surface || !slot) return null;
    const r = env.rectOf(slot);
    if (!(r.width > 0 && r.height > 0)) return null;
    return { w: Math.max(0, Math.round(r.width) - surface.rect.width), h: Math.max(0, Math.round(r.height) - surface.rect.height) };
  }

  function requestClose(id: string): boolean {
    if (!mapped.has(id)) return false;
    asked.add(id);
    // A request is answered by `unmapped`, or by a confirmation the user
    // dismissed (modal ended). One the app ignored expires.
    const at = ++askSeq;
    askedAt.set(id, at);
    setTimeout(() => { if (askedAt.get(id) === at) { asked.delete(id); askedAt.delete(id); } }, CLOSE_REQUEST_MS);
    void presentationClose(target, id).then((r) => {
      if (!r.ok) { log('close refused:', r.refusal.code, r.refusal.message); asked.delete(id); }
    });
    return true;
  }

  return {
    sync, setFocus, request, chromeOf, requestClose,
    closeRequested: (id) => asked.has(id),
    isModal: (id) => children.get(id)?.modal ?? false,
  };
}
