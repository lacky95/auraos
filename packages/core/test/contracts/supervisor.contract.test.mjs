// The service-supervisor contract suite (Phase 8 D3, D97; core/src/supervisor/types.ts
// `ServiceSupervisor`) against the built-in supervisor (`createServiceSupervisor`),
// over fakes of its ports (lifecycle, catalog, previews, setup): no AppManager,
// no runtime, no Valkey. The cases call `test()` here, so the runner attributes
// them to this file.
//
// Errors: a plain Error for an unknown app or a non-service (messages as before
// the move), the catalog's `app-disabled` AuraError (409) for a disabled one.
// State: the refills in flight and the timer, in memory; pool membership is the
// lifecycle's (`poolSize`). Events: none.
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failure, isolationGuard } from './harness.mjs';
import { createServiceSupervisor } from '../../dist/supervisor/index.js';

const guard = isolationGuard('supervisor');
const label = '[supervisor contract]';
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

const app = (id, over = {}) => ({ id, name: id, componentType: 'activity', instanceMode: 'single', warmPool: 0, autoStart: false, ...over });

function setup({ manifests = [], instances = [], disabled = [], paused = [], setupGate = null, desiredState, poolSpawn } = {}) {
  const byId = new Map(manifests.map((m) => [m.id, m]));
  const calls = [];
  const inst = new Map(instances.map((i) => [i.instanceId, { state: 'resumed', inPool: false, ...i }]));
  let n = 0;
  const lifecycle = {
    getInstance: (id) => inst.get(id),
    getInstancesByApp: (appId) => [...inst.values()].filter((i) => i.appId === appId),
    getAllInstances: () => [...inst.values()],
    instanceHome: () => null,
    async start(appId, opts) { calls.push(['start', appId, opts]); return `${appId}-s`; },
    async stop(id, opts) { calls.push(['stop', id, opts]); inst.delete(id); },
    async spawnService(appId, opts) { calls.push(['spawnService', appId, opts]); return `${appId}-svc`; },
    async spawnPoolMember(appId) {
      calls.push(['spawnPoolMember', appId]);
      if (poolSpawn) return poolSpawn(appId);
      await null;   // as a real spawn: the member joins the pool only after the call returned
      const id = `${appId}-p${++n}`;
      inst.set(id, { instanceId: id, appId, state: 'resumed', inPool: true });
      return id;
    },
    refillPaused: (appId) => paused.includes(appId),
    poolSize: (appId) => [...inst.values()].filter((i) => i.appId === appId && i.inPool).length,
    async reconcileAdoption() { calls.push(['reconcileAdoption']); },
    async reconcileInstances() { calls.push(['reconcileInstances']); },
    async reconcileLeftovers() { calls.push(['reconcileLeftovers']); },
  };
  const ports = {
    lifecycle,
    catalog: {
      getManifests: () => [...byId.values()],
      getManifest: (id) => byId.get(id),
      isEnabled: (id) => !disabled.includes(id),
    },
    previews: { async reapIdlePreviews() { calls.push(['reapIdlePreviews']); return []; } },
    setup: setupGate,
    ...(desiredState ? { desiredState } : {}),
    timing: { reconcileIntervalMs: 5 },
  };
  return { sup: createServiceSupervisor(ports), calls, inst, ports };
}

function quiet(t) { for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, () => {}); }

test(`${label} startService: an unknown app, a non-service and a disabled service are refused`, async () => {
  const { sup, calls } = setup({ manifests: [app('a.ui'), app('a.svc', { componentType: 'service' })], disabled: ['a.svc'] });
  assert.match((await failure(() => sup.startService('nope'))).message, /App not found: nope/);
  assert.match((await failure(() => sup.startService('a.ui'))).message, /non-service app a\.ui/);
  const off = await failure(() => sup.startService('a.svc'));
  assert.equal(off.code, 'app-disabled');
  assert.equal(off.status, 409);
  assert.deepEqual(calls, [], 'nothing was spawned');
});

test(`${label} startService is idempotent: a live instance is returned, else one service spawn for the verified user`, async () => {
  const { sup, calls, inst } = setup({ manifests: [app('a.svc', { componentType: 'service' })] });
  assert.equal(await sup.startService('a.svc', { userId: 'u1' }), 'a.svc-svc');
  assert.deepEqual(calls, [['spawnService', 'a.svc', { userId: 'u1' }]]);
  inst.set('a.svc', { instanceId: 'a.svc', appId: 'a.svc', state: 'resumed' });
  assert.equal(await sup.startService('a.svc'), 'a.svc');
  inst.set('a.svc', { instanceId: 'a.svc', appId: 'a.svc', state: 'error' });
  assert.equal(await sup.startService('a.svc'), 'a.svc-svc', 'an errored instance does not count');
  assert.equal(calls.filter((c) => c[0] === 'spawnService').length, 2);
});

test(`${label} stopService: unknown is a no-op, a non-service is refused, a service is stopped`, async () => {
  const { sup, calls } = setup({
    manifests: [app('a.ui'), app('a.svc', { componentType: 'service' })],
    instances: [{ instanceId: 'a.ui', appId: 'a.ui' }, { instanceId: 'a.svc', appId: 'a.svc' }],
  });
  await sup.stopService('gone');
  assert.match((await failure(() => sup.stopService('a.ui'))).message, /non-service instance a\.ui/);
  await sup.stopService('a.svc');
  assert.deepEqual(calls, [['stop', 'a.svc', undefined]]);
});

test(`${label} onEnabledChanged(true): a service starts, else an autoStart app; a multi app's pool refills (D9 S4)`, async (t) => {
  quiet(t);
  const { sup, calls } = setup({ manifests: [
    app('a.svc', { componentType: 'service' }), app('a.auto', { autoStart: true }), app('a.plain'),
    app('a.multi', { instanceMode: 'multi', warmPool: 2 }),
  ] });
  await sup.onEnabledChanged('a.svc', true);
  await sup.onEnabledChanged('a.auto', true);
  await sup.onEnabledChanged('a.plain', true);
  await sup.onEnabledChanged('a.multi', true);
  await sup.onEnabledChanged('unknown', true);
  await tick();
  assert.deepEqual(calls, [['spawnService', 'a.svc', { userId: undefined }], ['start', 'a.auto', undefined],
    ['spawnPoolMember', 'a.multi'], ['spawnPoolMember', 'a.multi']]);
});

test(`${label} onEnabledChanged(true) negative: an app the start gate refuses is not started or pooled (A2); a failed start is logged, never thrown`, async (t) => {
  quiet(t);
  const gated = app('a.setup', { componentType: 'service', setup: { fields: [] } });
  const blocked = setup({ manifests: [gated, app('a.pool', { instanceMode: 'multi', warmPool: 1, setup: { fields: [] } })] });
  await blocked.sup.onEnabledChanged('a.setup', true);
  await blocked.sup.onEnabledChanged('a.pool', true);
  await tick();
  assert.deepEqual(blocked.calls, [], 'without a setup engine an app declaring setup is skipped');
  const failing = setup({ manifests: [app('a.auto', { autoStart: true })] });
  failing.ports.lifecycle.start = async () => { throw new Error('boom'); };
  await failing.sup.onEnabledChanged('a.auto', true);
  await tick();
});

test(`${label} onEnabledChanged(false): every instance of the app stops (pool members too); a failed stop does not stop the rest`, async (t) => {
  quiet(t);
  const { sup, calls, ports } = setup({ manifests: [app('a.multi', { instanceMode: 'multi', warmPool: 1 })], instances: [
    { instanceId: 'a.multi-1', appId: 'a.multi' }, { instanceId: 'a.multi-p', appId: 'a.multi', inPool: true },
    { instanceId: 'a.multi-2', appId: 'a.multi' }, { instanceId: 'other-1', appId: 'other' },
  ] });
  const stop = ports.lifecycle.stop;
  ports.lifecycle.stop = async (id, opts) => { if (id === 'a.multi-1') { calls.push(['stop-failed', id]); throw new Error('busy'); } return stop(id, opts); };
  await sup.onEnabledChanged('a.multi', false);
  assert.deepEqual(calls, [['stop-failed', 'a.multi-1'], ['stop', 'a.multi-p', undefined], ['stop', 'a.multi-2', undefined]]);
  assert.equal(calls.some((c) => c[1] === 'other-1'), false, 'another app is untouched');
});

test(`${label} countPool answers the lifecycle's pool membership`, () => {
  const { sup } = setup({ instances: [
    { instanceId: 'm1', appId: 'a.multi', inPool: true }, { instanceId: 'm2', appId: 'a.multi', inPool: true },
    { instanceId: 'm3', appId: 'a.multi' }, { instanceId: 'o1', appId: 'other', inPool: true },
  ] });
  assert.equal(sup.countPool('a.multi'), 2);
  assert.equal(sup.countPool('none'), 0);
});

test(`${label} scheduleRefill: up to the target counting refills in flight; never for a paused, private-home, blocked or single app`, async (t) => {
  quiet(t);
  const multi = app('a.multi', { instanceMode: 'multi', warmPool: 2 });
  const { sup, calls } = setup({
    manifests: [multi, app('a.paused', { instanceMode: 'multi', warmPool: 1 }), app('a.private', { instanceMode: 'multi', warmPool: 1 }),
      app('a.setup', { instanceMode: 'multi', warmPool: 1, setup: { fields: [] } }), app('a.single', { warmPool: 1 })],
    paused: ['a.paused'],
    setupGate: { knownBlock: () => null, effectiveHome: (id) => (id === 'a.private' ? 'private' : 'app') },
  });
  for (let i = 0; i < 5; i++) sup.scheduleRefill('a.multi');
  for (const id of ['a.paused', 'a.private', 'a.single', 'unknown']) sup.scheduleRefill(id);
  await tick();
  assert.deepEqual(calls, [['spawnPoolMember', 'a.multi'], ['spawnPoolMember', 'a.multi']], 'two in flight cap five requests at the target');
  assert.equal(sup.countPool('a.multi'), 2);
  sup.scheduleRefill('a.multi');
  await tick();
  assert.equal(calls.length, 2, 'a full pool is not topped up');

  const blocked = setup({ manifests: [app('a.setup', { instanceMode: 'multi', warmPool: 1, setup: { fields: [] } })] });
  blocked.sup.scheduleRefill('a.setup');
  await tick();
  assert.deepEqual(blocked.calls, [], 'without a setup engine an app declaring setup is skipped (A2)');
});

test(`${label} scheduleRefill: a skipped pool spawn (null) and a failed one release their in-flight slot`, async (t) => {
  quiet(t);
  let answer = null;
  const { sup, calls } = setup({
    manifests: [app('a.multi', { instanceMode: 'multi', warmPool: 1 })],
    poolSpawn: async () => { if (answer instanceof Error) throw answer; return answer; },
  });
  sup.scheduleRefill('a.multi');
  await tick();
  answer = new Error('boom');
  sup.scheduleRefill('a.multi');
  await tick();
  sup.scheduleRefill('a.multi');
  await tick();
  assert.equal(calls.length, 2, 'after the failure the refill backoff holds the next spawn (R3: no spawn per tick)');
  sup.resetRefillBackoff('a.multi'); // a successful start of the app (LifecycleEngine) ends the backoff
  sup.scheduleRefill('a.multi');
  await tick();
  assert.equal(calls.length, 3, 'each request found its slot free again');
});

test(`${label} skipBlocked: the contract refusal and the setup engine's known block skip; a plain app does not`, (t) => {
  quiet(t);
  const plain = app('a.plain');
  const declared = app('a.setup', { setup: { fields: [] } });
  assert.equal(setup().sup.skipBlocked(plain, 'test'), false);
  assert.equal(setup().sup.skipBlocked(declared, 'test'), true, 'no engine: an app declaring setup never starts unconfigured');
  const block = { error: 'setup-required', message: 'configure it' };
  const gated = setup({ setupGate: { knownBlock: (id) => (id === 'a.setup' ? block : null) } }).sup;
  assert.equal(gated.skipBlocked(declared, 'test'), true);
  assert.equal(gated.skipBlocked(plain, 'test'), false);
  assert.equal(setup().sup.skipBlocked(app('a.future', { auraContract: 999 }), 'test'), true, 'a contract major this OS lacks');
});

test(`${label} startPools fills the enabled pools; startServices: every enabled unblocked service, then every enabled autoStart app`, async (t) => {
  quiet(t);
  const { sup, calls } = setup({
    manifests: [
      app('a.auto', { autoStart: true }), app('a.svc', { componentType: 'service' }), app('a.pool', { instanceMode: 'multi', warmPool: 1 }),
      app('a.svcoff', { componentType: 'service' }), app('a.autooff', { autoStart: true }), app('a.pooloff', { instanceMode: 'multi', warmPool: 1 }),
      app('a.svcblocked', { componentType: 'service', setup: { fields: [] } }), app('a.plain'),
    ],
    disabled: ['a.svcoff', 'a.autooff', 'a.pooloff'],
  });
  sup.startPools();
  await tick();
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [['spawnPoolMember', 'a.pool']], 'only the pools');
  await sup.startServices();
  await tick();
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [['spawnPoolMember', 'a.pool'], ['spawnService', 'a.svc'], ['start', 'a.auto']]);
});

test(`${label} the reconciler: one tick in the order before the move (adoption, preview reap, lifecycle pass, pool top-up, leftovers, then desired state); idempotent; dispose stops it`, async (t) => {
  quiet(t);
  const order = [];
  const { sup, calls } = setup({
    manifests: [app('a.pool', { instanceMode: 'multi', warmPool: 1 }), app('a.paused', { instanceMode: 'multi', warmPool: 1 })],
    paused: ['a.paused'],
    desiredState: { async reconcile() { calls.push(['desiredState']); order.push('desiredState'); return []; } },
  });
  sup.startReconciler();
  sup.startReconciler();
  await tick(40);
  sup.dispose();
  await tick(15);   // a tick under way when the timer stopped finishes
  const firstTick = calls.slice(0, 6).map((c) => c[0]);
  assert.deepEqual(firstTick, ['reconcileAdoption', 'reapIdlePreviews', 'reconcileInstances', 'spawnPoolMember', 'reconcileLeftovers', 'desiredState']);
  assert.ok(order.length >= 1, 'the desired state ran');
  assert.ok(!calls.some((c) => c[1] === 'a.paused'), 'no refill while paused');
  const after = calls.length;
  await tick(30);
  assert.equal(calls.length, after, 'disposed: no further ticks');
  const reaps = calls.filter((c) => c[0] === 'reapIdlePreviews').length;
  assert.equal(reaps, calls.filter((c) => c[0] === 'reconcileInstances').length, 'one timer (the second start was a no-op): one pass per reap');
});

test(`${label} the reconciler without a desired-state provider (D100 8.DS seam, inert): strict no-op: no extra call, no KV, same tick order`, async (t) => {
  quiet(t);
  const { calls, ports } = setup({ manifests: [app('a.pool', { instanceMode: 'multi', warmPool: 1 })] });
  assert.equal('desiredState' in ports, false, 'no provider handed in (as AppManager today)');
  // Every port read is recorded: the tick may touch only the ports it had before the move, never a store.
  const read = new Set();
  const watch = (obj, name) => new Proxy(obj, { get(o, k) { if (typeof k === 'string') read.add(`${name}.${k}`); return o[k]; } });
  const watched = { ...ports, lifecycle: watch(ports.lifecycle, 'lifecycle'), catalog: watch(ports.catalog, 'catalog'), previews: watch(ports.previews, 'previews') };
  const top = new Set();
  const sup2 = createServiceSupervisor(new Proxy(watched, { get(o, k) { if (typeof k === 'string') top.add(k); return o[k]; } }));
  sup2.startReconciler();
  await tick(40);
  sup2.dispose();
  await tick(15);
  // The first tick exactly (later ones have no spawn: the pool is full).
  assert.deepEqual(calls.slice(0, 5).map((c) => c[0]), ['reconcileAdoption', 'reapIdlePreviews', 'reconcileInstances', 'spawnPoolMember', 'reconcileLeftovers']);
  const names = new Set(calls.map((c) => c[0]));
  assert.deepEqual([...names].sort(), ['reapIdlePreviews', 'reconcileAdoption', 'reconcileInstances', 'reconcileLeftovers', 'spawnPoolMember'], 'nothing beyond the b62e1bf2 steps');
  assert.ok(![...top].some((k) => /kv|store|redis|valkey/i.test(k)), `no store port read: ${[...top].join(',')}`);
  assert.ok(![...read].some((k) => /kv|store|redis|valkey|\.(set|write)/i.test(k)), `no store or write port member read: ${[...read].join(',')}`);
});

test(`${label} the reconciler: a failing lifecycle pass ends the tick before the pool top-up`, async (t) => {
  quiet(t);
  const { sup, calls, ports } = setup({ manifests: [app('a.pool', { instanceMode: 'multi', warmPool: 1 })] });
  ports.lifecycle.reconcileInstances = async () => { calls.push(['reconcileInstances']); throw new Error('docker gone'); };
  sup.startReconciler();
  await tick(30);
  sup.dispose();
  assert.ok(calls.some((c) => c[0] === 'reconcileInstances'));
  assert.ok(!calls.some((c) => c[0] === 'spawnPoolMember' || c[0] === 'reconcileLeftovers'), 'no top-up or later step after a failed pass');
});

// Live 2026-12-02 (io.lakner.terminaltest): a DISABLED app kept refilling its warm pool. A disabled app gets no
// pool member from any path, and an idle member it still has is drained; a claimed (user's) instance is untouched.
test(`${label} a disabled app: no refill (scheduleRefill, startPools, the tick); the tick drains its idle pool members only`, async (t) => {
  quiet(t);
  const pool = app('a.off', { instanceMode: 'multi', warmPool: 2 });
  const { sup, calls, inst } = setup({
    manifests: [pool],
    disabled: ['a.off'],
    instances: [{ instanceId: 'm1', appId: 'a.off', inPool: true }, { instanceId: 'u1', appId: 'a.off', inPool: false }],
  });
  sup.scheduleRefill('a.off');
  sup.startPools();
  sup.startReconciler();
  await tick(40);
  sup.dispose();
  await tick(15);
  assert.ok(!calls.some((c) => c[0] === 'spawnPoolMember'), 'no pool member is spawned for a disabled app');
  assert.deepEqual(calls.filter((c) => c[0] === 'stop').map((c) => c[1]), ['m1'], 'the idle member is drained, once');
  assert.equal(sup.countPool('a.off'), 0);
  assert.ok(inst.has('u1'), "a user's (claimed) instance is not the pool's to stop");
});

test(`${label} a disabled app: a refill in flight at the disable is stopped when it lands`, async (t) => {
  quiet(t);
  const disabled = [];
  const { sup, calls, ports } = setup({ manifests: [app('a.multi', { instanceMode: 'multi', warmPool: 1 })] });
  ports.catalog.isEnabled = (id) => !disabled.includes(id);
  sup.scheduleRefill('a.multi');           // in flight (the fake spawn yields once)
  disabled.push('a.multi');                // disabled before the member exists
  await tick(5);
  assert.deepEqual(calls.filter((c) => c[0] === 'spawnPoolMember').length, 1);
  assert.deepEqual(calls.filter((c) => c[0] === 'stop').map((c) => c[1]), ['a.multi-p1'], 'the late member is stopped');
  assert.equal(sup.countPool('a.multi'), 0);
  sup.scheduleRefill('a.multi');
  assert.equal(calls.filter((c) => c[0] === 'spawnPoolMember').length, 1, 'and none follows');
});

guard.finish();
