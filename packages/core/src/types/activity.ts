/**
 * An Activity is a single UI screen of an app (analogous to Android's Activity).
 *
 * Apps with `manifest.activityMode='multi'` can host multiple concurrent activities
 * on a single backend instance. Each activity has its own activityId; the OS propagates
 * it via the `X-Aura-Activity-Id` header on every proxied request.
 *
 * Apps MAY implement these optional lifecycle hooks:
 *   POST /api/lifecycle/onActivityCreate                 — body: { activityId, data?, intent?, presents? }
 *                                                          may return { path, title, metadata }
 *   POST /api/lifecycle/onActivityDestroy/[activityId]
 *   POST /api/lifecycle/onIntent                         — body: { intent, newInstance }
 *
 * If the hook returns a `path`, the OS opens the iframe at that path inside the proxy.
 * Apps without the hook get activities transparently — iframe defaults to `/`.
 *
 * Intent delivery (`AppManager.startIntent`) — every handler gets the whole
 * intent object, whether implicit (resolved via intentFilters) or explicit
 * (`intent.appId` names the target, no filter needed):
 *   • activityMode='multi' → a new activity; `data` = intent.extras (as before),
 *     `intent` = the full `{ action, appId?, category?, type?, uri?, extras? }`.
 *   • activityMode='none' apps and services → `onIntent { intent, newInstance }`
 *     on the started-or-reused instance (Android onNewIntent / onStartCommand).
 *     `newInstance` is false when the instance was already running. The reply
 *     body is ignored; a 404 just means the app doesn't consume intents.
 */
/**
 * `onActivityCreate`'s optional `presents`: what the new activity shows.
 * `'existing-window'`: a window the instance ALREADY has (the app opened it
 * by itself; the desktop gives it an activity of its own and attaches it).
 * The app, and a runtime that starts one workload or window per activity
 * (e.g. a remote ARI provider), must not start or open anything for such an
 * activity: the window is already there. Absent: an ordinary new activity.
 * Plain data, forwarded unchanged through every runtime (ARI lifecycle body).
 */
export type ActivityPresents = 'existing-window';
export const ACTIVITY_PRESENTS: readonly ActivityPresents[] = ['existing-window'];

export interface AppActivity {
  /** Format: `${parentInstanceId}#a${counter}`, e.g. "com.aura.notepad#a3". */
  activityId: string;
  parentInstanceId: string;
  appId: string;
  /**
   * Initial path inside the app the iframe is pointed at (relative, leading slash optional).
   * Returned by `onActivityCreate`; defaults to `/` if the app doesn't return one.
   */
  path: string;
  createdAt: Date;
  lastTransitionAt: Date;
  /** Optional metadata returned by the app (e.g. tab title). */
  title?: string;
  metadata?: Record<string, unknown>;
  /**
   * Whether the user is allowed to minimize this activity. Default: false
   * (activity windows can only be closed). The app declares this via the
   * `onActivityCreate` hook returning `{ minimizable: true }`. The OS shell
   * additionally requires `manifest.backgroundService=true` before showing
   * the minimize button — minimizing a non-background app is pointless,
   * since the backend dies as soon as no window is visible.
   */
  minimizable?: boolean;
  /**
   * Android back-stack equivalent. When set, this activity was launched on
   * top of another one in the same instance, and `goBack()` should close
   * this activity AND refocus its parent. Activities opened at the top level
   * (from the launcher, the dock, intents without a parent context) leave
   * this field unset — their close is a plain dismiss.
   *
   * Today task affinity is per-instance — `taskId === parentInstanceId`. If
   * we later allow stacked activities to migrate across instances (Android
   * `taskAffinity`), `taskId` becomes the source of truth instead.
   */
  stackParentId?: string;
  /** Stable task identifier. Defaults to `parentInstanceId`. */
  taskId: string;
  /**
   * In-activity back stack — the prior `{ path, title }` pairs the iframe
   * visited, in push order. Populated by `AppManager.navigateActivity()`
   * (the "replace-current with history" launch mode); popped by `goBack()`
   * before falling through to the close-activity / Nav-mode chain.
   *
   * Storing the title alongside the path lets the OS-rendered breadcrumb
   * trail show meaningful labels (e.g. "Settings › Theme") without an extra
   * round-trip to the app. Apps drive this via `osClient.activity.navigate(
   * path, { title })`.
   */
  history?: Array<{ path: string; title?: string }>;
  /**
   * Whether the OS chrome renders the breadcrumb trail + back button in the
   * window title bar.
   *
   *   'os'  (default) — Shell renders `← Title1 › Title2 › Current` from
   *                     `path/title + history`. Clicking a prior crumb pops
   *                     back to that level. Apps get this for free without
   *                     shipping any per-page chrome.
   *   'off'           — No OS-rendered trail. Use for apps that ship their
   *                     own header (media player, photo editor, anything
   *                     that wants its own typography). The back-stack
   *                     itself still works via OS Back / `osClient.activity.
   *                     back()` — only the visual is suppressed.
   *
   * Set per-activity via the `onActivityCreate` return (mirrors the
   * `minimizable` pattern), or at runtime via
   * `osClient.activity.setBreadcrumb('off')`.
   */
  breadcrumb?: 'os' | 'off';
  /**
   * App-defined state of this activity, saved by the app itself
   * (`osClient.activity.saveState()` → PUT /api/activities/<id>/state, or the
   * optional `onSaveState` lifecycle hook before a planned restart). JSON,
   * at most ACTIVITY_STATE_MAX_BYTES serialised. Part of the desktop session
   * snapshot: after an OS restart the activity is recreated and the app gets it
   * back as `restore.state` in `onActivityCreate`.
   */
  savedState?: unknown;
  /**
   * How the shell shows this activity. 'window' (default) = a slot in a
   * workspace layout. 'flight' = a free-flight activity: floats above every
   * workspace in the shell's flight layer, is never a workspace member, and
   * can perch on a screen edge as a tab. Needs `system.overlay`.
   */
  presentation?: 'window' | 'flight';
  /** Geometry + tab state while `presentation === 'flight'`. */
  flight?: FlightState;
}

/**
 * What `AppManager.closeActivity` did (D101). The shell asks the user about a
 * background process from this, never from its own count of windows:
 * `lastOfInstance` counts every activity of the instance (all windows, all
 * flights, in every tab). Moving a window to another workspace and a flight
 * takeoff or landing are not closes and never produce one.
 */
export interface ActivityCloseResult {
  /** False when the activity was already gone (nothing was closed). */
  closed: boolean;
  activityId: string;
  parentInstanceId: string | null;
  appId: string | null;
  /** The instance has no activity left after this close. */
  lastOfInstance: boolean;
  /** The close auto-stopped the instance (an activity app without `backgroundService`). */
  instanceStopped: boolean;
  /** The instance still runs after the close: its background process stays. */
  instanceRunning: boolean;
}

export type FlightEdge ='left' | 'right' | 'top' | 'bottom';

/** Viewport CSS pixels (the shell clamps on every viewport change). */
export interface FlightRect { x: number; y: number; w: number; h: number }

/** What the perched tab shows next to the app icon. */
export interface FlightBadge {
  /** Short text, e.g. "03:12", "REC", "MUTE" (≤ 12 chars). */
  label?: string;
  /** Counter dot; 0 hides it. */
  count?: number;
  /** Ring 0..1; null/absent hides it. */
  progress?: number | null;
  /** CSS colour for the tab; default = the app's accent. */
  tint?: string;
}

/** How loud a flight asks for attention (`FlightNotice.level`). */
export type FlightNoticeLevel = 'info' | 'attention' | 'urgent';
/**
 * A flight-only "look here": colours the perched tab (and an open drawer's
 * stripe), blinks it on arrival, shows a short text bubble and a count.
 * Separate from `badge` (which apps re-send freely) and from the OS
 * notification API. Set with `AppManager.notifyFlight`; `null` clears.
 */
export interface FlightNotice {
  /** info = app accent, attention = warning colour, urgent = danger colour + glow. */
  level: FlightNoticeLevel;
  /** Short text in a bubble next to the tab (≤ 24 chars), gone after `ttlMs`. */
  text?: string;
  /** Count on the tab (1..9999); overrides `badge.count` while set. */
  count?: number;
  /** One-shot flashes on arrival, 0..10 (default 3). */
  blink?: number;
  /** How long the text bubble stays, ms (1 000..60 000, default 6 000). */
  ttlMs?: number;
  /** Opening (unfolding) the flight clears the notice (default true). */
  clearOnOpen?: boolean;
  /** Set by the OS: when this notice arrived. A new `at` = blink again. */
  at?: number;
}

export interface FlightAction { id: string; label: string }

/**
 * How a flight shows up. 'free': a floating panel anywhere (folds into its
 * edge tab). 'edge': a drawer flush against its anchor edge, slid out from
 * its tab and hidden back into it.
 */
export type FlightMode = 'free' | 'edge';
export const FLIGHT_MODES: readonly FlightMode[] = ['free', 'edge'];

/** Where the flight's tab sits: an edge and the position along it (0..1). */
export interface FlightAnchor { edge: FlightEdge; pos: number }

/** Edge-mode drawer size: along the edge (`'full'` = the whole edge) × into the screen. */
export interface FlightEdgeSize { length: number | 'full'; depth: number }

export interface FlightState {
  mode: FlightMode;
  /** Modes the user may switch between (default: all). Always contains `mode`. */
  modes?: FlightMode[];
  /** Free-mode rect; null = the shell picks one (centred, `size`). */
  rect: FlightRect | null;
  /** Requested size for the first placement when `rect` is null. */
  size?: { w: number; h: number };
  minSize?: { w: number; h: number };
  /** The tab's place — both modes. */
  anchor: FlightAnchor;
  /** Where the drawer was last docked in edge mode (informational; docking uses `anchor`). */
  edgeAnchor?: FlightAnchor;
  /** Collapsed into the tab (free: perched, edge: hidden). */
  folded: boolean;
  /** Edge-mode drawer size. */
  edgeSize: FlightEdgeSize;
  /**
   * Compatibility alias, always derived: `folded ? anchor : null`. Accepted in
   * a patch too (null = unfold; an edge = fold there).
   */
  perch: FlightAnchor | null;
  badge?: FlightBadge;
  /** Attention asked by the app (`AppManager.notifyFlight`). */
  notice?: FlightNotice;
  /** App buttons on the flight's ongoing notification (≤ 2). */
  actions?: FlightAction[];
}

/** Patch accepted by `AppManager.updateFlight` (`badge`/`actions` replace, `null` clears). */
export interface FlightPatch {
  rect?: FlightRect | null;
  perch?: { edge: FlightEdge; pos: number } | null;
  mode?: FlightMode;
  anchor?: FlightAnchor;
  folded?: boolean;
  edgeSize?: Partial<FlightEdgeSize>;
  badge?: FlightBadge | null;
  actions?: FlightAction[] | null;
  minSize?: { w: number; h: number } | null;
  title?: string;
}

/** Ceiling for `AppActivity.savedState` (serialised JSON). */
export const ACTIVITY_STATE_MAX_BYTES = 64 * 1024;

/**
 * Seed for recreating an activity after an OS restart (desktop session restore).
 * `activityId` is kept when free on this instance, so ids the app or the
 * workspaces hold stay valid; otherwise a new one is minted.
 */
export interface ActivityRestoreSeed {
  /** The id the activity had before the restart. */
  previousActivityId: string;
  /** Reuse this id when it belongs to the instance and is free. */
  activityId?: string;
  path?: string;
  title?: string;
  history?: Array<{ path: string; title?: string }>;
  breadcrumb?: 'os' | 'off';
  metadata?: Record<string, unknown>;
  savedState?: unknown;
  /** A flight comes back as a flight, where it was (perched or airborne). */
  presentation?: 'window' | 'flight';
  flight?: FlightState;
}
