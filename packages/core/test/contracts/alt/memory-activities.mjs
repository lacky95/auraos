// An in-memory alternative of the activities contract (Phase 8 D1, plan §3.5
// "replaceable by contract"): a second, independent implementation of
// `ActivityService` + the lifecycle hooks + the flight port
// (core/src/activities/types.ts), written from the contract's description. It
// keeps one record per instance (its activities in order and its id counter)
// instead of a flat table, and shares no code with the built-in module beyond
// the intent helpers (`IntentResolver` scoring, `intentPayload`,
// `parseIntentRejection`: the intent wire format is part of the contract).

import { IntentResolver, intentPayload, parseIntentRejection } from '../../../dist/activities/index.js';
import { OsEventBus } from '../../../dist/ipc/OsEventBus.js';

const DEAD = new Set(['destroyed', 'error', 'destroying']);
const STATE_MAX = 64 * 1024;
const coded = (status, code, message) => Object.assign(new Error(message), { status, code });
const resultOf = (reply) => {
  const r = reply && typeof reply === 'object' && !Array.isArray(reply) ? reply.result : null;
  return r && typeof r === 'object' && !Array.isArray(r) ? r : null;
};
const ref = (a) => ({ activityId: a.activityId, parentInstanceId: a.parentInstanceId, appId: a.appId });

export class MemoryActivities {
  intents = new IntentResolver();
  /** instanceId -> { counter, list: AppActivity[] } */
  #byInstance = new Map();

  constructor(ports) {
    this.ports = ports;
    this.flightPort = {
      getActivity: (id) => this.getActivity(id),
      getAllActivities: () => this.getAllActivities(),
      setFlight: (id, flight) => this.#edit(id, (a) => {
        if (flight) Object.assign(a, { presentation: 'flight', flight }); else { a.presentation = 'window'; delete a.flight; }
        a.lastTransitionAt = new Date();
      }),
      setTitle: (id, title) => this.#edit(id, (a) => { a.title = title; }),
    };
  }

  #edit(id, fn) { const a = this.getActivity(id); if (!a) return false; fn(a); return true; }
  #slot(instanceId) {
    let s = this.#byInstance.get(instanceId);
    if (!s) this.#byInstance.set(instanceId, s = { counter: 0, list: [] });
    return s;
  }
  #remove(a) {
    const s = this.#byInstance.get(a.parentInstanceId);
    if (s) s.list = s.list.filter((x) => x !== a);
    OsEventBus.emit('activity:closed', ref(a));
  }

  // ── intents ───────────────────────────────────────────────────────────────

  async startIntent(intent, opts = {}) {
    const L = this.ports.lifecycle;
    let appId = intent.appId;
    if (appId === undefined) {
      const ranked = this.intents.resolve(intent);
      if (!ranked.length) return { kind: 'noHandler' };
      const top = ranked.filter((m) => m.score === ranked[0].score);
      if (top.length > 1) return { kind: 'disambiguation', candidates: top };
      appId = top[0].appId;
    }
    const manifest = this.ports.catalog.getManifest(appId);
    if (!manifest) return { kind: 'noHandler' };
    if (manifest.setup != null || manifest.profiles != null) {
      const d = await L.startGate(appId, manifest, { installationId: await L.installationIdOf(appId) });
      if (!d.ok) return { kind: 'setup-required', appId, state: d.block.details.state, error: d.block };
    }
    const existed = new Set(L.getInstancesByApp(appId).map((i) => i.instanceId));
    const owned = new Set(L.getInstancesByApp(appId).filter((i) => !i.inPool).map((i) => i.instanceId));
    const instanceId = await this.#target(manifest, intent, opts.userId);
    const userId = opts.userId ?? L.getInstance(instanceId)?.owner;
    const reject = async (r) => {
      if (!owned.has(instanceId) && !this.getActivitiesByInstance(instanceId).length) await L.stop(instanceId).catch(() => {});
      return { kind: 'rejected', appId, instanceId, ...r };
    };
    if (manifest.activityMode === 'multi') {
      const o = await this.#open(instanceId, intent.extras, { intent, userId });
      if (o.rejected) return reject(o.rejected);
      return { kind: 'started', appId, instanceId, ...(o.activity ? { activityId: o.activity.activityId } : {}), intentDelivered: o.answered, ...(o.result ? { result: o.result } : {}) };
    }
    const reply = await L.callOptionalLifecycle(instanceId, 'onIntent', { intent: intentPayload(intent), newInstance: !existed.has(instanceId), ...(userId ? { userId } : {}) });
    const r = parseIntentRejection(reply);
    if (r) return reject(r);
    const result = resultOf(reply);
    return { kind: 'started', appId, instanceId, intentDelivered: reply != null, ...(result ? { result } : {}) };
  }

  async #target(manifest, intent, userId) {
    const L = this.ports.lifecycle;
    const appId = manifest.id;
    const flags = intent.flags ?? [];
    if (flags.some((x) => x !== 'NEW_INSTANCE')) throw coded(400, 'unknown-flag', 'Unknown intent flag(s)');
    const fresh = flags.includes('NEW_INSTANCE');
    if (fresh && intent.instanceId !== undefined) throw coded(400, 'conflicting-target', 'instanceId and NEW_INSTANCE');
    const wake = async (inst) => {
      L.refuseDisabled(appId);
      if (inst.state === 'paused' || inst.state === 'stopped') await L.resume(inst.instanceId);
      return inst.instanceId;
    };
    if (intent.instanceId !== undefined) {
      const inst = L.getInstance(intent.instanceId);
      if (!inst || inst.appId !== appId) throw coded(404, 'no-such-instance', 'no such instance');
      if (DEAD.has(inst.state)) throw coded(409, 'instance-not-running', 'not running');
      return wake(inst);
    }
    if (manifest.componentType === 'service') {
      if (fresh) throw coded(409, 'single-instance', 'a service runs one instance');
      return this.ports.services.startService(appId, { userId });
    }
    if (fresh) {
      if (manifest.instanceMode !== 'multi') throw coded(409, 'single-instance', 'single-instance app');
      return L.start(appId, { userId });
    }
    if (manifest.activityMode === 'multi' && manifest.instanceMode === 'multi' && manifest.defaultLaunch === 'new-activity') {
      const reuse = L.getInstancesByApp(appId).find((i) => !i.inPool && !DEAD.has(i.state));
      if (reuse) return wake(reuse);
    }
    return L.start(appId, { userId });
  }

  // ── open / close ──────────────────────────────────────────────────────────

  async openActivity(instanceId, data, opts) { return (await this.#open(instanceId, data, opts)).activity; }

  async #open(instanceId, data, opts = {}) {
    const L = this.ports.lifecycle;
    const inst = L.getInstance(instanceId);
    if (!inst) throw new Error(`Instance not found: ${instanceId}`);
    const m = this.ports.catalog.getManifest(inst.appId);
    if (!m) throw new Error(`Manifest gone for ${inst.appId}`);
    if (m.componentType === 'service') throw new Error(`service instances do not host activities (app=${inst.appId})`);
    if (m.activityMode !== 'multi') throw new Error(`App ${inst.appId} does not support activities (activityMode='${m.activityMode}')`);
    if (inst.inPool) await L.claimPoolMember(instanceId, opts.userId);
    const restore = opts.restore;
    const flightReq = opts.flight ?? (restore?.presentation === 'flight' ? restore.flight ?? {} : undefined);
    const rules = () => this.ports.flight ?? (() => { throw coded(undefined, 'presentation-unavailable', 'window flight is unavailable'); })();
    if (flightReq) rules().assertMayFly(inst.appId, m);
    const slot = this.#slot(instanceId);
    if (!flightReq && m.maxActivitiesPerInstance > 0 && slot.list.filter((a) => a.presentation !== 'flight').length >= m.maxActivitiesPerInstance) {
      throw new Error(`Instance ${instanceId} reached maxActivitiesPerInstance=${m.maxActivitiesPerInstance}`);
    }
    const n = Number(restore?.activityId?.slice(`${instanceId}#a`.length));
    const free = restore?.activityId?.startsWith(`${instanceId}#a`) && Number.isInteger(n) && n > 0 && !this.getActivity(restore.activityId);
    // Seeded past every id the instance still has (a forgotten counter never re-mints a live id).
    for (const a of slot.list) slot.counter = Math.max(slot.counter, Number(a.activityId.slice(`${instanceId}#a`.length)) || 0);
    const activityId = free ? restore.activityId : `${instanceId}#a${slot.counter + 1}`;
    slot.counter = Math.max(slot.counter, free ? n : slot.counter + 1);
    const userId = opts.userId ?? inst.owner;
    const reply = await L.callOptionalLifecycle(instanceId, 'onActivityCreate', {
      activityId, data,
      ...(userId ? { userId } : {}),
      ...(opts.intent ? { intent: intentPayload(opts.intent) } : {}),
      ...(restore ? { restore: { previousActivityId: restore.previousActivityId, state: restore.savedState ?? null } } : {}),
      ...(flightReq ? { presentation: 'flight' } : {}),
    });
    if (opts.intent) {
      const rejected = parseIntentRejection(reply);
      if (rejected) return { activity: null, answered: true, rejected };
      if (reply?.noActivity === true) return { activity: null, answered: true, result: resultOf(reply) };
    }
    const r = reply && typeof reply === 'object' && !Array.isArray(reply) ? reply : {};
    let path = opts.path ? (opts.path.startsWith('/') ? opts.path : `/${opts.path}`) : '/';
    if (typeof r.path === 'string' && r.path) path = r.path;
    let title = typeof r.title === 'string' ? r.title : undefined;
    let breadcrumb = r.breadcrumb === 'off' ? 'off' : 'os';
    let metadata = r.metadata && typeof r.metadata === 'object' ? r.metadata : undefined;
    if (restore) {
      if (restore.path) path = restore.path;
      if (typeof restore.title === 'string') title = restore.title;
      if (restore.breadcrumb === 'os' || restore.breadcrumb === 'off') breadcrumb = restore.breadcrumb;
      metadata ??= restore.metadata;
    }
    const parent = opts.stackParent ? this.getActivity(opts.stackParent) : undefined;
    if (inst.preview) title = this.ports.previews.previewTitle(title, m.name);
    const now = new Date();
    const activity = {
      activityId, parentInstanceId: instanceId, appId: inst.appId, path, createdAt: now, lastTransitionAt: now, taskId: instanceId, breadcrumb,
      ...(title !== undefined ? { title } : {}),
      ...(metadata ? { metadata } : {}),
      ...(r.minimizable === true && m.backgroundService ? { minimizable: true } : {}),
      ...(parent?.parentInstanceId === instanceId ? { stackParentId: parent.activityId } : {}),
      ...(restore?.history?.length ? { history: restore.history.map((h) => ({ ...h })) } : {}),
      ...(restore?.savedState != null ? { savedState: restore.savedState } : {}),
      ...(flightReq ? { presentation: 'flight', flight: rules().normalize(flightReq, m.flight) } : {}),
    };
    if (flightReq) {
      try { rules().assertFlightRoom(inst.appId, m); } catch (err) {
        await L.callOptionalLifecycle(instanceId, `onActivityDestroy/${encodeURIComponent(activityId)}`);
        throw err;
      }
    }
    slot.list.push(activity);
    OsEventBus.emit('activity:opened', {
      ...ref(activity), path,
      ...(title !== undefined ? { title } : {}),
      ...(activity.minimizable ? { minimizable: true } : {}),
      ...(activity.stackParentId ? { stackParentId: activity.stackParentId } : {}),
      ...(restore ? { restored: true } : {}),
      ...(activity.flight ? { presentation: 'flight', flight: rules().clone(activity.flight) } : {}),
    });
    const result = opts.intent ? resultOf(reply) : null;
    return { activity, answered: reply != null, ...(result ? { result } : {}) };
  }

  async closeActivity(activityId) {
    const a = this.getActivity(activityId);
    if (!a) return { closed: false, activityId, parentInstanceId: null, appId: null, lastOfInstance: false, instanceStopped: false, instanceRunning: false };
    const L = this.ports.lifecycle;
    const { parentInstanceId, appId } = a;
    await L.callOptionalLifecycle(parentInstanceId, `onActivityDestroy/${encodeURIComponent(activityId)}`);
    this.#remove(a);
    const lastOfInstance = this.getActivitiesByInstance(parentInstanceId).length === 0;
    const m = this.ports.catalog.getManifest(appId);
    const instanceStopped = !!m && !m.backgroundService && lastOfInstance && L.isRunning(parentInstanceId);
    if (instanceStopped) await L.stop(parentInstanceId);
    return { closed: true, activityId, parentInstanceId, appId, lastOfInstance, instanceStopped, instanceRunning: !instanceStopped && L.isRunning(parentInstanceId) };
  }

  // ── navigation ────────────────────────────────────────────────────────────

  #navigated(a, fromHistory) {
    a.lastTransitionAt = new Date();
    OsEventBus.emit('activity:navigated', {
      ...ref(a), path: a.path, history: [...(a.history ?? [])], breadcrumb: a.breadcrumb ?? 'os', fromHistory,
      ...(a.title !== undefined ? { title: a.title } : {}),
    });
  }

  async goBack(activityId) {
    const a = this.getActivity(activityId);
    if (!a) return;
    if (a.history?.length) {
      const prev = a.history.pop();
      a.path = prev.path;
      a.title = prev.title;
      return this.#navigated(a, true);
    }
    const parentId = a.stackParentId;
    await this.closeActivity(activityId);
    const parent = parentId && this.getActivity(parentId);
    if (parent) OsEventBus.emit('activity:focus', ref(parent));
  }

  navigateActivity(activityId, path, opts = {}) {
    const a = this.getActivity(activityId);
    if (!a) return false;
    const next = path.startsWith('/') ? path : `/${path}`;
    if (opts.pushHistory !== false && next !== a.path) a.history = [...(a.history ?? []), { path: a.path, ...(a.title !== undefined ? { title: a.title } : {}) }];
    a.path = next;
    if (opts.title !== undefined) {
      const inst = this.ports.lifecycle.getInstance(a.parentInstanceId);
      a.title = inst?.preview ? this.ports.previews.previewTitle(opts.title, this.ports.catalog.getManifest(inst.appId)?.name ?? inst.appId) : opts.title;
    }
    this.#navigated(a, false);
    return true;
  }

  navigateBackTo(activityId, index) {
    const a = this.getActivity(activityId);
    if (!a) return null;
    const h = a.history ?? [];
    if (index >= h.length) return { ok: true, noop: 'index-past-history', historyLength: h.length };
    a.path = h[index].path;
    a.title = h[index].title;
    a.history = h.slice(0, index);
    this.#navigated(a, true);
    return { ok: true, historyLength: a.history.length };
  }

  setActivityBreadcrumb(activityId, mode) {
    const a = this.getActivity(activityId);
    if (!a) return false;
    if (a.breadcrumb !== mode) {
      a.breadcrumb = mode;
      a.lastTransitionAt = new Date();
      OsEventBus.emit('activity:breadcrumbChanged', { ...ref(a), breadcrumb: mode });
    }
    return true;
  }

  // ── state ─────────────────────────────────────────────────────────────────

  setActivityState(activityId, state) {
    const a = this.getActivity(activityId);
    if (!a) throw new Error(`Activity not found: ${activityId}`);
    if (state == null) delete a.savedState;
    else {
      const json = JSON.stringify(state);
      if (json === undefined) throw new Error('state must be JSON');
      if (Buffer.byteLength(json) > STATE_MAX) throw new Error(`state is larger than ${STATE_MAX / 1024} KB`);
      a.savedState = JSON.parse(json);
    }
    OsEventBus.emit('activity:stateSaved', ref(a));
  }

  async collectActivityStates(timeoutMs = 2_000) {
    const asked = [...this.#byInstance].filter(([, s]) => s.list.length);
    let saved = 0;
    await Promise.all(asked.map(async ([instanceId, s]) => {
      const ids = s.list.map((a) => a.activityId);
      const timer = new Promise((r) => setTimeout(r, timeoutMs, null));
      const reply = await Promise.race([this.ports.lifecycle.callOptionalLifecycle(instanceId, 'onSaveState', { activityIds: ids }).catch(() => null), timer]);
      for (const [id, st] of Object.entries(reply?.states && typeof reply.states === 'object' ? reply.states : {})) {
        if (!ids.includes(id)) continue;
        try { this.setActivityState(id, st); saved++; } catch { /* keep the old one */ }
      }
    }));
    return { asked: asked.length, saved };
  }

  // ── reads ─────────────────────────────────────────────────────────────────

  getAllActivities() { return [...this.#byInstance.values()].flatMap((s) => s.list); }
  getActivity(activityId) { return this.getAllActivities().find((a) => a.activityId === activityId); }
  getActivitiesByInstance(instanceId) { return [...(this.#byInstance.get(instanceId)?.list ?? [])]; }
  getActivitiesByApp(appId) { return this.getAllActivities().filter((a) => a.appId === appId); }

  // ── the lifecycle's hooks ─────────────────────────────────────────────────

  purgeActivitiesOfInstance(instanceId) { for (const a of this.getActivitiesByInstance(instanceId)) this.#remove(a); }
  forgetInstance(instanceId) { const s = this.#byInstance.get(instanceId); if (s) s.counter = 0; }
  pruneOrphanActivities() {
    for (const a of this.getAllActivities()) if (!this.ports.lifecycle.getInstance(a.parentInstanceId)) this.#remove(a);
  }
}
