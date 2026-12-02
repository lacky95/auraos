// @security-test inv.terminal-per-identity
// D46: lifecycle hooks carry the user; a warm-pool member is owned by the
// user it is claimed for and told so with `onAssign`.
// Like app-preview.test.mjs, AppManager's prototype methods run against a
// small fake `this` that records lifecycle calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LifecycleEngine } from '../dist/app-manager/LifecycleEngine.js';
import { ownerUserId } from '../dist/auth/owner.js';

const VIEW = 'aura.intent.action.VIEW';
const ROOT = { uid: 0, gid: 0, range: 'root' };
const filter = { action: VIEW, category: [], dataMime: [], dataScheme: [], priority: 0 };
const manifest = (id, over = {}) => ({
  id, componentType: 'app', activityMode: 'none', instanceMode: 'single', maxActivitiesPerInstance: 0,
  backgroundService: false, intentFilters: [filter], warmPool: 0, ...over,
});

function fake(manifests, instances = []) {
  const byId = new Map(manifests.map((m) => [m.id, m]));
  const calls = [];
  const f = {
    calls, starts: [],
    registry: { getById: (id) => byId.get(id) },
    instances: new Map(instances.map((i) => [i.instanceId, { inPool: false, state: 'resumed', sandbox: 'proot', pid: process.pid, ...i }])),
    isEnabled: () => true,
    savePoolIds() {},
    // D65: each member's home was recorded at its spawn ('' = a global App Home).
    poolHomes: new Map(instances.filter((i) => i.inPool).map((i) => [i.instanceId, ''])),
    recycling: new Set(),
    instanceHomes: new Map(),
    scheduleRefill() {},
    activities: { hasActivities: () => false },
    // Finding A: the claiming user's identity; these fixtures' members run as root, like the start would.
    async poolClaimIdentity() { return ROOT; },
    providers: { registerInstance() {} },
    interfaceWriter: { registerInstance() {} },
    getInstancesByApp: (appId) => [...f.instances.values()].filter((i) => i.appId === appId),
    async start(appId, opts) { f.starts.push([appId, opts]); return f.getInstancesByApp(appId)[0].instanceId; },
    // Stream R: liveness through the runtime's capability (PRoot: the shell's own pid).
    runtimeCapabilitiesOf: () => ({ survivesShellRestart: false }),
    noteRespawn() {},
    runnerOf: () => ({
      isRunning: () => true,
      async callOptionalLifecycle(instanceId, hook, body) { calls.push({ instanceId, hook, body }); return { ok: true }; },
    }),
  };
  for (const name of ['claimFromPool', 'claimPoolMember', 'notifyAssigned', 'launch', 'instanceAlive', 'poolMemberFits', 'recycleStalePoolMember']) {
    f[name] = LifecycleEngine.prototype[name].bind(f);
  }
  return f;
}

// The user on onIntent / onActivityCreate (the caller's, else the instance's owner; a fresh
// start is the caller's) is the activities contract's (test/contracts/activities/suite.mjs,
// Phase 8 D1); the pool hand-off of an activity open stays the lifecycle's (claimPoolMember).

test('a warm-pool claim makes the instance the user\'s and calls onAssign', async () => {
  const m = fake([manifest('a.pool', { instanceMode: 'multi', warmPool: 1 })],
    [{ instanceId: 'a.pool-1', appId: 'a.pool', inPool: true }]);
  const inst = m.claimFromPool('a.pool', 'u-caller', ROOT);
  assert.equal(inst.instanceId, 'a.pool-1');
  assert.equal(inst.inPool, false);
  assert.equal(inst.owner, 'u-caller');
  await m.notifyAssigned(inst);
  assert.deepEqual(m.calls, [{ instanceId: 'a.pool-1', hook: 'onAssign', body: { userId: 'u-caller' } }]);
});

test('launch() claims from the pool for the user and assigns before returning', async () => {
  const m = fake([manifest('a.pool', { instanceMode: 'multi', warmPool: 1 })],
    [{ instanceId: 'a.pool-1', appId: 'a.pool', inPool: true }]);
  assert.equal(await m.launch('a.pool', 'u-caller'), 'a.pool-1');
  assert.equal(m.instances.get('a.pool-1').owner, 'u-caller');
  assert.deepEqual(m.calls.map((c) => [c.hook, c.body.userId]), [['onAssign', 'u-caller']]);
});

test('the OS itself (no user) claims a pool member for the local owner', () => {
  const m = fake([manifest('a.pool', { instanceMode: 'multi', warmPool: 1 })],
    [{ instanceId: 'a.pool-1', appId: 'a.pool', inPool: true, owner: undefined }]);
  assert.equal(m.claimFromPool('a.pool', undefined, ROOT).owner, ownerUserId());
});

test('an activity opened on a pool member claims it for the user, with onAssign (the activities claimPoolMember port)', async () => {
  const m = fake([manifest('a.multi', { activityMode: 'multi', instanceMode: 'multi', warmPool: 1 })],
    [{ instanceId: 'a.multi-1', appId: 'a.multi', inPool: true }]);
  const refills = [];
  m.scheduleRefill = (appId) => refills.push(appId);
  const log = console.log;
  console.log = () => {};
  try {
    assert.equal(await m.claimPoolMember('a.multi-1', 'u-caller'), true);
    assert.equal(await m.claimPoolMember('a.multi-1', 'u-other'), false, 'a claimed member is no pool member any more');
  } finally { console.log = log; }
  assert.equal(m.instances.get('a.multi-1').inPool, false);
  assert.equal(m.instances.get('a.multi-1').owner, 'u-caller');
  assert.deepEqual(refills, ['a.multi']);
  assert.deepEqual(m.calls.map((c) => [c.hook, c.body.userId]), [['onAssign', 'u-caller']]);
});

test('Finding A: an activity opened on a pool member of another identity is refused and the member replaced', async () => {
  const m = fake([manifest('a.multi', { activityMode: 'multi', instanceMode: 'multi', warmPool: 1 })],
    [{ instanceId: 'a.multi-1', appId: 'a.multi', inPool: true, runAs: 'app', uid: 200001, gid: 200001 }]);
  const stopped = [];
  m.stop = async (id) => { stopped.push(id); };
  await assert.rejects(m.claimPoolMember('a.multi-1', 'u-caller'), /another identity/);
  assert.equal(m.instances.get('a.multi-1').inPool, true, 'never handed out');
  assert.equal(m.instances.get('a.multi-1').owner, undefined);
  assert.deepEqual(stopped, ['a.multi-1']);
  assert.deepEqual(m.calls, [], 'no onAssign');
});
