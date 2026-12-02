/**
 * Native presentation: the Shell side of ADI presentation (Aura Native M1).
 *
 * Active only when the ADI provider's `describe` reports `presentation.scene`
 * (lib/nativeConnectors.ts); in an ordinary browser nothing here is created.
 * ADI never starts applications (ADR 0024).
 *
 * A native activity is an ordinary AuraOS activity of an app whose manifest
 * names a `nativeApp`. The desktop renders its slot with an empty body (no
 * iframe); this module
 *   - starts the native application for the activity id through the
 *     TEMPORARY development launcher (devLauncher.ts, not ADI; the permanent
 *     path is an ARI runtime provider, open decision D5) when the host offers
 *     one — without it the slot says the application is not running — and
 *     closes the window when the activity's view is gone, by whatever path. Native windows survive a Shell reload: the
 *     provider replays its mapped surfaces on subscribe and they are adopted
 *     instead of launched again (reattach.ts);
 *   - publishes the scene: every native slot body, its stacking rank and the
 *     Shell regions painted above it (lib/presentation/occlusion.ts), at most
 *     once per frame and only when it changed. It is a projection of the
 *     rendered DOM: nothing is persisted;
 *   - routes provider events back to the desktop through `host`.
 *
 * Coordinates are top-level Shell CSS pixels (after page zoom).
 */
import type { AdiPresentationEvent, AdiScene } from '@aura/core/adi';
import { presentationApply, presentationClose, presentationSubscribe } from '../nativeConnectors.ts';
import type { DevLaunch } from './devLauncher.ts';
import { browserEnv, compareStacking, elementsAbove, type OcclusionEnv } from './occlusion.ts';
import { planSync } from './reattach.ts';
import { buildScene, insetForOwnChrome, roundNear, roundOut, sameScene, type NativeSlotMeasure } from './scene.ts';

/** One native activity as the desktop currently has it. */
export interface NativeViewRef {
  /** The activity id (the surface id in the scene). */
  id: string;
  /** The manifest's `nativeApp`. */
  app: string;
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
}

export interface NativePresentation {
  /** Re-read the native views: launch new ones, close vanished ones, publish. */
  sync(): void;
  /** Keyboard focus: a native activity id, or null for the Shell. */
  setFocus(id: string | null): void;
  /** Schedule a scene check on the next frame. */
  request(): void;
}

/** The selector of a native slot's body (set by the desktop on the empty body). */
/** How long to wait for the provider's replay of mapped surfaces after subscribing. */
export const REPLAY_SETTLE_MS = 300;

export const NATIVE_BODY_SELECTOR = '.slot-body[data-native-body]';

export function startNativePresentation(
  target: string, host: NativePresentationHost, launch: DevLaunch | null, env: OcclusionEnv = browserEnv(),
): NativePresentation {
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
  let last: AdiScene | null = null;
  let frame = 0;
  let gesture = false;
  let transitions = 0;
  // A transition whose element is removed never ends: stop sampling after this.
  let transitionsUntil = 0;
  let observer: MutationObserver | null = null;

  const log = (...a: unknown[]) => console.warn('[presentation]', ...a);

  // ---- events ----------------------------------------------------------------
  const onEvent = (ev: AdiPresentationEvent): void => {
    switch (ev.type) {
      case 'applied': return;
      case 'mapped': mapped.add(ev.id); host.mapped(ev.id, ev.title); if (settled) sync(); else request(); return;
      case 'title': host.title(ev.id, ev.title); return;
      case 'focus-requested': setFocus(ev.id); host.focusRequested(ev.id); return;
      case 'unmapped':
        mapped.delete(ev.id);
        closing.delete(ev.id);
        launched.delete(ev.id);
        if (focus === ev.id) focus = null;
        host.ended(ev.id, ev.reason);
        request();
        return;
    }
  };
  const settle = (): void => { if (!settled) { settled = true; sync(); } };
  presentationSubscribe(target, onEvent, (r) => { log('event stream ended:', r.code, r.message); settle(); });
  setTimeout(settle, REPLAY_SETTLE_MS);

  // ---- launch / close ----------------------------------------------------------
  function sync(): void {
    if (!settled) return;
    const views = host.nativeViews();
    const ids = new Set(views.map((v) => v.id));
    const plan = planSync([...ids], host.activityExists, { launched, failed, mapped, closing });
    for (const id of plan.adopt) { launched.add(id); failed.delete(id); }
    for (const id of plan.launch) {
      const app = views.find((v) => v.id === id)!.app;
      if (!launch) { failed.add(id); host.notRunning(id, 'native application not running'); continue; }
      launched.add(id);
      void launch(id, app).then((error) => {
        if (error === null) return;
        launched.delete(id);
        failed.add(id);
        host.notRunning(id, error);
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

  function setFocus(id: string | null): void {
    if (focus === id) return;
    focus = id;
    request();
  }

  // ---- scene -----------------------------------------------------------------------
  function measure(): AdiScene | null {
    const views = host.nativeViews();
    // With no native views, publish one explicit empty scene (also the first
    // scene of this document), then nothing until that changes.
    if (views.length === 0 && last && last.surfaces.length === 0 && last.patches.length === 0) return null;
    const placed = views.map((v) => {
      const body = v.slot?.querySelector<HTMLElement>(NATIVE_BODY_SELECTOR) ?? null;
      const r = body ? env.rectOf(body) : null;
      return { v, body, rect: r && r.width > 0 && r.height > 0 ? r : null };
    });
    // Bottom to top, by the slots' actual stacking.
    placed.sort((a, b) => (a.v.slot && b.v.slot ? compareStacking(a.v.slot, b.v.slot, env) : 0));
    const natives: NativeSlotMeasure[] = placed.map(({ v, body, rect }) => {
      if (!rect || !body || !v.slot) return { id: v.id, body: null, above: [] };
      const bodyRect = roundNear(rect);
      const found = elementsAbove(v.slot, body, bodyRect, env, (el) => compareStacking(el, v.slot!, env) > 0);
      // The slot's own edge zones shrink the surface; other windows and overlays become patches.
      const own = insetForOwnChrome(bodyRect, found.own.map(roundOut));
      return { id: v.id, body: own.body, above: [...found.others.map(roundOut), ...own.patches] };
    });
    const b = document.body;
    const scale = b && b.offsetWidth > 0 ? Math.round((b.getBoundingClientRect().width / b.offsetWidth) * 1000) / 1000 : 1;
    return buildScene(natives, focus, serial + 1, scale || 1);
  }

  function tick(): void {
    frame = 0;
    if (!settled) return;
    const scene = measure();
    const active = host.nativeViews().length > 0;
    observe(active);
    if (scene && !sameScene(last, scene)) {
      serial = scene.serial;
      last = scene;
      void presentationApply(target, scene).then((r) => { if (!r.ok) log('apply refused:', r.refusal.code, r.refusal.message); });
    }
    if (transitions > 0 && performance.now() > transitionsUntil) transitions = 0;
    // Keep sampling every frame while something moves (drag, resize, slide-in).
    if (active && (gesture || transitions > 0)) request();
  }

  function request(): void {
    if (!frame) frame = requestAnimationFrame(tick);
  }

  // ---- triggers ----------------------------------------------------------------------
  function observe(on: boolean): void {
    if (on && !observer) {
      observer = new MutationObserver(() => request());
      observer.observe(document.body, {
        subtree: true, childList: true, attributes: true,
        attributeFilter: ['style', 'class', 'hidden', 'aria-hidden', 'data-state', 'data-open', 'open'],
      });
    } else if (!on && observer) {
      observer.disconnect();
      observer = null;
    }
  }
  document.addEventListener('aura:views.changed', () => sync());
  window.addEventListener('resize', request);
  document.addEventListener('pointerdown', () => { gesture = true; request(); }, true);
  const endGesture = () => { gesture = false; request(); };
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
  return { sync, setFocus, request };
}
