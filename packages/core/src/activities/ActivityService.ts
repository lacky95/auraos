/**
 * The activity model (D97 Phase 8 wave 2, stream D1): the activities region of
 * AppManager.ts, moved verbatim behind the frozen contract (`types.ts`
 * `ActivityService`). It owns the activity table, the per-instance activity-id
 * counters and the intent resolver; it reaches instances, the catalog, the
 * supervisor, previews and the flight rules only through `ActivityPorts`.
 * Messages and log lines are unchanged (including their `[AppManager]` prefix).
 */
import type { AppActivity, ActivityCloseResult } from '../types/activity.js';
import { ACTIVITY_STATE_MAX_BYTES } from '../types/activity.js';
import type { AppManifest } from '../types/manifest.js';
import type { LaunchUser } from '../app-manager/lifecycle-types.js';
import type { OperationalBlock } from '../contract/types.js';
import { declaredSetupKeys, operationalBlock } from '../contract/types.js';
import { OsEventBus } from '../ipc/OsEventBus.js';
import {
  INTENT_FLAGS, IntentError, IntentResolver, intentPayload, parseIntentRejection,
  type Intent, type IntentRejection,
} from './IntentResolver.js';
import type {
  ActivityFlightPort, ActivityInstanceHooks, ActivityPorts, ActivityService, OpenActivityOptions, StartIntentResult,
} from './types.js';

/** `openActivity`'s options plus the intent of an intent launch (internal). */
type OpenOptions = OpenActivityOptions & { intent?: Intent };

/** The module as the composition root holds it: the contract plus the lifecycle hooks, the resolver and the flight port. */
export type ActivityModule = ActivityService & ActivityInstanceHooks & {
  /** The intent filters of every installed app (rebuilt by the catalog's `intents` projection). */
  readonly intents: IntentResolver;
  /** The one writer of an activity's `flight` and `title` for the flight module (D2). */
  readonly flightPort: ActivityFlightPort;
};

/** Builds the activity service over its ports (`bootSystem()`, D7; the facade's constructor until then). */
export function createActivityService(ports: ActivityPorts): ActivityModule {
  return new ActivityTable(ports);
}

class ActivityTable implements ActivityModule {
  readonly intents = new IntentResolver();
  readonly flightPort: ActivityFlightPort;
  private activities = new Map<string, AppActivity>();
  private nextActivityNum = new Map<string, number>();

  constructor(private readonly ports: ActivityPorts) {
    // D2: flight writes an activity's flight state only through this port (ActivityFlightPort).
    this.flightPort = {
      getActivity: (activityId) => this.activities.get(activityId),
      getAllActivities: () => this.getAllActivities(),
      setFlight: (activityId, flight) => {
        const a = this.activities.get(activityId);
        if (!a) return false;
        if (flight) { a.presentation = 'flight'; a.flight = flight; } else { a.presentation = 'window'; delete a.flight; }
        a.lastTransitionAt = new Date();
        return true;
      },
      setTitle: (activityId, title) => {
        const a = this.activities.get(activityId);
        if (!a) return false;
        a.title = title;
        return true;
      },
    };
  }

  /** The user a hook call is for: the verified caller's, else the instance's owner. */
  private hookUser(instanceId: string, userId?: string): string | undefined {
    return userId ?? this.ports.lifecycle.getInstance(instanceId)?.owner;
  }

  /** The flight rules; the `server` composition has none (flight/types.ts `presentation-unavailable`). */
  private flightRules(): NonNullable<ActivityPorts['flight']> {
    if (this.ports.flight) return this.ports.flight;
    throw Object.assign(new Error('window flight is a Web Shell presentation: unavailable in this composition'), { code: 'presentation-unavailable' });
  }

  /**
   * Resolve and start an intent. An explicit intent (`intent.appId` set)
   * goes straight to that app — no filter match needed, `noHandler` only when
   * the app isn't installed. An implicit intent is resolved against the
   * `intentFilters`: exactly one top-scored handler is auto-started; several
   * top-tied ones return `disambiguation` so the shell can present a chooser
   * (re-send with `appId` set to the pick); none returns `noHandler`.
   *
   * Which instance receives it (`pickIntentInstance`):
   *   • `intent.instanceId` — exactly that running instance of the app;
   *   • `flags: ['NEW_INSTANCE']` — a fresh one (`instanceMode: 'multi'` only);
   *   • otherwise what the launcher does on an icon click: a running instance
   *     is reused when the app reuses instances (single-instance apps, and
   *     multi/multi apps with `defaultLaunch: 'new-activity'`), else `start()`.
   * A bad combination or an unknown instance throws `IntentError`.
   *
   * Every handler receives the intent; how depends on its shape:
   *   • `activityMode: 'multi'` — a new activity is opened; `extras` arrive as
   *     `onActivityCreate`'s `data` (unchanged contract) and the full intent
   *     rides along as the additive `intent` field.
   *   • everything else (`activityMode: 'none'` apps, `componentType:
   *     'service'`) — the instance is started (services via `startService`)
   *     or reused when already running, then `onIntent { intent, newInstance }`
   *     is posted to it. Android's `onNewIntent` / `onStartCommand`: a
   *     running single instance receives every later intent the same way.
   *
   * The handler's reply may also carry
   *   • `rejected: { code, message, hint?, status? }` — it declines the intent
   *     (bad extras, a thing they name doesn't exist): no activity is opened,
   *     an instance started only for this intent is stopped again, and the
   *     result is `{ kind: 'rejected' }`;
   *   • `noActivity: true` (onActivityCreate only) — it handled the intent
   *     without a window (Android's `Theme.NoDisplay` trampoline): the
   *     activity is not registered and the result has no `activityId`;
   *   • `result: {…}` — returned to the caller as `result` (e.g. the id of
   *     what the handler created, so a later intent can address it).
   *
   * `intentDelivered` reports whether the app answered that lifecycle call
   * (false = hook not implemented or it failed; the app is still started).
   */
  async startIntent(intent: Intent, opts: LaunchUser = {}): Promise<StartIntentResult> {
    let chosen: { appId: string };
    if (intent.appId !== undefined) {
      chosen = { appId: intent.appId };
    } else {
      const ranked = this.intents.resolve(intent);
      if (ranked.length === 0) return { kind: 'noHandler' };

      // Multiple equally-scored top candidates → ask the user.
      const topScore = ranked[0]!.score;
      const top = ranked.filter((m) => m.score === topScore);
      if (top.length > 1) {
        return { kind: 'disambiguation', candidates: top };
      }
      chosen = top[0]!;
    }
    const manifest = this.ports.catalog.getManifest(chosen.appId);
    if (!manifest) return { kind: 'noHandler' };
    // D108 A2: an app that may not start is an answer (show its setup or why), not a failed spawn.
    // Only an app that declares setup/profiles reads anything more (the engine's gate).
    const blocked = operationalBlock(manifest) ?? (declaredSetupKeys(manifest).length ? await this.setupRefusal(chosen.appId, manifest) : null);
    if (blocked) return { kind: 'setup-required', appId: chosen.appId, state: blocked.details.state, error: blocked };

    // Snapshot the app's instances first so the handler can tell a cold
    // start (Android onCreate + intent) from a re-delivery (onNewIntent).
    const before = new Set(this.ports.lifecycle.getInstancesByApp(chosen.appId).map((i) => i.instanceId));
    // …and the user-owned ones: a warm-pool member claimed for this intent is
    // as new to the user as a fresh spawn, so a rejection hands it back too.
    const beforeOwned = new Set(this.ports.lifecycle.getInstancesByApp(chosen.appId).filter((i) => !i.inPool).map((i) => i.instanceId));
    const instanceId = await this.pickIntentInstance(manifest, intent, opts.userId);
    const userId = this.hookUser(instanceId, opts.userId);

    const rejected = async (r: IntentRejection) => {
      // An instance that exists only because of this intent must not outlive
      // its refusal — it would sit there with no window and no purpose.
      if (!beforeOwned.has(instanceId) && this.getActivitiesByInstance(instanceId).length === 0) {
        await this.ports.lifecycle.stop(instanceId).catch((err: unknown) => {
          console.warn(`[AppManager] intent rejected; stopping ${instanceId} failed: ${(err as Error).message}`);
        });
      }
      return { kind: 'rejected' as const, appId: chosen.appId, instanceId, ...r };
    };

    if (manifest.activityMode === 'multi') {
      const opened = await this.openActivityAndReport(instanceId, intent.extras, { intent, userId });
      if (opened.rejected) return rejected(opened.rejected);
      return {
        kind: 'started', appId: chosen.appId, instanceId,
        ...(opened.activity ? { activityId: opened.activity.activityId } : {}),
        intentDelivered: opened.hookAnswered,
        ...(opened.result ? { result: opened.result } : {}),
      };
    }
    const reply = await this.ports.lifecycle.callOptionalLifecycle(instanceId, 'onIntent', {
      intent: intentPayload(intent),
      newInstance: !before.has(instanceId),
      ...(userId ? { userId } : {}),
    });
    const rejection = parseIntentRejection(reply);
    if (rejection) return rejected(rejection);
    const result = replyResult(reply);
    return {
      kind: 'started', appId: chosen.appId, instanceId,
      intentDelivered: reply !== null && reply !== undefined,
      ...(result ? { result } : {}),
    };
  }

  /**
   * The instance an intent lands on — see `startIntent`. Validates the
   * intent-level launch fields first so a bad intent never starts anything.
   */
  private async pickIntentInstance(manifest: AppManifest, intent: Intent, userId?: string): Promise<string> {
    const appId = manifest.id;
    const flags = intent.flags ?? [];
    const unknown = flags.filter((f) => !(INTENT_FLAGS as readonly string[]).includes(f));
    if (unknown.length > 0) {
      throw new IntentError(400, 'unknown-flag', `Unknown intent flag(s): ${unknown.join(', ')}`,
        `Known flags: ${INTENT_FLAGS.join(', ')}.`);
    }
    const newInstance = flags.includes('NEW_INSTANCE');
    if (newInstance && intent.instanceId !== undefined) {
      throw new IntentError(400, 'conflicting-target',
        'An intent cannot both target instanceId and ask for NEW_INSTANCE.',
        'Drop one: instanceId reuses that instance, NEW_INSTANCE starts a fresh one.');
    }

    if (intent.instanceId !== undefined) {
      const inst = this.ports.lifecycle.getInstance(intent.instanceId);
      if (!inst || inst.appId !== appId) {
        throw new IntentError(404, 'no-such-instance',
          `No instance "${intent.instanceId}" of ${appId}.`,
          `List running instances with GET /api/apps/${appId}, or omit instanceId to let the OS pick.`);
      }
      if (inst.state === 'destroyed' || inst.state === 'error' || inst.state === 'destroying') {
        throw new IntentError(409, 'instance-not-running',
          `Instance "${intent.instanceId}" is ${inst.state}.`,
          'Omit instanceId to let the OS pick, or send NEW_INSTANCE.');
      }
      this.ports.lifecycle.refuseDisabled(appId);
      if (inst.state === 'paused' || inst.state === 'stopped') await this.ports.lifecycle.resume(inst.instanceId);
      return inst.instanceId;
    }

    if (manifest.componentType === 'service') {
      if (newInstance) {
        throw new IntentError(409, 'single-instance',
          `${appId} is a service; services run one instance, so NEW_INSTANCE cannot be honoured.`);
      }
      return this.ports.services.startService(appId, { userId });
    }
    if (newInstance) {
      if (manifest.instanceMode !== 'multi') {
        throw new IntentError(409, 'single-instance',
          `${appId} is single-instance (instanceMode='${manifest.instanceMode}'); NEW_INSTANCE cannot be honoured.`);
      }
      return this.ports.lifecycle.start(appId, { userId });   // multi: always a fresh instance (warm-pool claim or spawn)
    }
    // Default: what the launcher does on an icon click (shell auraLaunchApp).
    // A multi/multi app that launches into new activities reuses the first
    // user-owned instance; warm-pool members are skipped (start() claims them
    // properly). Single-instance reuse is start()'s own rule.
    if (manifest.activityMode === 'multi' && manifest.instanceMode === 'multi' && manifest.defaultLaunch === 'new-activity') {
      const reuse = this.ports.lifecycle.getInstancesByApp(appId).find(
        (i) => !i.inPool && i.state !== 'destroyed' && i.state !== 'error' && i.state !== 'destroying',
      );
      if (reuse) {
        this.ports.lifecycle.refuseDisabled(appId);
        if (reuse.state === 'paused' || reuse.state === 'stopped') await this.ports.lifecycle.resume(reuse.instanceId);
        return reuse.instanceId;
      }
    }
    return this.ports.lifecycle.start(appId, { userId });
  }

  /** The setup gate's refusal of a declaring app (startIntent), or null. */
  private async setupRefusal(appId: string, manifest: AppManifest): Promise<OperationalBlock | null> {
    const d = await this.ports.lifecycle.startGate(appId, manifest, { installationId: await this.ports.lifecycle.installationIdOf(appId) });
    return d.ok ? null : d.block;
  }

  // ----- Activity API -----

  /**
   * Open a new activity on an existing instance (Android-style: one app process,
   * many UI screens). The OS allocates the activityId and may pass optional launch
   * `data` to the app's `onActivityCreate` hook; the app can return an initial
   * `path` (where the iframe should land) and `title`.
   *
   * Apps without the hook get activities transparently (default path `/`).
   */
  async openActivity(instanceId: string, data?: Record<string, unknown>, opts?: OpenActivityOptions): Promise<AppActivity> {
    // No `intent` in opts ⇒ never declined/window-less, so always an activity.
    return (await this.openActivityAndReport(instanceId, data, opts)).activity as AppActivity;
  }

  /**
   * `openActivity` plus whether the app answered `onActivityCreate`
   * (`startIntent` reports that as `intentDelivered`). `opts.intent` is set
   * only for intent launches and is forwarded as the additive `intent` field.
   */
  private async openActivityAndReport(
    instanceId: string,
    data?: Record<string, unknown>,
    opts?: OpenOptions,
  ): Promise<{ activity: AppActivity; hookAnswered: boolean; rejected?: undefined; result?: Record<string, unknown> }
    | { activity: null; hookAnswered: true; rejected?: IntentRejection; result?: Record<string, unknown> }> {
    const inst = this.ports.lifecycle.getInstance(instanceId);
    if (!inst) throw new Error(`Instance not found: ${instanceId}`);
    const manifest = this.ports.catalog.getManifest(inst.appId);
    if (!manifest) throw new Error(`Manifest gone for ${inst.appId}`);
    // Services are headless by contract — refusing openActivity here is the
    // same invariant the Zod refinement enforces at manifest load (service ⇒
    // activityMode='none'). The error message is callable-friendly: callers
    // up the stack translate `service instances` to HTTP 409.
    if (manifest.componentType === 'service') {
      throw new Error(`service instances do not host activities (app=${inst.appId})`);
    }
    if (manifest.activityMode !== 'multi') {
      throw new Error(`App ${inst.appId} does not support activities (activityMode='${manifest.activityMode}')`);
    }
    // Defensive auto-claim: opening an activity on a pool member is an
    // implicit hand-off. Without this flip the Process Manager would hide
    // the parent (inPool filter) and the activity would appear orphaned.
    // The lifecycle does the hand-off (owner, registrations, refill, onAssign).
    if (inst.inPool) await this.ports.lifecycle.claimPoolMember(instanceId, opts?.userId);
    // A flight is asked for explicitly (opts.flight) or comes back as one
    // after an OS restart. Flights have their own cap and don't count
    // against maxActivitiesPerInstance (an app's popup is not a window).
    const flightReq = opts?.flight ?? (opts?.restore?.presentation === 'flight' ? opts.restore.flight ?? {} : undefined);
    if (flightReq) await this.flightRules().assertMayFly(inst.appId, manifest);
    if (
      !flightReq &&
      manifest.maxActivitiesPerInstance > 0 &&
      this.getActivitiesByInstance(instanceId).filter((a) => a.presentation !== 'flight').length >= manifest.maxActivitiesPerInstance
    ) {
      throw new Error(`Instance ${instanceId} reached maxActivitiesPerInstance=${manifest.maxActivitiesPerInstance}`);
    }

    const restore = opts?.restore;
    const activityId = this.allocateActivityId(instanceId, restore?.activityId);
    const now = new Date();

    // Optional notification to the app. 404 / errors are silently ignored.
    // `restore` (desktop session restore after an OS restart) carries the
    // activity's previous id and the state the app saved for it.
    const forUser = this.hookUser(instanceId, opts?.userId);
    const result = await this.ports.lifecycle.callOptionalLifecycle(instanceId, 'onActivityCreate', {
      activityId,
      data,
      ...(forUser ? { userId: forUser } : {}),
      ...(opts?.intent ? { intent: intentPayload(opts.intent) } : {}),
      ...(restore ? { restore: { previousActivityId: restore.previousActivityId, state: restore.savedState ?? null } } : {}),
      ...(flightReq ? { presentation: 'flight' } : {}),
    });
    // Only an INTENT launch may be declined or handled window-less: a plain
    // openActivity (launcher, "+ new window") always gets its window.
    if (opts?.intent) {
      const rejection = parseIntentRejection(result);
      if (rejection) return { activity: null, hookAnswered: true, rejected: rejection };
      if (result && typeof result === 'object' && (result as { noActivity?: unknown }).noActivity === true) {
        const handled = replyResult(result);
        return { activity: null, hookAnswered: true, ...(handled ? { result: handled } : {}) };
      }
    }
    const handled = opts?.intent ? replyResult(result) : null;
    // The caller's start path (e.g. a flight's own page); the app's hook wins.
    let path = typeof opts?.path === 'string' && opts.path ? (opts.path.startsWith('/') ? opts.path : `/${opts.path}`) : '/';
    let title: string | undefined;
    let metadata: Record<string, unknown> | undefined;
    let minimizable = false;
    // Breadcrumb mode mirrors the `minimizable` pattern — app declares it
    // per-activity via the lifecycle return. Default 'os' = OS chrome shows
    // the trail; apps that want to render their own (or no) header set 'off'.
    let breadcrumb: 'os' | 'off' = 'os';
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      const obj = result as { path?: unknown; title?: unknown; metadata?: unknown; minimizable?: unknown; breadcrumb?: unknown };
      if (typeof obj.path === 'string' && obj.path.length > 0) path = obj.path;
      if (typeof obj.title === 'string') title = obj.title;
      if (obj.metadata && typeof obj.metadata === 'object') metadata = obj.metadata as Record<string, unknown>;
      if (obj.minimizable === true) minimizable = true;
      if (obj.breadcrumb === 'off' || obj.breadcrumb === 'os') breadcrumb = obj.breadcrumb;
    }
    // Even if the app declares minimizable=true, the OS only honors it for
    // apps that keep running with no visible windows. Otherwise minimizing
    // would orphan an activity onto a backend that's about to auto-stop.
    if (minimizable && !manifest.backgroundService) {
      minimizable = false;
    }
    // A restored activity comes back where it was. The app's own answer wins
    // for metadata (it knows its restored state best); location, title,
    // history and breadcrumb are the OS's record of the activity.
    if (restore) {
      if (typeof restore.path === 'string' && restore.path) path = restore.path;
      if (typeof restore.title === 'string') title = restore.title;
      if (restore.breadcrumb === 'os' || restore.breadcrumb === 'off') breadcrumb = restore.breadcrumb;
      if (metadata === undefined && restore.metadata) metadata = restore.metadata;
    }

    // Stack parent is validated: must belong to the same instance — cross-
    // instance back-stacks are deferred until we add Android-style task
    // affinity. Silently drop a bogus parent rather than throwing — the
    // caller (proxy or intent dispatcher) probably has a stale id.
    let stackParent: string | undefined;
    if (opts?.stackParent) {
      const parent = this.activities.get(opts.stackParent);
      if (parent && parent.parentInstanceId === instanceId) {
        stackParent = opts.stackParent;
      }
    }

    // A preview's window says so (`aura dev patch preview`).
    if (inst.preview) title = this.ports.previews.previewTitle(title, manifest.name);
    const activity: AppActivity = {
      activityId,
      parentInstanceId: instanceId,
      appId: inst.appId,
      path,
      createdAt: now,
      lastTransitionAt: now,
      taskId: instanceId,
      breadcrumb,
      ...(title       !== undefined ? { title }       : {}),
      ...(metadata    !== undefined ? { metadata }    : {}),
      ...(minimizable ?               { minimizable: true } : {}),
      ...(stackParent ?               { stackParentId: stackParent } : {}),
      ...(restore?.history?.length ?  { history: restore.history.map((h) => ({ ...h })) } : {}),
      ...(restore && restore.savedState !== undefined && restore.savedState !== null ? { savedState: restore.savedState } : {}),
      ...(flightReq ? { presentation: 'flight' as const, flight: this.flightRules().normalize(flightReq, manifest.flight) } : {}),
    };
    if (flightReq) {
      // Another flight of the app may have opened while the grant was read or the app answered.
      try { this.flightRules().assertFlightRoom(inst.appId, manifest); }
      catch (err) {
        // The app was told about this activity: it is told that it is gone.
        await this.ports.lifecycle.callOptionalLifecycle(instanceId, `onActivityDestroy/${encodeURIComponent(activityId)}`);
        throw err;
      }
    }
    this.activities.set(activityId, activity);
    OsEventBus.emit('activity:opened', {
      activityId,
      parentInstanceId: instanceId,
      appId: inst.appId,
      path,
      ...(title !== undefined ? { title } : {}),
      ...(minimizable ?         { minimizable: true } : {}),
      ...(stackParent ?         { stackParentId: stackParent } : {}),
      ...(restore ?             { restored: true } : {}),
      ...(activity.flight ?     { presentation: 'flight' as const, flight: this.flightRules().clone(activity.flight) } : {}),
    });
    return { activity, hookAnswered: result !== null && result !== undefined, ...(handled ? { result: handled } : {}) };
  }

  /**
   * Android-style back navigation. Resolution order:
   *
   *   1. **In-activity history non-empty** → pop the top URL off
   *      `activity.history` and emit `activity:navigated { fromHistory:
   *      true }`. The iframe stays mounted; only its `src` changes. This
   *      is the canonical "navigate" launch mode, populated by
   *      `navigateActivity()`.
   *   2. **`stackParentId` set** → close this activity, refocus the
   *      parent. Original Android-stack semantics for activities that
   *      were launched on top of another.
   *   3. **Otherwise** → plain `closeActivity` (no auto-focus). Apps
   *      that want different Back semantics intercept earlier via
   *      `osClient.nav.onBack` (SDK), or the shell's `aura.nav.back`
   *      chain falls through to Nav mode.
   *
   * Idempotent: unknown activityId is a no-op.
   */
  async goBack(activityId: string): Promise<void> {
    const activity = this.activities.get(activityId);
    if (!activity) return;

    // 1) In-activity history pop. Update path AND title together so the
    //    OS chrome shows the right crumb after the pop. The popped entry's
    //    title becomes the new `activity.title` so the breadcrumb trail is
    //    a coherent walk backwards through the stack.
    if (activity.history && activity.history.length > 0) {
      const previous = activity.history[activity.history.length - 1]!;
      activity.history.pop();
      activity.path = previous.path;
      activity.title = previous.title;
      activity.lastTransitionAt = new Date();
      OsEventBus.emit('activity:navigated', {
        activityId:       activity.activityId,
        parentInstanceId: activity.parentInstanceId,
        appId:            activity.appId,
        path:             activity.path,
        history:          [...activity.history],
        breadcrumb:       activity.breadcrumb ?? 'os',
        fromHistory:      true,
        ...(activity.title !== undefined ? { title: activity.title } : {}),
      });
      return;
    }

    // 2) Stacked activity → close + refocus parent (original behavior).
    const parentToFocus = activity.stackParentId ?? null;
    await this.closeActivity(activityId);
    if (parentToFocus && this.activities.has(parentToFocus)) {
      const parent = this.activities.get(parentToFocus)!;
      OsEventBus.emit('activity:focus', {
        activityId: parent.activityId,
        parentInstanceId: parent.parentInstanceId,
        appId: parent.appId,
      });
    }
  }

  /**
   * "Navigate" launch mode — change the activity's iframe path in place.
   *
   * Modes:
   *   • `pushHistory: true` (default) — push the OLD path onto
   *     `activity.history` so OS Back returns to it.
   *   • `pushHistory: false` — replace the URL without recording the
   *     old one (use for redirects, error pages, anything where the
   *     prior step shouldn't be reachable via Back).
   *
   * The shell listens for `activity:navigated` and updates the existing
   * slot's iframe `src` + title without remounting — switching panels in
   * a single-activity app like Settings becomes a same-iframe transition
   * rather than a new layout slot.
   *
   * Returns true on success, false when the activity id is unknown.
   */
  navigateActivity(
    activityId: string,
    path: string,
    opts?: { title?: string; pushHistory?: boolean },
  ): boolean {
    const activity = this.activities.get(activityId);
    if (!activity) return false;
    const pushHistory = opts?.pushHistory !== false;
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    if (pushHistory && normalizedPath !== activity.path) {
      // Snapshot the OLD path+title onto history so the breadcrumb trail can
      // re-label that prior step when rendered. Apps that omit title on
      // navigate just leave the prior entry's title undefined — the OS
      // chrome falls back to the path tail in that case.
      const entry: { path: string; title?: string } = { path: activity.path };
      if (activity.title !== undefined) entry.title = activity.title;
      activity.history = [...(activity.history ?? []), entry];
    }
    activity.path = normalizedPath;
    if (opts?.title !== undefined) {
      // A preview's window stays marked "Preview" (Track P).
      const inst = this.ports.lifecycle.getInstance(activity.parentInstanceId);
      activity.title = inst?.preview ? this.ports.previews.previewTitle(opts.title, this.ports.catalog.getManifest(inst.appId)?.name ?? inst.appId) : opts.title;
    }
    activity.lastTransitionAt = new Date();
    OsEventBus.emit('activity:navigated', {
      activityId:       activity.activityId,
      parentInstanceId: activity.parentInstanceId,
      appId:            activity.appId,
      path:             activity.path,
      history:          [...(activity.history ?? [])],
      breadcrumb:       activity.breadcrumb ?? 'os',
      fromHistory:      false,
      ...(activity.title !== undefined ? { title: activity.title } : {}),
    });
    return true;
  }

  /**
   * Breadcrumb jump: the history entry at `index` becomes the current path;
   * the entries after it are dropped (D97 A2: the route calls this, the
   * kernel emits `activity:navigated`). An index past the history is a
   * no-op (click spam); an unknown activity is null.
   */
  navigateBackTo(activityId: string, index: number): { ok: true; noop?: 'index-past-history'; historyLength: number } | null {
    const activity = this.activities.get(activityId);
    if (!activity) return null;
    const history = activity.history ?? [];
    if (index >= history.length) return { ok: true, noop: 'index-past-history', historyLength: history.length };
    const target = history[index]!;
    activity.history = history.slice(0, index);
    activity.path = target.path;
    activity.title = target.title;
    activity.lastTransitionAt = new Date();
    OsEventBus.emit('activity:navigated', {
      activityId:       activity.activityId,
      parentInstanceId: activity.parentInstanceId,
      appId:            activity.appId,
      path:             target.path,
      history:          [...activity.history],
      breadcrumb:       activity.breadcrumb ?? 'os',
      fromHistory:      true,
      ...(target.title !== undefined ? { title: target.title } : {}),
    });
    return { ok: true, historyLength: activity.history.length };
  }

  /**
   * Runtime toggle for the OS-rendered breadcrumb chrome. Apps call this
   * via `osClient.activity.setBreadcrumb('off')` when they decide to take
   * over rendering (or back on with `'os'`). The chrome reacts to the
   * `activity:breadcrumbChanged` event without a navigation occurring.
   *
   * Returns true on success, false when the activity id is unknown.
   */
  setActivityBreadcrumb(activityId: string, mode: 'os' | 'off'): boolean {
    const activity = this.activities.get(activityId);
    if (!activity) return false;
    if (activity.breadcrumb === mode) return true;
    activity.breadcrumb = mode;
    activity.lastTransitionAt = new Date();
    OsEventBus.emit('activity:breadcrumbChanged', {
      activityId:       activity.activityId,
      parentInstanceId: activity.parentInstanceId,
      appId:            activity.appId,
      breadcrumb:       mode,
    });
    return true;
  }

  /**
   * Close a single activity. If it was the last activity of its parent
   * AND the manifest does not declare `backgroundService`, the parent instance
   * is also stopped (Auto-Stop). The result says whether it was the last one
   * and whether the instance keeps running: for a background process the
   * shell may then ask the user whether to stop it (D101).
   */
  async closeActivity(activityId: string): Promise<ActivityCloseResult> {
    const activity = this.activities.get(activityId);
    if (!activity) {
      return { closed: false, activityId, parentInstanceId: null, appId: null, lastOfInstance: false, instanceStopped: false, instanceRunning: false };
    }
    const { parentInstanceId, appId } = activity;

    await this.ports.lifecycle.callOptionalLifecycle(parentInstanceId, `onActivityDestroy/${encodeURIComponent(activityId)}`);

    this.activities.delete(activityId);
    OsEventBus.emit('activity:closed', { activityId, parentInstanceId, appId });

    // Auto-Stop: last activity closed and instance is not a background service
    const manifest = this.ports.catalog.getManifest(appId);
    const lastOfInstance = this.getActivitiesByInstance(parentInstanceId).length === 0;
    let instanceStopped = false;
    if (
      manifest &&
      !manifest.backgroundService &&
      lastOfInstance &&
      this.ports.lifecycle.isRunning(parentInstanceId)
    ) {
      await this.ports.lifecycle.stop(parentInstanceId);
      instanceStopped = true;
    }
    return {
      closed: true, activityId, parentInstanceId, appId, lastOfInstance, instanceStopped,
      instanceRunning: !instanceStopped && this.ports.lifecycle.isRunning(parentInstanceId),
    };
  }

  /**
   * Next activity id for an instance. Seeded past every id the instance
   * already has, so an adopted instance (counter lost with the old shell)
   * never mints an id that is still in use. `preferred` (desktop restore)
   * is taken when it belongs to this instance and is free.
   */
  private allocateActivityId(instanceId: string, preferred?: string): string {
    const prefix = `${instanceId}#a`;
    let max = this.nextActivityNum.get(instanceId) ?? 0;
    for (const id of this.activities.keys()) {
      if (!id.startsWith(prefix)) continue;
      const n = Number(id.slice(prefix.length));
      if (Number.isInteger(n) && n > max) max = n;
    }
    if (preferred && preferred.startsWith(prefix) && !this.activities.has(preferred)) {
      const n = Number(preferred.slice(prefix.length));
      if (Number.isInteger(n) && n > 0) {
        this.nextActivityNum.set(instanceId, Math.max(max, n));
        return preferred;
      }
    }
    this.nextActivityNum.set(instanceId, max + 1);
    return `${prefix}${max + 1}`;
  }

  /**
   * Store the app-defined state of an activity (`savedState`). `null` clears
   * it. Throws on an unknown activity or state larger than the limit.
   */
  setActivityState(activityId: string, state: unknown): void {
    const activity = this.activities.get(activityId);
    if (!activity) throw new Error(`Activity not found: ${activityId}`);
    if (state === null || state === undefined) {
      delete activity.savedState;
    } else {
      const json = JSON.stringify(state);
      if (json === undefined) throw new Error('state must be JSON');
      if (Buffer.byteLength(json) > ACTIVITY_STATE_MAX_BYTES) {
        throw new Error(`state is larger than ${ACTIVITY_STATE_MAX_BYTES / 1024} KB`);
      }
      activity.savedState = JSON.parse(json);
    }
    OsEventBus.emit('activity:stateSaved', {
      activityId, parentInstanceId: activity.parentInstanceId, appId: activity.appId,
    });
  }

  /**
   * Before a planned restart: ask every instance with activities for their
   * state (optional `onSaveState` hook, `{ activityIds }` →
   * `{ states: { [activityId]: json } }`) and store what comes back as
   * `savedState`. All instances in parallel, each bounded by `timeoutMs`; an
   * app without the hook (404) or a slow one just keeps its last saved state.
   */
  async collectActivityStates(timeoutMs = 2_000): Promise<{ asked: number; saved: number }> {
    const byInstance = new Map<string, string[]>();
    for (const a of this.activities.values()) {
      const list = byInstance.get(a.parentInstanceId) ?? [];
      list.push(a.activityId);
      byInstance.set(a.parentInstanceId, list);
    }
    let saved = 0;
    await Promise.all([...byInstance].map(async ([instanceId, activityIds]) => {
      const call = this.ports.lifecycle.callOptionalLifecycle(instanceId, 'onSaveState', { activityIds })
        .catch(() => null);
      const reply = await Promise.race([call, new Promise<null>((r) => setTimeout(() => r(null), timeoutMs))]);
      const states = (reply as { states?: unknown } | null)?.states;
      if (!states || typeof states !== 'object') return;
      for (const [id, state] of Object.entries(states as Record<string, unknown>)) {
        if (!activityIds.includes(id)) continue;
        try { this.setActivityState(id, state); saved++; } catch { /* too large / gone: keep the old one */ }
      }
    }));
    return { asked: byInstance.size, saved };
  }

  getActivity(activityId: string): AppActivity | undefined {
    return this.activities.get(activityId);
  }

  getActivitiesByInstance(instanceId: string): AppActivity[] {
    return Array.from(this.activities.values()).filter((a) => a.parentInstanceId === instanceId);
  }

  getActivitiesByApp(appId: string): AppActivity[] {
    return Array.from(this.activities.values()).filter((a) => a.appId === appId);
  }

  getAllActivities(): AppActivity[] {
    return Array.from(this.activities.values());
  }

  // ----- Lifecycle hooks (ActivityInstanceHooks) -----

  /** Remove all activities of an instance without calling the app — for stop/forceKill. */
  purgeActivitiesOfInstance(instanceId: string): void {
    for (const activity of this.getActivitiesByInstance(instanceId)) {
      this.activities.delete(activity.activityId);
      OsEventBus.emit('activity:closed', {
        activityId: activity.activityId,
        parentInstanceId: instanceId,
        appId: activity.appId,
      });
    }
  }

  /** Whether any activity shows this instance (a pool member with a window is never recycled, Finding A). */
  hasActivities(instanceId: string): boolean {
    return this.getActivitiesByInstance(instanceId).length > 0;
  }

  forgetInstance(instanceId: string): void {
    this.nextActivityNum.delete(instanceId);
  }

  /**
   * Orphan-activity prune — activities whose parent instance is gone
   * (typical aftermath of a partially-recovered crash or an external
   * force-kill). Without this they linger in the activity table, get
   * surfaced by /api/apps and the Process Manager, and the iframes the
   * shell built from them point at a non-existent instance → 503/500
   * cascades. Cheap O(n) sweep; the reconciler runs it every 5s.
   */
  pruneOrphanActivities(): void {
    for (const act of Array.from(this.activities.values())) {
      if (this.ports.lifecycle.getInstance(act.parentInstanceId)) continue;
      console.warn(`[AppManager] reconcile: orphan activity ${act.activityId} (parent ${act.parentInstanceId} is gone) — dropping`);
      this.activities.delete(act.activityId);
      OsEventBus.emit('activity:closed', {
        activityId: act.activityId,
        parentInstanceId: act.parentInstanceId,
        appId: act.appId,
      });
    }
  }
}

/** A hook reply's `result` object (handed back to the intent's caller), or null. */
function replyResult(reply: unknown): Record<string, unknown> | null {
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return null;
  const r = (reply as { result?: unknown }).result;
  return r && typeof r === 'object' && !Array.isArray(r) ? r as Record<string, unknown> : null;
}

