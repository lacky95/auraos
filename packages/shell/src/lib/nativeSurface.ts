/**
 * Native surfaces — the OS side of `osClient.surface`.
 *
 * A native surface is a real native WebView the host paints *over* one app
 * window, positioned so it looks like part of that window. It exists because
 * some sites cannot run inside a cross-origin iframe at all: duck.ai's
 * anti-abuse challenge reads `window.top.location` while computing the token
 * that gates its UI, and classic frame-busters fail the same way. `window.top`
 * is `[LegacyUnforgeable]`, so there is nothing to shim — the page genuinely
 * has to be a top-level document, and only the host can provide one.
 *
 * Division of responsibility, deliberately:
 *   - The OS (this module) owns the *capability*: coordinate translation,
 *     keeping the surface glued to its window through every reflow, and
 *     tearing it down when the window goes away. Apps cannot do any of that —
 *     they can't see their own position on screen, let alone in device pixels.
 *   - The app owns the *policy*: whether to use a surface at all, for which
 *     URL, and which part of its own layout the surface should cover. The
 *     browser app knows it just failed to frame something; the OS does not.
 *
 * Coordinates cross three spaces. Apps speak their own CSS pixels. The shell
 * speaks top-level CSS pixels. The host speaks device pixels. This module owns
 * the first hop and hands the host a `dpr` for the second.
 *
 * Surfaces are per-window, not per-device: each app window that asks for one
 * gets its own native view. Opening a second Browser window therefore brings
 * up a second native view rather than stealing the first one's.
 *
 * Ownership (K-4): the surfaceId an app chooses is LOCAL to its window. The
 * shell namespaces it by the window that sent it (`nativeSurfaceId`), and only
 * that namespaced id is used as the map key and handed to the host. A window
 * therefore cannot name, take over, command or read another window's surface,
 * whatever id it picks; and the native call options are built from a fixed
 * allowlist per method (`nativeCommandOptions`), never by spreading app input.
 */
import { postToFrame } from './appFrame.ts';

/** A rectangle in the requesting app's own CSS pixel space. */
export interface SurfaceRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ActiveSurface {
  /** The app's own id for this surface, local to its window; what the app sees. */
  surfaceId: string;
  /** The shell-owned id the host keys its native view by: owner window + local id. */
  nativeId: string;
  frame: HTMLIFrameElement;
  url: string;
  /** App-local CSS px, as last requested by the app. */
  rect: SurfaceRect;
  /** Last rect pushed to native, to suppress redundant bridge calls. */
  lastPushed: string;
  /** Which overlay is currently covering it, or null. Diffed to notify once. */
  occludedBy: string | null;
  /** True once the owning app has acted on the notification and hidden it. */
  hiddenByApp: boolean;
}

/**
 * Shell overlays that can cover a native surface.
 *
 * A surface is a native view painted over the whole activity, so nothing in
 * the shell's DOM can draw on top of it — an overlay opening over the Browser
 * window would simply be invisible. The OS reports the overlap and the owning
 * app hides the surface for as long as it lasts.
 *
 * The dialog entry is a catch-all: About and Viewport are both Radix portals
 * into <body>, so any future dialog built on @aura/ui's Dialog is covered
 * without touching this list.
 */
export const OVERLAY_SELECTORS: ReadonlyArray<{ name: string; selector: string }> = [
  { name: 'launcher',       selector: '#lo-panel[aria-hidden="false"]' },
  { name: 'processManager', selector: '#pm-panel[aria-hidden="false"]' },
  { name: 'lockscreen',     selector: '#lockscreen[aria-hidden="false"]' },
  { name: 'dialog',         selector: '[role="dialog"][data-state="open"]' },
  { name: 'workspaces',     selector: '#ws-bundle[data-open="true"] #ws-content' },
  { name: 'workspaceMenu',  selector: '#ws-ctx:not([hidden])' },
  // Notification dialogues (phase 4): window overlay panel / blocking cover,
  // floating panel / phone sheet / full view, AuraOS desktop decision.
  { name: 'notificationDialog', selector: '.aura-dlg[data-open="true"]' },
  // Notification list (drop-up panel / phone sheet) and the visible pop-up
  // cards (phase 3). Per card, not the region: the region spans the whole
  // stack column and would blank a surface beside a single short pop-up.
  { name: 'notificationCenter', selector: '#notif-center:not([hidden])' },
  { name: 'notificationToast',  selector: '#notif-toasts:not([hidden]) > .aura-ntf' },
];

/** True when the element is actually painted — not display:none/visibility:hidden. */
function isPainted(el: Element): boolean {
  const cs = getComputedStyle(el);
  return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
}

function intersects(a: SurfaceRect, b: DOMRect): boolean {
  return a.x < b.right && b.left < a.x + a.width
      && a.y < b.bottom && b.top < a.y + a.height;
}

/**
 * Which overlay, if any, currently covers `rect` (top-level CSS px).
 *
 * Intersection rather than "any overlay is open": the launcher and process
 * manager are side panels, and one opening on the far side of the screen has
 * no business blanking the page. Modal dialogs carry a full-screen dimming
 * backdrop, so they intersect by construction and always win.
 */
export function occluderOf(rect: SurfaceRect): string | null {
  for (const { name, selector } of OVERLAY_SELECTORS) {
    for (const el of document.querySelectorAll(selector)) {
      if (!isPainted(el)) continue;
      // A closed panel is translated off-screen, so its rect stops
      // intersecting on its own as the slide-out transition runs.
      if (intersects(rect, el.getBoundingClientRect())) return name;
    }
  }
  return null;
}

/**
 * Every live surface, keyed by its shell-owned native id (owner window + the
 * app's local id). One per app window: a second Browser window gets its own
 * native view rather than stealing the first one's, which is why the host keys
 * its surfaces the same way.
 */
const surfaces = new Map<string, ActiveSurface>();
let rafId = 0;

/**
 * Geometry tracker. A ResizeObserver is not enough: it fires on size changes
 * only, so a tiling reflow that *moves* a window without resizing it would
 * leave the surface behind. Nothing in the DOM reports "my position changed",
 * so the rect is polled instead — one getBoundingClientRect per frame, and
 * only while a surface is actually attached, which is rare and short-lived.
 * The push itself is deduped, so a still window costs a compare and nothing
 * crosses the bridge.
 */
function startTracking(): void {
  if (rafId) return;
  const tick = (): void => {
    if (surfaces.size === 0) { rafId = 0; return; }
    for (const surface of [...surfaces.values()]) {
      // A frame detached from the document means its window is gone.
      if (!surface.frame.isConnected) { closeSurface(surface); continue; }
      checkOcclusion(surface);
      push(surface);
    }
    rafId = requestAnimationFrame(tick);
  };
  rafId = requestAnimationFrame(tick);
}

function stopTracking(): void {
  if (rafId) cancelAnimationFrame(rafId);
  rafId = 0;
}

/** Commands a host app can drive its surface with. */
export type SurfaceCommand =
  | 'navigate' | 'goBack' | 'goForward' | 'reload' | 'setZoom' | 'getState' | 'setVisible';

type NativeMethod = 'open' | 'close' | 'setBounds' | SurfaceCommand;

/** Every command an app may send; anything else is dropped by the relay. */
export const SURFACE_COMMANDS: ReadonlyArray<SurfaceCommand> =
  ['navigate', 'goBack', 'goForward', 'reload', 'setZoom', 'getState', 'setVisible'];

/** The app-chosen local surface id: short, and without the namespace separator. */
const LOCAL_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
/** Separates the owner window from the local id; never part of a local id. */
const NS_SEP = '/';

/**
 * The shell-owned native id for an app's local surface id: `<owner>/<local>`.
 * `owner` is the sending window's view id (resolved by the shell from the
 * message source, never taken from the payload). The local id may not contain
 * the separator, so two different (owner, local) pairs never meet on one id.
 * @returns null for a missing owner or an id outside the allowed form.
 */
// @security-control native-surface-relay
export function nativeSurfaceId(owner: string, localId: unknown): string | null {
  if (!owner || typeof localId !== 'string' || !LOCAL_ID_RE.test(localId)) return null;
  return `${owner}${NS_SEP}${localId}`;
}

/**
 * The URL a surface may open or navigate to: http(s) only, parsed (not just a
 * prefix test), at most 8 KiB. `javascript:`, `file:`, `data:`, `intent:`,
 * `content:` and every other scheme are refused before anything reaches the host.
 * @returns the normalised href, or null.
 */
export function safeHttpUrl(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const raw = v.trim();
  if (!raw || raw.length > 8192) return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!u.hostname) return null;
  return u.href;
}

/**
 * The native call options for one app command, built from a fixed allowlist
 * per method: the shell's native id plus only the fields that method takes,
 * each type-checked. Nothing from the payload is spread, so `payload.surfaceId`
 * (or any other extra key) can never reach the host.
 * @returns null when the action is unknown or its arguments are invalid.
 */
// @security-control native-surface-relay
export function nativeCommandOptions(
  action: string, nativeId: string, payload: Record<string, unknown> = {},
): Record<string, unknown> | null {
  switch (action) {
    case 'navigate': {
      const url = safeHttpUrl(payload['url']);
      return url ? { surfaceId: nativeId, url } : null;
    }
    case 'setZoom': {
      // The Webviewer sends `factor`; a finite, sane zoom only.
      const factor = Number(payload['factor']);
      if (!Number.isFinite(factor) || factor < 0.1 || factor > 10) return null;
      return { surfaceId: nativeId, factor };
    }
    case 'setVisible':
      return { surfaceId: nativeId, visible: payload['visible'] !== false };
    case 'goBack': case 'goForward': case 'reload': case 'getState':
      return { surfaceId: nativeId };
    default:
      return null;
  }
}

type CapacitorBridge = {
  Plugins?: { AuraBrowser?: Record<string, ((o?: unknown) => Promise<unknown>) | undefined> };
  nativePromise?: (plugin: string, method: string, options: unknown) => Promise<unknown>;
  addListener?: (plugin: string, event: string, cb: (data: unknown) => void) => unknown;
};

function bridge(): CapacitorBridge | null {
  const cap = (window as { Capacitor?: CapacitorBridge }).Capacitor;
  if (!cap) return null;
  // Capacitor.Plugins only exists when @capacitor/core is bundled; the host
  // injects the bare native-bridge.js, which offers nativePromise instead.
  return (cap.Plugins?.AuraBrowser || cap.nativePromise) ? cap : null;
}

/** True when the host can actually paint a native surface. */
export function isSupported(): boolean {
  return bridge() !== null;
}

async function callNative(method: NativeMethod, options: unknown): Promise<unknown> {
  const cap = bridge();
  if (!cap) return undefined;
  try {
    const direct = cap.Plugins?.AuraBrowser?.[method];
    if (direct) return await direct(options);
    return await cap.nativePromise!('AuraBrowser', method, options ?? {});
  } catch (err) {
    console.warn('[surface] native', method, 'failed', err);
    return undefined;
  }
}

/**
 * Drive the attached surface. Only the frame that owns it may command it —
 * a surface is as much a part of an app's window as its own DOM.
 */
export function command(
  frame: HTMLIFrameElement,
  owner: string,
  surfaceId: string,
  action: SurfaceCommand,
  payload: Record<string, unknown> = {},
): boolean {
  const surface = owned(frame, owner, surfaceId);
  if (!surface) return false;
  const options = nativeCommandOptions(action, surface.nativeId, payload);
  if (!options) return false;
  if (action === 'setVisible') {
    const visible = options['visible'] === true;
    surface.hiddenByApp = !visible;
    void callNative('setVisible', options);
    // Re-place it before it is painted again: the window may have moved while
    // it was hidden, and bounds pushes were suppressed for the duration.
    if (visible) push(surface, true);
    return true;
  }
  if (action === 'navigate') surface.url = String(options['url']);
  void callNative(action, options);
  return true;
}

/** The surface `frame` owns under its local id, or undefined. */
function owned(frame: HTMLIFrameElement, owner: string, surfaceId: string): ActiveSurface | undefined {
  const nativeId = nativeSurfaceId(owner, surfaceId);
  const surface = nativeId ? surfaces.get(nativeId) : undefined;
  return surface && surface.frame === frame ? surface : undefined;
}

/**
 * Relay native navigation state to whichever app owns the surface. The app's
 * address bar, title and back/forward buttons run on these — from inside an
 * iframe there is no other way to observe a native view.
 */
function startStateRelay(): void {
  if (stateRelayInstalled) return;
  const cap = bridge();
  if (!cap?.addListener) return;
  stateRelayInstalled = true;
  try {
    cap.addListener('AuraBrowser', 'browserState', (data: unknown) => {
      // The host stamps every event with its surfaceId, which is the only way
      // to know which window's address bar this belongs to now that several
      // can be open at once.
      const id = (data as { surfaceId?: unknown } | null)?.surfaceId;
      const surface = typeof id === 'string' ? surfaces.get(id) : undefined;
      if (!surface) return;
      // The app sees its own local id, never the shell's namespaced one.
      const state = { ...(data as Record<string, unknown>), surfaceId: surface.surfaceId };
      postToFrame(surface.frame, { type: 'aura.surface.state', surfaceId: surface.surfaceId, state });
    });
  } catch (err) {
    console.warn('[surface] state relay unavailable', err);
    stateRelayInstalled = false;
  }
}

let stateRelayInstalled = false;

/**
 * Translate an app-local rect into top-level CSS pixels.
 *
 * The iframe carries `transform: scale(iframeScale)` with a compensating
 * `width: calc(100%/iframeScale)`, and the shell may scale an ancestor on top
 * of that. Rather than reading either factor from CSS vars — two places to
 * drift — the scale is measured: getBoundingClientRect() is the painted box
 * (all ancestor transforms applied) while clientWidth is the layout box the
 * app renders into, so their ratio is the true app-px to top-level-px factor.
 *
 * @returns null when the frame is not currently painted (a slot on an
 *          inactive workspace measures 0×0).
 */
function toTopLevel(frame: HTMLIFrameElement, rect: SurfaceRect): SurfaceRect | null {
  const box = frame.getBoundingClientRect();
  const layoutW = frame.clientWidth;
  const layoutH = frame.clientHeight;
  if (!layoutW || !layoutH || !box.width || !box.height) return null;

  const scaleX = box.width / layoutW;
  const scaleY = box.height / layoutH;
  return {
    x:      box.left + rect.x * scaleX,
    y:      box.top  + rect.y * scaleY,
    width:  rect.width  * scaleX,
    height: rect.height * scaleY,
  };
}

/**
 * Tell the owning app when an overlay starts or stops covering its surface.
 * Measured on the same rAF tick as the geometry, so it tracks a panel through
 * its slide-in transition rather than waiting for a transition-end event.
 */
function checkOcclusion(surface: ActiveSurface): void {
  const top = toTopLevel(surface.frame, surface.rect);
  // Unmeasurable (the slot is on another workspace, so it has no box). Keep the
  // last verdict rather than reporting "clear": push() has already collapsed
  // the surface to nothing, and claiming it is visible would un-hide it the
  // moment the slot comes back under an overlay that is still open.
  if (!top) return;
  const by = occluderOf(top);
  if (by === surface.occludedBy) return;
  surface.occludedBy = by;
  postToFrame(surface.frame, {
    type: 'aura.surface.occluded',
    surfaceId: surface.surfaceId,
    occluded: by !== null,
    by,
  });
}

/** Push the current geometry to the host, deduped. */
function push(surface: ActiveSurface, force = false): void {
  // A hidden surface is not painted, so re-placing it is pure bridge traffic.
  // The un-hide path forces a push so a window moved while hidden reappears
  // in the right place.
  if (surface.hiddenByApp && !force) return;
  const top = toTopLevel(surface.frame, surface.rect);
  // Not painted right now — the slot is display:none on another workspace, or
  // minimised. Send nothing: a zero-size rect is not a position, and the host
  // reads an unusable rect as "no bounds given", which means fullscreen. The
  // owning app hides the surface instead (it sees its own box collapse).
  if (!top) return;
  const bounds = { ...top, dpr: window.devicePixelRatio || 1 };

  const key = `${bounds.x}|${bounds.y}|${bounds.width}|${bounds.height}|${bounds.dpr}`;
  if (!force && key === surface.lastPushed) return;
  surface.lastPushed = key;
  void callNative('setBounds', { surfaceId: surface.nativeId, bounds });
}

/**
 * Attach (or replace) the native surface for one app frame. `owner` is the
 * sending window's id as the shell resolved it; the surface is keyed by
 * `nativeSurfaceId(owner, surfaceId)`, so it can only ever replace a surface of
 * the same window. The caller has already checked the app's permission.
 */
export function attach(
  frame: HTMLIFrameElement,
  owner: string,
  surfaceId: string,
  url: string,
  rect: SurfaceRect,
  opts: { chrome?: boolean } = {},
): boolean {
  if (!isSupported()) return false;
  const nativeId = nativeSurfaceId(owner, surfaceId);
  const safeUrl = safeHttpUrl(url);
  if (!nativeId || !safeUrl) return false;
  const top = toTopLevel(frame, rect);
  if (!top) {
    console.warn('[surface] refusing to attach to an unpainted frame');
    return false;
  }
  // Re-attaching from the same window replaces that window's surface rather
  // than stacking a second native view behind the first. A surface under the
  // same native id is this window's own (the id carries the owner), e.g. one
  // left by its previous frame after a reload: closed too, never adopted.
  for (const existing of [...surfaces.values()]) {
    if ((existing.frame === frame && existing.nativeId !== nativeId)
     || (existing.nativeId === nativeId && existing.frame !== frame)) closeSurface(existing);
  }
  const bounds = { ...top, dpr: window.devicePixelRatio || 1 };
  const surface: ActiveSurface = {
    surfaceId, nativeId, frame, url: safeUrl, rect,
    lastPushed: `${bounds.x}|${bounds.y}|${bounds.width}|${bounds.height}|${bounds.dpr}`,
    occludedBy: null, hiddenByApp: false,
  };
  surfaces.set(nativeId, surface);
  // chrome:false → the host renders only the page. A host app driving the
  // surface with its own address bar must not get a second one stacked on top.
  void callNative('open', { surfaceId: nativeId, url: safeUrl, bounds, chrome: opts.chrome !== false });
  startStateRelay();
  installUnloadTeardown();
  startTracking();
  return true;
}

/** Update the surface rect within the app's own layout. */
export function setRect(frame: HTMLIFrameElement, owner: string, surfaceId: string, rect: SurfaceRect): void {
  const surface = owned(frame, owner, surfaceId);
  if (!surface) return;
  surface.rect = rect;
  push(surface);
}

/**
 * Close the surface when the shell document itself goes away — reload, in-place
 * navigation, or the host tearing the WebView down.
 *
 * The native view is attached to the activity, not to this document, so it
 * survives a reload on its own: without this it keeps rendering over a fresh
 * shell with nobody owning it. It only looked harmless before because the
 * Browser app usually restarts and re-attaches over the top — an app that does
 * not come back leaves its window stranded.
 *
 * `pagehide` rather than `unload`: it fires for bfcache and is not deprecated.
 * The bridge call is a synchronous post to native, so it makes it out.
 */
function installUnloadTeardown(): void {
  if (unloadInstalled || typeof window === 'undefined') return;
  unloadInstalled = true;
  window.addEventListener('pagehide', () => {
    const ids = [...surfaces.keys()];
    surfaces.clear();
    stopTracking();
    for (const nativeId of ids) void callNative('close', { surfaceId: nativeId });
  });
}

let unloadInstalled = false;

function closeSurface(surface: ActiveSurface): void {
  surfaces.delete(surface.nativeId);
  void callNative('close', { surfaceId: surface.nativeId });
  if (surfaces.size === 0) stopTracking();
}

/**
 * Close one surface of `frame` (by its local id), or every surface owned by
 * `frame` when no id is given — the latter is the window-teardown path, where
 * the app is already gone and cannot tell us which ids it held.
 */
export function detach(frame: HTMLIFrameElement, owner?: string, surfaceId?: string): void {
  if (surfaceId !== undefined) {
    const surface = owned(frame, owner ?? '', surfaceId);
    if (surface) closeSurface(surface);
    return;
  }
  for (const surface of [...surfaces.values()]) {
    if (surface.frame === frame) closeSurface(surface);
  }
  if (surfaces.size === 0) stopTracking();
}

/**
 * Re-sync after a layout change. Called from the viewport broadcaster, which
 * already fires for every reflow, zoom, workspace switch and window resize —
 * the surface has to follow all of them or it visibly detaches from its window.
 */
export function syncFor(frame: HTMLIFrameElement): void {
  for (const surface of surfaces.values()) {
    if (surface.frame === frame) push(surface);
  }
}

/** Tear down a surface whose window is closing. */
export function detachIfOwnedBy(frame: HTMLIFrameElement): void {
  detach(frame);
}

/** How many native surfaces are live right now. */
export function count(): number {
  return surfaces.size;
}
