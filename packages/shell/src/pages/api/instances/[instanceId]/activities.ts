import type { APIRoute } from 'astro';
import { getAppManager } from '@aura/core';
import { ACTIVITY_PRESENTS, type ActivityPresents, type FlightState } from '@aura/core';
import { loadFlightMemory, rememberedFlight } from '../../../../lib/flight/memory.js';
import { jsonResponse, errorResponse } from '../../../../lib/appResponse.js';
import { bumpMru } from '../../../../lib/appMru.js';
import { requestUserId } from '../../../../lib/userContext.js';

/** Open a new activity on an existing instance. Optional `data` is passed to the app's onActivityCreate hook. */
export const POST: APIRoute = async ({ params, request }) => {
  const instanceId = params['instanceId'];
  if (!instanceId) return errorResponse('Missing instance id', 400);

  // Pre-flight guard: refuse to open an activity on a service instance BEFORE
  // touching openActivity. The same invariant is enforced at the manifest
  // schema (zod refine: service ⇒ activityMode='none') and again inside
  // AppManager.openActivity. Reproducing it here costs nothing and gives the
  // caller a precise 409 with structured fields instead of the generic 500
  // that bubbling the throw would produce — services-can't-host-activities
  // is an OS rule, not a server fault.
  const mgr = getAppManager();
  const inst = mgr.getInstance(instanceId);
  if (!inst) return errorResponse(`Instance not found: ${instanceId}`, 404);
  const manifest = mgr.getManifest(inst.appId);
  if (!manifest) return errorResponse(`Manifest gone for ${inst.appId}`, 500);
  if (manifest.componentType === 'service') {
    return jsonResponse({
      error: 'service-cannot-open-activity',
      message: `App ${inst.appId} is a service (componentType='service') — services are headless by contract and cannot host activities.`,
      appId: inst.appId,
      instanceId,
      hint: 'If you need a UI, change componentType to "activity" (with activityMode "multi") and re-install the app. backgroundService=true is the right flag for "UI app that survives last-window close".',
    }, 409);
  }
  // The same OS rule for an app that opens no further windows here
  // (activityMode 'none', or 'single'; AppManager.openActivity).
  if (manifest.activityMode !== 'multi') {
    return jsonResponse({
      error: 'no-activities',
      message: `App ${inst.appId} does not support activities (activityMode='${manifest.activityMode}').`,
      appId: inst.appId,
      instanceId,
    }, 409);
  }

  // Body shape: `{ data?, stackParent?, presents? }`. Tolerate the legacy form where the
  // whole body IS the data bag — only treat top-level `data`/`stackParent`
  // keys specially when both shapes coexist, callers can be on either side
  // during the rollout.
  const body = await request.json().catch(() => undefined) as
    | (Record<string, unknown> & { data?: Record<string, unknown>; stackParent?: string; presentation?: string; flight?: Partial<FlightState>; path?: string; title?: string; presents?: unknown })
    | undefined;
  const stackParent = typeof body?.stackParent === 'string' ? body.stackParent : undefined;
  // `presents: 'existing-window'`: the activity is for a window the instance
  // already has (a native app's own second window); its runtime starts
  // nothing for it (types/activity.ts ActivityPresents). Unknown values: ignored.
  const presents = (ACTIVITY_PRESENTS as readonly unknown[]).includes(body?.presents) ? body!.presents as ActivityPresents : undefined;
  // `presentation: 'flight'` opens a free-flight activity (needs system.overlay).
  const flight = body?.presentation === 'flight'
    ? ((body.flight && typeof body.flight === 'object') ? body.flight : {})
    : undefined;
  // A flight names its own page; the app's onActivityCreate may still override it.
  const path = flight && typeof body?.path === 'string' ? body.path.slice(0, 2048) : undefined;
  // Where the user last had this app's flight (lib/flight/memory.ts): it comes
  // back there, open. Fields the app sets explicitly win.
  if (flight) {
    await loadFlightMemory();
    const last = rememberedFlight(inst.appId, path ?? '/');
    if (last) {
      const req = flight as Partial<FlightState>;
      if (req.mode === undefined && !req.perch) req.mode = last.mode;
      if (req.anchor === undefined && !req.perch) req.anchor = last.anchor;
      if (req.edgeSize === undefined) req.edgeSize = last.edgeSize;
      if (req.rect === undefined && last.rect) req.rect = last.rect;
    }
  }
  const data = (body && typeof body.data === 'object' && body.data !== null)
    ? body.data
    : presents ? undefined : body; // legacy: whole body is the data bag (not when it names `presents`)
  // The verified caller's user (D46): the hook gets it, and a claimed pool member becomes theirs.
  const userId = (await requestUserId(request)) ?? undefined;
  try {
    const activity = await mgr.openActivity(
      instanceId,
      data,
      { ...(stackParent ? { stackParent } : {}), ...(flight ? { flight } : {}), ...(stackParent || flight) && path ? { path } : {}, ...(userId ? { userId } : {}), ...(presents ? { presents } : {}) },
    );
    // Opening an activity is a "user is using this app now" signal. Cold
    // launches bump MRU in /api/apps/<id>/start, but reusing an
    // already-running instance (the common dock-click case) never hits
    // /start — so without this the dock's recency would go stale and never
    // promote apps the user actively returns to. Fire-and-forget; don't
    // block the response on the KV round-trip.
    void bumpMru(inst.appId, userId);
    return jsonResponse({ activityId: activity.activityId, activity });
  } catch (err) {
    const msg = String(err);
    // The instance's start was refused or failed, or it is going away
    // (AppManager.openActivity): no activity; the caller starts the app again.
    if ((err as { code?: unknown })?.code === 'instance-not-running') {
      return errorResponse(409, { error: 'instance-not-running', category: 'conflict', message: (err as Error).message, target: inst.appId });
    }
    if (flight && /system\.overlay/.test(msg)) return errorResponse(msg, 403);
    if (flight && /flight limit/.test(msg)) return errorResponse(msg, 409);
    return errorResponse(msg, 500);
  }
};

/** List activities of an instance. */
export const GET: APIRoute = ({ params }) => {
  const instanceId = params['instanceId'];
  if (!instanceId) return errorResponse('Missing instance id', 400);
  return jsonResponse(getAppManager().getActivitiesByInstance(instanceId));
};
