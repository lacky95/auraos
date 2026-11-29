/**
 * App composition (D104): `apps.view` (one app's SERVER reads another app's
 * pages and read-only API for the user) and `apps.embed` (one app's PAGE
 * shows another app framed, where the user works in it). One place for the
 * decisions of both levels, read by the routes that issue the one-time
 * handoffs (/api/app-hosts/view and /api/app-hosts/embed, src/lib/appView.ts)
 * and by the App Host router (app-hosts.mjs), which re-checks them on every
 * request a view or app-embed cookie makes, computes the embedders a target's
 * `frame-ancestors` lists, and closes an embedded frame's sockets on a revoke.
 *
 * The grant model and the refusal texts are core's (auth/appAccess.ts): the
 * consuming app's grant of the level, scoped to the target app, pinned to
 * both installations. A view or app-embed cookie names the grant it was
 * issued under (`grantedAt`), so a revoke or a new grant ends it on the next
 * request. `apps.embed` also needs the target's opt-in (`composition.embed`).
 *
 * Targets are normal apps only: never a system app (or the owner's approved
 * overlay of one), a trusted system UI (D45) or an owner agent (D29) under any
 * scope, nor an app that shows the owner's Terminal sessions.
 *
 * Plain ESM: the router loads it beside the Astro build. @aura/core is
 * imported lazily; its services are globalThis singletons, so both copies
 * of this file see the same grants and apps.
 */
import { ownerUiApp } from './gateway-identity.mjs';
// D29 owner agents: the one list (identify.ts re-exports it).
import { OWNER_AGENT_APPS } from './session-hosts.mjs';

export const VIEW_PERMISSION = 'apps.view';
export const EMBED_PERMISSION = 'apps.embed';
const ACCESS_PERMISSIONS = new Set([VIEW_PERMISSION, EMBED_PERMISSION]);

/** Why the shell keeps `appId` out of other apps' reach by its id, or null. */
export function appProtection(appId) {
  if (ownerUiApp(appId)) return 'it is a trusted system UI that acts for the owner (D45)';
  if (OWNER_AGENT_APPS.has(appId)) return 'it is an owner agent (D29)';
  return null;
}

/**
 * The decisions over the live system. `deps` (tests pass fakes):
 *   access                      core's appAccessTargetRefusal and appAccessCounts
 *   manifest(appId)             the app's manifest, or undefined
 *   scope(appId)                the install scope its id resolves to
 *   trustedSystemCopy(appId)    whether that copy is the system app (or its approved overlay)
 *   installation(appId)         the app's current active installation id, or null
 *   grant(consumer, target, permission)  the consumer's grant record of that level for target, or null
 *   ownerLive(userId)           whether `userId` is still the enabled owner
 *   labels(appId, installationId)  the App Host labels of that installation's slots
 */
export function createAppView(deps) {
  /** The facts a target check reads. */
  function targetFacts(appId) {
    let system = false;
    try { system = deps.trustedSystemCopy(appId) === true; } catch { system = false; }
    return { manifest: deps.manifest(appId), scope: system ? 'system' : deps.scope(appId), protectedBy: appProtection(appId) };
  }

  /** Why `target` is no target of `consumer`'s `ctx.permission` (default view), as core's refusal, or null. */
  function targetRefusal(consumer, target, ctx = {}) {
    return deps.access.appAccessTargetRefusal(consumer, target, targetFacts(target), ctx);
  }

  /** Whether the consumer's manifest requests the level (default `apps.view`). */
  function declares(consumer, permission = VIEW_PERMISSION) {
    return (deps.manifest(consumer)?.permissions ?? []).includes(permission);
  }

  /** The consumer's install scope and current installation. */
  async function binding(appId) {
    return { scope: deps.scope(appId), installationId: await deps.installation(appId) };
  }

  /**
   * Whether an app-access claim of `permission` (a view cookie's `view`, an
   * app-embed cookie's `appEmbed`) still stands for `target` (`{appId,
   * installationId}` of the host it is used on): the user is the enabled
   * owner, the consumer still requests the permission as the same
   * installation, the very grant it was issued under still counts, and the
   * target is still a target of that level (for embed: still opted in).
   * Fails closed.
   */
  async function accessLive(permission, claim, userId, target) {
    try {
      if (!ACCESS_PERMISSIONS.has(permission) || !claim || !(await deps.ownerLive(userId))) return false;
      if (!declares(claim.by, permission)) return false;
      const b = await binding(claim.by);
      if (b.installationId !== claim.byInstallation) return false;
      const rec = await deps.grant(claim.by, target.appId, permission);
      if (!rec || rec.grantedAt !== claim.grantedAt) return false;
      if (!deps.access.appAccessCounts(rec, b, target.installationId)) return false;
      return targetRefusal(claim.by, target.appId, { permission }) === null;
    } catch {
      return false;
    }
  }

  /** `apps.view`'s claim: accessLive of the view level. */
  const viewLive = (view, userId, target) => accessLive(VIEW_PERMISSION, view, userId, target);

  /**
   * The App Host labels of the ONE consumer an embed origin belongs to (the
   * frame-ancestors seam, owner decision 12): its current installation's
   * labels, while that very installation still requests the permission, its
   * grant for this target installation counts and the target is still a
   * target that opts in. Fails closed (none).
   */
  async function consumerLabels(embed, target) {
    try {
      if (!(await embedStands(embed, target))) return [];
      return [...new Set(await deps.labels(embed.consumerAppId, embed.consumerInstallationId))];
    } catch {
      return [];
    }
  }

  /**
   * Whether an embed label's pair still stands: the consumer's current
   * installation is the label's, still requests the permission, its grant for
   * this target installation counts and the target is still a target that
   * opts in. Throws when a lookup fails (the sweep keeps the label then; the
   * router fails closed through `consumerLabels` and `accessLive`).
   */
  async function embedStands(embed, target) {
    const consumer = embed.consumerAppId;
    if (!declares(consumer, EMBED_PERMISSION)) return false;
    const b = await binding(consumer);
    if (b.installationId !== embed.consumerInstallationId) return false;
    const rec = await deps.grant(consumer, target.appId, EMBED_PERMISSION);
    if (!deps.access.appAccessCounts(rec, b, target.installationId)) return false;
    return targetRefusal(consumer, target.appId, { permission: EMBED_PERMISSION }) === null;
  }

  /** Whether `userId` is the enabled owner (D104 owner decision 3: app access is the owner's in the alpha). Fails closed. */
  async function isOwner(userId) {
    try { return (await deps.ownerLive(userId)) === true; } catch { return false; }
  }

  return { targetFacts, targetRefusal, declares, binding, accessLive, viewLive, consumerLabels, embedStands, isOwner };
}

/**
 * Ends what an app-access claim keeps open (an embedded frame's sockets and
 * streams) when its grant stops standing: one `permissions:changed` listener
 * for every follower; on a change of an app-access level of the claim's
 * consumer (a revoke, a re-grant, an uninstall's revokeAppScope) each
 * follower's `stillLive()` runs again, and `end()` when it no longer holds.
 * `on(fn)` subscribes to the event and returns the unsubscribe (tests fake it).
 */
export function createGrantFollower(on) {
  const followers = new Set();
  let off = null;
  function changed(ev) {
    if (!ev || ev.subjectKind !== 'app' || !ACCESS_PERMISSIONS.has(ev.permission)) return;
    for (const f of [...followers]) {
      if (f.by !== ev.subjectId) continue;
      Promise.resolve().then(f.stillLive).catch(() => false).then((live) => {
        if (live || !followers.has(f)) return;
        followers.delete(f);
        try { f.end(); } catch { /* gone already */ }
      });
    }
  }
  /** Follow one claim of consumer `by`; returns the unfollow. */
  function follow(by, stillLive, end) {
    const f = { by, stillLive, end };
    followers.add(f);
    if (!off) off = on(changed);
    return () => {
      followers.delete(f);
      if (followers.size === 0 && off) { off(); off = null; }
    };
  }
  return { follow, size: () => followers.size };
}

const FOLLOWER = Symbol.for('aura.appAccess.follower');
/** The process-wide follower on core's OsEventBus (the Astro build and the router share it). */
export async function liveGrantFollower() {
  if (globalThis[FOLLOWER]) return globalThis[FOLLOWER];
  const c = await core();
  globalThis[FOLLOWER] ??= createGrantFollower((fn) => {
    c.OsEventBus.on('permissions:changed', fn);
    return () => c.OsEventBus.off('permissions:changed', fn);
  });
  return globalThis[FOLLOWER];
}

const core = () => import('@aura/core');

let liveView = null;
/** The decisions on the live system (lazy: core loads once). */
export async function liveAppView() {
  if (liveView) return liveView;
  const c = await core();
  const mgr = () => c.getAppManager();
  const registry = () => c.getAppHostServices().registry;
  liveView = createAppView({
    access: { appAccessTargetRefusal: c.appAccessTargetRefusal, appAccessCounts: c.appAccessCounts },
    manifest: (appId) => mgr().registry.getById(appId) ?? undefined,
    scope: (appId) => mgr().registry.getScopeId(appId) ?? undefined,
    trustedSystemCopy: (appId) => mgr().isTrustedSystemCopy(appId),
    installation: async (appId) => {
      const scope = mgr().registry.getScopeId(appId);
      if (!scope) return null;
      const i = await registry().findInstallation(appId, scope);
      return i && i.state === 'active' ? i.installationId : null;
    },
    grant: (consumer, target, permission = VIEW_PERMISSION) => c.getAuthServices().grants.get(
      { kind: 'app', id: consumer }, permission, { kind: 'app', id: target, installationId: '' }),
    ownerLive: async (userId) => {
      const owner = await c.getAuthServices().users.getOwner();
      return !!owner && !owner.disabled && owner.id === userId;
    },
    labels: async (appId, installationId) => {
      if (!installationId) return [];
      return (await registry().listForApp(appId))
        .filter((r) => r.state === 'active' && r.installationId === installationId)
        .flatMap((r) => r.slots.map((sl) => sl.label));
    },
  });
  return liveView;
}

/** An app-access refusal as the router answers it: core's structured error, JSON. */
export async function viewRefusalBody(code, ctx) {
  const c = await core();
  const e = c.appAccessError(code, ctx);
  return { status: e.status, body: c.appAccessErrorBody(e) };
}

/**
 * Whether a request looks like it comes from a browser: a view handoff and a
 * view cookie are for an app's server only (D104 §5), and every current
 * browser sends Fetch Metadata on navigations and subresource loads.
 */
export function browserShaped(headers) {
  return headers['sec-fetch-site'] !== undefined || headers['sec-fetch-dest'] !== undefined;
}

/**
 * D104 apps.embed (owner decision 12): retire the embed labels of `consumer`
 * whose grant no longer stands (a revoke, a re-grant to another installation,
 * a dropped manifest permission, the consumer's uninstall). The label is
 * tombstoned for good, so its origin never serves again; the frames on it
 * are refused and their sockets closed (app-hosts.mjs follower). Other
 * consumers' labels and the target's own origin are untouched. `deps`:
 *   view                 the decisions (createAppView)
 *   listEmbedLabels(id)  the registry's embed labels of an installation
 *   retireEmbedLabel(l)  tombstone one
 * Returns the labels it retired.
 */
export async function sweepEmbedLabels(consumer, deps) {
  const b = await deps.view.binding(consumer);
  const retired = [];
  if (!b.installationId) return retired;
  for (const { label, binding } of await deps.listEmbedLabels(b.installationId)) {
    if (binding.consumerAppId !== consumer || binding.consumerInstallationId !== b.installationId) continue;
    // Stands while this very installation's grant for this target installation counts and the target opts in.
    let stands;
    try {
      stands = await deps.view.embedStands(binding, { appId: binding.targetAppId, installationId: binding.targetInstallationId });
    } catch (err) {
      // A failed lookup is no revoke (review L2): keep the label, try again later. The router re-checks every
      // request against the grant, so a label kept here never serves a lapsed grant meanwhile.
      console.warn(`[app-hosts] embed label ${label}: grant lookup failed (${err?.message ?? err}); kept, retried later`);
      deps.retryLater?.(consumer);
      continue;
    }
    if (stands) continue;
    if (await deps.retireEmbedLabel(label)) retired.push(label);
  }
  return retired;
}

/** Whether this module copy subscribed already (module state, D97: no globalThis flag). */
let embedWatching = false;
/** How long a sweep whose lookup failed waits before it runs again. */
const EMBED_SWEEP_RETRY_MS = 30_000;

/**
 * Once per process (a shell event subscription, never an AppManager hook): an
 * apps.embed change of an app retires its embed labels that no longer stand.
 * An uninstall revokes the app's grants (GrantStore revokeAppScope emits
 * `permissions:changed`), and the registry's retire of either installation
 * tombstones its embed labels itself.
 */
export async function watchEmbedLabels(deps = null) {
  if (!deps) {
    if (embedWatching) return () => {};
    embedWatching = true;
  }
  const c = deps ? null : await core();
  const bus = deps?.bus ?? c.OsEventBus;
  const view = deps?.view ?? await liveAppView();
  const registry = deps?.registry ?? (() => c.getAppHostServices().registry);
  const retryMs = deps?.retryMs ?? EMBED_SWEEP_RETRY_MS;
  const pending = new Set();
  // A failed lookup: once more later (and again on the consumer's next apps.embed change). Fail closed meanwhile:
  // the router re-checks every request against the grant.
  const retryLater = (c) => {
    if (pending.has(c)) return;
    pending.add(c);
    const timer = setTimeout(() => { pending.delete(c); sweep(c); }, retryMs);
    timer.unref?.();
  };
  const sweep = (consumer) => {
    const done = sweepEmbedLabels(consumer, {
      view,
      listEmbedLabels: (id) => registry().listEmbedLabels(id),
      retireEmbedLabel: (label) => registry().retireEmbedLabel(label),
      retryLater,
    }).catch((err) => {
      // binding() or listEmbedLabels() failed before the per-label loop (review recheck): retry the whole sweep.
      console.warn(`[app-hosts] embed label sweep failed: ${err?.message ?? err}; retried later`);
      retryLater(consumer);
      return [];
    });
    deps?.swept?.(done);
    return done;
  };
  const onChange = (ev) => {
    if (ev?.subjectKind !== 'app' || ev.permission !== EMBED_PERMISSION) return;
    sweep(ev.subjectId);
  };
  bus.on('permissions:changed', onChange);
  return () => bus.off('permissions:changed', onChange);
}
