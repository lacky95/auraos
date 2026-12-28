import EventEmitter from 'eventemitter3';
import type { AppLifecycleState } from '../types/lifecycle.js';
import type { FlightState } from '../types/activity.js';
import type { SetupStateEvent } from '../setup/contracts.js';

/**
 * Compact framework fingerprint carried on theme/mode change events. Apps that
 * care about framework drift (e.g. when we eventually lift the single-framework
 * invariant) can react without an extra fetch.
 */
export interface EventFramework {
  id:      string;
  version: string;
}

/** Payload of every `notification:*` bus event. */
export interface NotificationBusEvent {
  /** `notif:events` stream id (`<ms>-<seq>`) — the SSE `id` / Last-Event-ID. */
  eventId: string;
  /** Notification id (`ntf_…`). */
  id: string;
  state: 'active' | 'resolved' | 'removed';
}

/** Every `notification:*` bus event name, in lifecycle order. */
export const NOTIFICATION_BUS_EVENTS = [
  'notification:created', 'notification:updated', 'notification:displayed',
  'notification:seen', 'notification:resolved', 'notification:removed',
  'notification:interacted',
] as const;
export type NotificationBusEventName = typeof NOTIFICATION_BUS_EVENTS[number];

/**
 * Who owns each event (D97 A2, `pnpm arch` rule `event-owner`): one module
 * states each fact, and a literal `emit('<event>'` appears only in the
 * owner's files. A row ending in `:` covers a prefix; an exact name wins.
 * `shell` is the server layer (`packages/shell`): presentation and transport
 * facts the kernel does not own. Exceptions are baselined with their owner
 * phase in tools/dep-baseline.json.
 *
 * dep-check:event-owners
 *   app:setup-state         core/system
 *   app:installed           core/catalog
 *   app:removed             core/catalog
 *   app:enabledChanged      core/catalog
 *   app:build               core/builds
 *   app:mruChanged          shell
 *   app:                    core/app-manager
 *   activity:flightChanged  core/flight
 *   activity:flightClosing  core/flight
 *   activity:flightKept     core/flight
 *   activity:flightAction   core/flight
 *   activity:               core/activities
 *   os:shuttingDown         core/system
 *   os:systemModeChanged    shell
 *   session:                shell
 *   shell:                  shell
 *   theme:                  shell
 *   mode:                   shell
 *   notification:           core/notifications
 *   permissions:            core/auth
 *   auth:                   core/auth
 *   ui:                     shell
 *   workspaces:             shell
 *   workspace:              shell
 *   kv:changed              core/ipc
 *   user:changed            shell
 *   context:                core/context
 *   nexus:                  core/nexus
 */
export interface OsEvents {
  'app:stateChanged': { instanceId: string; appId: string; state: AppLifecycleState; port: number | null };
  'app:crashed': { instanceId: string; appId: string; error: string };
  /** The set of sidecars attached to an instance changed (appeared, vanished, or changed state). */
  'app:sidecarsChanged': { instanceId: string; appId: string; count: number };
  /**
   * 5b RS: the kernel started an instance again that ended with the previous
   * kernel (a runtime without `survivesShellRestart`, PRoot). `from` is the
   * former instance id (its windows map to `to`). One emit site: AppManager.
   */
  'app:respawned': { from: string; to: string; appId: string };
  /**
   * Restart that keeps windows (shell lib/appRestart.ts). `restarting` comes
   * before the old instances go down, so the desktop keeps their windows as
   * placeholders; `restarted` maps each old viewId to the new one.
   */
  'app:restarting': { appId: string; instanceIds: string[]; viewIds: string[] };
  'app:restarted': {
    appId: string;
    oldInstanceIds: string[];
    instanceId: string;
    restored: Array<{
      from: string;
      to: string;
      instanceId: string;
      activityId?: string;
      path: string;
      title?: string;
      minimizable?: boolean;
      history?: Array<{ path: string; title?: string }>;
      breadcrumb?: 'os' | 'off';
    }>;
    failed: Array<{ from: string; error: string }>;
    workspacesUpdated: boolean;
  };
  'app:restartFailed': { appId: string; instanceIds: string[]; error: string };
  'app:installed': { appId: string };
  'app:removed': { appId: string };
  /** A user toggled an app's enable state (Settings → Apps or `aura enable/disable app`). */
  'app:enabledChanged': { appId: string; enabled: boolean };
  /** D108: an app's operational (setup) state changed (setup/contracts.ts `SetupStateEvent`). Emitted only by the setup engine. */
  'app:setup-state': SetupStateEvent;
  /** A user launched an app — dock uses this to re-order its MRU tiles live. */
  'app:mruChanged': { appId: string; at: number };
  /** restored: reopened by the desktop-session restore after an OS restart, not by a user or an app. */
  'activity:opened': { activityId: string; parentInstanceId: string; appId: string; path: string; title?: string; minimizable?: boolean; stackParentId?: string; restored?: boolean; presentation?: 'window' | 'flight'; flight?: FlightState };
  /**
   * A flight moved, perched, changed its tab/actions, or the activity switched
   * presentation (`land`: flight → window, `takeoff`: window → flight).
   */
  'activity:flightChanged': {
    activityId: string; parentInstanceId: string; appId: string; path: string;
    presentation: 'window' | 'flight';
    flight?: FlightState;
    title?: string;
    change: 'update' | 'land' | 'takeoff';
    /** Echo suppression: the shell tab that wrote it. */
    by?: string;
  };
  /**
   * The user asked to close a flight. The app has `vetoMs` to keep it
   * (POST /api/activities/<id>/flight/keep) — e.g. to ask "hang up?".
   */
  'activity:flightClosing': { activityId: string; parentInstanceId: string; appId: string; reason: string; vetoMs: number };
  /** The app kept a flight that was closing (it un-perches + gets focus). */
  'activity:flightKept': { activityId: string; parentInstanceId: string; appId: string };
  /** A button the app added to its flight's ongoing notification was pressed. */
  'activity:flightAction': { activityId: string; parentInstanceId: string; appId: string; actionId: string };
  'activity:closed': { activityId: string; parentInstanceId: string; appId: string };
  /**
   * Emitted by `goBack` after the popped activity is closed: the shell should
   * re-focus the named activity (typically the back-stack parent). Independent
   * event from `activity:opened` because the activity is already open and the
   * shell handles "focus existing view" with a different code path.
   */
  'activity:focus':  { activityId: string; parentInstanceId: string; appId: string };
  /**
   * Activity navigated in place — the iframe URL changed without spawning
   * a new view. Fired by `AppManager.navigateActivity()` (forward step) AND
   * by `AppManager.goBack()` when it pops the history stack instead of
   * closing. The shell updates `view.iframeUrl` + iframe `src` + title in
   * response so the existing slot reflects the new path.
   */
  'activity:navigated': {
    activityId:       string;
    parentInstanceId: string;
    appId:            string;
    path:             string;
    title?:           string;
    /** Full updated history so the shell's breadcrumb trail can rerender in
     *  one event (no second fetch). Empty array means "no prior steps". */
    history:          Array<{ path: string; title?: string }>;
    /** Mirror of `activity.breadcrumb` so the chrome can show/hide the trail. */
    breadcrumb:       'os' | 'off';
    /** True when the navigation is the result of a Back-pop; false on forward navigate. */
    fromHistory:      boolean;
  };
  /** Fired when an app toggles its breadcrumb mode at runtime (SDK setter). */
  'activity:breadcrumbChanged': {
    activityId:       string;
    parentInstanceId: string;
    appId:            string;
    breadcrumb:       'os' | 'off';
  };
  /** An app saved its activity state (`AppActivity.savedState`). No state on
   *  the bus — it can be large and is the app's business. */
  'activity:stateSaved': {
    activityId:       string;
    parentInstanceId: string;
    appId:            string;
  };
  /** A planned OS restart is starting: open shells flush unsaved desktop
   *  state (layout gestures, debounced workspace writes) now. */
  'os:shuttingDown': {
    restore: boolean;
    graceMs: number;
  };
  /** The system mode changed (shell lib/systemMode.ts, D60): the desktop
   *  shows or hides its Developer mode indicator. */
  'os:systemModeChanged': {
    mode: 'normal' | 'developer';
  };
  /** The desktop session was restored after boot. `idMap` maps activity ids
   *  from before the restart to the ones they have now (equal when kept). */
  'session:restored': {
    restored: number;
    failed:   Array<{ viewId: string; appId: string; error: string }>;
    idMap:    Record<string, string>;
  };
  /** A production shell finished an opt-in rebuild (AURA_SHELL_WATCH=1,
   *  packages/shell/server/watchRebuild.mjs) and serves the new build from
   *  now on: open desktops should offer / do a reload. `generation` counts
   *  swaps since the server started; `changed` lists the files (relative to
   *  the repo root) that triggered it, capped. */
  'shell:rebuilt': {
    generation: number;
    durationMs: number;
    changed:    string[];
  };
  /** An app's production build started / finished (AppManager.buildApp). */
  'app:build': {
    appId: string;
    phase: 'start' | 'done' | 'failed';
  };
  'theme:changed': {
    themeId:       string;                     // the ACTIVE (resolved) theme id
    themeName:     string;
    themeIdDark:   string;                     // user's dark slot pick
    themeIdLight:  string;                     // user's light slot pick
    colorMode:     'light' | 'dark' | 'auto';
    resolvedMode:  'light' | 'dark';
    activeTone:    'light' | 'dark';           // === resolvedMode but semantic
    framework:     EventFramework;
  };
  'mode:changed': {
    themeId:       string;                     // the ACTIVE (resolved) theme id
    themeIdDark:   string;
    themeIdLight:  string;
    colorMode:     'light' | 'dark' | 'auto';
    resolvedMode:  'light' | 'dark';
    activeTone:    'light' | 'dark';
    framework:     EventFramework;
  };
  // (Phase 5: the LEGACY content-carrying `'notification'` broadcast is gone —
  //  apps read only their own items, or what a `notifications.read` grant allows.)
  /**
   * Notification store lifecycle (core `NotificationService`). Deliberately
   * lightweight — NO content: the id, the new state and the `notif:events`
   * stream id. Consumers fetch the item (GET /api/notifications/<id>) or use
   * the dedicated SSE `/api/notifications/stream`, which sends full items.
   * Relayed on the shell Socket.IO channel only — NOT on the app firehose
   * (`/api/apps/events`), so other apps can't read notifications. For a
   * locked shell client the shell also drops events of items that would be
   * hidden (secret) on its lock screen (per-socket filter).
   */
  'notification:created':   NotificationBusEvent;
  'notification:updated':   NotificationBusEvent;
  'notification:displayed': NotificationBusEvent;
  'notification:seen':      NotificationBusEvent;
  'notification:resolved':  NotificationBusEvent;
  'notification:removed':   NotificationBusEvent;
  /** The user used a component (button without action, input, options) — still active. Phase 3. */
  'notification:interacted': NotificationBusEvent;
  /**
   * App overlays (the Shell Overlay API, owner 2026-12-23; shell
   * lib/overlays/service.ts). `overlay:changed` is content-free: the desktop
   * refetches GET /api/overlays. `overlay:interacted` carries what the user
   * did, which the owning app reads from its SSE stream. Relayed on the shell
   * Socket.IO channel (the desktop) only, never on the app firehose.
   */
  'overlay:changed': { id: string; appId: string; instanceId: string; change: 'created' | 'updated' | 'removed'; reason?: string };
  'overlay:interacted': { id: string; appId: string; instanceId: string; interaction: { kind: string; at: number; [k: string]: unknown } };
  /**
   * An admin granted or revoked a privileged permission (core auth
   * `GrantStore`). No secrets; takes effect on the very next check. Relayed on
   * the shell Socket.IO channel (Settings refreshes live).
   */
  'permissions:changed': {
    subjectKind: 'app' | 'apiKey';
    subjectId: string;
    permission: string;
    /** `expired`: an expiring grant (D112 `interface.use`) passed its time; announced once. */
    change: 'granted' | 'revoked' | 'expired';
  };
  /**
   * A writable security option changed (core security `SecurityPolicyStore`,
   * D64). No secrets: the id and the new value. Whoever holds a decision that
   * depends on it (an open delegated stream, D112 `interface-grants`) checks
   * it again. Never relayed to apps.
   */
  'security:optionChanged': { id: string; value: boolean | string };
  /**
   * Login sessions were revoked (logout, "sign out other sessions", a
   * password reset, a credential rotation). No ids: whoever holds a session
   * reference (an open event stream) checks its own again (core auth
   * `LoginSessionStore`). Never relayed to apps.
   */
  'auth:sessionsRevoked': { count: number };
  /**
   * A command for the shell's browser UI from a server-side caller — the Aura
   * Shell Daemon's MCP, through the shell's uiCommandBroker. Imperative,
   * unlike every other event here: the browser tab that CLAIMS `id`
   * (POST /api/os/ui/claim) runs `action` and answers via POST /api/os/ui/result.
   */
  'ui:command': { id: string; action: string; params?: Record<string, unknown> };
  /**
   * Workspace list or contents changed. Payload contains lightweight
   * summaries (no full member arrays) so the SSE wire stays small. The
   * shell fetches the full state from the Settings provider when it needs
   * to re-render layouts.
   */
  'workspaces:changed': {
    workspaces:        Array<{ id: string; name: string; layoutId: string; memberCount: number }>;
    activeWorkspaceId: string;
  };
  /** Active workspace changed (subset of `workspaces:changed`). */
  'workspace:activated': { workspaceId: string };
  /**
   * KV write or delete. `value: null` means a delete. Namespace + key
   * together form the KV address (`os:theme`, `app/com.aura.notepad:foo`).
   * SSE subscribers can topic-filter `kv:*` to get every change, or read
   * the namespace from the payload to narrow further.
   */
  'kv:changed': {
    namespace: 'os' | `app/${string}`; key: string; value: unknown | null;
    /**
     * Whose value changed (D46): a per-user preference (`os` keys the shell
     * keeps per user) or an app's per-user storage. Absent for OS-wide keys.
     */
    userId?: string;
    /** An app's shared storage (`osClient.storage.shared`). */
    shared?: true;
  };
  /**
   * A user's profile changed (D46). Carries no field values, so nothing an
   * app may not read rides along: a subscriber reads the profile again
   * (`osClient.user.get()`), filtered for it.
   */
  'user:changed': { userId: string; systemId?: string };
  /**
   * Aura Context value changed (env var / secret). `deleted` distinguishes a
   * removal from an upsert. Values are never included in the payload. `scope`
   * is `'system'` for the v1 global context (`app:<id>` reserved for later).
   */
  'context:changed': { scope: string; key: string; deleted: boolean };
  /**
   * Aura Context VOLUME added/removed (OS-managed shared volume). No values,
   * just the name + whether it was a removal. `scope` is implicitly system in
   * phase 1 (global, mounted into every app).
   */
  'context:volumes:changed': { name: string; deleted: boolean };
  /** A line of output from the dependency install an app install performs.
   *  Chatty by nature (npm progress) — for a live log view, not for state. */
  'nexus:install.progress':   { id: string; line: string };
  /** Nexus install completed. `record` is the persisted install metadata. */
  'nexus:install.complete':   { id: string; record: unknown };
  /** Nexus update completed (or no-op'd when up-to-date). */
  'nexus:update.complete':    { id: string; record: unknown | null };
  /** Nexus uninstall completed. */
  'nexus:uninstall.complete': { id: string };
  /** Nexus publish completed. `ref` is the printable install command. */
  'nexus:publish.complete':   { id?: string; ref: string };
}

class TypedEventBus extends EventEmitter<OsEvents> {}

/**
 * Singleton pinned on globalThis so emitters and SSE subscribers always hit
 * the same bus instance even when Vite/Astro loads `@aura/core` into multiple
 * module graphs in dev (SSR route handlers vs. plugin context vs. page SSR
 * each get their own copy of module-scoped state otherwise).
 */
const GLOBAL_KEY = '__aura_os_event_bus__';
type GlobalWithBus = typeof globalThis & { [GLOBAL_KEY]?: TypedEventBus };
const existing = (globalThis as GlobalWithBus)[GLOBAL_KEY];
export const OsEventBus: TypedEventBus = existing ?? new TypedEventBus();
if (!existing) (globalThis as GlobalWithBus)[GLOBAL_KEY] = OsEventBus;
