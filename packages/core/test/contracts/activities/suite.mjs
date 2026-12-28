// The `activities` contract suite (Phase 8 D1, D97 A4; plan §3.5), run over
// fakes of its ports only (core/src/activities/types.ts `ActivityPorts`): no
// AppManager, no runner, no Valkey. What the contract promises:
//
//   intents      startIntent resolves (explicit, implicit, disambiguation,
//                noHandler, setup-required), picks the instance (instanceId,
//                NEW_INSTANCE, the launcher's reuse rule, services through the
//                supervisor), delivers the whole intent (onIntent or
//                onActivityCreate) and honours rejected / noActivity / result
//   activities   open (ids, restore, stack parent, pool hand-off, preview title,
//                flight through the flight rules), close (auto-stop, D101
//                result), back, navigate, breadcrumb, state save and collect
//   hooks        the lifecycle's teardown calls (purge, forget, orphan prune)
//   flight port  the one writer of an activity's flight and title (D2)
//   errors       IntentError codes and statuses; coded presentation-unavailable
//   events       activity:* once per fact, on the bus
//
// The 12 former `intent-dispatch` known failures (a stale fake of AppManager's
// private members) are cases here, against the module's contract instead.
//
// `activitiesContractCases(make)` returns the cases; each test file registers
// them with its own `test()` (so the runner attributes them to that file) and
// `make(ports)` builds the implementation under test (ActivityModule shape:
// the ActivityService members, `intents`, `flightPort` and the hooks).

import assert from 'node:assert/strict';
import { assertPlain, failure } from '../harness.mjs';
import { OsEventBus } from '../../../dist/ipc/OsEventBus.js';

const VIEW = 'aura.intent.action.VIEW';
const OPEN = 'x.action.OPEN';
const filter = (over = {}) => ({ action: VIEW, category: [], dataMime: [], dataScheme: [], priority: 0, ...over });

export function manifest(id, over = {}) {
  return {
    id, name: id, componentType: 'app', activityMode: 'none', instanceMode: 'single',
    maxActivitiesPerInstance: 0, backgroundService: false, intentFilters: [], ...over,
  };
}
const multiApp = (over = {}) => manifest('a.term', { activityMode: 'multi', instanceMode: 'multi', defaultLaunch: 'new-activity', ...over });

/**
 * Fake ports. `running` = app ids with a live instance (instance id = app id);
 * `instances` seeds more ({ instanceId, appId, state, inPool, owner, preview });
 * `hookReplies` maps a hook to the app's answer (default `{ ok: true }`; null =
 * 404; a function gets the body). A start of an app that has instance `<appId>`
 * mints `<appId>-2`, `-3`, … `flight`: the flight rules port (default null).
 */
export function fakePorts(manifests, { running = [], instances = [], hookReplies = {}, flight = null, disabled = [], gate = {} } = {}) {
  const byId = new Map(manifests.map((m) => [m.id, m]));
  const f = {
    byId, calls: [], starts: [], stops: [], resumes: [], claims: [], gateAsks: [],
    instances: new Map(),
    disabled: new Set(disabled),
  };
  const spawn = (appId, userId) => {
    let id = appId;
    for (let n = 2; f.instances.has(id); n++) id = `${appId}-${n}`;
    f.instances.set(id, { instanceId: id, appId, inPool: false, state: 'resumed', ...(userId ? { owner: userId } : {}) });
    return id;
  };
  f.ports = {
    lifecycle: {
      getInstance: (id) => f.instances.get(id),
      getInstancesByApp: (appId) => [...f.instances.values()].filter((i) => i.appId === appId),
      async callOptionalLifecycle(instanceId, hook, body) {
        f.calls.push(body === undefined ? { instanceId, hook } : { instanceId, hook, body });
        const key = hook.split('/')[0];
        const reply = key in hookReplies ? hookReplies[key] : { ok: true };
        return typeof reply === 'function' ? reply(body) : reply;
      },
      async claimPoolMember(instanceId, userId) {
        const inst = f.instances.get(instanceId);
        if (!inst?.inPool) return false;
        inst.inPool = false;
        inst.owner = userId ?? 'default';
        f.claims.push([instanceId, userId]);
        f.calls.push({ instanceId, hook: 'onAssign', body: { userId: inst.owner } });
        return true;
      },
      async start(appId, opts = {}) {
        f.starts.push(['start', appId]);
        const m = byId.get(appId);
        if (m?.instanceMode === 'single') {
          const live = f.ports.lifecycle.getInstancesByApp(appId)[0];
          if (live) return live.instanceId;
        }
        return spawn(appId, opts.userId);
      },
      async stop(id) { f.stops.push(id); f.instances.delete(id); },
      async resume(id) { f.resumes.push(id); f.instances.get(id).state = 'resumed'; },
      isRunning: (id) => f.instances.get(id)?.state === 'resumed',
      refuseDisabled(appId) {
        if (f.disabled.has(appId)) throw Object.assign(new Error(`App ${appId} is disabled.`), { code: 'app-disabled', status: 409 });
      },
      async startGate(appId, _manifest, opts) {
        f.gateAsks.push([appId, opts.installationId]);
        return gate[appId] ? { ok: false, block: gate[appId] } : { ok: true, effective: null };
      },
      installationIdOf: async (appId) => `inst-${appId}`,
    },
    catalog: { getManifest: (id) => byId.get(id) },
    services: {
      async startService(appId) {
        f.starts.push(['startService', appId]);
        return f.ports.lifecycle.getInstancesByApp(appId)[0]?.instanceId ?? spawn(appId);
      },
    },
    previews: { previewTitle: (title, appName) => { const t = title ?? appName; return t.startsWith('Preview · ') ? t : `Preview · ${t}`; } },
    flight,
  };
  for (const id of running) f.instances.set(id, { instanceId: id, appId: id, inPool: false, state: 'resumed' });
  for (const i of instances) f.instances.set(i.instanceId, { inPool: false, state: 'resumed', ...i });
  return f;
}

/** Fake flight rules: every request flies as given, mode `free`. */
export function fakeFlightRules() {
  const asked = [];
  return {
    asked,
    assertMayFly(appId) { asked.push(appId); },
    assertFlightRoom() {},
    normalize: (req, defaults) => ({ mode: 'free', rect: req.rect ?? { x: 0, y: 0, w: 100, h: 100 }, ...(defaults?.defaultMode ? { defaultMode: defaults.defaultMode } : {}) }),
    clone: (fl) => JSON.parse(JSON.stringify(fl)),
  };
}

/** Collect bus events of the given types while `fn` runs. */
export async function eventsDuring(types, fn) {
  const seen = [];
  const subs = types.map((t) => [t, (ev) => seen.push([t, ev])]);
  for (const [t, h] of subs) OsEventBus.on(t, h);
  try { await fn(); } finally { for (const [t, h] of subs) OsEventBus.off(t, h); }
  return seen;
}

export function activitiesContractCases(make) {
  /** The service under test over fresh fakes, its intent filters loaded (the catalog's `intents` projection). */
  const setup = (manifests, opts) => {
    const f = fakePorts(manifests, opts);
    const svc = make(f.ports);
    svc.intents.reload(manifests);
    return { f, svc };
  };
  const cases = [];
  const c = (title, fn) => cases.push({ title: `[activities contract] ${title}`, fn });

  // ── intents: resolution and delivery ──────────────────────────────────────

  c("implicit intent: an activityMode 'none' app gets onIntent with the whole intent (newInstance on a cold start)", async () => {
    const { f, svc } = setup([manifest('a.viewer', { intentFilters: [filter()] })]);
    const intent = { action: VIEW, uri: 'https://x.test', category: ['aura.intent.category.DEFAULT'], extras: { url: 'https://x.test' } };
    const res = await svc.startIntent(intent);
    assert.deepEqual(res, { kind: 'started', appId: 'a.viewer', instanceId: 'a.viewer', intentDelivered: true });
    assertPlain(res, 'the startIntent result');
    assert.deepEqual(f.calls, [{
      instanceId: 'a.viewer', hook: 'onIntent',
      body: { intent: { action: VIEW, category: ['aura.intent.category.DEFAULT'], uri: 'https://x.test', extras: { url: 'https://x.test' } }, newInstance: true },
    }]);
  });

  c('a running single instance still receives the intent (onNewIntent): newInstance=false', async () => {
    const { f, svc } = setup([manifest('a.viewer', { intentFilters: [filter()] })], { running: ['a.viewer'] });
    await svc.startIntent({ action: VIEW, extras: { n: 2 } });
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].hook, 'onIntent');
    assert.equal(f.calls[0].body.newInstance, false);
    assert.deepEqual(f.calls[0].body.intent.extras, { n: 2 });
  });

  c('a service handler is started through the supervisor (startService) and gets onIntent', async () => {
    const { f, svc } = setup([manifest('a.svc', { componentType: 'service', intentFilters: [filter()] })]);
    const res = await svc.startIntent({ action: VIEW, extras: { job: 1 } });
    assert.equal(res.kind, 'started');
    assert.deepEqual(f.starts, [['startService', 'a.svc']]);
    assert.equal(f.calls[0].hook, 'onIntent');
    assert.deepEqual(f.calls[0].body.intent, { action: VIEW, extras: { job: 1 } });
  });

  c('multi-activity app: onActivityCreate keeps data=extras and adds the whole intent; the activity is registered', async () => {
    const { f, svc } = setup([manifest('a.multi', { activityMode: 'multi', instanceMode: 'multi', intentFilters: [filter()] })]);
    const ev = await eventsDuring(['activity:opened'], async () => {
      const res = await svc.startIntent({ action: VIEW, uri: 'aura://doc/1', extras: { doc: 1 } });
      assert.equal(res.kind, 'started');
      assert.equal(res.activityId, 'a.multi#a1');
      assert.equal(res.intentDelivered, true);
    });
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].hook, 'onActivityCreate');
    assert.deepEqual(f.calls[0].body, { activityId: 'a.multi#a1', data: { doc: 1 }, intent: { action: VIEW, uri: 'aura://doc/1', extras: { doc: 1 } } });
    assert.deepEqual(svc.getAllActivities().map((a) => a.activityId), ['a.multi#a1']);
    assert.deepEqual(ev.map(([, e]) => e.activityId), ['a.multi#a1'], 'one activity:opened');
  });

  c('plain openActivity (no intent) sends no intent field and returns the activity record', async () => {
    const { f, svc } = setup([manifest('a.multi', { activityMode: 'multi', instanceMode: 'multi' })], { running: ['a.multi'] });
    const act = await svc.openActivity('a.multi', { x: 1 });
    assert.equal(act.activityId, 'a.multi#a1');
    assert.equal('hookAnswered' in act, false);
    assert.deepEqual(f.calls[0].body, { activityId: 'a.multi#a1', data: { x: 1 } });
    assert.deepEqual([act.parentInstanceId, act.appId, act.path, act.taskId, act.breadcrumb], ['a.multi', 'a.multi', '/', 'a.multi', 'os']);
  });

  c('a handler without the onIntent hook (404): still started, intentDelivered=false', async () => {
    const { svc } = setup([manifest('a.viewer', { intentFilters: [filter()] })], { hookReplies: { onIntent: null } });
    assert.deepEqual(await svc.startIntent({ action: VIEW }), { kind: 'started', appId: 'a.viewer', instanceId: 'a.viewer', intentDelivered: false });
  });

  c('explicit intent targets appId directly (no chooser, no filter needed); tied implicit handlers are a disambiguation', async () => {
    const { f, svc } = setup([manifest('a.one', { intentFilters: [filter()] }), manifest('a.two', { intentFilters: [filter()] }), manifest('a.nofilter')]);
    const implicit = await svc.startIntent({ action: VIEW });
    assert.equal(implicit.kind, 'disambiguation');
    assert.deepEqual(implicit.candidates.map((x) => x.appId).sort(), ['a.one', 'a.two']);
    assertPlain(implicit, 'the disambiguation');
    assert.equal(f.starts.length, 0);
    assert.equal((await svc.startIntent({ action: VIEW, appId: 'a.two' })).appId, 'a.two');
    const direct = await svc.startIntent({ action: 'x.custom.ACTION', appId: 'a.nofilter', extras: { k: 'v' } });
    assert.equal(direct.kind, 'started');
    assert.deepEqual(f.calls.at(-1).body.intent, { action: 'x.custom.ACTION', appId: 'a.nofilter', extras: { k: 'v' } });
  });

  c('noHandler: an explicit intent for an uninstalled app, or an implicit one nobody matches; nothing starts', async () => {
    const { f, svc } = setup([manifest('a.one', { intentFilters: [filter()] })]);
    assert.deepEqual(await svc.startIntent({ action: VIEW, appId: 'a.missing' }), { kind: 'noHandler' });
    assert.deepEqual(await svc.startIntent({ action: 'x.nobody' }), { kind: 'noHandler' });
    assert.equal(f.starts.length, 0);
  });

  c('setup-required (D108 A2): a declaring app the gate refuses is an answer with its block, nothing starts', async () => {
    const block = { error: 'setup-required', category: 'conflict', message: 'set it up', target: 'a.cfg', details: { state: 'setup-required' } };
    const { f, svc } = setup([manifest('a.cfg', { setup: { fields: [] } }), manifest('a.ok', { setup: { fields: [] } })], { gate: { 'a.cfg': block } });
    const res = await svc.startIntent({ action: VIEW, appId: 'a.cfg' });
    assert.deepEqual(res, { kind: 'setup-required', appId: 'a.cfg', state: 'setup-required', error: block });
    assert.deepEqual(f.gateAsks, [['a.cfg', 'inst-a.cfg']], 'the gate is asked with the installation');
    assert.equal(f.starts.length, 0);
    assert.equal((await svc.startIntent({ action: VIEW, appId: 'a.ok' })).kind, 'started', 'a passing gate starts');
    const plain = setup([manifest('a.plain')]);
    await plain.svc.startIntent({ action: VIEW, appId: 'a.plain' });
    assert.deepEqual(plain.f.gateAsks, [], 'an app that declares no setup never asks the gate');
  });

  c('the caller\'s user rides on the hook; without one the instance\'s owner; a fresh start is the caller\'s', async () => {
    const { f, svc } = setup([manifest('a.viewer', { intentFilters: [filter()] })], { instances: [{ instanceId: 'a.viewer', appId: 'a.viewer', owner: 'u-owner' }] });
    await svc.startIntent({ action: VIEW }, { userId: 'u-caller' });
    assert.equal(f.calls[0].body.userId, 'u-caller');
    await svc.startIntent({ action: VIEW });
    assert.equal(f.calls[1].body.userId, 'u-owner');
    const fresh = setup([manifest('a.multi', { activityMode: 'multi', instanceMode: 'multi', intentFilters: [filter()] })]);
    await fresh.svc.startIntent({ action: VIEW }, { userId: 'u-caller' });
    assert.equal(fresh.f.instances.get('a.multi').owner, 'u-caller');
    assert.equal(fresh.f.calls[0].body.userId, 'u-caller', 'onActivityCreate carries the user');
  });

  // ── intents: which instance ───────────────────────────────────────────────

  c("default launch mirrors the launcher: defaultLaunch 'new-activity' reuses the first user-owned instance, never a pool member", async () => {
    const { f, svc } = setup([multiApp()], { instances: [
      { instanceId: 'a.term-9', appId: 'a.term', inPool: true },
      { instanceId: 'a.term-3', appId: 'a.term' },
    ] });
    const res = await svc.startIntent({ action: OPEN, appId: 'a.term' });
    assert.equal(res.instanceId, 'a.term-3');
    assert.equal(res.activityId, 'a.term-3#a1');
    assert.deepEqual(f.starts, []);
  });

  c('default launch with no user-owned instance starts one (pool claim or spawn); new-instance apps always get a fresh one', async () => {
    const a = setup([multiApp()]);
    assert.equal((await a.svc.startIntent({ action: OPEN, appId: 'a.term' })).kind, 'started');
    assert.deepEqual(a.f.starts, [['start', 'a.term']]);
    const b = setup([multiApp({ defaultLaunch: 'new-instance' })], { running: ['a.term'] });
    assert.equal((await b.svc.startIntent({ action: OPEN, appId: 'a.term' })).instanceId, 'a.term-2');
  });

  c('instanceId targets exactly that instance and resumes it when paused', async () => {
    const { f, svc } = setup([multiApp()], { instances: [
      { instanceId: 'a.term', appId: 'a.term' },
      { instanceId: 'a.term-2', appId: 'a.term', state: 'paused' },
    ] });
    const res = await svc.startIntent({ action: OPEN, appId: 'a.term', instanceId: 'a.term-2' });
    assert.equal(res.instanceId, 'a.term-2');
    assert.deepEqual(f.resumes, ['a.term-2']);
    assert.deepEqual(f.starts, []);
    assert.equal(f.calls[0].body.intent.instanceId, 'a.term-2');
  });

  c('unknown / foreign / dead instanceId: IntentError no-such-instance 404 / instance-not-running 409, nothing started', async () => {
    const { f, svc } = setup([multiApp(), manifest('a.other')], { instances: [
      { instanceId: 'a.other', appId: 'a.other' },
      { instanceId: 'a.term-4', appId: 'a.term', state: 'error' },
    ] });
    for (const [instanceId, status, code] of [['a.term-77', 404, 'no-such-instance'], ['a.other', 404, 'no-such-instance'], ['a.term-4', 409, 'instance-not-running']]) {
      const err = await failure(() => svc.startIntent({ action: OPEN, appId: 'a.term', instanceId }));
      assert.deepEqual([err.status, err.code], [status, code], instanceId);
    }
    assert.deepEqual(f.starts, []);
    assert.equal(f.calls.length, 0);
  });

  c('a disabled app refuses a reuse with the lifecycle\'s app-disabled; nothing is resumed', async () => {
    const { f, svc } = setup([multiApp()], { instances: [{ instanceId: 'a.term-2', appId: 'a.term', state: 'paused' }], disabled: ['a.term'] });
    assert.equal((await failure(() => svc.startIntent({ action: OPEN, appId: 'a.term', instanceId: 'a.term-2' }))).code, 'app-disabled');
    assert.equal((await failure(() => svc.startIntent({ action: OPEN, appId: 'a.term' }))).code, 'app-disabled');
    assert.deepEqual(f.resumes, []);
  });

  c('NEW_INSTANCE starts a fresh instance even when one could be reused', async () => {
    const { f, svc } = setup([multiApp()], { running: ['a.term'] });
    const res = await svc.startIntent({ action: OPEN, appId: 'a.term', flags: ['NEW_INSTANCE'] });
    assert.equal(res.instanceId, 'a.term-2');
    assert.deepEqual(f.calls[0].body.intent.flags, ['NEW_INSTANCE']);
  });

  c('NEW_INSTANCE + instanceId, an unknown flag, NEW_INSTANCE on a single-instance app or a service: IntentError, nothing started', async () => {
    const { f, svc } = setup([multiApp(), manifest('a.single'), manifest('a.svc', { componentType: 'service' })], { running: ['a.term'] });
    const cases = [
      [{ appId: 'a.term', instanceId: 'a.term', flags: ['NEW_INSTANCE'] }, 400, 'conflicting-target'],
      [{ appId: 'a.term', flags: ['NEW_TASKK'] }, 400, 'unknown-flag'],
      [{ appId: 'a.single', flags: ['NEW_INSTANCE'] }, 409, 'single-instance'],
      [{ appId: 'a.svc', flags: ['NEW_INSTANCE'] }, 409, 'single-instance'],
    ];
    for (const [over, status, code] of cases) {
      const err = await failure(() => svc.startIntent({ action: OPEN, ...over }));
      assert.deepEqual([err.status, err.code], [status, code], JSON.stringify(over));
    }
    assert.deepEqual(f.starts, []);
  });

  // ── intents: the handler's reply ──────────────────────────────────────────

  c('onActivityCreate rejection: no activity, kind rejected, an existing instance is kept', async () => {
    const { f, svc } = setup([multiApp()], { running: ['a.term'], hookReplies: { onActivityCreate: { ok: false, rejected: { code: 'bad-extras', message: 'nope', status: 400 } } } });
    const res = await svc.startIntent({ action: OPEN, appId: 'a.term', extras: { bogus: 1 } });
    assert.deepEqual(res, { kind: 'rejected', appId: 'a.term', instanceId: 'a.term', code: 'bad-extras', message: 'nope', status: 400 });
    assert.equal(svc.getAllActivities().length, 0);
    assert.deepEqual(f.stops, []);
  });

  c('a rejection on an instance started only for this intent stops it again', async () => {
    const { f, svc } = setup([multiApp()], { running: ['a.term'], hookReplies: { onActivityCreate: { rejected: { code: 'x', message: 'y' } } } });
    const res = await svc.startIntent({ action: OPEN, appId: 'a.term', flags: ['NEW_INSTANCE'] });
    assert.deepEqual([res.kind, res.instanceId, res.status], ['rejected', 'a.term-2', 422]);
    assert.deepEqual(f.stops, ['a.term-2']);
  });

  c('noActivity: handled window-less, no activity registered, the result handed back; the activity number is spent', async () => {
    const { svc } = setup([multiApp()], { running: ['a.term'], hookReplies: { onActivityCreate: (body) => (body.data?.background ? { ok: true, noActivity: true, result: { sessionId: body.activityId } } : { ok: true }) } });
    const res = await svc.startIntent({ action: OPEN, appId: 'a.term', extras: { background: true } });
    assert.deepEqual(res, { kind: 'started', appId: 'a.term', instanceId: 'a.term', intentDelivered: true, result: { sessionId: 'a.term#a1' } });
    assert.equal(svc.getAllActivities().length, 0);
    assert.equal((await svc.startIntent({ action: OPEN, appId: 'a.term' })).activityId, 'a.term#a2');
  });

  c('the result of a window-opening onActivityCreate comes back alongside activityId', async () => {
    const { svc } = setup([multiApp()], { hookReplies: { onActivityCreate: { ok: true, result: { k: 1 } } } });
    const res = await svc.startIntent({ action: OPEN, appId: 'a.term' });
    assert.equal(res.activityId, 'a.term#a1');
    assert.deepEqual(res.result, { k: 1 });
  });

  c('a plain openActivity ignores rejected / noActivity (only intent launches may decline a window)', async () => {
    const { svc } = setup([multiApp()], { running: ['a.term'], hookReplies: { onActivityCreate: { noActivity: true, rejected: { code: 'x', message: 'y' } } } });
    assert.equal((await svc.openActivity('a.term')).activityId, 'a.term#a1');
    assert.equal(svc.getAllActivities().length, 1);
  });

  c('onIntent handlers can reject (a cold-started instance is stopped again) and return a result', async () => {
    const rej = setup([manifest('a.viewer')], { hookReplies: { onIntent: { rejected: { code: 'bad', message: 'm' } } } });
    assert.equal((await rej.svc.startIntent({ action: VIEW, appId: 'a.viewer' })).kind, 'rejected');
    assert.deepEqual(rej.f.stops, ['a.viewer']);
    const ok = setup([manifest('a.viewer')], { running: ['a.viewer'], hookReplies: { onIntent: { ok: true, result: { id: 7 } } } });
    assert.deepEqual((await ok.svc.startIntent({ action: VIEW, appId: 'a.viewer' })).result, { id: 7 });
  });

  // ── activities: open ──────────────────────────────────────────────────────

  c('open refuses an unknown instance, a service, an app without activities and a full instance (messages unchanged)', async () => {
    const { svc } = setup([multiApp({ maxActivitiesPerInstance: 1 }), manifest('a.svc', { componentType: 'service' }), manifest('a.none')], { running: ['a.term', 'a.svc', 'a.none'] });
    assert.match((await failure(() => svc.openActivity('nope'))).message, /^Instance not found: nope$/);
    assert.match((await failure(() => svc.openActivity('a.svc'))).message, /service instances do not host activities/);
    assert.match((await failure(() => svc.openActivity('a.none'))).message, /does not support activities \(activityMode='none'\)/);
    await svc.openActivity('a.term');
    assert.match((await failure(() => svc.openActivity('a.term'))).message, /reached maxActivitiesPerInstance=1/);
  });

  c('an activity opened on a pool member hands it over to the user first (claimPoolMember, then onActivityCreate)', async () => {
    const { f, svc } = setup([multiApp()], { instances: [{ instanceId: 'a.term-1', appId: 'a.term', inPool: true }] });
    await svc.openActivity('a.term-1', undefined, { userId: 'u-caller' });
    assert.deepEqual(f.claims, [['a.term-1', 'u-caller']]);
    assert.deepEqual(f.calls.map((x) => [x.hook, x.body.userId]), [['onAssign', 'u-caller'], ['onActivityCreate', 'u-caller']]);
    await svc.openActivity('a.term-1');
    assert.equal(f.claims.length, 1, 'a claimed instance is not claimed again');
  });

  c('the app\'s hook answer sets path, title, metadata and breadcrumb; minimizable only for a background app; the caller\'s path is the default', async () => {
    const reply = { path: '/doc', title: 'Doc', metadata: { m: 1 }, minimizable: true, breadcrumb: 'off' };
    const fg = setup([multiApp()], { running: ['a.term'], hookReplies: { onActivityCreate: reply } });
    const a = await fg.svc.openActivity('a.term');
    assert.deepEqual([a.path, a.title, a.metadata, a.breadcrumb, a.minimizable], ['/doc', 'Doc', { m: 1 }, 'off', undefined]);
    const bg = setup([multiApp({ backgroundService: true })], { running: ['a.term'], hookReplies: { onActivityCreate: reply } });
    assert.equal((await bg.svc.openActivity('a.term')).minimizable, true);
    const plain = setup([multiApp()], { running: ['a.term'], hookReplies: { onActivityCreate: null } });
    assert.equal((await plain.svc.openActivity('a.term', undefined, { path: 'start' })).path, '/start');
  });

  c('restore: the previous id when free, its path, title, history and saved state; the app gets previousActivityId and state', async () => {
    const { f, svc } = setup([multiApp()], { running: ['a.term'], hookReplies: { onActivityCreate: null } });
    const ev = await eventsDuring(['activity:opened'], async () => {
      const a = await svc.openActivity('a.term', undefined, { restore: {
        activityId: 'a.term#a5', previousActivityId: 'old#a2', path: '/x', title: 'X', history: [{ path: '/', title: 'Home' }], savedState: { s: 1 }, breadcrumb: 'off',
      } });
      assert.deepEqual([a.activityId, a.path, a.title, a.history, a.savedState, a.breadcrumb], ['a.term#a5', '/x', 'X', [{ path: '/', title: 'Home' }], { s: 1 }, 'off']);
    });
    assert.deepEqual(f.calls[0].body.restore, { previousActivityId: 'old#a2', state: { s: 1 } });
    assert.equal(ev[0][1].restored, true);
    assert.equal((await svc.openActivity('a.term')).activityId, 'a.term#a6', 'the counter continues past a restored id');
    assert.equal((await svc.openActivity('a.term', undefined, { restore: { activityId: 'a.term#a5' } })).activityId, 'a.term#a7', 'a taken id is not reused');
  });

  c('a stack parent is kept only within the same instance; a preview\'s window title is marked', async () => {
    const { svc } = setup([multiApp()], { instances: [{ instanceId: 'a.term', appId: 'a.term' }, { instanceId: 'a.term-2', appId: 'a.term', preview: { workspace: 'w' } }] });
    const parent = await svc.openActivity('a.term');
    assert.equal((await svc.openActivity('a.term', undefined, { stackParent: parent.activityId })).stackParentId, parent.activityId);
    const other = await svc.openActivity('a.term-2', undefined, { stackParent: parent.activityId });
    assert.equal(other.stackParentId, undefined, 'a cross-instance parent is dropped');
    assert.equal(other.title, 'Preview · a.term');
  });

  c('a flight is opened through the flight rules and does not count against maxActivitiesPerInstance; without rules it is presentation-unavailable', async () => {
    const rules = fakeFlightRules();
    const { svc } = setup([multiApp({ maxActivitiesPerInstance: 1 })], { running: ['a.term'], flight: rules });
    await svc.openActivity('a.term');
    const ev = await eventsDuring(['activity:opened'], async () => {
      const fl = await svc.openActivity('a.term', undefined, { flight: { rect: { x: 1, y: 2, w: 3, h: 4 } } });
      assert.equal(fl.presentation, 'flight');
      assert.deepEqual(fl.flight.rect, { x: 1, y: 2, w: 3, h: 4 });
    });
    assert.deepEqual(rules.asked, ['a.term']);
    assert.equal(ev[0][1].presentation, 'flight');
    assert.notEqual(ev[0][1].flight, svc.getAllActivities()[1].flight, 'the event carries a copy');
    const server = setup([multiApp()], { running: ['a.term'] });
    assert.equal((await failure(() => server.svc.openActivity('a.term', undefined, { flight: {} }))).code, 'presentation-unavailable');
  });

  // ── activities: close, back, navigate, breadcrumb ─────────────────────────

  c('close: the last window of a foreground app stops its instance; of a background app it keeps running (D101 result)', async () => {
    const { f, svc } = setup([multiApp(), manifest('a.bg', { activityMode: 'multi', instanceMode: 'multi', backgroundService: true })], { running: ['a.term', 'a.bg'] });
    const fg = await svc.openActivity('a.term');
    const bg = await svc.openActivity('a.bg');
    const ev = await eventsDuring(['activity:closed'], async () => {
      assert.deepEqual(await svc.closeActivity(fg.activityId), {
        closed: true, activityId: fg.activityId, parentInstanceId: 'a.term', appId: 'a.term', lastOfInstance: true, instanceStopped: true, instanceRunning: false,
      });
      const r = await svc.closeActivity(bg.activityId);
      assert.deepEqual([r.lastOfInstance, r.instanceStopped, r.instanceRunning], [true, false, true]);
      assertPlain(r, 'the close result');
    });
    assert.deepEqual(f.stops, ['a.term']);
    assert.deepEqual(ev.map(([, e]) => Object.keys(e).sort()), [['activityId', 'appId', 'parentInstanceId'], ['activityId', 'appId', 'parentInstanceId']]);
    assert.ok(f.calls.some((x) => x.hook === `onActivityDestroy/${encodeURIComponent(fg.activityId)}`), 'the app is told');
  });

  c('two flights opened at once: one over the cap is refused where it would be written, and its app hears that it is gone', async () => {
    const rules = fakeFlightRules();
    let svc = null;
    rules.assertFlightRoom = () => {
      if (svc.getAllActivities().some((a) => a.presentation === 'flight')) throw Object.assign(new Error('flight limit'), { code: 'flight-limit' });
    };
    const s = setup([multiApp()], { running: ['a.term'], flight: rules });
    svc = s.svc;
    const both = await Promise.allSettled([1, 2].map(() => svc.openActivity('a.term', undefined, { flight: {} })));
    assert.deepEqual(both.map((r) => r.status), ['fulfilled', 'rejected']);
    assert.equal(both[1].reason.code, 'flight-limit');
    assert.deepEqual(svc.getAllActivities().map((a) => a.activityId), [both[0].value.activityId]);
    const created = s.f.calls.filter((x) => x.hook === 'onActivityCreate').map((x) => x.body.activityId);
    assert.deepEqual(s.f.calls.filter((x) => x.hook.startsWith('onActivityDestroy/')).map((x) => decodeURIComponent(x.hook.split('/')[1])), [created[1]]);
  });

  c('close: not the last while another window (or a flight) of the same instance remains; an unknown id closes nothing', async () => {
    const { f, svc } = setup([multiApp()], { running: ['a.term', 'a.term-2'], instances: [{ instanceId: 'a.term-2', appId: 'a.term' }] });
    const a1 = await svc.openActivity('a.term');
    await svc.openActivity('a.term');
    await svc.openActivity('a.term-2');
    assert.equal((await svc.closeActivity(a1.activityId)).lastOfInstance, false);
    assert.deepEqual(f.stops, []);
    assert.deepEqual(await svc.closeActivity('a.term#a9'), { closed: false, activityId: 'a.term#a9', parentInstanceId: null, appId: null, lastOfInstance: false, instanceStopped: false, instanceRunning: false });
  });

  c('navigate pushes the old step (or replaces it), back pops it, navigateBackTo jumps; each emits activity:navigated', async () => {
    const { svc } = setup([multiApp()], { running: ['a.term'], hookReplies: { onActivityCreate: { title: 'Home' } } });
    const a = await svc.openActivity('a.term');
    const ev = await eventsDuring(['activity:navigated'], async () => {
      assert.equal(svc.navigateActivity(a.activityId, 'one', { title: 'One' }), true);
      assert.equal(svc.navigateActivity(a.activityId, '/two', { title: 'Two' }), true);
      assert.equal(svc.navigateActivity(a.activityId, '/two-b', { pushHistory: false }), true);
      assert.deepEqual(svc.getActivity(a.activityId).history, [{ path: '/', title: 'Home' }, { path: '/one', title: 'One' }]);
      await svc.goBack(a.activityId);
      assert.deepEqual([svc.getActivity(a.activityId).path, svc.getActivity(a.activityId).title], ['/one', 'One']);
      assert.deepEqual(svc.navigateBackTo(a.activityId, 5), { ok: true, noop: 'index-past-history', historyLength: 1 });
      assert.deepEqual(svc.navigateBackTo(a.activityId, 0), { ok: true, historyLength: 0 });
    });
    assert.deepEqual(ev.map(([, e]) => [e.path, e.fromHistory]), [['/one', false], ['/two', false], ['/two-b', false], ['/one', true], ['/', true]]);
    assert.equal(svc.navigateActivity('nope#a1', '/x'), false);
    assert.equal(svc.navigateBackTo('nope#a1', 0), null);
  });

  c('back on a stacked activity closes it and focuses its parent; on a plain one it just closes; unknown is a no-op', async () => {
    const { svc } = setup([multiApp({ backgroundService: true })], { running: ['a.term'] });
    const parent = await svc.openActivity('a.term');
    const child = await svc.openActivity('a.term', undefined, { stackParent: parent.activityId });
    const ev = await eventsDuring(['activity:focus', 'activity:closed'], async () => {
      await svc.goBack(child.activityId);
      await svc.goBack(parent.activityId);
      await svc.goBack('nope#a1');
    });
    assert.deepEqual(ev.map(([t, e]) => [t, e.activityId]), [['activity:closed', child.activityId], ['activity:focus', parent.activityId], ['activity:closed', parent.activityId]]);
  });

  c('breadcrumb: a change emits activity:breadcrumbChanged once; the same mode is a quiet true; unknown is false', async () => {
    const { svc } = setup([multiApp()], { running: ['a.term'] });
    const a = await svc.openActivity('a.term');
    const ev = await eventsDuring(['activity:breadcrumbChanged'], () => {
      assert.equal(svc.setActivityBreadcrumb(a.activityId, 'off'), true);
      assert.equal(svc.setActivityBreadcrumb(a.activityId, 'off'), true);
    });
    assert.deepEqual(ev.map(([, e]) => e.breadcrumb), ['off']);
    assert.equal(svc.setActivityBreadcrumb('nope#a1', 'os'), false);
  });

  // ── activities: state ─────────────────────────────────────────────────────

  c('state: stored as a JSON copy, cleared by null; unknown activity, non-JSON and too-large state throw', async () => {
    const { svc } = setup([multiApp()], { running: ['a.term'] });
    const a = await svc.openActivity('a.term');
    const state = { n: 1 };
    const ev = await eventsDuring(['activity:stateSaved'], () => svc.setActivityState(a.activityId, state));
    state.n = 2;
    assert.deepEqual(svc.getActivity(a.activityId).savedState, { n: 1 });
    assert.equal(ev.length, 1);
    svc.setActivityState(a.activityId, null);
    assert.equal('savedState' in svc.getActivity(a.activityId), false);
    assert.throws(() => svc.setActivityState('nope#a1', {}), /Activity not found: nope#a1/);
    assert.throws(() => svc.setActivityState(a.activityId, () => 1), /state must be JSON/);
    assert.throws(() => svc.setActivityState(a.activityId, 'x'.repeat(300 * 1024)), /state is larger than/);
  });

  c('collect: every instance with activities is asked once (onSaveState) and its own states are kept; a slow app keeps its old state', async () => {
    const { f, svc } = setup([multiApp()], { running: ['a.term', 'a.term-2'], instances: [{ instanceId: 'a.term-2', appId: 'a.term' }], hookReplies: {
      onSaveState: (body) => (body.activityIds[0].startsWith('a.term-2') ? new Promise(() => {}) : { states: { [body.activityIds[0]]: { saved: true }, 'other#a1': { no: 1 } } }),
    } });
    const a = await svc.openActivity('a.term');
    await svc.openActivity('a.term-2');
    assert.deepEqual(await svc.collectActivityStates(20), { asked: 2, saved: 1 });
    assert.deepEqual(svc.getActivity(a.activityId).savedState, { saved: true });
    assert.equal(f.calls.filter((x) => x.hook === 'onSaveState').length, 2);
  });

  c('getters: by id, by instance, by app, all (plain records)', async () => {
    const { svc } = setup([multiApp(), manifest('a.two', { activityMode: 'multi', instanceMode: 'multi' })], { running: ['a.term', 'a.two'] });
    const a = await svc.openActivity('a.term');
    const b = await svc.openActivity('a.two');
    assert.equal(svc.getActivity(a.activityId).activityId, a.activityId);
    assert.equal(svc.getActivity('nope#a1'), undefined);
    assert.deepEqual(svc.getActivitiesByInstance('a.two').map((x) => x.activityId), [b.activityId]);
    assert.deepEqual(svc.getActivitiesByApp('a.term').map((x) => x.activityId), [a.activityId]);
    assert.deepEqual(svc.getAllActivities().map((x) => x.activityId), [a.activityId, b.activityId]);
  });

  // ── the lifecycle's hooks and the flight port ─────────────────────────────

  c('hooks: purge closes every activity of an instance (one activity:closed each, no app call); forget resets its id counter', async () => {
    const { f, svc } = setup([multiApp()], { running: ['a.term'] });
    await svc.openActivity('a.term');
    await svc.openActivity('a.term');
    const before = f.calls.length;
    const ev = await eventsDuring(['activity:closed'], () => svc.purgeActivitiesOfInstance('a.term'));
    assert.equal(ev.length, 2);
    assert.equal(f.calls.length, before, 'the app is not called');
    assert.equal(svc.getAllActivities().length, 0);
    assert.equal((await svc.openActivity('a.term')).activityId, 'a.term#a3', 'the counter survives a purge');
    svc.purgeActivitiesOfInstance('a.term');
    svc.forgetInstance('a.term');
    assert.equal((await svc.openActivity('a.term')).activityId, 'a.term#a1', 'a forgotten instance starts over');
  });

  c('hooks: the orphan prune drops activities whose instance is gone, once', async () => {
    const { f, svc } = setup([multiApp()], { running: ['a.term', 'a.term-2'], instances: [{ instanceId: 'a.term-2', appId: 'a.term' }] });
    await svc.openActivity('a.term');
    const gone = await svc.openActivity('a.term-2');
    f.instances.delete('a.term-2');
    const warn = console.warn;
    console.warn = () => {};
    let ev;
    try {
      ev = await eventsDuring(['activity:closed'], () => { svc.pruneOrphanActivities(); svc.pruneOrphanActivities(); });
    } finally { console.warn = warn; }
    assert.deepEqual(ev.map(([, e]) => e.activityId), [gone.activityId]);
    assert.deepEqual(svc.getAllActivities().map((a) => a.parentInstanceId), ['a.term']);
  });

  c('flight port: setFlight / setTitle write the record (false for an unknown activity); the table is the one writer', async () => {
    const { svc } = setup([multiApp()], { running: ['a.term'] });
    const a = await svc.openActivity('a.term');
    const port = svc.flightPort;
    assert.equal(port.setFlight(a.activityId, { mode: 'free' }), true);
    assert.deepEqual([svc.getActivity(a.activityId).presentation, svc.getActivity(a.activityId).flight], ['flight', { mode: 'free' }]);
    assert.equal(port.setTitle(a.activityId, 'T'), true);
    assert.equal(svc.getActivity(a.activityId).title, 'T');
    assert.equal(port.setFlight(a.activityId, null), true);
    assert.deepEqual([svc.getActivity(a.activityId).presentation, 'flight' in svc.getActivity(a.activityId)], ['window', false]);
    assert.equal(port.setFlight('nope#a1', null), false);
    assert.equal(port.setTitle('nope#a1', 'x'), false);
    assert.equal(port.getActivity(a.activityId).activityId, a.activityId);
    assert.equal(port.getAllActivities().length, 1);
  });

  return cases;
}
