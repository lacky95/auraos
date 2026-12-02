/**
 * Native presentation: the Shell side of ADI presentation (Aura Native M1).
 *
 * Active only when the ADI provider's `describe` reports `presentation.scene`
 * and `presentation.launch` (lib/nativeConnectors.ts); in an ordinary
 * browser nothing here is created.
 *
 * A native activity is an ordinary AuraOS activity of an app whose manifest
 * names a `nativeApp`. The desktop renders its slot with an empty body (no
 * iframe); this module
 *   - launches the native application for the activity id (development
 *     operation `presentation.launch`; the permanent path is an ARI runtime
 *     provider, open decision D5) and closes it when the activity's view is
 *     gone, by whatever path;
 *   - publishes the scene: every native slot body, its stacking rank and the
 *     Shell regions painted above it (lib/presentation/occlusion.ts), at most
 *     once per frame and only when it changed. It is a projection of the
 *     rendered DOM: nothing is persisted;
 *   - routes provider events back to the desktop through `host`.
 *
 * Coordinates are top-level Shell CSS pixels (after page zoom).
 */
import type { AdiPresentationEvent, AdiScene } from '@aura/core/adi';
import { presentationApply, presentationClose, presentationLaunch, presentationSubscribe } from '../nativeConnectors.ts';
import { browserEnv, compareStacking, elementsAbove, type OcclusionEnv } from './occlusion.ts';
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
  mapped(id: string, title: string): void;
  title(id: string, title: string): void;
  focusRequested(id: string): void;
  /** The native application ended (`closed`, `exited`, `crashed`). */
  ended(id: string, reason: string): void;
  launchFailed(id: string, message: string): void;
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
export const NATIVE_BODY_SELECTOR = '.slot-body[data-native-body]';

export function startNativePresentation(target: string, host: NativePresentationHost, env: OcclusionEnv = browserEnv()): NativePresentation {
  const launched = new Set<string>();
  const failed = new Set<string>();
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
      case 'mapped': host.mapped(ev.id, ev.title); request(); return;
      case 'title': host.title(ev.id, ev.title); return;
      case 'focus-requested': setFocus(ev.id); host.focusRequested(ev.id); return;
      case 'unmapped':
        launched.delete(ev.id);
        if (focus === ev.id) focus = null;
        host.ended(ev.id, ev.reason);
        request();
        return;
      case 'launch-failed':
        launched.delete(ev.id);
        failed.add(ev.id);
        host.launchFailed(ev.id, ev.message);
        return;
    }
  };
  presentationSubscribe(target, onEvent, (r) => log('event stream ended:', r.code, r.message));

  // ---- launch / close ----------------------------------------------------------
  function sync(): void {
    const views = host.nativeViews();
    const ids = new Set(views.map((v) => v.id));
    for (const v of views) {
      if (launched.has(v.id) || failed.has(v.id)) continue;
      launched.add(v.id);
      void presentationLaunch(target, v.id, v.app).then((r) => {
        if (r.ok) return;
        launched.delete(v.id);
        failed.add(v.id);
        host.launchFailed(v.id, r.refusal.message || r.refusal.code);
      });
    }
    for (const id of [...launched]) {
      if (ids.has(id)) continue;
      launched.delete(id);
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
    if (views.length === 0 && (!last || last.surfaces.length === 0)) return null;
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

  // The native windows belong to this document: close them when it goes away
  // (reload, navigation). The desktop launches them again for the activities
  // it restores.
  window.addEventListener('pagehide', () => {
    for (const id of launched) void presentationClose(target, id);
    launched.clear();
  });

  sync();
  return { sync, setFocus, request };
}
